use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::ipc::Channel;

use crate::platform;
use crate::stream_lifecycle::{
    split_ipc_chunk, TokenBucket, COALESCE_FLUSH_BYTES, COALESCE_FLUSH_INTERVAL,
    TAURI_CHANNEL_IPC_JSON_MAX_BYTES,
};
use crate::stream_utf8::Utf8Stream;

const PTY_IPC_JSON_MAX_BYTES: usize = TAURI_CHANNEL_IPC_JSON_MAX_BYTES;

pub(crate) type PtyWriter = Arc<Mutex<Box<dyn Write + Send>>>;
pub(crate) type PtyMaster = Arc<Mutex<Box<dyn MasterPty + Send>>>;

#[derive(Clone, Copy)]
struct StopTimeouts {
    grace: Duration,
    force: Duration,
}

const DEFAULT_STOP_TIMEOUTS: StopTimeouts = StopTimeouts {
    grace: Duration::from_millis(250),
    force: Duration::from_secs(2),
};

enum SupervisorEvent {
    ChildExited(
        std::io::Result<portable_pty::ExitStatus>,
        Option<crate::update_safety::Operation<'static>>,
    ),
    StopRequested,
}

#[cfg_attr(all(unix, not(test)), allow(dead_code))]
type BlockingWaker = Arc<dyn Fn() + Send + Sync>;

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
    #[cfg_attr(all(unix, not(test)), allow(dead_code))]
    blocking_waker: Mutex<Option<BlockingWaker>>,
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
                blocking_waker: Mutex::new(None),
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
            blocking_waker: Mutex::new(None),
        })
    }

    #[cfg_attr(all(unix, not(test)), allow(dead_code))]
    fn set_blocking_waker(&self, waker: Option<BlockingWaker>) {
        let mut slot = self
            .blocking_waker
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *slot = waker.clone();
        drop(slot);
        if self.is_triggered() {
            if let Some(wake) = waker {
                wake();
            }
        }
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
        drop(_guard);
        let waker = self
            .blocking_waker
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(wake) = waker {
            wake();
        }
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
            let (next_guard, _) = self
                .wait_cv
                .wait_timeout(guard, remaining)
                .unwrap_or_else(|e| e.into_inner());
            guard = next_guard;
            if self.is_triggered() {
                return false;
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
        let timeout_ms =
            i32::try_from(remaining.as_nanos().div_ceil(1_000_000)).unwrap_or(i32::MAX);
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
        } else if rc == 0 {
            continue;
        } else if std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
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
    master: PtyMaster,
    writer: PtyWriter,
    cancel: Arc<CancelSignal>,
    supervisor_tx: mpsc::Sender<SupervisorEvent>,
}

enum SessionEntry {
    Starting {
        cancel: Arc<CancelSignal>,
        supervisor_tx: mpsc::Sender<SupervisorEvent>,
    },
    Active(PtySession),
}

impl SessionEntry {
    fn cancel(&self) -> &Arc<CancelSignal> {
        match self {
            Self::Starting { cancel, .. } => cancel,
            Self::Active(session) => &session.cancel,
        }
    }

    fn supervisor_tx(&self) -> &mpsc::Sender<SupervisorEvent> {
        match self {
            Self::Starting { supervisor_tx, .. } => supervisor_tx,
            Self::Active(session) => &session.supervisor_tx,
        }
    }
}

struct PtyRegistry {
    generation: u64,
    sessions: HashMap<String, SessionEntry>,
}

/// Removes a reserved `Starting` slot if PTY setup returns an error before the
/// supervisor takes ownership.
struct StartingGuard {
    registry: Arc<Mutex<PtyRegistry>>,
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
        if let Ok(mut registry) = self.registry.lock() {
            if registry
                .sessions
                .get(&session_id)
                .is_some_and(|entry| Arc::ptr_eq(entry.cancel(), &self.cancel))
            {
                registry.sessions.remove(&session_id);
                self.sessions_changed.notify_all();
            }
        }
    }
}

pub struct PtyManager {
    registry: Arc<Mutex<PtyRegistry>>,
    generation: AtomicU64,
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
            registry: Arc::new(Mutex::new(PtyRegistry {
                generation: 0,
                sessions: HashMap::new(),
            })),
            generation: AtomicU64::new(0),
            sessions_changed: Arc::new(Condvar::new()),
        }
    }

    /// Current page generation for PTY admission. Lock-free so IPC dispatch
    /// can snapshot it before awaiting authorization or queuing blocking spawns.
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    fn check_launch_still_admitted(
        &self,
        expected_generation: Option<u64>,
        cancel: &CancelSignal,
    ) -> Result<(), String> {
        let registry = self
            .registry
            .lock()
            .map_err(|e| format!("Lock poisoned: {}", e))?;
        if expected_generation.is_some_and(|expected| expected != registry.generation) {
            return Err(crate::stream_lifecycle::PAGE_REPLACED.to_string());
        }
        if cancel.is_triggered() {
            return Err("PTY session canceled before launch".to_string());
        }
        Ok(())
    }

    #[cfg(test)]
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
        self.create_in_generation(None, session_id, command, cols, rows, cwd, env, on_data)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_in_generation(
        &self,
        expected_generation: Option<u64>,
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
        // Create the supervisor channel before reserving `Starting` so a stop
        // arriving during spawn or promotion always reaches the supervisor.
        let (supervisor_tx, supervisor_rx) = mpsc::channel();

        {
            let mut registry = self
                .registry
                .lock()
                .map_err(|e| format!("Lock poisoned: {}", e))?;
            if expected_generation.is_some_and(|expected| expected != registry.generation) {
                return Err(crate::stream_lifecycle::PAGE_REPLACED.to_string());
            }
            if registry.sessions.contains_key(&session_id) {
                return Err(format!("Session '{}' already exists", session_id));
            }
            registry.sessions.insert(
                session_id.clone(),
                SessionEntry::Starting {
                    cancel: cancel.clone(),
                    supervisor_tx: supervisor_tx.clone(),
                },
            );
        }

        let mut guard = StartingGuard {
            registry: self.registry.clone(),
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

        // Recheck generation and cancellation right before spawning so a page
        // reload or kill racing between slot reservation and spawn never starts
        // the old page's shell.
        self.check_launch_still_admitted(expected_generation, &cancel)?;

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("Failed to spawn command: {}", e))?;
        let pid = child.process_id();
        drop(pair.slave);

        let session = PtySession {
            master: Arc::new(Mutex::new(pair.master)),
            writer: Arc::new(Mutex::new(writer)),
            cancel: cancel.clone(),
            supervisor_tx: supervisor_tx.clone(),
        };
        let result = PtyCreateResult {
            pid,
            session_id: session_id.clone(),
        };

        let (was_replaced, was_canceled) = {
            let mut registry = self
                .registry
                .lock()
                .map_err(|e| format!("Lock poisoned: {}", e))?;
            let replaced =
                expected_generation.is_some_and(|expected| expected != registry.generation);
            let canceled = cancel.is_triggered();
            registry
                .sessions
                .insert(session_id.clone(), SessionEntry::Active(session));
            guard.disarm();
            (replaced, canceled)
        };

        // If `kill()` or `request_stop_all()` raced while spawning, retain
        // cleanup ownership via the supervisor so it kills/reaps the child and
        // releases `UPDATE_GATE`, but do not report a successful create.
        if was_replaced || was_canceled {
            cancel.trigger();
            let _ = supervisor_tx.send(SupervisorEvent::StopRequested);
        }

        let registry = self.registry.clone();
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
                registry,
                sessions_changed,
                Some(operation),
            );
        });

        if was_replaced {
            return Err(crate::stream_lifecycle::PAGE_REPLACED.to_string());
        }
        if was_canceled {
            return Err("PTY session canceled before launch".to_string());
        }

        Ok(result)
    }

    pub(crate) fn input_writer(&self, session_id: &str) -> Result<PtyWriter, String> {
        let registry = self
            .registry
            .lock()
            .map_err(|e| format!("Lock poisoned: {}", e))?;
        let Some(SessionEntry::Active(session)) = registry.sessions.get(session_id) else {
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

    pub(crate) fn master(&self, session_id: &str) -> Result<PtyMaster, String> {
        let registry = self
            .registry
            .lock()
            .map_err(|e| format!("Lock poisoned: {}", e))?;
        let Some(SessionEntry::Active(session)) = registry.sessions.get(session_id) else {
            return Err(session_not_found_err(session_id));
        };
        Ok(session.master.clone())
    }

    /// Resize one terminal without holding manager locks.
    pub(crate) fn resize_master(master: PtyMaster, cols: u16, rows: u16) -> Result<(), String> {
        let master = master.lock().map_err(|e| format!("Lock poisoned: {}", e))?;
        master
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
            let registry = self
                .registry
                .lock()
                .map_err(|e| format!("Lock poisoned: {}", e))?;
            // Natural completion may already have removed the session.
            registry
                .sessions
                .get(session_id)
                .map(|entry| (entry.cancel().clone(), entry.supervisor_tx().clone()))
        };
        if let Some((cancel, supervisor_tx)) = target {
            cancel.trigger();
            let _ = supervisor_tx.send(SupervisorEvent::StopRequested);
        }
        // The supervisor owns the child, including kill escalation and reaping.
        Ok(())
    }

    /// Non-blocking stop request for every active or starting PTY session,
    /// advancing the PTY admission generation under the same lock so queued
    /// creates from a replaced page are rejected before reserving a slot.
    pub fn request_stop_all(&self) -> usize {
        let targets: Vec<(Arc<CancelSignal>, mpsc::Sender<SupervisorEvent>)> =
            match self.registry.lock() {
                Ok(mut registry) => {
                    registry.generation = registry.generation.wrapping_add(1);
                    self.generation.store(registry.generation, Ordering::Release);
                    registry
                        .sessions
                        .values()
                        .map(|entry| (entry.cancel().clone(), entry.supervisor_tx().clone()))
                        .collect()
                }
                Err(_) => return 0,
            };
        let count = targets.len();
        for (cancel, supervisor_tx) in targets {
            cancel.trigger();
            let _ = supervisor_tx.send(SupervisorEvent::StopRequested);
        }
        count
    }

    pub fn stop_all(&self) {
        self.request_stop_all();
        // App exit must give supervisors time to deliver cancellation before
        // the runtime terminates. Never wait indefinitely on inherited PTY handles.
        let deadline = Instant::now() + Duration::from_secs(2);
        let Ok(mut registry) = self.registry.lock() else {
            return;
        };
        while !registry.sessions.is_empty() {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            let Ok((next, timeout)) = self.sessions_changed.wait_timeout(registry, remaining) else {
                break;
            };
            registry = next;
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
    supervisor_tx: &mpsc::Sender<SupervisorEvent>,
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
            let chunk = split_ipc_chunk(pending, COALESCE_FLUSH_BYTES, PTY_IPC_JSON_MAX_BYTES);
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
                if remaining.is_zero() {
                    0
                } else {
                    i32::try_from(remaining.as_nanos().div_ceil(1_000_000)).unwrap_or(i32::MAX)
                }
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
            let _ = supervisor_tx.send(SupervisorEvent::StopRequested);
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
                    let _ = supervisor_tx.send(SupervisorEvent::StopRequested);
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
            let chunk = split_ipc_chunk(&mut pending, COALESCE_FLUSH_BYTES, PTY_IPC_JSON_MAX_BYTES);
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
    supervisor_tx: &mpsc::Sender<SupervisorEvent>,
    deliver: &impl Fn(String) -> bool,
) {
    const QUEUE_CAPACITY: usize = 8;

    enum ReadChunk {
        Data(Vec<u8>),
        Eof,
        Error(std::io::ErrorKind),
    }

    struct QueueState {
        chunks: std::collections::VecDeque<ReadChunk>,
        producer_closed: bool,
        consumer_closed: bool,
    }

    struct BlockingQueue {
        state: Mutex<QueueState>,
        cv: Condvar,
    }

    impl BlockingQueue {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                state: Mutex::new(QueueState {
                    chunks: std::collections::VecDeque::with_capacity(QUEUE_CAPACITY),
                    producer_closed: false,
                    consumer_closed: false,
                }),
                cv: Condvar::new(),
            })
        }

        fn push(&self, chunk: ReadChunk, cancel: &CancelSignal) -> bool {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            while state.chunks.len() >= QUEUE_CAPACITY
                && !state.consumer_closed
                && !cancel.is_triggered()
            {
                state = self.cv.wait(state).unwrap_or_else(|e| e.into_inner());
            }
            if state.consumer_closed || cancel.is_triggered() {
                state.chunks.clear();
                return false;
            }
            state.chunks.push_back(chunk);
            self.cv.notify_all();
            true
        }

        fn close_producer(&self) {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.producer_closed = true;
            self.cv.notify_all();
        }

        fn close_consumer(&self) {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.consumer_closed = true;
            state.chunks.clear();
            self.cv.notify_all();
        }

        fn wake(&self) {
            let _state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            self.cv.notify_all();
        }

        fn pop(&self, cancel: &CancelSignal, deadline: Option<Instant>) -> PopResult {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                if cancel.is_triggered() {
                    return PopResult::Canceled;
                }
                if let Some(chunk) = state.chunks.pop_front() {
                    self.cv.notify_all();
                    return PopResult::Chunk(chunk);
                }
                if state.producer_closed {
                    return PopResult::Closed;
                }
                match deadline {
                    Some(until) => {
                        let remaining = until.saturating_duration_since(Instant::now());
                        if remaining.is_zero() {
                            return PopResult::Timeout;
                        }
                        let (next_state, _) = self
                            .cv
                            .wait_timeout(state, remaining)
                            .unwrap_or_else(|e| e.into_inner());
                        state = next_state;
                    }
                    None => {
                        state = self.cv.wait(state).unwrap_or_else(|e| e.into_inner());
                    }
                }
            }
        }
    }

    enum PopResult {
        Chunk(ReadChunk),
        Timeout,
        Closed,
        Canceled,
    }

    struct QueueCleanupGuard<'a> {
        queue: Arc<BlockingQueue>,
        cancel: &'a CancelSignal,
    }

    impl Drop for QueueCleanupGuard<'_> {
        fn drop(&mut self) {
            self.cancel.set_blocking_waker(None);
            self.queue.close_consumer();
        }
    }

    // Bounded queue preserves OS pipe backpressure under token-bucket pacing,
    // wakes the consumer immediately on cancel at 0 Hz idle, and lets the feeder
    // switch into a zero-alloc discard drain on cancel so Windows ConPTY
    // `ClosePseudoConsole` never deadlocks against a full output pipe.
    let queue = BlockingQueue::new();
    let wake_queue = queue.clone();
    cancel.set_blocking_waker(Some(Arc::new(move || wake_queue.wake())));
    let _cleanup_guard = QueueCleanupGuard {
        queue: queue.clone(),
        cancel,
    };

    let feeder_queue = queue.clone();
    let feeder_cancel = cancel.clone();
    thread::spawn(move || {
        let mut buf = [0u8; 4096];
        let mut discarding = false;
        loop {
            if !discarding && feeder_cancel.is_triggered() {
                discarding = true;
            }
            match reader.read(&mut buf) {
                Ok(0) => {
                    if !discarding {
                        let _ = feeder_queue.push(ReadChunk::Eof, &feeder_cancel);
                    }
                    break;
                }
                Ok(n) => {
                    if discarding {
                        continue;
                    }
                    if !feeder_queue.push(ReadChunk::Data(buf[..n].to_vec()), &feeder_cancel) {
                        // Consumer exited or canceled: keep draining to EOF so
                        // Windows ConPTY can close its pseudoconsole without
                        // deadlocking on a full output pipe.
                        discarding = true;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                #[cfg(unix)]
                Err(e) if e.raw_os_error() == Some(libc::EIO) => {
                    if !discarding {
                        let _ = feeder_queue.push(ReadChunk::Eof, &feeder_cancel);
                    }
                    break;
                }
                Err(e) => {
                    if !discarding {
                        let _ = feeder_queue.push(ReadChunk::Error(e.kind()), &feeder_cancel);
                    }
                    break;
                }
            }
        }
        feeder_queue.close_producer();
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
            let chunk = split_ipc_chunk(pending, COALESCE_FLUSH_BYTES, PTY_IPC_JSON_MAX_BYTES);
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
        match queue.pop(cancel, flush_deadline) {
            PopResult::Canceled | PopResult::Closed => break false,
            PopResult::Timeout => {
                if !flush_pending(&mut pending, &mut flush_deadline, &mut limiter) {
                    break false;
                }
                continue;
            }
            PopResult::Chunk(ReadChunk::Eof) => break true,
            PopResult::Chunk(ReadChunk::Error(kind)) => {
                log::warn!("PTY reader failed: {}", kind);
                cancel.trigger();
                let _ = supervisor_tx.send(SupervisorEvent::StopRequested);
                break false;
            }
            PopResult::Chunk(ReadChunk::Data(bytes)) => {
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
        }
    };

    if reached_eof {
        if let Some(tail) = text.finish() {
            pending.push_str(&tail);
        }
        while !pending.is_empty() {
            let chunk = split_ipc_chunk(&mut pending, COALESCE_FLUSH_BYTES, PTY_IPC_JSON_MAX_BYTES);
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

type ChildExitPayload = (
    std::io::Result<portable_pty::ExitStatus>,
    Option<crate::update_safety::Operation<'static>>,
);

fn recv_child_exit_until(
    rx: &mpsc::Receiver<SupervisorEvent>,
    deadline: Instant,
) -> Option<ChildExitPayload> {
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return None;
        }
        match rx.recv_timeout(remaining) {
            Ok(SupervisorEvent::ChildExited(res, op)) => return Some((res, op)),
            Ok(SupervisorEvent::StopRequested) => continue,
            Err(_) => return None,
        }
    }
}

#[cfg(unix)]
fn stop_surviving_process_group(pid: Option<u32>, grace: Duration) {
    let Some(pgid) = pid
        .and_then(|p| libc::pid_t::try_from(p).ok())
        .filter(|&p| p > 0)
    else {
        return;
    };
    if unsafe { libc::kill(-pgid, 0) } != 0 {
        return;
    }
    // Leader exited while a stop was pending: stop any same-group descendants
    // (including SIGHUP-ignoring ones) before removing the session.
    unsafe {
        libc::kill(-pgid, libc::SIGHUP);
    }
    let deadline = Instant::now() + grace;
    while unsafe { libc::kill(-pgid, 0) } == 0 {
        if Instant::now() >= deadline {
            unsafe {
                libc::kill(-pgid, libc::SIGKILL);
            }
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
}

fn wait_for_exit_or_stop(
    rx: &mpsc::Receiver<SupervisorEvent>,
    pid: Option<u32>,
    killer: &mut Box<dyn portable_pty::ChildKiller + Send + Sync>,
    cancel: &CancelSignal,
    timeouts: StopTimeouts,
) -> (Option<ChildExitPayload>, bool) {
    let stop_requested = if cancel.is_triggered() {
        true
    } else {
        match rx.recv() {
            Ok(SupervisorEvent::ChildExited(res, op)) => {
                if !cancel.is_triggered() {
                    return (Some((res, op)), false);
                }
                #[cfg(unix)]
                stop_surviving_process_group(pid, timeouts.grace);
                return (Some((res, op)), true);
            }
            Ok(SupervisorEvent::StopRequested) | Err(_) => true,
        }
    };
    if !stop_requested {
        return (None, false);
    }
    while let Ok(ev) = rx.try_recv() {
        if let SupervisorEvent::ChildExited(res, op) = ev {
            #[cfg(unix)]
            stop_surviving_process_group(pid, timeouts.grace);
            return (Some((res, op)), true);
        }
    }
    terminate_pty_tree(pid, killer, false);
    if let Some(payload) = recv_child_exit_until(rx, Instant::now() + timeouts.grace) {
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
        return (Some(payload), true);
    }
    terminate_pty_tree(pid, killer, true);
    (
        recv_child_exit_until(rx, Instant::now() + timeouts.force),
        true,
    )
}

#[allow(clippy::too_many_arguments)]
fn supervise_pty(
    reader: PtyReader,
    child: Box<dyn portable_pty::Child + Send + Sync>,
    on_data: Channel<String>,
    cancel: Arc<CancelSignal>,
    supervisor_tx: mpsc::Sender<SupervisorEvent>,
    supervisor_rx: mpsc::Receiver<SupervisorEvent>,
    session_id: String,
    registry: Arc<Mutex<PtyRegistry>>,
    sessions_changed: Arc<Condvar>,
    operation: Option<crate::update_safety::Operation<'static>>,
) {
    supervise_pty_with_timeouts(
        reader,
        child,
        on_data,
        cancel,
        supervisor_tx,
        supervisor_rx,
        session_id,
        registry,
        sessions_changed,
        operation,
        DEFAULT_STOP_TIMEOUTS,
    );
}

#[allow(clippy::too_many_arguments)]
fn supervise_pty_with_timeouts(
    reader: PtyReader,
    mut child: Box<dyn portable_pty::Child + Send + Sync>,
    on_data: Channel<String>,
    cancel: Arc<CancelSignal>,
    supervisor_tx: mpsc::Sender<SupervisorEvent>,
    supervisor_rx: mpsc::Receiver<SupervisorEvent>,
    session_id: String,
    registry: Arc<Mutex<PtyRegistry>>,
    sessions_changed: Arc<Condvar>,
    operation: Option<crate::update_safety::Operation<'static>>,
    stop_timeouts: StopTimeouts,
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
                run_pty_reader_unix(
                    file,
                    cancel_rd,
                    &reader_cancel,
                    &reader_supervisor_tx,
                    &deliver,
                );
            }
            PtyReader::Blocking(boxed) => {
                run_pty_reader_blocking(boxed, &reader_cancel, &reader_supervisor_tx, &deliver);
            }
        }
        let _ = reader_done_tx.send(());
    });

    // Dedicated blocking waiter: 0 Hz wakeups while the PTY shell is idle.
    // Retains `operation` until `child.wait()` confirms exit so updates stay
    // blocked whenever forced termination times out on a stuck child.
    let waiter_tx = supervisor_tx;
    let waiter_thread = thread::spawn(move || {
        let result = child.wait();
        if result.is_err() {
            if let Some(op) = operation.as_ref() {
                op.block_for_unconfirmed_command();
            }
        }
        let _ = waiter_tx.send(SupervisorEvent::ChildExited(result, operation));
    });

    let (exit_code, confirmed_operation) = match wait_for_exit_or_stop(
        &supervisor_rx,
        pid,
        &mut killer,
        &cancel,
        stop_timeouts,
    ) {
        (Some((Ok(status), operation)), was_killed) => {
            let code = status.exit_code() as i32;
            // Never report exit code 0 when explicit cancellation actively
            // signaled a running process tree (e.g. a trapping shell's `wait`
            // returning 0 after `-pgid` killed its background child).
            let exit_code = if was_killed && code == 0 { -1 } else { code };
            (exit_code, operation)
        }
        (Some((Err(_), operation)), _) => (-1, operation),
        (None, _) => (-1, None),
    };

    // Release the master/writer before draining: ConPTY keeps its output
    // pipe open until the pseudoconsole closes. Drop outside the map lock.
    let completed = if let Ok(mut reg) = registry.lock() {
        let matches_current = reg
            .sessions
            .get(&session_id)
            .is_some_and(|entry| Arc::ptr_eq(entry.cancel(), &cancel));
        let removed = if matches_current {
            reg.sessions.remove(&session_id)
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
    drop(confirmed_operation);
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

#[cfg(test)]
mod lifecycle_tests {
    use super::*;
    use std::sync::mpsc::Receiver;

    pub(super) fn channel() -> (Channel<String>, Receiver<String>) {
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

    pub(super) fn wait_for_exit(rx: &Receiver<String>) -> (String, i64) {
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
    fn unconfirmed_termination_keeps_update_guard_until_child_exits() {
        static TEST_GATE: std::sync::OnceLock<crate::update_safety::UpdateGate> =
            std::sync::OnceLock::new();
        let gate = TEST_GATE.get_or_init(crate::update_safety::UpdateGate::default);

        #[derive(Debug)]
        struct NoopKiller;
        impl portable_pty::ChildKiller for NoopKiller {
            fn kill(&mut self) -> std::io::Result<()> {
                Ok(())
            }
            fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
                Box::new(Self)
            }
        }
        #[derive(Debug)]
        struct StuckChild {
            release: Mutex<Option<Receiver<()>>>,
        }
        impl portable_pty::ChildKiller for StuckChild {
            fn kill(&mut self) -> std::io::Result<()> {
                Ok(())
            }
            fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
                Box::new(NoopKiller)
            }
        }
        impl portable_pty::Child for StuckChild {
            fn try_wait(&mut self) -> std::io::Result<Option<portable_pty::ExitStatus>> {
                Ok(None)
            }
            fn wait(&mut self) -> std::io::Result<portable_pty::ExitStatus> {
                if let Some(rx) = self.release.lock().unwrap().take() {
                    let _ = rx.recv();
                }
                Ok(portable_pty::ExitStatus::with_exit_code(137))
            }
            fn process_id(&self) -> Option<u32> {
                None
            }
            #[cfg(windows)]
            fn as_raw_handle(&self) -> Option<std::os::windows::io::RawHandle> {
                None
            }
        }

        let (release_tx, release_rx) = mpsc::channel();
        let (channel, rx) = channel();
        let cancel = CancelSignal::new_blocking();
        let (supervisor_tx, supervisor_rx) = mpsc::channel();
        let stop_tx = supervisor_tx.clone();
        let stop_cancel = cancel.clone();
        let operation = gate.operation().unwrap();
        assert!(gate.install().is_err());

        let supervisor = thread::spawn(move || {
            supervise_pty_with_timeouts(
                PtyReader::Blocking(Box::new(std::io::Cursor::new(Vec::<u8>::new()))),
                Box::new(StuckChild {
                    release: Mutex::new(Some(release_rx)),
                }),
                channel,
                cancel,
                supervisor_tx,
                supervisor_rx,
                "stuck".into(),
                Arc::new(Mutex::new(PtyRegistry {
                    generation: 0,
                    sessions: HashMap::new(),
                })),
                Arc::new(Condvar::new()),
                Some(operation),
                StopTimeouts {
                    grace: Duration::from_millis(20),
                    force: Duration::from_millis(40),
                },
            );
        });

        stop_cancel.trigger();
        let _ = stop_tx.send(SupervisorEvent::StopRequested);

        let (_, exit_code) = wait_for_exit(&rx);
        assert_eq!(exit_code, -1);
        supervisor.join().unwrap();
        // Forced-stop deadline expired without confirmed exit: updates stay blocked.
        assert!(
            gate.install().is_err(),
            "unconfirmed PTY termination must keep the update guard held"
        );

        // Once the child eventually exits, the waiter releases the update guard.
        release_tx.send(()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            if let Ok(install_guard) = gate.install() {
                drop(install_guard);
                break;
            }
            assert!(
                Instant::now() < deadline,
                "confirmed child exit must release the update guard"
            );
            thread::sleep(Duration::from_millis(10));
        }

        // Confirmed normal exit releases the update guard immediately before exit event.
        #[derive(Debug)]
        struct FastChild;
        impl portable_pty::ChildKiller for FastChild {
            fn kill(&mut self) -> std::io::Result<()> {
                Ok(())
            }
            fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
                Box::new(NoopKiller)
            }
        }
        impl portable_pty::Child for FastChild {
            fn try_wait(&mut self) -> std::io::Result<Option<portable_pty::ExitStatus>> {
                Ok(Some(portable_pty::ExitStatus::with_exit_code(0)))
            }
            fn wait(&mut self) -> std::io::Result<portable_pty::ExitStatus> {
                Ok(portable_pty::ExitStatus::with_exit_code(0))
            }
            fn process_id(&self) -> Option<u32> {
                None
            }
            #[cfg(windows)]
            fn as_raw_handle(&self) -> Option<std::os::windows::io::RawHandle> {
                None
            }
        }
        let (channel2, rx2) = self::channel();
        let (tx2, rx_sup2) = mpsc::channel();
        let op2 = gate.operation().unwrap();
        assert!(gate.install().is_err());
        let sup2 = thread::spawn(move || {
            supervise_pty(
                PtyReader::Blocking(Box::new(std::io::Cursor::new(Vec::<u8>::new()))),
                Box::new(FastChild),
                channel2,
                CancelSignal::new_blocking(),
                tx2,
                rx_sup2,
                "fast".into(),
                Arc::new(Mutex::new(PtyRegistry {
                    generation: 0,
                    sessions: HashMap::new(),
                })),
                Arc::new(Condvar::new()),
                Some(op2),
            );
        });
        let (_, code2) = wait_for_exit(&rx2);
        assert_eq!(code2, 0);
        assert!(
            gate.install().is_ok(),
            "confirmed exit must release the update guard before exit notification"
        );
        sup2.join().unwrap();
    }

    #[test]
    fn stop_on_starting_session_queues_supervisor_event_before_promotion() {
        let manager = PtyManager::new();
        let cancel_kill = CancelSignal::new_blocking();
        let (tx_kill, rx_kill) = mpsc::channel();
        let cancel_all = CancelSignal::new_blocking();
        let (tx_all, rx_all) = mpsc::channel();
        {
            let mut registry = manager.registry.lock().unwrap();
            registry.sessions.insert(
                "starting-kill".into(),
                SessionEntry::Starting {
                    cancel: cancel_kill.clone(),
                    supervisor_tx: tx_kill,
                },
            );
            registry.sessions.insert(
                "starting-all".into(),
                SessionEntry::Starting {
                    cancel: cancel_all.clone(),
                    supervisor_tx: tx_all,
                },
            );
        }

        manager.kill("starting-kill").unwrap();
        assert!(cancel_kill.is_triggered());
        assert!(matches!(
            rx_kill.try_recv(),
            Ok(SupervisorEvent::StopRequested)
        ));

        let stopped = manager.request_stop_all();
        assert_eq!(stopped, 2);
        assert!(cancel_all.is_triggered());
        assert!(matches!(
            rx_all.try_recv(),
            Ok(SupervisorEvent::StopRequested)
        ));
    }

    #[test]
    fn fatal_reader_error_notifies_supervisor_and_terminates_child() {
        struct TriggeredFailingReader(Receiver<()>);
        impl Read for TriggeredFailingReader {
            fn read(&mut self, _buf: &mut [u8]) -> std::io::Result<usize> {
                let _ = self.0.recv();
                Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "simulated fatal PTY read error",
                ))
            }
        }
        #[derive(Debug, Clone)]
        struct SignalingKiller(mpsc::Sender<()>);
        impl portable_pty::ChildKiller for SignalingKiller {
            fn kill(&mut self) -> std::io::Result<()> {
                let _ = self.0.send(());
                Ok(())
            }
            fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
                Box::new(self.clone())
            }
        }
        #[derive(Debug)]
        struct KillableIdleChild {
            killer: SignalingKiller,
            killed_rx: Mutex<Option<Receiver<()>>>,
        }
        impl portable_pty::ChildKiller for KillableIdleChild {
            fn kill(&mut self) -> std::io::Result<()> {
                self.killer.kill()
            }
            fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
                self.killer.clone_killer()
            }
        }
        impl portable_pty::Child for KillableIdleChild {
            fn try_wait(&mut self) -> std::io::Result<Option<portable_pty::ExitStatus>> {
                Ok(None)
            }
            fn wait(&mut self) -> std::io::Result<portable_pty::ExitStatus> {
                if let Some(rx) = self.killed_rx.lock().unwrap().take() {
                    let _ = rx.recv();
                }
                Ok(portable_pty::ExitStatus::with_exit_code(137))
            }
            fn process_id(&self) -> Option<u32> {
                None
            }
            #[cfg(windows)]
            fn as_raw_handle(&self) -> Option<std::os::windows::io::RawHandle> {
                None
            }
        }

        let (fail_tx, fail_rx) = mpsc::channel();
        let (killed_tx, killed_rx) = mpsc::channel();
        let (channel, rx) = channel();
        let (supervisor_tx, supervisor_rx) = mpsc::channel();
        let supervisor = thread::spawn(move || {
            supervise_pty(
                PtyReader::Blocking(Box::new(TriggeredFailingReader(fail_rx))),
                Box::new(KillableIdleChild {
                    killer: SignalingKiller(killed_tx),
                    killed_rx: Mutex::new(Some(killed_rx)),
                }),
                channel,
                CancelSignal::new_blocking(),
                supervisor_tx,
                supervisor_rx,
                "fatal-reader".into(),
                Arc::new(Mutex::new(PtyRegistry {
                    generation: 0,
                    sessions: HashMap::new(),
                })),
                Arc::new(Condvar::new()),
                None,
            );
        });

        // Allow supervisor to block inside `supervisor_rx.recv()` before failing.
        thread::sleep(Duration::from_millis(20));
        fail_tx.send(()).unwrap();

        let (_, exit_code) = wait_for_exit(&rx);
        assert_eq!(exit_code, 137);
        supervisor.join().unwrap();
    }

    #[test]
    fn split_ipc_chunk_bounds_both_raw_and_serialized_json_size() {
        let cases = [
            // Plain-text control: stays at the full 6 KiB raw cap.
            "A".repeat(COALESCE_FLUSH_BYTES * 2),
            // Backslash-heavy 6 KiB payload (serialized would be 8346 >= 8192 without JSON cap).
            format!(
                "{}{}",
                "\\".repeat(2200),
                "x".repeat(COALESCE_FLUSH_BYTES - 2200)
            ),
            // ANSI ESC (\x1b -> \u001b, 6x expansion) mixed with multi-byte UTF-8 scalars.
            "\x1b[38;5;196m€\"\\\n\t".repeat(400),
        ];

        for (case_idx, original) in cases.iter().enumerate() {
            let mut remaining = original.clone();
            let mut reassembled = String::new();
            let mut chunks = Vec::new();
            while !remaining.is_empty() {
                let chunk =
                    split_ipc_chunk(&mut remaining, COALESCE_FLUSH_BYTES, PTY_IPC_JSON_MAX_BYTES);
                assert!(!chunk.is_empty(), "case {case_idx} produced empty chunk");
                assert!(
                    chunk.len() <= COALESCE_FLUSH_BYTES,
                    "case {case_idx} exceeded raw cap: {}",
                    chunk.len()
                );
                let json_len = serde_json::to_string(&chunk).unwrap().len();
                assert!(
                    json_len <= PTY_IPC_JSON_MAX_BYTES,
                    "case {case_idx} serialized JSON {json_len} reached 8192 IPC queue cutoff"
                );
                reassembled.push_str(&chunk);
                chunks.push(chunk);
            }
            assert_eq!(reassembled, *original, "case {case_idx} corrupted data");
            if case_idx == 0 {
                // Plain ASCII control still coalesces to full 6 KiB chunks.
                assert_eq!(chunks.len(), 2);
                assert_eq!(chunks[0].len(), COALESCE_FLUSH_BYTES);
            } else {
                // Escaped payloads must split below the 8192-byte serialized cutoff.
                assert!(chunks.len() >= 2);
            }
        }
    }

    #[test]
    fn pre_spawn_check_rejects_canceled_or_replaced_reservation() {
        let manager = PtyManager::new();
        let gen0 = manager.generation();
        let cancel = CancelSignal::new_blocking();

        assert!(manager
            .check_launch_still_admitted(Some(gen0), &cancel)
            .is_ok());

        cancel.trigger();
        let canceled_err = manager
            .check_launch_still_admitted(Some(gen0), &cancel)
            .unwrap_err();
        assert!(canceled_err.contains("canceled"));

        let fresh_cancel = CancelSignal::new_blocking();
        manager.request_stop_all();
        assert_eq!(
            manager
                .check_launch_still_admitted(Some(gen0), &fresh_cancel)
                .unwrap_err(),
            crate::stream_lifecycle::PAGE_REPLACED
        );
        assert!(manager
            .check_launch_still_admitted(Some(manager.generation()), &fresh_cancel)
            .is_ok());
    }

    #[test]
    fn stale_generation_create_is_rejected_before_reserving_session() {
        let manager = PtyManager::new();
        let stale_generation = manager.generation();
        assert_eq!(manager.request_stop_all(), 0);
        assert_ne!(manager.generation(), stale_generation);

        let (channel, _rx) = channel();
        let err = manager
            .create_in_generation(
                Some(stale_generation),
                "stale-session".into(),
                String::new(),
                80,
                24,
                None,
                None,
                channel,
            )
            .err()
            .expect("stale generation must be rejected");
        assert_eq!(err, crate::stream_lifecycle::PAGE_REPLACED);
        assert!(manager.registry.lock().unwrap().sessions.is_empty());
    }

    #[test]
    fn blocking_reader_wakes_immediately_on_cancel_when_reader_stays_blocked() {
        let release = Arc::new((Mutex::new(false), Condvar::new()));
        let release_reader = release.clone();

        struct BlockedReader(Arc<(Mutex<bool>, Condvar)>);
        impl Read for BlockedReader {
            fn read(&mut self, _buf: &mut [u8]) -> std::io::Result<usize> {
                let (lock, cv) = &*self.0;
                let mut done = lock.lock().unwrap();
                while !*done {
                    done = cv.wait(done).unwrap();
                }
                Ok(0)
            }
        }

        let cancel = CancelSignal::new_blocking();
        let (supervisor_tx, _supervisor_rx) = mpsc::channel();
        let delivered = Arc::new(AtomicU64::new(0));
        let delivered_clone = delivered.clone();
        let cancel_trigger = cancel.clone();

        let reader_thread = thread::spawn(move || {
            run_pty_reader_blocking(
                Box::new(BlockedReader(release_reader)),
                &cancel,
                &supervisor_tx,
                &move |chunk| {
                    delivered_clone.fetch_add(chunk.len() as u64, Ordering::Relaxed);
                    true
                },
            );
        });

        thread::sleep(Duration::from_millis(20));
        let start = Instant::now();
        cancel_trigger.trigger();
        reader_thread.join().unwrap();
        let elapsed = start.elapsed();

        // Release the blocked mock feeder thread cleanly after reader_thread exited.
        {
            let (lock, cv) = &*release;
            *lock.lock().unwrap() = true;
            cv.notify_all();
        }

        assert!(
            elapsed < Duration::from_millis(200),
            "blocking PTY reader took {:?} to wake after cancel",
            elapsed
        );
        assert_eq!(delivered.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn blocking_reader_drains_backpressured_pipe_to_eof_after_cancel_without_delivering() {
        const TOTAL_CHUNKS: usize = 40;
        const CHUNK_SIZE: usize = 4096;

        struct FloodReader {
            remaining: usize,
            eof_reached: Arc<(Mutex<bool>, Condvar)>,
        }
        impl Read for FloodReader {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if self.remaining == 0 {
                    let (lock, cv) = &*self.eof_reached;
                    *lock.lock().unwrap() = true;
                    cv.notify_all();
                    return Ok(0);
                }
                self.remaining -= 1;
                let n = buf.len().min(CHUNK_SIZE);
                buf[..n].fill(b'a');
                Ok(n)
            }
        }

        let eof_reached = Arc::new((Mutex::new(false), Condvar::new()));
        let cancel = CancelSignal::new_blocking();
        let (supervisor_tx, _supervisor_rx) = mpsc::channel();
        let delivered_after_cancel = Arc::new(AtomicU64::new(0));
        let delivered_after_clone = delivered_after_cancel.clone();
        let cancel_in_deliver = cancel.clone();
        let eof_for_reader = eof_reached.clone();

        run_pty_reader_blocking(
            Box::new(FloodReader {
                remaining: TOTAL_CHUNKS,
                eof_reached: eof_for_reader,
            }),
            &cancel,
            &supervisor_tx,
            &move |chunk| {
                // Cancel immediately on first delivered chunk while the feeder
                // still has ~30+ backpressured chunks queued in the pipe.
                if cancel_in_deliver.is_triggered() {
                    delivered_after_clone.fetch_add(chunk.len() as u64, Ordering::Relaxed);
                } else {
                    cancel_in_deliver.trigger();
                }
                true
            },
        );

        // Feeder must continue discarding until EOF so Windows ConPTY
        // ClosePseudoConsole can never deadlock on an undrained output pipe.
        let (lock, cv) = &*eof_reached;
        let mut done = lock.lock().unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        while !*done {
            let remaining = deadline.saturating_duration_since(Instant::now());
            assert!(
                !remaining.is_zero(),
                "feeder stopped draining backpressured pipe after cancel (ConPTY deadlock hazard)"
            );
            let (next, _) = cv.wait_timeout(done, remaining).unwrap();
            done = next;
        }
        assert_eq!(delivered_after_cancel.load(Ordering::Relaxed), 0);
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::lifecycle_tests::{channel, wait_for_exit};
    use super::*;
    use std::sync::mpsc::Receiver;

    fn descendant_is_live(pid: libc::pid_t) -> bool {
        if unsafe { libc::kill(pid, 0) } != 0 {
            return false;
        }
        #[cfg(target_os = "linux")]
        {
            // `/proc/<pid>/stat` encodes the state character immediately after
            // the last `)` (the comm field may contain spaces or parentheses).
            let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
                return false;
            };
            let state = stat
                .rsplit_once(')')
                .and_then(|(_, rest)| rest.trim_start().chars().next());
            !matches!(state, Some('Z' | 'X' | 'x'))
        }
        #[cfg(not(target_os = "linux"))]
        {
            let Ok(output) = std::process::Command::new("ps")
                .args(["-o", "stat=", "-p", &pid.to_string()])
                .output()
            else {
                return true;
            };
            if !output.status.success() {
                return false;
            }
            let stat = String::from_utf8_lossy(&output.stdout);
            let stat = stat.trim();
            !stat.is_empty() && !stat.starts_with('Z')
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
            assert!(manager.registry.lock().unwrap().sessions.is_empty());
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
        assert!(manager.registry.lock().unwrap().sessions.is_empty());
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
        assert!(manager.registry.lock().unwrap().sessions.is_empty());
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
        assert!(manager.registry.lock().unwrap().sessions.is_empty());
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
            manager.registry.lock().unwrap().sessions.get_mut("blocked-input")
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
        assert!(manager.registry.lock().unwrap().sessions.is_empty());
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
        assert!(manager.registry.lock().unwrap().sessions.is_empty());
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
        assert!(manager.registry.lock().unwrap().sessions.is_empty());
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
        assert!(manager.registry.lock().unwrap().sessions.is_empty());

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
        assert!(manager.registry.lock().unwrap().sessions.is_empty());
    }

    #[test]
    fn blocked_reader_cannot_delay_exit_or_publish_late_output() {
        struct BlockedReader(Receiver<()>);
        impl Read for BlockedReader {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if self.0.recv().is_err() {
                    return Ok(0);
                }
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
            #[cfg(windows)]
            fn as_raw_handle(&self) -> Option<std::os::windows::io::RawHandle> {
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
                Arc::new(Mutex::new(PtyRegistry {
                    generation: 0,
                    sessions: HashMap::new(),
                })),
                Arc::new(Condvar::new()),
                None,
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
        while !manager.registry.lock().unwrap().sessions.is_empty() {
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
        assert!(descendant_is_live(descendant));

        manager.kill("pgid-kill").unwrap();
        let (_, exit_code) = wait_for_exit(&rx);
        assert_ne!(exit_code, 0);
        assert!(manager.registry.lock().unwrap().sessions.is_empty());

        let deadline = Instant::now() + Duration::from_secs(2);
        while descendant_is_live(descendant) {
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
        assert!(manager.registry.lock().unwrap().sessions.is_empty());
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

    #[test]
    fn current_generation_create_succeeds_after_invalidation() {
        let manager = PtyManager::new();
        let old_gen = manager.generation();
        manager.request_stop_all();
        let current_gen = manager.generation();
        assert_ne!(old_gen, current_gen);

        let (stale_ch, _stale_rx) = channel();
        let err = manager
            .create_in_generation(
                Some(old_gen),
                "stale-gen".into(),
                "printf stale".into(),
                80,
                24,
                None,
                None,
                stale_ch,
            )
            .err()
            .expect("stale generation create must fail");
        assert_eq!(err, crate::stream_lifecycle::PAGE_REPLACED);

        let (fresh_ch, fresh_rx) = channel();
        manager
            .create_in_generation(
                Some(current_gen),
                "fresh-gen".into(),
                "printf current-ok".into(),
                80,
                24,
                None,
                None,
                fresh_ch,
            )
            .unwrap();
        let (output, exit_code) = wait_for_exit(&fresh_rx);
        assert_eq!(exit_code, 0);
        assert_eq!(output, "current-ok");
        assert!(manager.registry.lock().unwrap().sessions.is_empty());
    }

    #[test]
    fn unix_pacing_sleep_waits_full_fractional_deadline_and_interrupts_on_cancel() {
        let (cancel, cancel_rd) = CancelSignal::new_unix().unwrap();
        let wait = Duration::from_micros(2_500);
        let started = Instant::now();
        assert!(sleep_interruptible_unix(&cancel, &cancel_rd, wait));
        assert!(
            started.elapsed() >= wait,
            "sleep returned before deadline: elapsed {:?} < {:?}",
            started.elapsed(),
            wait
        );

        let cancel_bg = cancel.clone();
        let waker = thread::spawn(move || {
            thread::sleep(Duration::from_millis(20));
            cancel_bg.trigger();
        });
        let started = Instant::now();
        assert!(!sleep_interruptible_unix(
            &cancel,
            &cancel_rd,
            Duration::from_secs(5)
        ));
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "cancellation should wake poll immediately: {:?}",
            started.elapsed()
        );
        waker.join().unwrap();
    }

    #[test]
    fn unix_reader_fatal_error_notifies_supervisor() {
        let (cancel, cancel_rd) = CancelSignal::new_unix().unwrap();
        let (supervisor_tx, supervisor_rx) = mpsc::channel();
        // Per POSIX, regular files always poll ready for POLLIN, while `read()`
        // on a write-only descriptor fails with EBADF on both macOS and Linux.
        let path = std::env::temp_dir().join(format!(
            "hackerai-pty-wronly-{}",
            uuid::Uuid::new_v4()
        ));
        let write_only = std::fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(&path)
            .unwrap();
        run_pty_reader_unix(write_only, cancel_rd, &cancel, &supervisor_tx, &|_| true);
        let _ = std::fs::remove_file(&path);
        assert!(cancel.is_triggered());
        assert!(matches!(
            supervisor_rx.try_recv(),
            Ok(SupervisorEvent::StopRequested)
        ));
    }

    #[test]
    fn pending_stop_still_terminates_descendants_when_shell_exits_first() {
        use std::os::unix::process::CommandExt;

        let pid_file = std::env::temp_dir().join(format!(
            "hackerai-pty-race-descendant-{}",
            uuid::Uuid::new_v4()
        ));
        let mut leader = std::process::Command::new("/bin/sh");
        leader.arg("-c").arg(format!(
            "trap '' HUP; (trap '' HUP; exec sleep 30) </dev/null >/dev/null 2>&1 & echo $! > '{}'; exit 0",
            pid_file.display()
        ));
        // Put the shell in its own session/process group so signaling `-pgid`
        // mirrors a PTY child and never affects the test process group.
        unsafe {
            leader.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let mut child = leader.spawn().unwrap();
        let leader_pid = child.id();
        let status = child.wait().unwrap();
        assert!(status.success());

        let descendant: libc::pid_t = std::fs::read_to_string(&pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let _ = std::fs::remove_file(&pid_file);
        assert!(descendant_is_live(descendant));

        #[derive(Debug)]
        struct NoopKiller;
        impl portable_pty::ChildKiller for NoopKiller {
            fn kill(&mut self) -> std::io::Result<()> {
                Ok(())
            }
            fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
                Box::new(Self)
            }
        }

        let (tx, rx) = mpsc::channel();
        let cancel = CancelSignal::new_blocking();
        // Simulate a stop arriving while `ChildExited` is already queued.
        tx.send(SupervisorEvent::ChildExited(
            Ok(portable_pty::ExitStatus::with_exit_code(0)),
            None,
        ))
        .unwrap();
        cancel.trigger();
        let mut killer: Box<dyn portable_pty::ChildKiller + Send + Sync> = Box::new(NoopKiller);
        let (payload, was_killed) = wait_for_exit_or_stop(
            &rx,
            Some(leader_pid),
            &mut killer,
            &cancel,
            StopTimeouts {
                grace: Duration::from_millis(50),
                force: Duration::from_millis(100),
            },
        );
        assert!(payload.is_some());
        assert!(was_killed);

        let deadline = Instant::now() + Duration::from_secs(2);
        while descendant_is_live(descendant) {
            assert!(
                Instant::now() < deadline,
                "descendant PID {descendant} survived pending stop after leader exit"
            );
            thread::sleep(Duration::from_millis(10));
        }
    }
}
