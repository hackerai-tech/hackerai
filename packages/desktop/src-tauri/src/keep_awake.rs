//! Keeps this computer from idle-sleeping while Agent work runs on it.
//!
//! Activity is reported only by server-authorized Agent operations: every
//! redeemed operation marks activity, and a streamed command holds activity
//! until it ends. The lock is kept for `IDLE_GRACE` after the last activity so
//! the model's turn between two commands does not let the system sleep.
//!
//! Only idle system sleep is prevented. The display may still sleep, and a
//! closed lid or an explicit sleep request still sleeps. Every OS lock dies
//! with this process, so a crash cannot leave the computer awake. Failing to
//! acquire the lock is logged and retried with backoff; it never affects the
//! Agent operation that asked for it.
//!
//! People can turn this off per device in Settings. Turning it off releases a
//! held lock at once; turning it back on applies to Agent work still running.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};
use tauri::Manager;

/// How long the lock outlives the last Agent activity. Long enough to span a
/// model turn between commands, short enough to release soon after a run.
pub(crate) const IDLE_GRACE: Duration = Duration::from_secs(5 * 60);
const FIRST_RETRY: Duration = Duration::from_secs(5);
const MAX_RETRY: Duration = Duration::from_secs(5 * 60);
/// Bounds app exit's wait for the lock to be released.
const SHUTDOWN_WAIT: Duration = Duration::from_secs(1);
/// This device's choice, kept in app data so it never syncs to the account.
const PREFERENCE_FILE: &str = "keep-awake.json";
const PREFERENCE_MAX_BYTES: u64 = 256;

/// The OS mechanism. Every call happens on the controller's own thread, which
/// Windows requires because its execution state belongs to the calling thread.
pub(crate) trait SleepLock {
    /// On failure, a closed failure class for logs, never OS output.
    fn acquire(&mut self) -> Result<(), &'static str>;
    fn release(&mut self);
    /// Locks held by a helper process can be lost after acquisition; those
    /// return how often the controller should confirm the lock still holds.
    fn health_check_interval(&self) -> Option<Duration> {
        None
    }
    /// Whether an acquired lock is still in effect.
    fn still_held(&mut self) -> bool {
        true
    }
}

/// Pure state machine: callers supply the time and the controller returns
/// when it next needs to be woken.
struct Controller<L> {
    lock: L,
    grace: Duration,
    active: usize,
    last_activity: Option<Instant>,
    held: bool,
    failures: u32,
    retry_at: Option<Instant>,
    enabled: bool,
}

impl<L: SleepLock> Controller<L> {
    fn new(lock: L, grace: Duration) -> Self {
        Self {
            lock,
            grace,
            active: 0,
            last_activity: None,
            held: false,
            failures: 0,
            retry_at: None,
            enabled: true,
        }
    }

    /// Activity keeps being counted while off, so turning this back on during
    /// a running command acquires the lock without waiting for new activity.
    fn set_enabled(&mut self, enabled: bool, now: Instant) -> Option<Instant> {
        if self.enabled != enabled {
            self.enabled = enabled;
            if !enabled && self.held {
                self.lock.release();
                self.held = false;
                log::info!("Desktop keep-awake released because it was turned off");
            }
        }
        self.reconcile(now)
    }

    fn begin(&mut self, now: Instant) -> Option<Instant> {
        self.active += 1;
        self.touch(now)
    }

    fn end(&mut self, now: Instant) -> Option<Instant> {
        self.active = self.active.saturating_sub(1);
        self.touch(now)
    }

    fn touch(&mut self, now: Instant) -> Option<Instant> {
        self.last_activity = Some(now);
        self.reconcile(now)
    }

    fn idle_deadline(&self) -> Option<Instant> {
        if self.active > 0 {
            return None;
        }
        self.last_activity.map(|last| last + self.grace)
    }

    fn wanted(&self, now: Instant) -> bool {
        self.enabled
            && (self.active > 0 || self.idle_deadline().is_some_and(|deadline| now < deadline))
    }

    /// Acquire or release as activity requires; returns the next wake time.
    fn reconcile(&mut self, now: Instant) -> Option<Instant> {
        if !self.wanted(now) {
            if self.held {
                self.lock.release();
                self.held = false;
                log::info!("Desktop keep-awake released after Agent activity ended");
            }
            self.failures = 0;
            self.retry_at = None;
            return None;
        }
        if self.held && !self.lock.still_held() {
            // A lost lock goes through the same capped backoff as a failure.
            self.lock.release();
            self.held = false;
            self.failures += 1;
            let delay = retry_delay(self.failures);
            self.retry_at = Some(now + delay);
            log::warn!(
                "Desktop keep-awake lost (lock_exited); attempt {}, retrying in {}s",
                self.failures,
                delay.as_secs()
            );
        }
        if !self.held && self.retry_at.is_none_or(|retry| now >= retry) {
            match self.lock.acquire() {
                Ok(()) => {
                    self.held = true;
                    self.failures = 0;
                    self.retry_at = None;
                    log::info!("Desktop keep-awake acquired for Agent activity");
                }
                Err(class) => {
                    self.failures += 1;
                    let delay = retry_delay(self.failures);
                    self.retry_at = Some(now + delay);
                    log::warn!(
                        "Desktop keep-awake unavailable ({class}); attempt {}, retrying in {}s",
                        self.failures,
                        delay.as_secs()
                    );
                }
            }
        }
        let retry = self.retry_at.filter(|_| !self.held);
        let health = self
            .lock
            .health_check_interval()
            .filter(|_| self.held)
            .map(|interval| now + interval);
        [self.idle_deadline(), retry, health]
            .into_iter()
            .flatten()
            .min()
    }

    fn shutdown(&mut self) {
        if self.held {
            self.lock.release();
            self.held = false;
            log::info!("Desktop keep-awake released at exit");
        }
        self.active = 0;
        self.last_activity = None;
        self.retry_at = None;
    }
}

fn retry_delay(failures: u32) -> Duration {
    FIRST_RETRY
        .saturating_mul(1 << failures.saturating_sub(1).min(16))
        .min(MAX_RETRY)
}

enum Message {
    Begin,
    End,
    Touch,
    SetEnabled(bool),
    Shutdown(mpsc::Sender<()>),
}

fn drive<L: SleepLock>(mut controller: Controller<L>, messages: mpsc::Receiver<Message>) {
    let mut wake: Option<Instant> = None;
    loop {
        let message = match wake {
            Some(at) => match messages.recv_timeout(at.saturating_duration_since(Instant::now())) {
                Ok(message) => Some(message),
                Err(mpsc::RecvTimeoutError::Timeout) => None,
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            },
            None => match messages.recv() {
                Ok(message) => Some(message),
                Err(_) => break,
            },
        };
        let now = Instant::now();
        wake = match message {
            Some(Message::Begin) => controller.begin(now),
            Some(Message::End) => controller.end(now),
            Some(Message::Touch) => controller.touch(now),
            Some(Message::SetEnabled(enabled)) => controller.set_enabled(enabled, now),
            Some(Message::Shutdown(done)) => {
                controller.shutdown();
                let _ = done.send(());
                return;
            }
            None => controller.reconcile(now),
        };
    }
    controller.shutdown();
}

/// App-managed handle. Sends never block an Agent operation.
pub(crate) struct KeepAwake {
    messages: mpsc::Sender<Message>,
    enabled: AtomicBool,
    preference_dir: Option<PathBuf>,
    /// Serializes disk persistence with in-memory apply so concurrent async
    /// toggles cannot write in one order and apply in the opposite order.
    preference_lock: Mutex<()>,
}

/// Agent activity in progress; ending it starts the idle grace.
pub(crate) struct Activity<'a>(&'a KeepAwake);

impl Drop for Activity<'_> {
    fn drop(&mut self) {
        let _ = self.0.messages.send(Message::End);
    }
}

impl KeepAwake {
    /// Starts with this device's saved choice; on by default.
    pub(crate) fn start(preference_dir: Option<PathBuf>) -> Self {
        let enabled = preference_dir.as_deref().is_none_or(read_preference);
        let mut keep_awake = Self::start_with(platform::lock, IDLE_GRACE);
        keep_awake.preference_dir = preference_dir;
        keep_awake.apply(enabled);
        keep_awake
    }

    /// The lock is created on the controller thread, which owns it for life.
    fn start_with<L, F>(make_lock: F, grace: Duration) -> Self
    where
        L: SleepLock,
        F: FnOnce() -> L + Send + 'static,
    {
        let (messages, received) = mpsc::channel();
        let spawned = std::thread::Builder::new()
            .name("keep-awake".into())
            .spawn(move || drive(Controller::new(make_lock(), grace), received));
        if spawned.is_err() {
            // The receiver is gone, so every later send is a silent no-op.
            log::warn!("Desktop keep-awake unavailable (thread_spawn_failed)");
        }
        Self {
            messages,
            enabled: AtomicBool::new(true),
            preference_dir: None,
            preference_lock: Mutex::new(()),
        }
    }

    /// A handle saving to `preference_dir` whose lock does nothing.
    #[cfg(test)]
    pub(crate) fn start_for_test(preference_dir: PathBuf) -> Self {
        struct NoLock;
        impl SleepLock for NoLock {
            fn acquire(&mut self) -> Result<(), &'static str> {
                Ok(())
            }
            fn release(&mut self) {}
        }
        let mut keep_awake = Self::start_with(|| NoLock, IDLE_GRACE);
        keep_awake.apply(read_preference(&preference_dir));
        keep_awake.preference_dir = Some(preference_dir);
        keep_awake
    }

    pub(crate) fn enabled(&self) -> bool {
        self.enabled.load(Ordering::SeqCst)
    }

    /// Saves this device's choice, then applies it. An unsaved choice is not
    /// applied, so the setting never shows a value the next launch would lose.
    pub(crate) fn set_enabled(&self, enabled: bool) -> Result<(), &'static str> {
        let _guard = self
            .preference_lock
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let directory = self.preference_dir.as_deref().ok_or("unavailable")?;
        write_preference(directory, enabled)?;
        self.apply(enabled);
        Ok(())
    }

    fn apply(&self, enabled: bool) {
        self.enabled.store(enabled, Ordering::SeqCst);
        let _ = self.messages.send(Message::SetEnabled(enabled));
    }

    pub(crate) fn activity(&self) -> Activity<'_> {
        let _ = self.messages.send(Message::Begin);
        Activity(self)
    }

    pub(crate) fn touch(&self) {
        let _ = self.messages.send(Message::Touch);
    }

    /// Release now and stop the controller. The OS releases the lock with the
    /// process anyway; this keeps a normal exit prompt and logged.
    pub(crate) fn shutdown(&self) {
        let (done, finished) = mpsc::channel();
        if self.messages.send(Message::Shutdown(done)).is_ok() {
            let _ = finished.recv_timeout(SHUTDOWN_WAIT);
        }
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Preference {
    enabled: bool,
}

/// A missing, linked, oversized or unreadable file keeps the default (on).
fn read_preference(directory: &Path) -> bool {
    let path = directory.join(PREFERENCE_FILE);
    fs::symlink_metadata(&path)
        .ok()
        .filter(|metadata| metadata.is_file() && metadata.len() <= PREFERENCE_MAX_BYTES)
        .and_then(|_| fs::read(&path).ok())
        .and_then(|bytes| serde_json::from_slice::<Preference>(&bytes).ok())
        .is_none_or(|preference| preference.enabled)
}

fn write_preference(directory: &Path, enabled: bool) -> Result<(), &'static str> {
    fs::create_dir_all(directory).map_err(|_| "save_failed")?;
    let temporary = directory.join(format!(".keep-awake-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> std::io::Result<()> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        file.write_all(&serde_json::to_vec(&Preference { enabled })?)?;
        file.sync_all()?;
        fs::rename(&temporary, directory.join(PREFERENCE_FILE))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result.map_err(|_| "save_failed")
}

const UNAVAILABLE: &str = "Keep awake is unavailable for this page";

#[tauri::command]
pub(crate) fn get_keep_awake_enabled<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
    keep_awake: tauri::State<'_, KeepAwake>,
) -> Result<bool, String> {
    if !crate::notifications::is_trusted_webview(&webview) {
        return Err(UNAVAILABLE.into());
    }
    Ok(keep_awake.enabled())
}

/// Returns the value now in effect.
#[tauri::command]
pub(crate) async fn set_keep_awake_enabled<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    webview: tauri::Webview<R>,
    enabled: bool,
) -> Result<bool, String> {
    if !crate::notifications::is_trusted_webview(&webview) {
        return Err(UNAVAILABLE.into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let keep_awake = app.state::<KeepAwake>();
        keep_awake.set_enabled(enabled).map_err(|class| {
            log::warn!("Desktop keep-awake setting not saved ({class})");
            "Could not save this setting. Try again.".to_string()
        })?;
        log::info!(
            "Desktop keep-awake turned {}",
            if enabled { "on" } else { "off" }
        );
        Ok(keep_awake.enabled())
    })
    .await
    .map_err(|_| "Could not save this setting. Try again.".to_string())?
}

#[cfg(target_os = "macos")]
mod platform {
    //! An IOKit assertion owned by this process; powerd drops it if the
    //! process dies. `pmset -g assertions` lists it under this app.
    use std::ffi::{c_char, c_void, CStr};

    type CFStringRef = *const c_void;
    const UTF8: u32 = 0x0800_0100;
    const LEVEL_ON: u32 = 255;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithCString(
            allocator: *const c_void,
            value: *const c_char,
            encoding: u32,
        ) -> CFStringRef;
        fn CFRelease(value: *const c_void);
    }

    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOPMAssertionCreateWithName(
            assertion_type: CFStringRef,
            level: u32,
            name: CFStringRef,
            assertion_id: *mut u32,
        ) -> i32;
        fn IOPMAssertionRelease(assertion_id: u32) -> i32;
    }

    struct CfString(CFStringRef);

    impl CfString {
        fn new(value: &CStr) -> Option<Self> {
            // SAFETY: a NUL-terminated UTF-8 string and the default allocator.
            let string =
                unsafe { CFStringCreateWithCString(std::ptr::null(), value.as_ptr(), UTF8) };
            (!string.is_null()).then(|| Self(string))
        }
    }

    impl Drop for CfString {
        fn drop(&mut self) {
            // SAFETY: created above and released exactly once.
            unsafe { CFRelease(self.0) }
        }
    }

    pub(super) struct AssertionLock(Option<u32>);

    pub(super) fn lock() -> AssertionLock {
        AssertionLock(None)
    }

    impl super::SleepLock for AssertionLock {
        fn acquire(&mut self) -> Result<(), &'static str> {
            let (Some(kind), Some(name)) = (
                CfString::new(c"PreventUserIdleSystemSleep"),
                CfString::new(c"HackerAI Agent is running commands on this computer"),
            ) else {
                return Err("assertion_name_unavailable");
            };
            let mut id = 0;
            // SAFETY: valid CFStrings and an out pointer to a live u32.
            let status = unsafe { IOPMAssertionCreateWithName(kind.0, LEVEL_ON, name.0, &mut id) };
            if status != 0 {
                return Err("assertion_rejected");
            }
            self.0 = Some(id);
            Ok(())
        }

        fn release(&mut self) {
            if let Some(id) = self.0.take() {
                // SAFETY: an assertion this lock created and has not released.
                if unsafe { IOPMAssertionRelease(id) } != 0 {
                    log::warn!("Desktop keep-awake release was not confirmed");
                }
            }
        }
    }

    impl Drop for AssertionLock {
        fn drop(&mut self) {
            super::SleepLock::release(self);
        }
    }
}

#[cfg(target_os = "windows")]
mod platform {
    //! The controller thread's execution state; Windows clears it when the
    //! thread or process ends. `powercfg /requests` lists it under SYSTEM.
    const ES_CONTINUOUS: u32 = 0x8000_0000;
    const ES_SYSTEM_REQUIRED: u32 = 0x0000_0001;

    #[link(name = "kernel32")]
    extern "system" {
        fn SetThreadExecutionState(flags: u32) -> u32;
    }

    pub(super) struct ExecutionStateLock(bool);

    pub(super) fn lock() -> ExecutionStateLock {
        ExecutionStateLock(false)
    }

    impl super::SleepLock for ExecutionStateLock {
        fn acquire(&mut self) -> Result<(), &'static str> {
            // SAFETY: plain flags; affects only the calling thread.
            if unsafe { SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) } == 0 {
                return Err("execution_state_rejected");
            }
            self.0 = true;
            Ok(())
        }

        fn release(&mut self) {
            if self.0 {
                self.0 = false;
                // SAFETY: as above; clears this thread's requirement.
                unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
            }
        }
    }

    impl Drop for ExecutionStateLock {
        fn drop(&mut self) {
            super::SleepLock::release(self);
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    //! A logind idle inhibitor held by `systemd-inhibit`. `idle` blocks only
    //! automatic idle suspend: an explicit Sleep request and the lid switch
    //! still sleep. Its child exits when this app's PID exits, which ends the
    //! inhibitor even after a crash.
    //!
    //! Known gap: GNOME's own automatic suspend (gsd-power) consults GNOME
    //! session inhibitors, not logind's `idle` lock, so on GNOME with
    //! automatic suspend enabled the computer can still idle-suspend. Covering
    //! it needs a GNOME session `idle` inhibitor (tracked in HAC-268).
    use std::io::{BufRead, BufReader};
    use std::os::unix::process::CommandExt;
    use std::process::{Child, Command, Stdio};
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    /// `systemd-inhibit` runs its command only after logind grants the
    /// inhibitor, so the command's first line confirms the lock is active.
    const READY_TIMEOUT: Duration = Duration::from_secs(5);
    const HEALTH_CHECK: Duration = Duration::from_secs(30);

    // uutils tail can wake on every write to /dev/null. Poll the app PID
    // instead, and stop if sleep fails so the helper cannot spin.
    const WAIT_FOR_APP: &str =
        "echo ready; while kill -0 \"$1\" 2>/dev/null; do sleep 5 || exit 1; done";

    #[test]
    fn idle_helper_waits_for_the_app_without_a_file_watcher() {
        // Expose only shell builtins and a stand-in for the first sleep.
        // A dead app must skip the wait entirely.
        let run = |pid: u32| {
            let output = Command::new("/bin/sh")
                .env("PATH", "")
                .args([
                    "-c",
                    &format!("sleep() {{ echo waiting; exit 0; }}; {WAIT_FOR_APP}"),
                    "hackerai-keep-awake",
                    &pid.to_string(),
                ])
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8(output.stdout).unwrap()
        };
        assert_eq!(run(std::process::id()), "ready\nwaiting\n");
        // Larger than Linux's maximum PID, still a positive signed integer.
        assert_eq!(run(i32::MAX as u32), "ready\n");
    }

    pub(super) struct InhibitorLock(Option<Child>);

    pub(super) fn lock() -> InhibitorLock {
        InhibitorLock(None)
    }

    impl super::SleepLock for InhibitorLock {
        fn acquire(&mut self) -> Result<(), &'static str> {
            let mut child = Command::new("systemd-inhibit")
                .args([
                    "--what=idle",
                    "--mode=block",
                    "--who=HackerAI",
                    "--why=HackerAI Agent is running commands on this computer",
                    "sh",
                    "-c",
                    WAIT_FOR_APP,
                    "hackerai-keep-awake",
                    &std::process::id().to_string(),
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                // Its own group, so release stops the inhibitor and its children.
                .process_group(0)
                .spawn()
                .map_err(|_| "inhibitor_spawn_failed")?;
            let stdout = child.stdout.take();
            let (ready, confirmed) = mpsc::channel();
            std::thread::spawn(move || {
                let mut line = String::new();
                let ok = stdout.is_some_and(|out| {
                    BufReader::new(out).read_line(&mut line).is_ok() && line.trim() == "ready"
                });
                let _ = ready.send(ok);
            });
            if confirmed.recv_timeout(READY_TIMEOUT) != Ok(true) {
                stop(&mut child);
                return Err("inhibitor_unconfirmed");
            }
            self.0 = Some(child);
            Ok(())
        }

        fn health_check_interval(&self) -> Option<Duration> {
            Some(HEALTH_CHECK)
        }

        fn still_held(&mut self) -> bool {
            let Some(pid) = self
                .0
                .as_ref()
                .and_then(|child| libc::id_t::try_from(child.id()).ok())
            else {
                return false;
            };
            // Probe without reaping (WNOWAIT): the unreaped leader keeps its
            // process group ID reserved until `stop` signals it and waits.
            // SAFETY: `info` is a valid out-parameter for this direct child.
            let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
            let status = unsafe {
                libc::waitid(
                    libc::P_PID,
                    pid,
                    &mut info,
                    libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
                )
            };
            // With WNOHANG, `si_pid` stays 0 while the helper is still running.
            // SAFETY: reading the pid field that waitid filled in.
            status == 0 && unsafe { info.si_pid() } == 0
        }

        fn release(&mut self) {
            if let Some(mut child) = self.0.take() {
                stop(&mut child);
            }
        }
    }

    impl Drop for InhibitorLock {
        fn drop(&mut self) {
            super::SleepLock::release(self);
        }
    }

    fn wait_for_exit(child: &mut Child, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            match child.try_wait() {
                Ok(Some(_)) | Err(_) => return true,
                Ok(None) => {
                    if Instant::now() >= deadline {
                        return false;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
        }
    }

    fn stop(child: &mut Child) {
        let group = libc::pid_t::try_from(child.id()).ok();
        if let Some(group) = group {
            // SAFETY: the group this lock created. Its leader is never reaped
            // before this point (`still_held` probes with WNOWAIT), so the
            // group ID cannot have been reused until the wait below.
            unsafe { libc::killpg(group, libc::SIGTERM) };
        }
        if wait_for_exit(child, Duration::from_millis(400)) {
            return;
        }
        if let Some(group) = group {
            // SAFETY: leader has not been reaped yet; group ID cannot be reused.
            unsafe { libc::killpg(group, libc::SIGKILL) };
        } else {
            let _ = child.kill();
        }
        let _ = wait_for_exit(child, Duration::from_millis(500));
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
mod platform {
    pub(super) struct Unsupported;

    pub(super) fn lock() -> Unsupported {
        Unsupported
    }

    impl super::SleepLock for Unsupported {
        fn acquire(&mut self) -> Result<(), &'static str> {
            Err("unsupported_platform")
        }

        fn release(&mut self) {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Default)]
    struct Fake(Arc<Mutex<FakeState>>);

    #[derive(Default)]
    struct FakeState {
        held: bool,
        acquires: usize,
        releases: usize,
        failures_left: usize,
        monitored: bool,
        lost: bool,
    }

    impl Fake {
        fn failing(times: usize) -> Self {
            let fake = Self::default();
            fake.0.lock().unwrap().failures_left = times;
            fake
        }

        fn monitored() -> Self {
            let fake = Self::default();
            fake.0.lock().unwrap().monitored = true;
            fake
        }

        fn lose(&self) {
            self.0.lock().unwrap().lost = true;
        }

        fn held(&self) -> bool {
            self.0.lock().unwrap().held
        }

        fn counts(&self) -> (usize, usize) {
            let state = self.0.lock().unwrap();
            (state.acquires, state.releases)
        }
    }

    impl SleepLock for Fake {
        fn acquire(&mut self) -> Result<(), &'static str> {
            let mut state = self.0.lock().unwrap();
            assert!(!state.held, "acquired twice");
            state.acquires += 1;
            if state.failures_left > 0 {
                state.failures_left -= 1;
                return Err("fake_failure");
            }
            state.held = true;
            Ok(())
        }

        fn release(&mut self) {
            let mut state = self.0.lock().unwrap();
            assert!(state.held, "released without holding");
            state.held = false;
            state.lost = false;
            state.releases += 1;
        }

        fn health_check_interval(&self) -> Option<Duration> {
            self.0
                .lock()
                .unwrap()
                .monitored
                .then_some(Duration::from_secs(30))
        }

        fn still_held(&mut self) -> bool {
            !self.0.lock().unwrap().lost
        }
    }

    #[test]
    fn a_lost_lock_is_retried_with_backoff_while_a_command_runs() {
        let fake = Fake::monitored();
        let mut controller = Controller::new(fake.clone(), GRACE);
        let start = Instant::now();

        // A monitored lock is re-checked even while no idle deadline exists.
        assert_eq!(controller.begin(start), Some(at(start, 30)));
        fake.lose();
        // The loss is detected on the next check and retried after backoff.
        assert_eq!(controller.reconcile(at(start, 30)), Some(at(start, 35)));
        assert!(!fake.held());
        controller.reconcile(at(start, 35));
        assert!(fake.held(), "lock not reacquired after loss");
        assert_eq!(fake.counts(), (2, 1));
    }

    const GRACE: Duration = Duration::from_secs(60);

    fn at(start: Instant, seconds: u64) -> Instant {
        start + Duration::from_secs(seconds)
    }

    #[test]
    fn holds_while_active_and_releases_only_after_the_idle_grace() {
        let fake = Fake::default();
        let mut controller = Controller::new(fake.clone(), GRACE);
        let start = Instant::now();

        assert_eq!(controller.begin(start), None, "no deadline while running");
        assert!(fake.held());
        // A command running far longer than the grace keeps the lock.
        assert_eq!(controller.reconcile(at(start, 3600)), None);
        assert!(fake.held());

        let ended = at(start, 3600);
        assert_eq!(controller.end(ended), Some(ended + GRACE));
        assert!(controller.reconcile(at(start, 3659)).is_some());
        assert!(fake.held(), "released before the grace elapsed");
        assert_eq!(controller.reconcile(at(start, 3660)), None);
        assert!(!fake.held());
        assert_eq!(fake.counts(), (1, 1));
    }

    #[test]
    fn activity_during_the_grace_extends_it_without_reacquiring() {
        let fake = Fake::default();
        let mut controller = Controller::new(fake.clone(), GRACE);
        let start = Instant::now();

        controller.touch(start);
        controller.reconcile(at(start, 50));
        assert_eq!(controller.touch(at(start, 50)), Some(at(start, 110)));
        controller.begin(at(start, 100));
        controller.end(at(start, 105));
        controller.reconcile(at(start, 164));
        assert!(fake.held());
        controller.reconcile(at(start, 165));
        assert!(!fake.held());
        assert_eq!(fake.counts(), (1, 1));
    }

    #[test]
    fn one_ending_command_keeps_the_lock_for_another_still_running() {
        let fake = Fake::default();
        let mut controller = Controller::new(fake.clone(), GRACE);
        let start = Instant::now();

        controller.begin(start);
        controller.begin(start);
        controller.end(at(start, 1));
        assert_eq!(controller.reconcile(at(start, 600)), None);
        assert!(fake.held());
        controller.end(at(start, 600));
        controller.reconcile(at(start, 660));
        assert!(!fake.held());
    }

    #[test]
    fn acquisition_failure_is_retried_with_backoff_and_never_released() {
        let fake = Fake::failing(2);
        let mut controller = Controller::new(fake.clone(), Duration::from_secs(3600));
        let start = Instant::now();

        assert_eq!(controller.begin(start), Some(at(start, 5)));
        // More activity before the retry time does not hammer the OS.
        controller.touch(at(start, 1));
        assert_eq!(fake.counts(), (1, 0));
        assert_eq!(controller.reconcile(at(start, 5)), Some(at(start, 15)));
        assert_eq!(controller.reconcile(at(start, 15)), None);
        assert!(fake.held());
        assert_eq!(fake.counts(), (3, 0));
    }

    #[test]
    fn failure_backoff_is_dropped_once_activity_ends() {
        let fake = Fake::failing(1);
        let mut controller = Controller::new(fake.clone(), GRACE);
        let start = Instant::now();

        controller.touch(start);
        assert_eq!(controller.reconcile(at(start, 60)), None);
        // A later run tries immediately instead of waiting out old backoff.
        controller.touch(at(start, 61));
        assert!(fake.held());
    }

    #[test]
    fn retry_delay_doubles_up_to_the_cap() {
        assert_eq!(retry_delay(1), Duration::from_secs(5));
        assert_eq!(retry_delay(2), Duration::from_secs(10));
        assert_eq!(retry_delay(7), Duration::from_secs(300));
        assert_eq!(retry_delay(u32::MAX), MAX_RETRY);
    }

    #[test]
    fn turning_off_releases_at_once_and_turning_on_resumes_running_work() {
        let fake = Fake::default();
        let mut controller = Controller::new(fake.clone(), GRACE);
        let start = Instant::now();

        controller.begin(start);
        assert!(fake.held());
        assert_eq!(controller.set_enabled(false, at(start, 1)), None);
        assert!(!fake.held(), "still held after turning off");
        // Activity while off never acquires.
        controller.touch(at(start, 2));
        controller.begin(at(start, 3));
        assert!(!fake.held());

        controller.set_enabled(true, at(start, 4));
        assert!(fake.held(), "running work not covered after turning on");
        assert_eq!(fake.counts(), (2, 1));
    }

    #[test]
    fn turning_on_after_the_grace_does_not_acquire() {
        let fake = Fake::default();
        let mut controller = Controller::new(fake.clone(), GRACE);
        let start = Instant::now();

        controller.set_enabled(false, start);
        controller.touch(start);
        controller.set_enabled(true, at(start, 61));
        assert!(!fake.held());
        assert_eq!(fake.counts(), (0, 0));
    }

    #[test]
    fn the_preference_defaults_on_and_round_trips() {
        let directory = std::env::temp_dir().join(format!("keep-awake-{}", uuid::Uuid::new_v4()));
        assert!(read_preference(&directory), "missing file must default on");
        write_preference(&directory, false).unwrap();
        assert!(!read_preference(&directory));
        write_preference(&directory, true).unwrap();
        assert!(read_preference(&directory));
        fs::write(directory.join(PREFERENCE_FILE), b"not json").unwrap();
        assert!(read_preference(&directory), "corrupt file must default on");
        fs::remove_dir_all(&directory).unwrap();
    }

    #[test]
    fn shutdown_releases_even_while_a_command_runs() {
        let fake = Fake::default();
        let mut controller = Controller::new(fake.clone(), GRACE);
        controller.begin(Instant::now());
        controller.shutdown();
        assert!(!fake.held());
        assert_eq!(fake.counts(), (1, 1));
    }

    fn wait_until(condition: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !condition() {
            assert!(Instant::now() < deadline, "condition not reached");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn driver_releases_after_the_grace_and_on_shutdown() {
        let fake = Fake::default();
        let lock = fake.clone();
        let keep_awake = KeepAwake::start_with(move || lock, Duration::from_millis(50));

        drop(keep_awake.activity());
        wait_until(|| fake.counts() == (1, 1));

        let running = keep_awake.activity();
        wait_until(|| fake.held());
        keep_awake.shutdown();
        assert!(!fake.held(), "shutdown returned before releasing");
        drop(running);
        assert_eq!(fake.counts(), (2, 2));
    }

    #[test]
    fn concurrent_toggles_keep_persisted_and_applied_state_consistent() {
        let directory =
            std::env::temp_dir().join(format!("keep-awake-race-{}", uuid::Uuid::new_v4()));
        let keep_awake = Arc::new(KeepAwake::start_for_test(directory.clone()));
        let barrier = Arc::new(std::sync::Barrier::new(4));
        let threads: Vec<_> = (0..4)
            .map(|idx| {
                let keep_awake = keep_awake.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    for step in 0..20 {
                        let target = (idx + step) % 2 == 0;
                        keep_awake.set_enabled(target).unwrap();
                    }
                })
            })
            .collect();
        for thread in threads {
            thread.join().unwrap();
        }
        assert_eq!(keep_awake.enabled(), read_preference(&directory));
        keep_awake.shutdown();
        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn platform_lock_drop_is_safe_with_or_without_acquire() {
        let mut lock = platform::lock();
        let _ = lock.acquire();
        drop(lock);
        // Dropping an unacquired lock must also be a clean no-op.
        drop(platform::lock());
    }
}
