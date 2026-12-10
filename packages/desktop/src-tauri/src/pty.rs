use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::ipc::Channel;

use crate::platform;
use crate::stream_lifecycle::{
    split_utf8_prefix, TokenBucket, COALESCE_FLUSH_BYTES, COALESCE_FLUSH_INTERVAL,
};
use crate::stream_utf8::Utf8Stream;

pub(crate) type PtyWriter = Arc<Mutex<Box<dyn Write + Send>>>;

enum SupervisorEvent {
    ChildExited(std::io::Result<portable_pty::ExitStatus>),
    StopRequested,
}

/// Event-driven cancellation signal shared by a PTY's reader, Unix writer, and
/// supervisor so idle waits and backpressure sleeps use 0 Hz polling.
struct CancelSignal {
    triggered: AtomicBool,
    #[cfg(unix)]
    wake_tx: Mutex<Option<std::os::fd::OwnedFd>>,
    #[cfg_attr(all(unix, not(test)), allow(dead_code))]
    wait_lock: Mutex<()>,
    #[cfg_attr(all(unix, not(test)), allow(dead_code))]
    wait_cv: Condvar,
}

impl CancelSignal {
    #[cfg(unix)]
    fn new_unix() -> Result<(Arc<Self>, Arc<std::os::fd::OwnedFd>), String> {
        let (rd, wr) = make_cancel_pipe()?;
        Ok((
            Arc::new(Self {
                triggered: AtomicBool::new(false),
                wake_tx: Mutex::new(Some(wr)),
                wait_lock: Mutex::new(()),
                wait_cv: Condvar::new(),
            }),
            rd,
        ))
    }

    #[cfg_attr(all(unix, not(test)), allow(dead_code))]
    fn new_blocking() -> Arc<Self> {
        Arc::new(Self {
            triggered: AtomicBool::new(false),
            #[cfg(unix)]
            wake_tx: Mutex::new(None),
            wait_lock: Mutex::new(()),
            wait_cv: Condvar::new(),
        })
    }

    fn trigger(&self) {
        self.triggered.store(true, Ordering::Release);
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            if let Some(wr) = self
                .wake_tx
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
            {
                let byte = [1u8; 1];
                let _ = unsafe { libc::write(wr.as_raw_fd(), byte.as_ptr().cast(), byte.len()) };
                // Closing the write end asserts POLLHUP permanently on `cancel_rd`
                // so every `poll()` waiter wakes immediately.
                drop(wr);
            }
        }
        let _guard = self.wait_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.wait_cv.notify_all();
    }

    fn is_triggered(&self) -> bool {
        self.triggered.load(Ordering::Acquire)
    }

    /// Sleeps up to `wait`, returning `false` immediately if canceled.
    #[cfg_attr(all(unix, not(test)), allow(dead_code))]
    fn sleep_interruptible(&self, wait: Duration) -> bool {
        let deadline = Instant::now() + wait;
        let mut guard = self.wait_lock.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if self.is_triggered() {
                return false;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return true;
            }
            let (next_guard, result) = self
                .wait_cv
                .wait_timeout(guard, remaining)
                .unwrap_or_else(|e| e.into_inner());
            guard = next_guard;
            if self.is_triggered() {
                return false;
            }
            if result.timed_out() {
                return true;
            }
        }
    }
}

#[cfg(unix)]
fn make_cancel_pipe() -> Result<(Arc<std::os::fd::OwnedFd>, std::os::fd::OwnedFd), String> {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

    let mut fds = [-1 as libc::c_int; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(format!(
            "Failed to create PTY cancel pipe: {}",
            std::io::Error::last_os_error()
        ));
    }
    // SAFETY: `pipe` succeeded and returned two freshly opened descriptors.
    let rd = unsafe { OwnedFd::from_raw_fd(fds[0]) };
    let wr = unsafe { OwnedFd::from_raw_fd(fds[1]) };
    for fd in [rd.as_raw_fd(), wr.as_raw_fd()] {
        let fd_flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
        if fd_flags == -1
            || unsafe { libc::fcntl(fd, libc::F_SETFD, fd_flags | libc::FD_CLOEXEC) } == -1
        {
            return Err(format!(
                "Failed to configure PTY cancel pipe CLOEXEC: {}",
                std::io::Error::last_os_error()
            ));
        }
        let fl_flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        if fl_flags == -1
            || unsafe { libc::fcntl(fd, libc::F_SETFL, fl_flags | libc::O_NONBLOCK) } == -1
        {
            return Err(format!(
                "Failed to configure PTY cancel pipe NONBLOCK: {}",
                std::io::Error::last_os_error()
            ));
        }
    }
    Ok((Arc::new(rd), wr))
}

#[cfg(unix)]
fn sleep_interruptible_unix(
    cancel: &CancelSignal,
    cancel_rd: &std::os::fd::OwnedFd,
    wait: Duration,
) -> bool {
    use std::os::fd::AsRawFd;

    let deadline = Instant::now() + wait;
    loop {
        if cancel.is_triggered() {
            return false;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return true;
        }
        let timeout_ms = i32::try_from(remaining.as_millis().max(1)).unwrap_or(i32::MAX);
        let mut pfd = libc::pollfd {
            fd: cancel_rd.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        let rc = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
        if rc > 0 {
            if cancel.is_triggered() {
                return false;
            }
        } else if rc == 0
            || std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted
        {
            return !cancel.is_triggered();
        }
    }
}

#[cfg(unix)]
struct CancellableWriter {
    inner: std::fs::File,
    cancel: Arc<CancelSignal>,
    cancel_rd: Arc<std::os::fd::OwnedFd>,
}

#[cfg(unix)]
impl Write for CancellableWriter {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        use std::os::fd::AsRawFd;

        loop {
            if self.cancel.is_triggered() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "PTY session stopped",
                ));
            }
            match self.inner.write(data) {
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    let mut fds = [
                        libc::pollfd {
                            fd: self.inner.as_raw_fd(),
                            events: libc::POLLOUT,
                            revents: 0,
                        },
                        libc::pollfd {
                            fd: self.cancel_rd.as_raw_fd(),
                            events: libc::POLLIN,
                            revents: 0,
                        },
                    ];
                    let rc = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, -1) };
                    if rc < 0 {
                        let err = std::io::Error::last_os_error();
                        if err.kind() == std::io::ErrorKind::Interrupted {
                            continue;
                        }
                        return Err(err);
                    }
                    if self.cancel.is_triggered() || fds[1].revents != 0 {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::BrokenPipe,
                            "PTY session stopped",
                        ));
                    }
                    if fds[0].revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL) != 0 {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::BrokenPipe,
                            "PTY closed",
                        ));
                    }
                }
                result => return result,
            }
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

enum PtyReader {
    #[cfg(unix)]
    Unix {
        file: std::fs::File,
        cancel_rd: Arc<std::os::fd::OwnedFd>,
    },
    #[cfg_attr(all(unix, not(test)), allow(dead_code))]
    Blocking(Box<dyn Read + Send>),
}

struct PtySession {
    _operation: crate::update_safety::Operation<'static>,
    master: Box<dyn MasterPty + Send>,
    writer: PtyWriter,
    cancel: Arc<CancelSignal>,
    supervisor_tx: mpsc::Sender<SupervisorEvent>,
}

enum SessionEntry {
    Starting { cancel: Arc<CancelSignal> },
    Active(PtySession),
}

impl SessionEntry {
    fn cancel(&self) -> &Arc<CancelSignal> {
        match self {
            Self::Starting { cancel } => cancel,
            Self::Active(session) => &session.cancel,
        }
    }
}

/// Removes a reserved `Starting` slot if PTY setup returns an error before the
/// supervisor takes ownership.
struct StartingGuard {
    sessions: Arc<Mutex<HashMap<String, SessionEntry>>>,
    sessions_changed: Arc<Condvar>,
    session_id: Option<String>,
    cancel: Arc<CancelSignal>,
}

impl StartingGuard {
    fn disarm(&mut self) {
        self.session_id = None;
    }
}

impl Drop for StartingGuard {
    fn drop(&mut self) {
        let Some(session_id) = self.session_id.take() else {
            return;
        };
        if let Ok(mut sessions) = self.sessions.lock() {
            if sessions
                .get(&session_id)
                .is_some_and(|entry| Arc::ptr_eq(entry.cancel(), &self.cancel))
            {
                sessions.remove(&session_id);
                self.sessions_changed.notify_all();
            }
        }
    }
}

pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<String, SessionEntry>>>,
    sessions_changed: Arc<Condvar>,
}

#[derive(Serialize, Clone)]
pub struct PtyCreateResult {
    pub pid: Option<u32>,
    pub session_id: String,
}

impl PtyManager {
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            sessions_changed: Arc::new(Condvar::new()),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create(
        &self,
        session_id: String,
        command: String,
        cols: u16,
        rows: u16,
        cwd: Option<String>,
        env: Option<HashMap<String, String>>,
        on_data: Channel<String>,
    ) -> Result<PtyCreateResult, String> {
        let operation = crate::update_safety::UPDATE_GATE.operation()?;
        #[cfg(unix)]
        let (cancel, cancel_rd) = CancelSignal::new_unix()?;
        #[cfg(not(unix))]
        let cancel = CancelSignal::new_blocking();

        {
            let mut sessions = self
                .sessions
                .lock()
                .map_err(|e| format!("Lock poisoned: {}", e))?;
            if sessions.contains_key(&session_id) {
                return Err(format!("Session '{}' already exists", session_id));
            }
            sessions.insert(
                session_id.clone(),
                SessionEntry::Starting {
                    cancel: cancel.clone(),
                },
            );
        }

        let mut guard = StartingGuard {
            sessions: self.sessions.clone(),
            sessions_changed: self.sessions_changed.clone(),
            session_id: Some(session_id.clone()),
            cancel: cancel.clone(),
        };

        // Run `openpty` and `spawn_command` completely outside `self.sessions` lock
        // so slow shell spawns never block resize/input/kill/stop_all on other PTYs.
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to open PTY: {}", e))?;

        let shell = get_default_shell();

        let mut cmd = if command.is_empty() {
            CommandBuilder::new(&shell)
        } else {
            let mut c = CommandBuilder::new(&shell);
            let shell_flag = get_shell_exec_flag(&shell);
            c.arg(shell_flag);
            c.arg(&command);
            c
        };

        if let Some(ref dir) = cwd {
            cmd.cwd(dir);
        }

        if let Some(libraries) = crate::child_environment::appimage_library_path_override() {
            match libraries {
                Some(value) => {
                    cmd.env("LD_LIBRARY_PATH", value);
                }
                None => {
                    cmd.env_remove("LD_LIBRARY_PATH");
                }
            }
        }

        if let Some(ref env_map) = env {
            for (k, v) in env_map {
                cmd.env(k, v);
            }
        }

        // Acquire fallible handles before spawning so setup failures cannot orphan a child.
        #[cfg(unix)]
        let (reader, writer): (PtyReader, Box<dyn Write + Send>) = {
            use std::os::fd::FromRawFd;

            let fd = pair
                .master
                .as_raw_fd()
                .ok_or("Missing Unix PTY descriptor")?;
            let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
            if flags == -1
                || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } == -1
            {
                return Err(format!(
                    "Failed to configure PTY: {}",
                    std::io::Error::last_os_error()
                ));
            }
            let reader_fd = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 0) };
            if reader_fd == -1 {
                return Err(format!(
                    "Failed to clone PTY reader: {}",
                    std::io::Error::last_os_error()
                ));
            }
            // SAFETY: freshly duplicated descriptor owned by this File.
            let reader_file = unsafe { std::fs::File::from_raw_fd(reader_fd) };

            let writer_fd = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 0) };
            if writer_fd == -1 {
                return Err(format!(
                    "Failed to clone PTY writer: {}",
                    std::io::Error::last_os_error()
                ));
            }
            // Own the duplicate without portable-pty's drop-time newline/EOT.
            // Teardown follows child exit; injecting input then can be echoed
            // into the output that is still being drained.
            let writer_file = unsafe { std::fs::File::from_raw_fd(writer_fd) };
            (
                PtyReader::Unix {
                    file: reader_file,
                    cancel_rd: cancel_rd.clone(),
                },
                Box::new(CancellableWriter {
                    inner: writer_file,
                    cancel: cancel.clone(),
                    cancel_rd,
                }),
            )
        };

        #[cfg(not(unix))]
        let (reader, writer): (PtyReader, Box<dyn Write + Send>) = {
            let reader = pair
                .master
                .try_clone_reader()
                .map_err(|e| format!("Failed to clone PTY reader: {}", e))?;
            let writer = pair
                .master
                .take_writer()
                .map_err(|e| format!("Failed to get PTY writer: {}", e))?;
            (PtyReader::Blocking(reader), writer)
        };

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("Failed to spawn command: {}", e))?;
        let pid = child.process_id();
        drop(pair.slave);

        let (supervisor_tx, supervisor_rx) = mpsc::channel();
        let session = PtySession {
            _operation: operation,
            master: pair.master,
            writer: Arc::new(Mutex::new(writer)),
            cancel: cancel.clone(),
            supervisor_tx: supervisor_tx.clone(),
        };
        let result = PtyCreateResult {
            pid,
            session_id: session_id.clone(),
        };

        {
            let mut sessions = self
                .sessions
                .lock()
                .map_err(|e| format!("Lock poisoned: {}", e))?;
            sessions.insert(session_id.clone(), SessionEntry::Active(session));
            guard.disarm();
        }

        // If `kill()` or `request_stop_all()` raced while spawning, notify the
        // supervisor immediately so it reaps the child and releases `UPDATE_GATE`.
        if cancel.is_triggered() {
            let _ = supervisor_tx.send(SupervisorEvent::StopRequested);
        }

        let sessions = self.sessions.clone();
        let sessions_changed = self.sessions_changed.clone();
        thread::spawn(move || {
            supervise_pty(
                reader,
                child,
                on_data,
                cancel,
                supervisor_tx,
                supervisor_rx,
                session_id,
                sessions,
                sessions_changed,
            );
        });

        Ok(result)
    }

    pub(crate) fn input_writer(&self, session_id: &str) -> Result<PtyWriter, String> {
        let sessions = self
            .sessions
            .lock()
            .map_err(|e| format!("Lock poisoned: {}", e))?;
        let Some(SessionEntry::Active(session)) = sessions.get(session_id) else {
            return Err(session_not_found_err(session_id));
        };
        Ok(session.writer.clone())
    }

    /// Serialize input for one terminal without holding manager locks.
    pub(crate) fn write_input(writer: PtyWriter, data: &str) -> Result<(), String> {
        let mut writer = writer.lock().map_err(|e| format!("Lock poisoned: {}", e))?;
        writer
            .write_all(data.as_bytes())
            .map_err(|e| format!("Failed to write to PTY: {}", e))?;
        writer
            .flush()
            .map_err(|e| format!("Failed to flush PTY writer: {}", e))?;
        Ok(())
    }

    pub fn resize(&self, session_id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let sessions = self
            .sessions
            .lock()
            .map_err(|e| format!("Lock poisoned: {}", e))?;
        let Some(SessionEntry::Active(session)) = sessions.get(session_id) else {
            return Err(session_not_found_err(session_id));
        };

        session
            .master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to resize PTY: {}", e))?;

        Ok(())
    }

    pub fn kill(&self, session_id: &str) -> Result<(), String> {
        let target = {
            let sessions = self
                .sessions
                .lock()
                .map_err(|e| format!("Lock poisoned: {}", e))?;
            // Natural completion may already have removed the session.
            match sessions.get(session_id) {
                Some(SessionEntry::Starting { cancel }) => Some((cancel.clone(), None)),
                Some(SessionEntry::Active(session)) => {
                    Some((session.cancel.clone(), Some(session.supervisor_tx.clone())))
                }
                None => None,
            }
        };
        if let Some((cancel, supervisor_tx)) = target {
            cancel.trigger();
            if let Some(tx) = supervisor_tx {
                let _ = tx.send(SupervisorEvent::StopRequested);
            }
        }
        // The supervisor owns the child, including kill escalation and reaping.
        Ok(())
    }

    /// Non-blocking stop request for every active or starting PTY session.
    /// Safe on the main UI thread (e.g. during page reload or renderer loss);
    /// each session's supervisor kills and reaps its tree asynchronously and
    /// releases its `UPDATE_GATE` operation guard.
    pub fn request_stop_all(&self) -> usize {
        let targets: Vec<(Arc<CancelSignal>, Option<mpsc::Sender<SupervisorEvent>>)> =
            match self.sessions.lock() {
                Ok(sessions) => sessions
                    .values()
                    .map(|entry| match entry {
                        SessionEntry::Starting { cancel } => (cancel.clone(), None),
                        SessionEntry::Active(session) => {
                            (session.cancel.clone(), Some(session.supervisor_tx.clone()))
                        }
                    })
                    .collect(),
                Err(_) => return 0,
            };
        let count = targets.len();
        for (cancel, supervisor_tx) in targets {
            cancel.trigger();
            if let Some(tx) = supervisor_tx {
                let _ = tx.send(SupervisorEvent::StopRequested);
            }
        }
        count
    }

    pub fn stop_all(&self) {
        self.request_stop_all();
        // App exit must give supervisors time to deliver cancellation before
        // the runtime terminates. Never wait indefinitely on inherited PTY handles.
        let deadline = Instant::now() + Duration::from_secs(2);
        let Ok(mut sessions) = self.sessions.lock() else {
            return;
        };
        while !sessions.is_empty() {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            let Ok((next, timeout)) = self.sessions_changed.wait_timeout(sessions, remaining) else {
                break;
            };
            sessions = next;
            if timeout.timed_out() {
                break;
            }
        }
    }
}

#[cfg(unix)]
fn run_pty_reader_unix(
    mut file: std::fs::File,
    cancel_rd: Arc<std::os::fd::OwnedFd>,
    cancel: &Arc<CancelSignal>,
    deliver: &impl Fn(String) -> bool,
) {
    use std::os::fd::AsRawFd;

    let mut buf = [0u8; 4096];
    let mut text = Utf8Stream::default();
    let mut pending = String::new();
    let mut flush_deadline: Option<Instant> = None;
    let mut limiter = TokenBucket::default_stream(Instant::now());

    let flush_pending = |pending: &mut String,
                         flush_deadline: &mut Option<Instant>,
                         limiter: &mut TokenBucket|
     -> bool {
        while !pending.is_empty() {
            let chunk = split_utf8_prefix(pending, COALESCE_FLUSH_BYTES);
            let len = chunk.len();
            if !deliver(chunk) {
                pending.clear();
                *flush_deadline = None;
                return false;
            }
            let wait = limiter.consume(len, Instant::now());
            if !wait.is_zero() && !sleep_interruptible_unix(cancel, &cancel_rd, wait) {
                pending.clear();
                *flush_deadline = None;
                return false;
            }
        }
        *flush_deadline = None;
        true
    };

    let reached_eof = loop {
        if cancel.is_triggered() {
            break false;
        }
        if let Some(deadline) = flush_deadline {
            if Instant::now() >= deadline
                && !flush_pending(&mut pending, &mut flush_deadline, &mut limiter)
            {
                break false;
            }
        }
        let timeout_ms = match flush_deadline {
            Some(deadline) => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                i32::try_from(remaining.as_millis().max(1)).unwrap_or(i32::MAX)
            }
            // 0 Hz idle wait when no coalesced bytes are pending.
            None => -1,
        };
        let mut fds = [
            libc::pollfd {
                fd: file.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: cancel_rd.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            },
        ];
        let rc = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout_ms) };
        if rc < 0 {
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            log::warn!("PTY poll failed: {}", err.kind());
            cancel.trigger();
            break false;
        }
        if rc == 0 {
            if !flush_pending(&mut pending, &mut flush_deadline, &mut limiter) {
                break false;
            }
            continue;
        }
        if cancel.is_triggered() || fds[1].revents != 0 {
            break false;
        }
        if fds[0].revents & libc::POLLNVAL != 0 {
            break true;
        }
        if fds[0].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0 {
            match file.read(&mut buf) {
                Ok(0) => break true,
                Ok(n) => {
                    if !pending.is_empty()
                        && pending.len() + n > COALESCE_FLUSH_BYTES
                        && !flush_pending(&mut pending, &mut flush_deadline, &mut limiter)
                    {
                        break false;
                    }
                    let was_empty = pending.is_empty();
                    text.decode_into(&buf[..n], &mut pending);
                    if pending.len() >= COALESCE_FLUSH_BYTES {
                        if !flush_pending(&mut pending, &mut flush_deadline, &mut limiter) {
                            break false;
                        }
                    } else if was_empty && !pending.is_empty() {
                        flush_deadline = Some(Instant::now() + COALESCE_FLUSH_INTERVAL);
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    if fds[0].revents & (libc::POLLHUP | libc::POLLERR) != 0 {
                        break true;
                    }
                    continue;
                }
                // Unix PTYs can report EIO instead of EOF after the slave closes.
                Err(e) if e.raw_os_error() == Some(libc::EIO) => break true,
                Err(e) => {
                    log::warn!("PTY reader failed: {}", e.kind());
                    cancel.trigger();
                    break false;
                }
            }
        }
    };

    if reached_eof {
        // Output ended mid-scalar: report it like any other malformed bytes.
        if let Some(tail) = text.finish() {
            pending.push_str(&tail);
        }
        while !pending.is_empty() {
            let chunk = split_utf8_prefix(&mut pending, COALESCE_FLUSH_BYTES);
            if !deliver(chunk) {
                break;
            }
        }
    }
}

#[cfg_attr(all(unix, not(test)), allow(dead_code))]
fn run_pty_reader_blocking(
    mut reader: Box<dyn Read + Send>,
    cancel: &Arc<CancelSignal>,
    deliver: &impl Fn(String) -> bool,
) {
    enum ReadChunk {
        Data(Vec<u8>),
        Eof,
        Error(std::io::ErrorKind),
    }

    // Bounded channel preserves OS pipe backpressure under token-bucket pacing
    // while giving the coalescer a 16ms flush timeout and 0 Hz idle blocking.
    let (tx, rx) = mpsc::sync_channel::<ReadChunk>(8);
    let feeder_cancel = cancel.clone();
    thread::spawn(move || {
        let mut buf = [0u8; 4096];
        loop {
            if feeder_cancel.is_triggered() {
                break;
            }
            match reader.read(&mut buf) {
                Ok(0) => {
                    let _ = tx.send(ReadChunk::Eof);
                    break;
                }
                Ok(n) => {
                    if tx.send(ReadChunk::Data(buf[..n].to_vec())).is_err() {
                        break;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                #[cfg(unix)]
                Err(e) if e.raw_os_error() == Some(libc::EIO) => {
                    let _ = tx.send(ReadChunk::Eof);
                    break;
                }
                Err(e) => {
                    let _ = tx.send(ReadChunk::Error(e.kind()));
                    break;
                }
            }
        }
    });

    let mut text = Utf8Stream::default();
    let mut pending = String::new();
    let mut flush_deadline: Option<Instant> = None;
    let mut limiter = TokenBucket::default_stream(Instant::now());

    let flush_pending = |pending: &mut String,
                         flush_deadline: &mut Option<Instant>,
                         limiter: &mut TokenBucket|
     -> bool {
        while !pending.is_empty() {
            let chunk = split_utf8_prefix(pending, COALESCE_FLUSH_BYTES);
            let len = chunk.len();
            if !deliver(chunk) {
                pending.clear();
                *flush_deadline = None;
                return false;
            }
            let wait = limiter.consume(len, Instant::now());
            if !wait.is_zero() && !cancel.sleep_interruptible(wait) {
                pending.clear();
                *flush_deadline = None;
                return false;
            }
        }
        *flush_deadline = None;
        true
    };

    let reached_eof = loop {
        if cancel.is_triggered() {
            break false;
        }
        let next = match flush_deadline {
            Some(deadline) => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                match rx.recv_timeout(remaining) {
                    Ok(item) => Some(item),
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        if !flush_pending(&mut pending, &mut flush_deadline, &mut limiter) {
                            break false;
                        }
                        continue;
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => break false,
                }
            }
            None => match rx.recv() {
                Ok(item) => Some(item),
                Err(_) => break false,
            },
        };
        match next {
            Some(ReadChunk::Eof) => break true,
            Some(ReadChunk::Error(kind)) => {
                log::warn!("PTY reader failed: {}", kind);
                cancel.trigger();
                break false;
            }
            Some(ReadChunk::Data(bytes)) => {
                if !pending.is_empty()
                    && pending.len() + bytes.len() > COALESCE_FLUSH_BYTES
                    && !flush_pending(&mut pending, &mut flush_deadline, &mut limiter)
                {
                    break false;
                }
                let was_empty = pending.is_empty();
                text.decode_into(&bytes, &mut pending);
                if pending.len() >= COALESCE_FLUSH_BYTES {
                    if !flush_pending(&mut pending, &mut flush_deadline, &mut limiter) {
                        break false;
                    }
                } else if was_empty && !pending.is_empty() {
                    flush_deadline = Some(Instant::now() + COALESCE_FLUSH_INTERVAL);
                }
            }
            None => break false,
        }
    };

    if reached_eof {
        if let Some(tail) = text.finish() {
            pending.push_str(&tail);
        }
        while !pending.is_empty() {
            let chunk = split_utf8_prefix(&mut pending, COALESCE_FLUSH_BYTES);
            if !deliver(chunk) {
                break;
            }
        }
    }
}

fn terminate_pty_tree(
    pid: Option<u32>,
    killer: &mut Box<dyn portable_pty::ChildKiller + Send + Sync>,
    force: bool,
) {
    #[cfg(unix)]
    {
        if let Some(pgid) = pid
            .and_then(|p| libc::pid_t::try_from(p).ok())
            .filter(|&p| p > 0)
        {
            let signal = if force { libc::SIGKILL } else { libc::SIGHUP };
            // SAFETY: portable-pty creates a fresh session for the PTY child so
            // `pgid == pid`. Signaling `-pgid` stops both the shell and
            // descendant processes in the PTY's process group.
            unsafe {
                libc::kill(-pgid, signal);
            }
        }
        if !force {
            let _ = killer.kill();
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (pid, force);
        let _ = killer.kill();
    }
}

fn recv_child_exit_until(
    rx: &mpsc::Receiver<SupervisorEvent>,
    deadline: Instant,
) -> Option<std::io::Result<portable_pty::ExitStatus>> {
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return None;
        }
        match rx.recv_timeout(remaining) {
            Ok(SupervisorEvent::ChildExited(res)) => return Some(res),
            Ok(SupervisorEvent::StopRequested) => continue,
            Err(_) => return None,
        }
    }
}

fn wait_for_exit_or_stop(
    rx: &mpsc::Receiver<SupervisorEvent>,
    pid: Option<u32>,
    killer: &mut Box<dyn portable_pty::ChildKiller + Send + Sync>,
    cancel: &CancelSignal,
) -> (Option<std::io::Result<portable_pty::ExitStatus>>, bool) {
    let stop_requested = if cancel.is_triggered() {
        true
    } else {
        match rx.recv() {
            Ok(SupervisorEvent::ChildExited(res)) => return (Some(res), false),
            Ok(SupervisorEvent::StopRequested) | Err(_) => true,
        }
    };
    if !stop_requested {
        return (None, false);
    }
    while let Ok(ev) = rx.try_recv() {
        if let SupervisorEvent::ChildExited(res) = ev {
            return (Some(res), false);
        }
    }
    terminate_pty_tree(pid, killer, false);
    if let Some(res) = recv_child_exit_until(rx, Instant::now() + Duration::from_millis(250)) {
        // Even if the shell exited quickly on SIGHUP, ensure no SIGHUP-ignoring
        // descendant still keeps the process group alive.
        #[cfg(unix)]
        if let Some(pgid) = pid
            .and_then(|p| libc::pid_t::try_from(p).ok())
            .filter(|&p| p > 0)
        {
            if unsafe { libc::kill(-pgid, 0) } == 0 {
                unsafe { libc::kill(-pgid, libc::SIGKILL) };
            }
        }
        return (Some(res), true);
    }
    terminate_pty_tree(pid, killer, true);
    (
        recv_child_exit_until(rx, Instant::now() + Duration::from_secs(2)),
        true,
    )
}

#[allow(clippy::too_many_arguments)]
fn supervise_pty(
    reader: PtyReader,
    mut child: Box<dyn portable_pty::Child + Send + Sync>,
    on_data: Channel<String>,
    cancel: Arc<CancelSignal>,
    supervisor_tx: mpsc::Sender<SupervisorEvent>,
    supervisor_rx: mpsc::Receiver<SupervisorEvent>,
    session_id: String,
    sessions: Arc<Mutex<HashMap<String, SessionEntry>>>,
    sessions_changed: Arc<Condvar>,
) {
    let pid = child.process_id();
    let mut killer = child.clone_killer();
    let output_channel = on_data.clone();
    // Serialize the terminal event with output so a timed-out reader cannot
    // deliver late data after exit (including after reuse of the session ID).
    let output_closed = Arc::new(Mutex::new(false));
    let reader_output_closed = output_closed.clone();
    let reader_cancel = cancel.clone();
    let reader_supervisor_tx = supervisor_tx.clone();
    let (reader_done_tx, reader_done_rx) = mpsc::channel::<()>();

    let reader_thread = thread::spawn(move || {
        let deliver = |chunk: String| {
            let closed = reader_output_closed
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if *closed {
                return false;
            }
            if output_channel.send(chunk).is_err() {
                reader_cancel.trigger();
                let _ = reader_supervisor_tx.send(SupervisorEvent::StopRequested);
                return false;
            }
            true
        };
        match reader {
            #[cfg(unix)]
            PtyReader::Unix { file, cancel_rd } => {
                run_pty_reader_unix(file, cancel_rd, &reader_cancel, &deliver);
            }
            PtyReader::Blocking(boxed) => {
                run_pty_reader_blocking(boxed, &reader_cancel, &deliver);
            }
        }
        let _ = reader_done_tx.send(());
    });

    // Dedicated blocking waiter: 0 Hz wakeups while the PTY shell is idle.
    let waiter_tx = supervisor_tx;
    let waiter_thread = thread::spawn(move || {
        let result = child.wait();
        let _ = waiter_tx.send(SupervisorEvent::ChildExited(result));
    });

    let exit_code = match wait_for_exit_or_stop(&supervisor_rx, pid, &mut killer, &cancel) {
        (Some(Ok(status)), was_killed) => {
            let code = status.exit_code() as i32;
            // Never report exit code 0 when explicit cancellation actively
            // signaled a running process tree (e.g. a trapping shell's `wait`
            // returning 0 after `-pgid` killed its background child).
            if was_killed && code == 0 {
                -1
            } else {
                code
            }
        }
        _ => -1,
    };

    // Release the master/writer before draining: ConPTY keeps its output
    // pipe open until the pseudoconsole closes. Drop outside the map lock.
    let completed = if let Ok(mut map) = sessions.lock() {
        let matches_current = map
            .get(&session_id)
            .is_some_and(|entry| Arc::ptr_eq(entry.cancel(), &cancel));
        let removed = if matches_current {
            map.remove(&session_id)
        } else {
            None
        };
        if removed.is_some() {
            sessions_changed.notify_all();
        }
        removed
    } else {
        None
    };
    drop(completed);

    // Descendants may retain slave handles even after the owned child exits.
    // Drain available output (0 Hz wait), bounded so exit never hangs forever.
    let reader_finished = reader_done_rx.recv_timeout(Duration::from_secs(2)).is_ok();
    cancel.trigger();
    if reader_finished || reader_done_rx.recv_timeout(Duration::from_millis(200)).is_ok() {
        let _ = reader_thread.join();
    }
    if waiter_thread.is_finished() {
        let _ = waiter_thread.join();
    }
    let mut closed = output_closed.lock().unwrap_or_else(|e| e.into_inner());
    *closed = true;
    send_exit(&on_data, exit_code, &session_id);
}

fn session_not_found_err(id: &str) -> String {
    format!("Session '{}' not found", id)
}

fn send_exit(on_data: &Channel<String>, exit_code: i32, session_id: &str) {
    let msg = serde_json::json!({
        "type": "exit",
        "exitCode": exit_code,
        "sessionId": session_id,
    })
    .to_string();
    let _ = on_data.send(msg);
}

/// Get the default shell for the current platform.
fn get_default_shell() -> String {
    let config = platform::get_shell_config();
    config.shell
}

/// Get the flag used to execute a command string in the given shell.
fn get_shell_exec_flag(shell: &str) -> &'static str {
    if shell.contains("cmd") {
        "/C"
    } else {
        "-c"
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::sync::mpsc::Receiver;

    fn channel() -> (Channel<String>, Receiver<String>) {
        let (tx, rx) = mpsc::channel();
        let channel = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(json) = body {
                let data: String = serde_json::from_str(&json).unwrap();
                let _ = tx.send(data);
            }
            Ok(())
        });
        (channel, rx)
    }

    fn wait_for_exit(rx: &Receiver<String>) -> (String, i64) {
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut output = String::new();
        loop {
            let data = rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap();
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&data) {
                if value["type"] == "exit" {
                    return (output, value["exitCode"].as_i64().unwrap());
                }
            }
            output.push_str(&data);
        }
    }

    #[test]
    fn reports_real_exit_after_output_and_releases_completed_sessions() {
        let manager = PtyManager::new();
        for code in [0, 7] {
            let (channel, rx) = channel();
            manager
                .create(
                    "completion".into(),
                    format!("printf audit-output; exit {code}"),
                    80,
                    24,
                    None,
                    None,
                    channel,
                )
                .unwrap();
            let (output, exit_code) = wait_for_exit(&rx);
            assert_eq!(output, "audit-output");
            assert_eq!(exit_code, code);
            assert!(manager.sessions.lock().unwrap().is_empty());
            // Cleanup after natural completion is idempotent.
            manager.kill("completion").unwrap();
        }
    }

    #[test]
    fn interactive_output_preserves_utf8_across_reads() {
        let (channel, rx) = channel();
        let manager = PtyManager::new();
        // The shell writes the first two bytes of a euro sign, then blocks until
        // the test has received the printable prefix, so the continuation byte
        // can only arrive in a later read. Output ends on a truncated scalar.
        manager
            .create(
                "utf8".into(),
                "stty -echo && printf 'pty:\\342\\202' && read -r reply && \
                 printf '\\254|tail:\\342\\202'"
                    .into(),
                80,
                24,
                None,
                None,
                channel,
            )
            .unwrap();
        let mut output = String::new();
        let mut released = false;
        let deadline = Instant::now() + Duration::from_secs(10);
        let exit_code = loop {
            let data = match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                Ok(data) => data,
                Err(error) => {
                    manager.stop_all();
                    panic!("PTY did not complete: {error}");
                }
            };
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&data) {
                if value["type"] == "exit" {
                    break value["exitCode"].as_i64().unwrap();
                }
            }
            assert!(!data.is_empty(), "empty data event");
            output.push_str(&data);
            if !released && output.contains("pty:") {
                released = true;
                PtyManager::write_input(manager.input_writer("utf8").unwrap(), "go\n").unwrap();
            }
        };
        assert_eq!(exit_code, 0);
        // The truncated scalar at natural EOF is reported once, before exit.
        assert_eq!(output, "pty:€|tail:\u{FFFD}");
        assert!(manager.sessions.lock().unwrap().is_empty());
    }

    #[test]
    fn killing_a_running_child_reaps_and_removes_it() {
        let (channel, rx) = channel();
        let manager = PtyManager::new();
        manager
            .create(
                "cancel".into(),
                "exec sleep 30".into(),
                80,
                24,
                None,
                None,
                channel,
            )
            .unwrap();
        manager.kill("cancel").unwrap();
        let (_, exit_code) = wait_for_exit(&rx);
        assert_ne!(exit_code, 0);
        assert!(manager.sessions.lock().unwrap().is_empty());
    }

    #[test]
    fn cancellation_escalates_when_child_ignores_hangup() {
        let (channel, rx) = channel();
        let manager = PtyManager::new();
        manager
            .create(
                "ignore-hup".into(),
                "trap '' HUP; printf ready; exec sleep 30".into(),
                80,
                24,
                None,
                None,
                channel,
            )
            .unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), "ready");
        manager.kill("ignore-hup").unwrap();
        let (_, exit_code) = wait_for_exit(&rx);
        assert_ne!(exit_code, 0);
        assert!(manager.sessions.lock().unwrap().is_empty());
    }

    #[test]
    fn blocked_input_does_not_prevent_cancellation_or_cleanup() {
        struct BlockedWriter {
            entered: mpsc::Sender<()>,
            release: Receiver<()>,
        }
        impl Write for BlockedWriter {
            fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
                self.entered.send(()).unwrap();
                self.release.recv().unwrap();
                Ok(data.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let (channel, rx) = channel();
        let manager = PtyManager::new();
        manager
            .create(
                "blocked-input".into(),
                "exec sleep 30".into(),
                80,
                24,
                None,
                None,
                channel,
            )
            .unwrap();
        let (entered, writing) = mpsc::channel();
        let (release, blocked) = mpsc::channel();
        if let Some(SessionEntry::Active(session)) =
            manager.sessions.lock().unwrap().get_mut("blocked-input")
        {
            session.writer = Arc::new(Mutex::new(Box::new(BlockedWriter {
                entered,
                release: blocked,
            })));
        } else {
            panic!("expected active session");
        }
        let writer = manager.input_writer("blocked-input").unwrap();
        let write = thread::spawn(move || PtyManager::write_input(writer, "input"));
        writing.recv_timeout(Duration::from_secs(1)).unwrap();
        manager.kill("blocked-input").unwrap();
        let (_, exit_code) = wait_for_exit(&rx);
        assert_ne!(exit_code, 0);
        assert!(manager.sessions.lock().unwrap().is_empty());
        release.send(()).unwrap();
        write.join().unwrap().unwrap();
    }

    #[test]
    fn cancellation_unblocks_native_input_with_an_inherited_slave() {
        let (channel, rx) = channel();
        let manager = PtyManager::new();
        manager
            .create(
                "native-blocked-input".into(),
                // Disable canonical input consumption and keep a descendant's
                // slave handle open. Both processes ignore the initial SIGHUP.
                "stty -icanon -echo; trap '' HUP; sleep 5 & printf ready; wait".into(),
                80,
                24,
                None,
                None,
                channel,
            )
            .unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), "ready");
        let writer = manager.input_writer("native-blocked-input").unwrap();
        let (finished, writing) = mpsc::channel();
        let write = thread::spawn(move || {
            let result = PtyManager::write_input(writer, &"x".repeat(4 * 1024 * 1024));
            finished.send(result).unwrap();
        });
        assert!(matches!(
            writing.recv_timeout(Duration::from_millis(200)),
            Err(mpsc::RecvTimeoutError::Timeout)
        ));
        manager.kill("native-blocked-input").unwrap();
        // This checks the actual blocked write, not just the terminal event or
        // removal from the session map. No mock writer is released by the test.
        assert!(writing
            .recv_timeout(Duration::from_secs(2))
            .unwrap()
            .is_err());
        write.join().unwrap();
        let (_, exit_code) = wait_for_exit(&rx);
        assert_ne!(exit_code, 0);
        assert!(manager.sessions.lock().unwrap().is_empty());
    }

    #[test]
    fn input_waits_for_a_slow_native_reader_without_losing_bytes() {
        let (channel, rx) = channel();
        let manager = PtyManager::new();
        manager
            .create(
                "slow-input".into(),
                "stty -icanon -echo; printf ready; sleep 0.3; head -c 262144 | wc -c".into(),
                80,
                24,
                None,
                None,
                channel,
            )
            .unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), "ready");
        let writer = manager.input_writer("slow-input").unwrap();
        PtyManager::write_input(writer, &"x".repeat(262144)).unwrap();
        let (output, exit_code) = wait_for_exit(&rx);
        assert_eq!(exit_code, 0);
        assert_eq!(output.trim(), "262144");
        assert!(manager.sessions.lock().unwrap().is_empty());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn queued_native_input_is_rejected_after_stop() {
        let (channel, rx) = channel();
        let manager = PtyManager::new();
        manager
            .create(
                "queued-input".into(),
                "stty -icanon -echo; printf ready; exec sleep 30".into(),
                80,
                24,
                None,
                None,
                channel,
            )
            .unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), "ready");
        let writer = manager.input_writer("queued-input").unwrap();
        let queued = writer.clone();
        let (finished, writing) = mpsc::channel();
        let write = thread::spawn(move || {
            finished
                .send(PtyManager::write_input(
                    writer,
                    &"x".repeat(4 * 1024 * 1024),
                ))
                .unwrap();
        });
        assert!(matches!(
            writing.recv_timeout(Duration::from_millis(200)),
            Err(mpsc::RecvTimeoutError::Timeout)
        ));
        manager.kill("queued-input").unwrap();
        assert!(writing
            .recv_timeout(Duration::from_secs(2))
            .unwrap()
            .is_err());
        write.join().unwrap();
        let (_, exit_code) = wait_for_exit(&rx);
        assert_ne!(exit_code, 0);
        assert!(PtyManager::write_input(queued.clone(), "late input").is_err());
        assert!(rx.recv_timeout(Duration::from_millis(100)).is_err());
        assert!(manager.sessions.lock().unwrap().is_empty());

        // A retained writer cannot deliver input to a replacement session,
        // even when the caller reuses the same logical session ID.
        let (channel, rx) = self::channel();
        manager
            .create(
                "queued-input".into(),
                "stty -echo; printf ready; IFS= read -r line; printf 'received:%s' \"$line\""
                    .into(),
                80,
                24,
                None,
                None,
                channel,
            )
            .unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), "ready");
        assert!(PtyManager::write_input(queued, "stale input\n").is_err());
        let writer = manager.input_writer("queued-input").unwrap();
        PtyManager::write_input(writer, "fresh input\n").unwrap();
        let (output, exit_code) = wait_for_exit(&rx);
        assert_eq!(exit_code, 0);
        assert_eq!(output, "received:fresh input");
        assert!(manager.sessions.lock().unwrap().is_empty());
    }

    #[test]
    fn blocked_reader_cannot_delay_exit_or_publish_late_output() {
        struct BlockedReader(Receiver<()>);
        impl Read for BlockedReader {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                self.0.recv().unwrap();
                buf[0] = b'L';
                Ok(1)
            }
        }
        #[derive(Debug)]
        struct ExitedChild;
        impl portable_pty::ChildKiller for ExitedChild {
            fn kill(&mut self) -> std::io::Result<()> {
                Ok(())
            }
            fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
                Box::new(Self)
            }
        }
        impl portable_pty::Child for ExitedChild {
            fn try_wait(&mut self) -> std::io::Result<Option<portable_pty::ExitStatus>> {
                Ok(Some(portable_pty::ExitStatus::with_exit_code(7)))
            }
            fn wait(&mut self) -> std::io::Result<portable_pty::ExitStatus> {
                Ok(portable_pty::ExitStatus::with_exit_code(7))
            }
            fn process_id(&self) -> Option<u32> {
                None
            }
        }
        let (release, blocked) = mpsc::channel();
        let (channel, rx) = channel();
        let (supervisor_tx, supervisor_rx) = mpsc::channel();
        let supervisor = thread::spawn(move || {
            supervise_pty(
                PtyReader::Blocking(Box::new(BlockedReader(blocked))),
                Box::new(ExitedChild),
                channel,
                CancelSignal::new_blocking(),
                supervisor_tx,
                supervisor_rx,
                "blocked".into(),
                Arc::new(Mutex::new(HashMap::new())),
                Arc::new(Condvar::new()),
            )
        });
        let started = Instant::now();
        let (output, exit_code) = wait_for_exit(&rx);
        assert_eq!(exit_code, 7);
        assert!(output.is_empty());
        assert!(started.elapsed() < Duration::from_secs(3));
        supervisor.join().unwrap();
        release.send(()).unwrap();
        assert!(
            rx.recv_timeout(Duration::from_secs(1)).is_err(),
            "output arrived after exit"
        );
    }

    #[test]
    fn broken_output_channel_terminates_and_cleans_up_the_child() {
        let (tx, rx) = mpsc::channel();
        let channel = Channel::<String>::new(move |_| {
            let _ = tx.send(());
            Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "closed test channel").into())
        });
        let manager = PtyManager::new();
        manager
            .create(
                "closed".into(),
                "printf output; exec sleep 30".into(),
                80,
                24,
                None,
                None,
                channel,
            )
            .unwrap();
        rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !manager.sessions.lock().unwrap().is_empty() {
            assert!(Instant::now() < deadline, "child was not cleaned up");
            thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn kill_terminates_process_group_descendants_without_orphans() {
        let pid_file =
            std::env::temp_dir().join(format!("hackerai-pty-pgid-{}", uuid::Uuid::new_v4()));
        let (channel, rx) = channel();
        let manager = PtyManager::new();
        manager
            .create(
                "pgid-kill".into(),
                format!(
                    "trap '' HUP; (trap '' HUP; exec sleep 30) & echo $! > '{}'; printf ready; wait",
                    pid_file.display()
                ),
                80,
                24,
                None,
                None,
                channel,
            )
            .unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), "ready");
        let descendant: libc::pid_t = std::fs::read_to_string(&pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert_eq!(unsafe { libc::kill(descendant, 0) }, 0);

        manager.kill("pgid-kill").unwrap();
        let (_, exit_code) = wait_for_exit(&rx);
        assert_ne!(exit_code, 0);
        assert!(manager.sessions.lock().unwrap().is_empty());

        let deadline = Instant::now() + Duration::from_secs(2);
        while unsafe { libc::kill(descendant, 0) } == 0 {
            assert!(
                Instant::now() < deadline,
                "descendant PID {descendant} survived PTY process-group kill"
            );
            thread::sleep(Duration::from_millis(10));
        }
        let _ = std::fs::remove_file(&pid_file);
    }

    #[test]
    fn request_stop_all_is_non_blocking_and_cleans_up_all_sessions() {
        let manager = PtyManager::new();
        let (ch1, rx1) = channel();
        let (ch2, rx2) = channel();
        manager
            .create(
                "stop-all-1".into(),
                "trap '' HUP; printf r1; exec sleep 30".into(),
                80,
                24,
                None,
                None,
                ch1,
            )
            .unwrap();
        manager
            .create(
                "stop-all-2".into(),
                "trap '' HUP; printf r2; exec sleep 30".into(),
                80,
                24,
                None,
                None,
                ch2,
            )
            .unwrap();
        assert_eq!(rx1.recv_timeout(Duration::from_secs(5)).unwrap(), "r1");
        assert_eq!(rx2.recv_timeout(Duration::from_secs(5)).unwrap(), "r2");

        let started = Instant::now();
        let stopped = manager.request_stop_all();
        assert_eq!(stopped, 2);
        assert!(
            started.elapsed() < Duration::from_millis(100),
            "request_stop_all must not sleep on caller thread: {:?}",
            started.elapsed()
        );

        let (_, code1) = wait_for_exit(&rx1);
        let (_, code2) = wait_for_exit(&rx2);
        assert_ne!(code1, 0);
        assert_ne!(code2, 0);
        assert!(manager.sessions.lock().unwrap().is_empty());
    }

    #[test]
    fn pty_coalesces_output_and_bounds_chunk_size_below_ipc_threshold() {
        let (channel, rx) = channel();
        let manager = PtyManager::new();
        manager
            .create(
                "coalesce-pty".into(),
                "stty -opost; head -c 24576 /dev/zero | tr '\\0' 'P'".into(),
                80,
                24,
                None,
                None,
                channel,
            )
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut total = String::new();
        let mut max_chunk = 0usize;
        let exit_code = loop {
            let msg = rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap();
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&msg) {
                if value["type"] == "exit" {
                    break value["exitCode"].as_i64().unwrap();
                }
            }
            assert!(!msg.is_empty());
            assert!(
                msg.len() <= COALESCE_FLUSH_BYTES,
                "PTY chunk exceeded cap: {}",
                msg.len()
            );
            max_chunk = max_chunk.max(msg.len());
            total.push_str(&msg);
        };
        assert_eq!(exit_code, 0);
        assert_eq!(total.len(), 24_576);
        assert!(total.bytes().all(|b| b == b'P'));
        assert!(max_chunk <= COALESCE_FLUSH_BYTES);
    }
}
