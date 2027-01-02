// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//! A small, policy-driven supervisor for local sidecar processes.
//!
//! The `process_group` option is implemented with POSIX process groups on Unix.
//! Windows has no POSIX process-group equivalent in `std::process`; graceful
//! group signalling is not available there and the option stops only the
//! leader after escalation. (Each Windows sidecar is in a kill-on-close Job
//! Object, but only to clean up after the app dies, not for graceful stops.)
//!
//! A sidecar must not outlive the app. Every sidecar gets a stdin pipe the
//! supervisor never writes to (`PARENT_LIFELINE_ENV`): the kernel closes it
//! when the app dies, on every OS, and the sidecar exits on EOF. Linux
//! (`PR_SET_PDEATHSIG`) and Windows (Job Object) add a kernel-level kill.

use serde::Serialize;
#[cfg(unix)]
use std::collections::BTreeSet;
use std::collections::{BTreeMap, VecDeque};
use std::ffi::{OsStr, OsString};
use std::fmt;
use std::io::{self, BufRead, BufReader};
use std::net::{Ipv6Addr, TcpListener};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(unix)]
use std::sync::OnceLock;
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

#[cfg(windows)]
pub(crate) mod windows_job;

const SUPERVISOR_EVENT: &str = "process-supervisor";
pub(crate) const READINESS_POLL_INTERVAL: Duration = Duration::from_millis(50);
#[cfg(any(windows, test))]
const WINDOWS_RUNTIME_ENVIRONMENT_KEYS: [&str; 7] = [
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "WINDIR",
    "TEMP",
    "TMP",
    "PATH",
    "PATHEXT",
];

#[cfg(any(windows, test))]
fn windows_child_environment(
    inherited: impl IntoIterator<Item = (OsString, OsString)>,
    configured: &BTreeMap<OsString, OsString>,
) -> BTreeMap<OsString, OsString> {
    let mut environment = BTreeMap::new();
    for (key, value) in inherited {
        if is_windows_runtime_environment_key(&key) {
            set_case_insensitive_environment_value(&mut environment, key, value);
        }
    }
    for (key, value) in configured {
        set_case_insensitive_environment_value(&mut environment, key.clone(), value.clone());
    }
    environment
}

#[cfg(any(windows, test))]
fn is_windows_runtime_environment_key(key: &OsStr) -> bool {
    key.to_str().is_some_and(|key| {
        WINDOWS_RUNTIME_ENVIRONMENT_KEYS
            .iter()
            .any(|required| key.eq_ignore_ascii_case(required))
    })
}

#[cfg(any(windows, test))]
fn set_case_insensitive_environment_value(
    environment: &mut BTreeMap<OsString, OsString>,
    key: OsString,
    value: OsString,
) {
    if let Some(existing_key) = environment
        .keys()
        .find(|existing| {
            existing
                .to_string_lossy()
                .eq_ignore_ascii_case(&key.to_string_lossy())
        })
        .cloned()
    {
        environment.remove(&existing_key);
    }
    environment.insert(key, value);
}

/// The group grace used by both Desktop Quit and Unix shutdown.
pub(crate) const DESKTOP_PROCESS_GROUP_GRACE: Duration = Duration::from_secs(5);
#[cfg(unix)]
const PARENT_SHUTDOWN_BUDGET: Duration = Duration::from_secs(8);
#[cfg(unix)]
static PARENT_SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);

#[cfg(unix)]
type ProcessGroupRegistry = Arc<Mutex<BTreeSet<libc::pid_t>>>;

#[cfg(unix)]
static PROCESS_GROUP_REGISTRY: OnceLock<Result<ProcessGroupRegistry, String>> = OnceLock::new();

/// The complete environment policy for a supervised process.
///
/// `clear` is explicit instead of being an implicit `Command` default. A
/// cleared environment makes the allowlist in `vars` the whole child
/// environment. The inherited mode exists only to represent legacy launches
/// that intentionally still depend on the parent environment.
#[derive(Clone, PartialEq, Eq)]
pub struct EnvironmentSpec {
    pub clear: bool,
    pub vars: BTreeMap<OsString, OsString>,
}

impl fmt::Debug for EnvironmentSpec {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("EnvironmentSpec")
            .field("clear", &self.clear)
            .field("keys", &self.vars.keys().collect::<Vec<_>>())
            .finish()
    }
}

impl EnvironmentSpec {
    pub fn cleared(vars: BTreeMap<OsString, OsString>) -> Self {
        Self { clear: true, vars }
    }

    pub fn inherited(vars: BTreeMap<OsString, OsString>) -> Self {
        Self { clear: false, vars }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Readiness {
    HttpGet {
        /// A URL template containing `{port}`, for example
        /// `http://127.0.0.1:{port}/health`.
        url_from_port: String,
        deadline: Duration,
        /// Overrides the `Host` header the probe sends, independent of the
        /// URL's own `127.0.0.1` authority. Needed when the target server
        /// enforces a request-host allowlist (see
        /// `reachability-contract.ts::isAllowedRequestHost` on the reference
        /// server): once a public origin is configured there, a probe whose
        /// `Host` header reads `127.0.0.1` is indistinguishable from a
        /// DNS-rebound attacker request and is correctly rejected, so this
        /// process's own internal probe of a process it just spawned needs to
        /// present a `Host` that server already trusts. `None` sends whatever
        /// the URL's authority implies, correct for any target with no such
        /// allowlist.
        host_header: Option<String>,
    },
    StdoutMarker {
        marker: String,
        deadline: Duration,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RestartPolicy {
    /// `max` is the number of restarts after the initial attempt. A process
    /// that stayed ready for `reset_after` starts again from zero, so rare
    /// crashes over a long session never add up to the limit.
    Bounded {
        max: u32,
        backoff: Duration,
        reset_after: Duration,
    },
    Never,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StopPolicy {
    /// How long to wait after the graceful signal before escalating.
    pub grace: Duration,
    /// How long to wait after the forceful signal before using the platform
    /// fallback (`Child::kill`).
    pub escalate: Duration,
    /// The maximum time a stop request may wait for this process tree.
    pub total: Duration,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProcessSpec {
    pub label: String,
    pub program: PathBuf,
    pub args: Vec<OsString>,
    pub cwd: Option<PathBuf>,
    pub env: EnvironmentSpec,
    pub readiness: Readiness,
    pub restart: RestartPolicy,
    pub process_group: bool,
    pub stop: StopPolicy,
    /// An owner-pinned port to bind instead of an OS-assigned ephemeral one.
    /// `None` keeps the existing dynamic-allocation behavior. `Some(port)`
    /// must bind exactly that port (and `port + 1` when the spec needs an
    /// adjacent port) or fail loudly -- see `allocate_loopback_port` -- so a
    /// reverse proxy pointed at a pinned port never silently targets the
    /// wrong one.
    pub requested_port: Option<u16>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum LifecycleState {
    Starting,
    Ready,
    Exited { code: Option<i32> },
    Restarting,
    /// The process was ready once, ended without a request to stop, and the
    /// supervisor will not start it again. Always the last event.
    GaveUp,
    Stopped,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ProcessLifecycleEvent {
    pub label: String,
    #[serde(flatten)]
    pub state: LifecycleState,
}

/// Event output is injectable so readiness and lifecycle behavior can be
/// tested without constructing a Tauri application.
pub trait EventSink: Send + Sync {
    fn emit(&self, event: ProcessLifecycleEvent);
}

/// Emits the same kind of app event used by the existing Personal Server and
/// reference-server commands (`AppHandle::emit`).
#[derive(Clone)]
pub struct TauriEventSink {
    app: AppHandle,
}

impl TauriEventSink {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl EventSink for TauriEventSink {
    fn emit(&self, event: ProcessLifecycleEvent) {
        if let Err(error) = self.app.emit(SUPERVISOR_EVENT, event) {
            log::warn!("Failed to emit process supervisor event: {}", error);
        }
    }
}

#[derive(Debug)]
pub enum SupervisorError {
    DiskFull,
    Io(io::Error),
    Message(String),
}

impl fmt::Display for SupervisorError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::DiskFull => formatter.write_str("No free disk space"),
            Self::Io(error) => write!(formatter, "{error}"),
            Self::Message(message) => formatter.write_str(message),
        }
    }
}

impl std::error::Error for SupervisorError {}

impl From<io::Error> for SupervisorError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

struct SupervisorState {
    stopping: AtomicBool,
    was_ready: AtomicBool,
    child: Arc<Mutex<Option<Child>>>,
    #[cfg(unix)]
    process_group_id: Arc<Mutex<Option<libc::pid_t>>>,
    #[cfg(unix)]
    retirement_started: AtomicBool,
    #[cfg(all(test, unix))]
    fail_retirement_spawn: AtomicBool,
    cleanup_error: Mutex<Option<String>>,
    finished: Mutex<bool>,
    finished_signal: Condvar,
    stop_deadline: Mutex<Option<Instant>>,
    stop_wait_expired: AtomicBool,
}

impl SupervisorState {
    fn new() -> Self {
        Self {
            stopping: AtomicBool::new(false),
            was_ready: AtomicBool::new(false),
            child: Arc::new(Mutex::new(None)),
            #[cfg(unix)]
            process_group_id: Arc::new(Mutex::new(None)),
            #[cfg(unix)]
            retirement_started: AtomicBool::new(false),
            #[cfg(all(test, unix))]
            fail_retirement_spawn: AtomicBool::new(false),
            cleanup_error: Mutex::new(None),
            finished: Mutex::new(false),
            finished_signal: Condvar::new(),
            stop_deadline: Mutex::new(None),
            stop_wait_expired: AtomicBool::new(false),
        }
    }

    fn finish(&self) {
        if let Ok(mut finished) = self.finished.lock() {
            *finished = true;
            self.finished_signal.notify_all();
        }
    }
}

#[cfg(unix)]
fn install_parent_signal_handlers() -> Result<(), SupervisorError> {
    let result = PROCESS_GROUP_REGISTRY.get_or_init(|| {
        let registry = Arc::new(Mutex::new(BTreeSet::new()));
        let signal_registry = Arc::clone(&registry);
        let mut signals =
            signal_hook::iterator::Signals::new([libc::SIGTERM, libc::SIGINT, libc::SIGHUP])
                .map_err(|error| format!("failed to register shutdown signals: {error}"))?;
        thread::Builder::new()
            .name("sidecar-signal-handler".to_string())
            .spawn(move || {
                let first_signal = signals.forever().next();
                if let Some(signal) = first_signal {
                    // We are on the iterator's thread, not in a signal callback.
                    PARENT_SHUTTING_DOWN.store(true, Ordering::Release);
                    let started = Instant::now();
                    let mut term_sent = false;
                    drive_parent_shutdown(
                        signal == libc::SIGHUP,
                        || started.elapsed(),
                        || signals.pending().next().is_some(),
                        thread::sleep,
                        |force| {
                            // A group ID must remain registered while signalled.
                            let groups = match signal_registry.try_lock() {
                                Ok(groups) => groups,
                                Err(std::sync::TryLockError::Poisoned(error)) => error.into_inner(),
                                Err(std::sync::TryLockError::WouldBlock) => return false,
                            };
                            if groups.is_empty() {
                                return true;
                            }
                            if force || !term_sent {
                                let child_signal = if force { libc::SIGKILL } else { libc::SIGTERM };
                                for group in groups.iter().copied() {
                                    signal_process_group_direct(group as u32, child_signal);
                                }
                                term_sent = true;
                            }
                            force
                        },
                    );
                    let _ = signal_hook::low_level::emulate_default_handler(signal);
                    // A competing handler must not keep the parent alive.
                    unsafe { libc::_exit(128 + signal) }
                }
            })
            .map_err(|error| format!("failed to start shutdown signal handler: {error}"))?;
        Ok(registry)
    });
    result
        .as_ref()
        .map(|_| ())
        .map_err(|error| SupervisorError::Message(error.clone()))
}

#[cfg(unix)]
fn drive_parent_shutdown(
    mut force: bool,
    mut elapsed: impl FnMut() -> Duration,
    mut repeated_signal: impl FnMut() -> bool,
    mut sleep: impl FnMut(Duration),
    mut step: impl FnMut(bool) -> bool,
) {
    const POLL: Duration = Duration::from_millis(20);
    loop {
        let now = elapsed();
        force |= repeated_signal() || now >= DESKTOP_PROCESS_GROUP_GRACE;
        if step(force) || now >= PARENT_SHUTDOWN_BUDGET {
            break;
        }
        let deadline = if force {
            PARENT_SHUTDOWN_BUDGET
        } else {
            DESKTOP_PROCESS_GROUP_GRACE
        };
        sleep(POLL.min(deadline.saturating_sub(now)));
    }
}

#[cfg(all(test, unix))]
mod parent_shutdown_tests {
    use super::*;
    use std::cell::Cell;

    fn simulate(
        drain_at: Option<Duration>,
        repeat_at: Option<Duration>,
        locked: bool,
    ) -> (Duration, Vec<(Duration, bool)>) {
        let now = Cell::new(Duration::ZERO);
        let mut actions = Vec::new();
        drive_parent_shutdown(
            false,
            || now.get(),
            || repeat_at.is_some_and(|at| now.get() >= at),
            |delta| now.set(now.get() + delta),
            |force| {
                if locked {
                    return false;
                }
                if drain_at.is_some_and(|at| now.get() >= at) {
                    return true;
                }
                if actions.is_empty() || force {
                    actions.push((now.get(), force));
                }
                force
            },
        );
        (now.get(), actions)
    }

    #[test]
    fn parent_signal_gives_a_draining_group_term_only() {
        let drained = Duration::from_millis(40);
        assert_eq!(
            simulate(Some(drained), None, false),
            (drained, vec![(Duration::ZERO, false)])
        );
    }

    #[test]
    fn parent_signal_escalates_after_grace_or_a_second_signal() {
        let repeat = Duration::from_millis(40);
        for (second, expected) in [(None, DESKTOP_PROCESS_GROUP_GRACE), (Some(repeat), repeat)] {
            assert_eq!(
                simulate(None, second, false),
                (expected, vec![(Duration::ZERO, false), (expected, true)])
            );
        }
    }

    #[test]
    fn parent_signal_stops_waiting_if_the_registry_stays_busy() {
        assert_eq!(simulate(None, None, true), (PARENT_SHUTDOWN_BUDGET, vec![]));
    }
}

#[cfg(unix)]
fn register_process_group(process_group: u32) -> Result<(), SupervisorError> {
    let registry = PROCESS_GROUP_REGISTRY
        .get()
        .and_then(|result| result.as_ref().ok())
        .ok_or_else(|| {
            SupervisorError::Message("parent signal handlers are not installed".to_string())
        })?;
    let mut groups = registry
        .lock()
        .map_err(|_| SupervisorError::Message("process-group registry was poisoned".to_string()))?;
    if PARENT_SHUTTING_DOWN.load(Ordering::Acquire) {
        return Err(SupervisorError::Message("parent is shutting down".to_string()));
    }
    groups.insert(process_group as libc::pid_t);
    Ok(())
}

#[cfg(unix)]
fn unregister_process_group(process_group: libc::pid_t) {
    if let Some(Ok(registry)) = PROCESS_GROUP_REGISTRY.get() {
        // Serialize removal with the shutdown handler before releasing the
        // leader's PID. Poisoning must not silently skip unregistering.
        registry.lock().unwrap_or_else(|error| error.into_inner())
            .remove(&process_group);
    }
}

/// Notified whenever a supervised child is spawned or reaped, with the
/// identity an outside observer needs to find that process again.
///
/// Separate from `EventSink` because lifecycle events describe STATE
/// (`Starting`, `Ready`, `Exited`) for the UI, while this describes IDENTITY
/// (pid, pgid, port) for cleanup. The supervisor restarts children on its
/// own, so a caller that recorded a pid once from `start_on_port`'s return
/// value would be holding a stale pid after the first crash-restart; this
/// fires on every spawn and every reap, including restarts.
///
/// Deliberately knows nothing about run leases or Tauri: the supervisor is
/// generic process-supervision machinery and should not grow a dependency on
/// where the app happens to store its state.
pub trait ProcessObserver: Send + Sync {
    /// A child has just been spawned. `pgid` is `None` when the spec did not
    /// ask for its own process group.
    fn spawned(&self, label: &str, pid: u32, pgid: Option<i32>, port: u16);
    /// A child has exited and been reaped; anything recorded for it under
    /// `label` is now stale.
    fn reaped(&self, label: &str);
}

/// Default observer for callers that do not want the notifications.
struct NoopObserver;

impl ProcessObserver for NoopObserver {
    fn spawned(&self, _label: &str, _pid: u32, _pgid: Option<i32>, _port: u16) {}
    fn reaped(&self, _label: &str) {}
}

pub struct Supervisor {
    spec: ProcessSpec,
    sink: Arc<dyn EventSink>,
    observer: Arc<dyn ProcessObserver>,
}

impl Supervisor {
    pub fn new<S>(spec: ProcessSpec, sink: S) -> Self
    where
        S: EventSink + 'static,
    {
        Self {
            spec,
            sink: Arc::new(sink),
            observer: Arc::new(NoopObserver),
        }
    }

    /// Watch this supervisor's spawns and reaps. Used to keep an on-disk run
    /// lease in step with the process that is actually running.
    pub fn with_observer<O>(mut self, observer: O) -> Self
    where
        O: ProcessObserver + 'static,
    {
        self.observer = Arc::new(observer);
        self
    }

    pub fn with_tauri_events(spec: ProcessSpec, app: AppHandle) -> Self {
        Self::new(spec, TauriEventSink::new(app))
    }

    /// Allocate the loopback port, then reuse it for every restart after the
    /// process was ready. Readiness and a `{port}` environment value both
    /// resolve from this same allocation. Before the first readiness, a retry
    /// moves to a free port if another program took this one: the caller
    /// learns the port only from the returned handle.
    pub fn start(self) -> Result<SupervisorHandle, SupervisorError> {
        self.start_on_port(None)
    }

    /// Same as `start`, but tries `preferred_port` (and its adjacent port, if
    /// the spec needs one) first, falling back to a freshly allocated port
    /// when the preferred one is unavailable -- for example another process
    /// has since bound it, or it was never freed in time after the previous
    /// occupant stopped. Used to keep a sidecar's port stable across a
    /// stack-level restart (a new `Supervisor` each time) rather than only
    /// across this supervisor's own internal crash-restarts, which already
    /// reuse the one port allocated in `start`. `None` behaves exactly like
    /// `start`. The fallback is silent here: a caller whose port matters
    /// outside the app must compare `SupervisorHandle::port` with the port it
    /// asked for and report a difference (see `crate::console_port`).
    pub fn start_on_port(
        self,
        preferred_port: Option<u16>,
    ) -> Result<SupervisorHandle, SupervisorError> {
        #[cfg(unix)]
        if self.spec.process_group {
            install_parent_signal_handlers()?;
        }
        let adjacent = spec_requires_adjacent_port(&self.spec);
        // An owner-pinned port (self.spec.requested_port) always wins over a
        // best-effort restart-stability hint (preferred_port): a pin exists
        // so an external reverse proxy has a stable, known target, and must
        // fail loudly rather than silently reallocate elsewhere (see
        // allocate_loopback_port's doc comment). preferred_port only applies
        // when nothing is pinned.
        let port = pick_loopback_port(adjacent, self.spec.requested_port, preferred_port)?;
        // A port the caller named may already be known elsewhere: the server
        // is told the console's port before the console starts. Its retries
        // stay on that port and wait for the other program to let go.
        let may_move = self.spec.requested_port.is_none() && preferred_port != Some(port);
        let state = Arc::new(SupervisorState::new());
        let (ready_sender, ready_receiver) = mpsc::channel();
        let thread_state = Arc::clone(&state);
        let thread_sink = Arc::clone(&self.sink);
        let thread_observer = Arc::clone(&self.observer);
        let spec = self.spec;
        let stop_budget = spec.stop.total;

        thread::Builder::new()
            .name(format!("{}-supervisor", spec.label))
            .spawn(move || {
                run_supervisor(
                    spec.clone(),
                    port,
                    may_move,
                    Arc::clone(&thread_state),
                    Arc::clone(&thread_sink),
                    thread_observer,
                    ready_sender,
                );
                // Before the first readiness, `start` returns the failure to
                // its caller. After it, nobody is waiting, so every end that
                // was not asked for is reported here, whatever ended it.
                if thread_state.was_ready.load(Ordering::Acquire)
                    && !thread_state.stopping.load(Ordering::Acquire)
                {
                    emit(&spec, &thread_sink, LifecycleState::GaveUp);
                }
            })
            .map_err(SupervisorError::Io)?;

        match ready_receiver.recv() {
            Ok(Ok(port)) => Ok(SupervisorHandle {
                state,
                port,
                stop_budget,
            }),
            Ok(Err(error)) => Err(error),
            Err(_) => Err(SupervisorError::Message(
                "supervisor stopped before reporting readiness".to_string(),
            )),
        }
    }
}

pub struct SupervisorHandle {
    state: Arc<SupervisorState>,
    port: u16,
    stop_budget: Duration,
}

impl SupervisorHandle {
    pub fn port(&self) -> u16 {
        self.port
    }

    /// The supervisor thread is done: its process is not running and will not
    /// be started again.
    pub(crate) fn has_ended(&self) -> bool {
        self.state.finished.lock().is_ok_and(|finished| *finished)
    }

    /// Request graceful shutdown and wait until the supervisor has reaped its
    /// child and emitted `stopped`, bounded by the process stop policy.
    pub fn stop(&self) -> Result<(), SupervisorError> {
        self.stop_until(Instant::now() + self.stop_budget)
    }

    /// Request shutdown and wait until the supervisor finishes or the supplied
    /// deadline expires. The deadline is also shared with the supervisor so
    /// its child and process-group waits use the same bound.
    pub fn stop_until(&self, deadline: Instant) -> Result<(), SupervisorError> {
        let deadline = deadline.min(Instant::now() + self.stop_budget);
        if self.state.stop_wait_expired.load(Ordering::Acquire) {
            return Err(SupervisorError::Message(
                "supervisor stop budget expired".to_string(),
            ));
        }

        if let Ok(mut stop_deadline) = self.state.stop_deadline.lock() {
            *stop_deadline = Some(
                stop_deadline
                    .map(|existing| existing.min(deadline))
                    .unwrap_or(deadline),
            );
        } else {
            return Err(SupervisorError::Message(
                "supervisor state was poisoned".to_string(),
            ));
        }
        self.state.stopping.store(true, Ordering::Release);
        let mut finished =
            self.state.finished.lock().map_err(|_| {
                SupervisorError::Message("supervisor state was poisoned".to_string())
            })?;
        while !*finished {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                self.state.stop_wait_expired.store(true, Ordering::Release);
                return Err(SupervisorError::Message(
                    "supervisor did not stop before its deadline".to_string(),
                ));
            }
            let (next_finished, timeout) = self
                .state
                .finished_signal
                .wait_timeout(finished, remaining)
                .map_err(|_| {
                    SupervisorError::Message("supervisor state was poisoned".to_string())
                })?;
            finished = next_finished;
            if timeout.timed_out() && !*finished {
                self.state.stop_wait_expired.store(true, Ordering::Release);
                return Err(SupervisorError::Message(
                    "supervisor did not stop before its deadline".to_string(),
                ));
            }
        }
        if let Some(error) = self.state.cleanup_error.lock()
            .map_err(|_| SupervisorError::Message("supervisor state was poisoned".to_string()))?
            .as_ref()
        {
            return Err(SupervisorError::Message(error.clone()));
        }
        Ok(())
    }
}

impl Drop for SupervisorHandle {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

// Only the staged server reserves this exit code; unrelated processes do not.
fn startup_disk_full_exit(label: &str, code: Option<i32>) -> bool {
    label == "reference-implementation" && code == Some(74)
}

fn run_supervisor(
    spec: ProcessSpec,
    mut port: u16,
    may_move: bool,
    state: Arc<SupervisorState>,
    sink: Arc<dyn EventSink>,
    observer: Arc<dyn ProcessObserver>,
    ready_sender: mpsc::Sender<Result<u16, SupervisorError>>,
) {
    let mut restart_count = 0;
    let mut readiness_reported = false;
    let mut previous_exit = PREVIOUS_EXIT_OTHER;

    // A dead leader can still own live descendants. Revoke the durable
    // lease only after cleanup has confirmed the entire process tree exited.
    struct ReapGuard<'a> {
        observer: &'a Arc<dyn ProcessObserver>,
        label: &'a str,
        state: &'a SupervisorState,
    }
    impl Drop for ReapGuard<'_> {
        fn drop(&mut self) {
            let child_reaped = self.state.child.lock()
                .map(|child| child.is_none()).unwrap_or(false);
            #[cfg(unix)]
            let group_reaped = self.state.process_group_id.lock()
                .map(|group| group.is_none()).unwrap_or(false);
            #[cfg(not(unix))]
            let group_reaped = true;
            if child_reaped && group_reaped {
                self.observer.reaped(self.label);
            }
        }
    }
    let _reap_guard = ReapGuard {
        observer: &observer,
        label: &spec.label,
        state: &state,
    };

    loop {
        if state.stopping.load(Ordering::Acquire) {
            emit_stopped(&spec, &state, &sink);
            if !readiness_reported {
                let _ = ready_sender.send(Err(SupervisorError::Message("supervisor stopped before readiness".to_string())));
            }
            state.finish();
            return;
        }

        emit(&spec, &sink, LifecycleState::Starting);
        let spawned = match spawn_process(&spec, port, previous_exit) {
            Ok(spawned) => spawned,
            Err(error) => {
                if !readiness_reported && matches!(&error, SupervisorError::Io(io) if io.kind() == io::ErrorKind::StorageFull) {
                    let _ = ready_sender.send(Err(SupervisorError::DiskFull));
                    state.finish();
                    return;
                }
                if !schedule_restart(
                    &spec,
                    &state,
                    &sink,
                    &mut restart_count,
                    &format!("spawn failed: {error}"),
                ) {
                    if !readiness_reported {
                        let _ = ready_sender
                            .send(Err(SupervisorError::Message(format!("failed to spawn {}: {error}", spec.label))));
                    }
                    state.finish();
                    return;
                }
                continue;
            }
        };

        let spawned_pid = spawned.child.id();
        if let Ok(mut child) = state.child.lock() {
            *child = Some(spawned.child);
            #[cfg(unix)]
            if let Ok(mut process_group_id) = state.process_group_id.lock() {
                *process_group_id = spawned.process_group_id;
            }
        } else {
            let _ = ready_sender.send(Err(SupervisorError::Message("supervisor state was poisoned".to_string())));
            state.finish();
            return;
        }

        // Announce identity as soon as the child exists, before readiness:
        // a process that spawns and then hangs without ever becoming ready
        // is exactly the kind that gets left behind, so it must be
        // recoverable too. Fires again after every crash-restart, because
        // each restart is a new pid.
        #[cfg(unix)]
        let spawned_pgid = spawned.process_group_id.map(|pgid| pgid as i32);
        #[cfg(not(unix))]
        let spawned_pgid = None;
        observer.spawned(&spec.label, spawned_pid, spawned_pgid, port);

        let readiness = wait_for_readiness(&spec.readiness, port, &state, &spawned.stdout_lines);
        let readiness_failure = match readiness {
            ReadinessOutcome::Ready => {
                emit(&spec, &sink, LifecycleState::Ready);
                if !readiness_reported {
                    let _ = ready_sender.send(Ok(port));
                    readiness_reported = true;
                    state.was_ready.store(true, Ordering::Release);
                }
                if monitor_ready_process(&spec, &state, &sink, &mut restart_count) {
                    previous_exit = PREVIOUS_EXIT_SELF;
                    continue;
                }
                state.finish();
                return;
            }
            ReadinessOutcome::Exited(status) => {
                previous_exit = PREVIOUS_EXIT_SELF;
                if let Err(error) = stop_current_child(&spec, &state) {
                    let _ = ready_sender.send(Err(SupervisorError::Message(format!("failed to clean up {}: {error}", spec.label))));
                    log::error!("[{}] failed to clean up exited process tree: {error}", spec.label);
                    state.finish();
                    return;
                }
                let (stdout_tail, stderr_tail) = spawned.output.drain();
                log_exit_before_readiness(&spec.label, Some(&status), &stdout_tail, &stderr_tail);
                emit(
                    &spec,
                    &sink,
                    LifecycleState::Exited {
                        code: status.code(),
                    },
                );
                if !readiness_reported && startup_disk_full_exit(&spec.label, status.code()) {
                    let _ = ready_sender.send(Err(SupervisorError::DiskFull));
                    state.finish();
                    return;
                }
                format!("{} exited before readiness ({status})", spec.label)
            }
            ReadinessOutcome::Failed(message) => {
                previous_exit = PREVIOUS_EXIT_OTHER;
                log::error!("[{}] {}", spec.label, message);
                match stop_current_child(&spec, &state) {
                    Ok(Some(status)) => emit(
                        &spec,
                        &sink,
                        LifecycleState::Exited {
                            code: status.code(),
                        },
                    ),
                    Ok(None) => {}
                    Err(error) => {
                        log::error!("[{}] failed to stop after readiness timeout: {error}", spec.label);
                        let _ = ready_sender.send(Err(SupervisorError::Message(format!("failed to clean up {}: {error}", spec.label))));
                        state.finish();
                        return;
                    }
                }
                format!("{}: {message}", spec.label)
            }
            ReadinessOutcome::StopRequested => {
                let _ = stop_current_child(&spec, &state);
                emit_stopped(&spec, &state, &sink);
                if !readiness_reported {
                    let _ =
                        ready_sender.send(Err(SupervisorError::Message("supervisor stopped before readiness".to_string())));
                }
                state.finish();
                return;
            }
        };

        if state.stopping.load(Ordering::Acquire) {
            emit_stopped(&spec, &state, &sink);
            if !readiness_reported {
                let _ = ready_sender.send(Err(SupervisorError::Message("supervisor stopped before readiness".to_string())));
            }
            state.finish();
            return;
        }

        if !schedule_restart(&spec, &state, &sink, &mut restart_count, "readiness failed") {
            if !readiness_reported {
                let _ = ready_sender.send(Err(SupervisorError::Message(readiness_failure)));
            }
            state.finish();
            return;
        }
        // The port was free when it was chosen, but the child binds it seconds
        // later, and another program can take it in between.
        if !readiness_reported && may_move {
            match pick_loopback_port(spec_requires_adjacent_port(&spec), None, Some(port)) {
                Ok(next) if next != port => {
                    log::warn!("[{}] port {port} was taken before the first start; trying {next}", spec.label);
                    port = next;
                }
                Ok(_) => {}
                Err(error) => log::error!("[{}] no other port to try: {error}", spec.label),
            }
        }
    }
}

fn monitor_ready_process(
    spec: &ProcessSpec,
    state: &SupervisorState,
    sink: &Arc<dyn EventSink>,
    restart_count: &mut u32,
) -> bool {
    let ready_since = Instant::now();
    loop {
        if state.stopping.load(Ordering::Acquire) {
            match stop_current_child(spec, state) {
                Ok(Some(status)) => emit(
                    spec,
                    sink,
                    LifecycleState::Exited {
                        code: status.code(),
                    },
                ),
                Ok(None) => {}
                Err(error) => log::error!("[{}] stop failed: {error}", spec.label),
            }
            emit_stopped(spec, state, sink);
            return false;
        }

        match poll_child_exit(state) {
            Ok(Some(status)) => {
                if let Err(error) = stop_current_child(spec, state) {
                    log::error!("[{}] failed to clean up exited process tree: {error}", spec.label);
                    return false;
                }
                emit(
                    spec,
                    sink,
                    LifecycleState::Exited {
                        code: status.code(),
                    },
                );
                if matches!(spec.restart, RestartPolicy::Bounded { reset_after, .. }
                    if ready_since.elapsed() >= reset_after)
                {
                    *restart_count = 0;
                }
                if !schedule_restart(spec, state, sink, restart_count, "process exited") {
                    return false;
                }
                return true;
            }
            Ok(None) => thread::sleep(READINESS_POLL_INTERVAL),
            Err(error) => {
                log::error!("[{}] failed to inspect child: {error}", spec.label);
                return false;
            }
        }
    }
}

fn schedule_restart(
    spec: &ProcessSpec,
    state: &SupervisorState,
    sink: &Arc<dyn EventSink>,
    restart_count: &mut u32,
    reason: &str,
) -> bool {
    let (max, backoff) = match spec.restart {
        RestartPolicy::Never => return false,
        RestartPolicy::Bounded { max, backoff, .. } => (max, backoff),
    };
    if *restart_count >= max || state.stopping.load(Ordering::Acquire) {
        log::error!(
            "[{}] not restarting after {} ({restart_count}/{max})",
            spec.label,
            reason
        );
        return false;
    }

    *restart_count += 1;
    emit(spec, sink, LifecycleState::Restarting);
    let deadline = Instant::now() + backoff;
    while Instant::now() < deadline {
        if state.stopping.load(Ordering::Acquire) {
            return false;
        }
        thread::sleep(
            READINESS_POLL_INTERVAL.min(deadline.saturating_duration_since(Instant::now())),
        );
    }
    true
}

fn emit(spec: &ProcessSpec, sink: &Arc<dyn EventSink>, state: LifecycleState) {
    sink.emit(ProcessLifecycleEvent {
        label: spec.label.clone(),
        state,
    });
}

fn emit_stopped(spec: &ProcessSpec, state: &SupervisorState, sink: &Arc<dyn EventSink>) {
    if state.stopping.load(Ordering::Acquire) {
        emit(spec, sink, LifecycleState::Stopped);
    }
}

struct SpawnedProcess {
    child: Child,
    stdout_lines: mpsc::Receiver<String>,
    output: CapturedOutput,
    #[cfg(unix)]
    process_group_id: Option<libc::pid_t>,
    /// Write end of the child's stdin pipe. Never written to; held open for as
    /// long as this value lives, so the child sees EOF only when the app
    /// closes it or dies. See `PARENT_LIFELINE_ENV`.
    #[allow(dead_code)] // held for its Drop, not read
    lifeline: Option<ChildStdin>,
    /// Windows: the kernel kills the child's process tree when this closes.
    #[cfg(windows)]
    #[allow(dead_code)] // held for its Drop, not read
    job: Option<windows_job::KillOnCloseJob>,
}

/// Set on every sidecar to arm its parent lifeline: the sidecar exits when its
/// stdin reaches EOF. `scripts/parent-lifeline.mjs` reads it.
const PARENT_LIFELINE_ENV: &str = "PDPP_PARENT_LIFELINE";
const PARENT_LIFELINE_STDIN: &str = "stdin";

/// Tells a sidecar how the one before it ended. The server uses it to tell a
/// crash from a close, and holds back the source whose sync crashed it.
const PREVIOUS_EXIT_ENV: &str = "PDPP_PREVIOUS_EXIT";
/// It ended while the app still wanted it running.
const PREVIOUS_EXIT_SELF: &str = "self";
/// Anything else: the app stopped it, or this is the first start since the
/// app opened or was told to try again, and nothing here saw how the last one
/// ended.
const PREVIOUS_EXIT_OTHER: &str = "other";

const OUTPUT_TAIL_LINES: usize = 40;
const OUTPUT_LINE_MAX_BYTES: usize = 8 * 1024;
const OUTPUT_STREAM_MAX_BYTES: usize = 64 * 1024;
const OUTPUT_READ_BUFFER_BYTES: usize = 4 * 1024;
const OUTPUT_DRAIN_DEADLINE: Duration = Duration::from_millis(300);
const OUTPUT_TRUNCATED_MARKER: &str = "[line truncated; contents hidden]";

#[derive(Default)]
struct CapturedOutput {
    stdout: Arc<Mutex<OutputTail>>,
    stderr: Arc<Mutex<OutputTail>>,
    readers: Vec<thread::JoinHandle<()>>,
}

impl CapturedOutput {
    fn drain(self) -> (Vec<String>, Vec<String>) {
        // A descendant can inherit a pipe and keep it open after the leader
        // exits. Wait briefly for ordinary EOF, then detach unfinished readers
        // and report the output captured so far instead of hanging startup.
        let deadline = Instant::now() + OUTPUT_DRAIN_DEADLINE;
        while self.readers.iter().any(|reader| !reader.is_finished()) {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            thread::sleep(Duration::from_millis(5).min(remaining));
        }
        for reader in self.readers {
            if reader.is_finished() {
                let _ = reader.join();
            }
        }
        (tail_snapshot(&self.stdout), tail_snapshot(&self.stderr))
    }
}

#[derive(Default)]
struct OutputTail {
    lines: VecDeque<String>,
    bytes: usize,
}

impl OutputTail {
    fn push(&mut self, line: String) {
        let line_bytes = line.len().saturating_add(1);
        if line_bytes > OUTPUT_STREAM_MAX_BYTES {
            return;
        }
        while self.lines.len() >= OUTPUT_TAIL_LINES
            || self.bytes.saturating_add(line_bytes) > OUTPUT_STREAM_MAX_BYTES
        {
            let Some(removed) = self.lines.pop_front() else {
                break;
            };
            self.bytes = self.bytes.saturating_sub(removed.len().saturating_add(1));
        }
        self.bytes = self.bytes.saturating_add(line_bytes);
        self.lines.push_back(line);
    }
}

fn append_tail(tail: &Mutex<OutputTail>, line: String) {
    if let Ok(mut tail) = tail.lock() {
        tail.push(line);
    }
}

fn tail_snapshot(tail: &Mutex<OutputTail>) -> Vec<String> {
    tail.lock()
        .map(|tail| tail.lines.iter().cloned().collect())
        .unwrap_or_default()
}

fn log_exit_before_readiness(
    label: &str,
    status: Option<&ExitStatus>,
    stdout_tail: &[String],
    stderr_tail: &[String],
) {
    log::error!(
        "{}",
        exit_before_readiness_message(label, status, stdout_tail, stderr_tail)
    );
}

fn exit_before_readiness_message(
    label: &str,
    status: Option<&ExitStatus>,
    stdout_tail: &[String],
    stderr_tail: &[String],
) -> String {
    let stdout = if stdout_tail.is_empty() {
        "(empty)".to_string()
    } else {
        stdout_tail.join("\n")
    };
    let stderr = if stderr_tail.is_empty() {
        "(empty)".to_string()
    } else {
        stderr_tail.join("\n")
    };
    format!(
        "[{}] exited before readiness: exit_code={:?}; stdout tail:\n{}\nstderr tail:\n{}",
        label,
        status.and_then(ExitStatus::code),
        stdout,
        stderr
    )
}

fn redact_child_output(line: &str, secrets: &[String]) -> String {
    let mut redacted = redact_bearer_values(&redact_labeled_values(line));
    for secret in secrets {
        if secret.len() >= 4 {
            redacted = redacted.replace(secret, "[REDACTED]");
        }
    }
    truncate_output_line(redacted, false)
}

fn redact_labeled_values(value: &str) -> String {
    const SENSITIVE_LABELS: [&str; 18] = [
        "credentialEncryptionKey",
        "databaseEncryptionKey",
        "ownerCredentialRevealProof",
        "setupToken",
        "access_token",
        "accessToken",
        "refresh_token",
        "refreshToken",
        "set-cookie",
        "proxy-authorization",
        "authorization",
        "cookie",
        "password",
        "passwd",
        "secret",
        "apiKey",
        "token",
        "key",
    ];
    let mut bytes = value.as_bytes().to_vec();
    let mut scan = 0;
    while scan < bytes.len() {
        let mut found = None;
        for label in SENSITIVE_LABELS {
            let label_bytes = label.as_bytes();
            let Some(end) = scan.checked_add(label_bytes.len()) else {
                continue;
            };
            if end > bytes.len()
                || !bytes[scan..end].eq_ignore_ascii_case(label_bytes)
                || (scan > 0 && is_label_byte(bytes[scan - 1]))
            {
                continue;
            }
            let json_key = scan > 0
                && bytes[scan - 1] == b'"'
                && bytes.get(end) == Some(&b'"');
            let mut separator = end;
            if bytes.get(separator) == Some(&b'"') || bytes.get(separator) == Some(&b'\'') {
                separator += 1;
            }
            while bytes.get(separator).is_some_and(u8::is_ascii_whitespace) {
                separator += 1;
            }
            if bytes.get(separator) != Some(&b':') && bytes.get(separator) != Some(&b'=') {
                continue;
            }
            let json_member = json_key && bytes.get(separator) == Some(&b':');
            let mut start = separator + 1;
            while bytes.get(start).is_some_and(u8::is_ascii_whitespace) {
                start += 1;
            }
            let quote = bytes
                .get(start)
                .copied()
                .filter(|byte| *byte == b'"' || *byte == b'\'');
            let redact_to_line_end = matches!(
                label.to_ascii_lowercase().as_str(),
                "authorization" | "proxy-authorization" | "cookie" | "set-cookie"
            );
            if redact_to_line_end && json_member && quote == Some(b'"') {
                start += 1;
                let mut end_value = start;
                while end_value < bytes.len() {
                    if bytes[end_value] == b'\\' {
                        end_value = (end_value + 2).min(bytes.len());
                    } else if bytes[end_value] == b'"' {
                        break;
                    } else {
                        end_value += 1;
                    }
                }
                found = Some((start, end_value));
                break;
            } else if redact_to_line_end {
                found = Some((start, bytes.len()));
                break;
            } else {
                let mut end_value = start;
                if let Some(quote) = quote {
                    start += 1;
                    end_value = start;
                    while end_value < bytes.len() {
                        if bytes[end_value] == b'\\' {
                            end_value = (end_value + 2).min(bytes.len());
                        } else if bytes[end_value] == quote {
                            break;
                        } else {
                            end_value += 1;
                        }
                    }
                } else {
                    while end_value < bytes.len()
                        && !bytes[end_value].is_ascii_whitespace()
                        && !b",}] ;".contains(&bytes[end_value])
                    {
                        end_value += 1;
                    }
                }
                found = Some((start, end_value));
                break;
            }
        }
        if let Some((start, end)) = found {
            bytes.splice(start..end, b"[REDACTED]".iter().copied());
            scan = start + "[REDACTED]".len();
        } else {
            scan += 1;
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

fn is_label_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

fn is_secret_environment_key(key: &OsStr) -> bool {
    let key = key.to_string_lossy().to_ascii_lowercase();
    [
        "password",
        "token",
        "secret",
        "credential",
        "encryption_key",
        "reveal_proof",
    ]
    .iter()
    .any(|sensitive| key.contains(sensitive))
}

fn redact_bearer_values(value: &str) -> String {
    const CREDENTIAL_SCHEMES: [&[u8]; 2] = [b"bearer", b"basic"];
    let mut bytes = value.as_bytes().to_vec();
    let mut scan = 0;
    while scan < bytes.len() {
        let Some(scheme) = CREDENTIAL_SCHEMES.iter().find(|scheme| {
            let end = scan + scheme.len();
            end <= bytes.len()
                && bytes[scan..end].eq_ignore_ascii_case(scheme)
                && (scan == 0 || !is_label_byte(bytes[scan - 1]))
        }) else {
            scan += 1;
            continue;
        };
        let end_scheme = scan + scheme.len();
        let mut start = end_scheme;
        if bytes.get(start).is_some_and(u8::is_ascii_whitespace) {
            while bytes.get(start).is_some_and(u8::is_ascii_whitespace) {
                start += 1;
            }
            let mut end = start;
            while end < bytes.len()
                && !bytes[end].is_ascii_whitespace()
                && !b"\"' ,}];".contains(&bytes[end])
            {
                end += 1;
            }
            if end > start {
                bytes.splice(start..end, b"[REDACTED]".iter().copied());
                scan = start + "[REDACTED]".len();
                continue;
            }
        }
        scan = end_scheme;
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

fn truncate_output_line(mut line: String, truncated: bool) -> String {
    if truncated {
        let limit = OUTPUT_LINE_MAX_BYTES.saturating_sub(OUTPUT_TRUNCATED_MARKER.len());
        let mut end = limit.min(line.len());
        while !line.is_char_boundary(end) {
            end -= 1;
        }
        line.truncate(end);
        line.push(' ');
        line.push_str(OUTPUT_TRUNCATED_MARKER);
    } else if line.len() > OUTPUT_LINE_MAX_BYTES {
        let mut end = OUTPUT_LINE_MAX_BYTES;
        while !line.is_char_boundary(end) {
            end -= 1;
        }
        line.truncate(end);
    }
    line
}

fn read_bounded_output_line(reader: &mut impl BufRead) -> io::Result<Option<String>> {
    let mut bytes = Vec::with_capacity(OUTPUT_LINE_MAX_BYTES);
    let mut truncated = false;
    loop {
        let (consume, newline, at_eof) = {
            let available = reader.fill_buf()?;
            if available.is_empty() {
                (0, false, true)
            } else {
                let newline_at = available.iter().position(|byte| *byte == b'\n');
                let data_len = newline_at.unwrap_or(available.len());
                let remaining = OUTPUT_LINE_MAX_BYTES.saturating_sub(bytes.len());
                let keep = data_len.min(remaining);
                bytes.extend_from_slice(&available[..keep]);
                truncated |= data_len > keep;
                (
                    newline_at.map_or(available.len(), |index| index + 1),
                    newline_at.is_some(),
                    false,
                )
            }
        };
        if at_eof {
            if bytes.is_empty() && !truncated {
                return Ok(None);
            }
            let line = String::from_utf8_lossy(&bytes).into_owned();
            return Ok(Some(if truncated {
                OUTPUT_TRUNCATED_MARKER.to_string()
            } else {
                truncate_output_line(line, false)
            }));
        }
        reader.consume(consume);
        if newline {
            let line = String::from_utf8_lossy(&bytes).into_owned();
            return Ok(Some(if truncated {
                // Do not retain a prefix of a potentially sensitive value from
                // an overlong line; preserve only the fact that it was long.
                OUTPUT_TRUNCATED_MARKER.to_string()
            } else {
                truncate_output_line(line, false)
            }));
        }
    }
}

fn spawn_process(
    spec: &ProcessSpec,
    port: u16,
    previous_exit: &str,
) -> Result<SpawnedProcess, SupervisorError> {
    let mut command = Command::new(&spec.program);
    command
        .args(&spec.args)
        // A pipe the supervisor never writes to: the lifeline. The kernel
        // closes our end when the app dies however it dies, which is the one
        // parent-death signal that exists on every OS.
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(cwd) = &spec.cwd {
        command.current_dir(cwd);
    }

    let environment = if spec.env.clear {
        command.env_clear();
        #[cfg(windows)]
        {
            windows_child_environment(std::env::vars_os(), &spec.env.vars)
        }
        #[cfg(not(windows))]
        {
            spec.env.vars.clone()
        }
    } else {
        spec.env.vars.clone()
    };
    for (key, value) in &environment {
        command.env(key, render_port(value, port));
    }
    // After the loop, so it is set whether or not the environment is cleared
    // and cannot be overridden by the spec.
    command.env(PARENT_LIFELINE_ENV, PARENT_LIFELINE_STDIN);
    command.env(PREVIOUS_EXIT_ENV, previous_exit);

    #[cfg(unix)]
    if spec.process_group {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }

    // Kernel-delivered backstop: make sure this child cannot outlive the
    // app even when the app is SIGKILLed, OOM-killed, or segfaults --
    // scenarios install_parent_signal_handlers() above cannot cover, since
    // that is a *catchable*-signal handler on the app's own process. See
    // ai/research/desktop-app-packaging/orphaned-sidecar-processes-need-kernel-level-lifecycle-ownership-not-just-a-catchable-signal-handler-2026.md.
    //
    // This is safe against the thread-scoped PDEATHSIG trap (verified with
    // a two-arm C harness on this machine -- see the
    // project_pdeathsig_thread_trap memory note): PDEATHSIG fires when the
    // *spawning thread* exits, not the process. The thread that calls
    // `command.spawn()` here is `run_supervisor`'s `{label}-supervisor`
    // thread, which does not return after spawning -- it immediately
    // enters `wait_for_readiness`/`monitor_ready_process`'s poll loop and
    // stays parked there for the child's entire supervised lifetime,
    // across restarts (the same thread loops, it is never re-spawned per
    // restart). That thread only terminates when the child has already
    // exited/been stopped, or when the whole app process (all its threads,
    // including this one) is torn down together -- which is exactly the
    // case this backstop exists to catch. It is deliberately NOT installed
    // from a short-lived, fire-and-forget spawn helper thread, which is
    // the shape that was proven to kill healthy children.
    // PR_SET_PDEATHSIG is a Linux-only prctl() operation -- it does not
    // exist in the libc crate's macOS/BSD bindings (Darwin has no prctl()
    // syscall at all), so this backstop is gated on target_os = "linux",
    // not the broader cfg(unix) every other Unix-wide branch in this file
    // uses. macOS/Windows still get the userspace SIGTERM/SIGINT/SIGHUP
    // handler (install_parent_signal_handlers) and the process-group
    // SIGTERM/SIGKILL escalation on normal shutdown; they just lack this
    // specific kernel-level SIGKILL/OOM/segfault backstop. They rely on the
    // stdin lifeline above instead (PARENT_LIFELINE_ENV), which the sidecar
    // acts on while it is running.
    //
    // PDEATHSIG covers only this direct child: the kernel clears it across
    // fork(), so a grandchild is not covered. A program that forks the real
    // server (a launcher script) must exec it instead, as the staged
    // `launch.mjs` files do on Linux (`process.execve`); otherwise the
    // grandchild outlives a SIGKILLed app and keeps its port.
    #[cfg(target_os = "linux")]
    unsafe {
        use std::os::unix::process::CommandExt;
        command.pre_exec(|| {
            // Runs in the forked child, before exec -- must stick to
            // async-signal-safe calls only (raw syscalls, no allocation).
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) != 0 {
                // Setting PDEATHSIG itself failed (should not happen on
                // Linux for an unprivileged, non-setuid exec target).
                // Fail closed: without this backstop the child could
                // become an unkillable-by-us orphan, so refuse to exec
                // rather than run unprotected.
                return Err(io::Error::last_os_error());
            }
            // TOCTOU guard: if the real parent (or the long-lived thread
            // above) already died in the narrow window between fork() and
            // the prctl() call landing, PR_SET_PDEATHSIG is a documented
            // no-op for that case (per man 2 pr_set_pdeathsig: "If the
            // parent thread ... have already terminated by the time of
            // the PR_SET_PDEATHSIG operation, then no parent-death signal
            // is sent"). Re-check directly: if our parent is already PID 1
            // (i.e. we were reparented before the signal could be armed),
            // exit immediately instead of running as a silent orphan.
            // This narrows, but cannot fully close, the race -- see the
            // PR description / report for the honest bound on its size.
            if libc::getppid() == 1 {
                libc::_exit(1);
            }
            Ok(())
        });
    }

    let mut child = command.spawn()?;
    let lifeline = child.stdin.take();
    // Kernel backstop on Windows: the sidecar and everything it starts die
    // when the app's last handle to the job closes. A failure here leaves the
    // stdin lifeline as the only cover, so log it and keep going.
    #[cfg(windows)]
    let job = match windows_job::KillOnCloseJob::adopt(&child) {
        Ok(job) => Some(job),
        Err(error) => {
            log::warn!(
                "[{}] could not place the sidecar in a kill-on-close job: {error}",
                spec.label
            );
            None
        }
    };
    #[cfg(unix)]
    let process_group_id = if spec.process_group {
        match register_process_group(child.id()) {
            Ok(()) => Some(child.id() as libc::pid_t),
            Err(error) => {
                // This unregistered group still has its original unreaped leader.
                signal_process_group_direct(child.id(), libc::SIGKILL);
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
        }
    } else {
        None
    };
    let stdout = match child.stdout.take() {
        Some(stdout) => stdout,
        None => {
            #[cfg(unix)]
            cleanup_failed_spawn(spec, child, process_group_id);
            #[cfg(not(unix))]
            {
                let _ = child.kill();
                let _ = child.wait();
            }
            return Err(SupervisorError::Message(
                "failed to pipe supervisor stdout".to_string(),
            ));
        }
    };
    let stderr = match child.stderr.take() {
        Some(stderr) => stderr,
        None => {
            #[cfg(unix)]
            cleanup_failed_spawn(spec, child, process_group_id);
            #[cfg(not(unix))]
            {
                let _ = child.kill();
                let _ = child.wait();
            }
            return Err(SupervisorError::Message(
                "failed to pipe supervisor stderr".to_string(),
            ));
        }
    };

    let (stdout_sender, stdout_lines) = mpsc::channel();
    let secrets = spec
        .env
        .vars
        .iter()
        .filter(|(key, _)| is_secret_environment_key(key))
        .filter_map(|(_, value)| value.to_str().map(str::to_owned))
        .collect::<Vec<_>>();
    let stdout_secrets = secrets.clone();
    let stderr_secrets = secrets;
    let mut output = CapturedOutput::default();
    let label = spec.label.clone();
    let stdout_tail = Arc::clone(&output.stdout);
    output.readers.push(thread::spawn(move || {
        let mut reader = BufReader::with_capacity(OUTPUT_READ_BUFFER_BYTES, stdout);
        loop {
            match read_bounded_output_line(&mut reader) {
                Ok(Some(line)) => {
                    let line = redact_child_output(&line, &stdout_secrets);
                    log::info!("[{label}] stdout: {line}");
                    append_tail(&stdout_tail, line.clone());
                    let _ = stdout_sender.send(line);
                }
                Ok(None) => break,
                Err(error) => {
                    log::warn!("[{label}] stdout read error: {error}");
                    break;
                }
            }
        }
    }));

    let label = spec.label.clone();
    let stderr_tail = Arc::clone(&output.stderr);
    output.readers.push(thread::spawn(move || {
        let mut reader = BufReader::with_capacity(OUTPUT_READ_BUFFER_BYTES, stderr);
        loop {
            match read_bounded_output_line(&mut reader) {
                Ok(Some(line)) => {
                    let line = redact_child_output(&line, &stderr_secrets);
                    log::warn!("[{label}] stderr: {line}");
                    append_tail(&stderr_tail, line);
                }
                Ok(None) => break,
                Err(error) => {
                    log::warn!("[{label}] stderr read error: {error}");
                    break;
                }
            }
        }
    }));

    Ok(SpawnedProcess {
        child,
        stdout_lines,
        output,
        #[cfg(unix)]
        process_group_id,
        lifeline,
        #[cfg(windows)]
        job,
    })
}

#[cfg(unix)]
fn cleanup_failed_spawn(spec: &ProcessSpec, child: Child, group: Option<libc::pid_t>) {
    let state = SupervisorState::new();
    *state.child.lock().unwrap() = Some(child);
    *state.process_group_id.lock().unwrap() = group;
    if let Err(error) = stop_current_child(spec, &state) {
        log::error!("failed to clean up incomplete spawn: {error}");
    }
}

fn render_port(value: &OsStr, port: u16) -> OsString {
    let Some(value) = value.to_str() else {
        return value.to_os_string();
    };
    OsString::from(render_port_string(value, port))
}

fn render_port_string(value: &str, port: u16) -> String {
    let adjacent_port = port.saturating_add(1).to_string();
    value
        .replace("{port+1}", &adjacent_port)
        .replace("{port}", &port.to_string())
}

fn spec_requires_adjacent_port(spec: &ProcessSpec) -> bool {
    spec.env
        .vars
        .values()
        .any(|value| value.to_string_lossy().contains("{port+1}"))
        || matches!(
            &spec.readiness,
            Readiness::HttpGet { url_from_port, .. }
                if url_from_port.contains("{port+1}")
        )
}

enum ReadinessOutcome {
    Ready,
    Exited(ExitStatus),
    Failed(String),
    StopRequested,
}

fn wait_for_readiness(
    readiness: &Readiness,
    port: u16,
    state: &SupervisorState,
    stdout_lines: &mpsc::Receiver<String>,
) -> ReadinessOutcome {
    let deadline = match readiness {
        Readiness::HttpGet { deadline, .. } | Readiness::StdoutMarker { deadline, .. } => {
            Instant::now() + *deadline
        }
    };

    match readiness {
        Readiness::StdoutMarker { marker, .. } => loop {
            if state.stopping.load(Ordering::Acquire) {
                return ReadinessOutcome::StopRequested;
            }
            if let Some(status) = child_exit_status(state) {
                return ReadinessOutcome::Exited(status);
            }
            if Instant::now() >= deadline {
                return ReadinessOutcome::Failed(format!(
                    "stdout marker {:?} was not seen before the deadline",
                    marker
                ));
            }
            let wait =
                READINESS_POLL_INTERVAL.min(deadline.saturating_duration_since(Instant::now()));
            match stdout_lines.recv_timeout(wait) {
                Ok(line) if line.contains(marker) => return ReadinessOutcome::Ready,
                Ok(_) | Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    // EOF can race the parent's observation of the child's
                    // exit status when the child writes and exits at once.
                    thread::sleep(READINESS_POLL_INTERVAL);
                    if let Some(status) = child_exit_status(state) {
                        return ReadinessOutcome::Exited(status);
                    }
                    return ReadinessOutcome::Failed(
                        "stdout closed before its readiness marker was seen".to_string(),
                    );
                }
            }
        },
        Readiness::HttpGet {
            url_from_port,
            host_header,
            ..
        } => {
            let url = render_port_string(url_from_port, port);
            let client = match reqwest::blocking::Client::builder()
                .timeout(READINESS_POLL_INTERVAL)
                .redirect(reqwest::redirect::Policy::none())
                .build()
            {
                Ok(client) => client,
                Err(error) => {
                    return ReadinessOutcome::Failed(format!(
                        "HTTP readiness client failed: {error}"
                    ))
                }
            };
            loop {
                if state.stopping.load(Ordering::Acquire) {
                    return ReadinessOutcome::StopRequested;
                }
                if let Some(status) = child_exit_status(state) {
                    return ReadinessOutcome::Exited(status);
                }
                if Instant::now() >= deadline {
                    return ReadinessOutcome::Failed(format!(
                        "HTTP readiness URL {url} did not respond successfully before the deadline"
                    ));
                }
                let mut request = client.get(&url);
                if let Some(host) = host_header {
                    request = request.header(reqwest::header::HOST, host);
                }
                if request
                    .send()
                    .map(|response| {
                        response.status().is_success() || response.status().is_redirection()
                    })
                    .unwrap_or(false)
                {
                    return ReadinessOutcome::Ready;
                }
                thread::sleep(
                    READINESS_POLL_INTERVAL.min(deadline.saturating_duration_since(Instant::now())),
                );
            }
        }
    }
}

// Registered Unix leaders are identity anchors, including after exit.
// WNOWAIT preserves their PID until every group signal source is detached.
fn inspect_child_exit(child: &mut Child, anchored: bool) -> io::Result<Option<ExitStatus>> {
    #[cfg(unix)]
    if anchored {
        return peek_leader_exit(child.id());
    }
    let _ = anchored;
    child.try_wait()
}

#[cfg(unix)]
fn peek_leader_exit(pid: u32) -> io::Result<Option<ExitStatus>> {
    use std::os::unix::process::ExitStatusExt;
    loop {
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let result = unsafe {
            libc::waitid(libc::P_PID, pid as libc::id_t, &mut info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT)
        };
        if result != 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted { continue; }
            return Err(error);
        }
        if unsafe { info.si_pid() } == 0 { return Ok(None); }
        let status = unsafe { info.si_status() };
        let raw = match info.si_code {
            libc::CLD_EXITED => (status & 0xff) << 8,
            libc::CLD_KILLED => status & 0x7f,
            libc::CLD_DUMPED => (status & 0x7f) | 0x80,
            _ => return Err(io::Error::other("unexpected waitid exit status")),
        };
        return Ok(Some(ExitStatus::from_raw(raw)));
    }
}

fn child_exit_status(state: &SupervisorState) -> Option<ExitStatus> {
    poll_child_exit(state).ok().flatten()
}

fn poll_child_exit(state: &SupervisorState) -> io::Result<Option<ExitStatus>> {
    let mut child_slot = state.child.lock()
        .map_err(|_| io::Error::other("supervisor child state was poisoned"))?;
    #[cfg(unix)]
    let anchored = state.process_group_id.lock()
        .map_err(|_| io::Error::other("supervisor process-group state was poisoned"))?
        .is_some();
    #[cfg(not(unix))]
    let anchored = false;
    match child_slot.as_mut() {
        Some(child) => inspect_child_exit(child, anchored),
        None => Ok(None),
    }
}

fn stop_current_child(
    spec: &ProcessSpec,
    state: &SupervisorState,
) -> io::Result<Option<ExitStatus>> {
    let result = stop_current_child_inner(spec, state);
    if let Err(error) = &result {
        *state.cleanup_error.lock().unwrap_or_else(|error| error.into_inner()) =
            Some(format!("process tree cleanup failed: {error}"));
        #[cfg(unix)]
        start_process_group_retirement(state);
    }
    result
}

#[cfg(unix)]
fn start_process_group_retirement(state: &SupervisorState) {
    if state.process_group_id.lock().unwrap_or_else(|error| error.into_inner()).is_none()
        || state.retirement_started.swap(true, Ordering::AcqRel)
    {
        return;
    }
    // A failed generation never restarts. This latch therefore bounds work
    // to one retirement worker per retained group, including repeated stops.
    let child = Arc::clone(&state.child);
    let group = Arc::clone(&state.process_group_id);
    if let Err(error) = spawn_retirement_worker(state, move || retire_process_group(&child, &group))
    {
        // Never retire inline: startup waits on a readiness channel without
        // a timeout. Keep registration and the unreaped leader even if the
        // state is dropped (Child's Drop does not reap). The sticky cleanup
        // error still reaches callers; resource exhaustion costs an anchor,
        // never a signal to a recycled process-group identity.
        log::error!("failed to spawn group retirement worker: {error}; retaining anchor");
    }
}

#[cfg(unix)]
fn spawn_retirement_worker(
    state: &SupervisorState,
    worker: impl FnOnce() + Send + 'static,
) -> io::Result<thread::JoinHandle<()>> {
    #[cfg(test)]
    if state.fail_retirement_spawn.load(Ordering::Acquire) {
        return Err(io::Error::other("injected retirement spawn failure"));
    }
    let _ = state;
    thread::Builder::new().name("sidecar-group-retirement".into()).spawn(worker)
}

#[cfg(unix)]
fn retire_process_group(
    child: &Mutex<Option<Child>>,
    group: &Mutex<Option<libc::pid_t>>,
) {
    const RETIREMENT_POLL_INTERVAL: Duration = Duration::from_millis(10);
    loop {
        {
            // Lock order: child, group, registry. No path reaps the leader
            // while its PGID remains reachable by the shutdown handler.
            let mut child = child.lock().unwrap_or_else(|error| error.into_inner());
            let mut group = group.lock().unwrap_or_else(|error| error.into_inner());
            let Some(pgid) = *group else { return };
            let Some(leader) = child.as_mut() else { return };
            let exited = matches!(peek_leader_exit(leader.id()), Ok(Some(_)));
            if let Some(Ok(registry)) = PROCESS_GROUP_REGISTRY.get() {
                let mut registry = registry.lock().unwrap_or_else(|error| error.into_inner());
                if exited && matches!(process_group_has_other_members(pgid as u32), Ok(false)) {
                    // A member hidden from the procfs scan may still exist.
                    signal_process_group_direct(pgid as u32, libc::SIGKILL);
                    registry.remove(&pgid);
                    group.take();
                    // WNOWAIT already observed exit; this cannot wait for a
                    // live leader. Keep the child on an unexpected reap error.
                    match leader.wait() {
                        Ok(_) => { child.take(); }
                        Err(error) => log::error!("failed to reap retired leader: {error}"),
                    }
                    return;
                }
                signal_process_group_direct(pgid as u32, libc::SIGKILL);
            }
        }
        thread::sleep(RETIREMENT_POLL_INTERVAL);
    }
}

fn stop_current_child_inner(
    spec: &ProcessSpec,
    state: &SupervisorState,
) -> io::Result<Option<ExitStatus>> {
    let mut child_slot = state
        .child
        .lock()
        .map_err(|_| io::Error::other("supervisor child state was poisoned"))?;
    let Some(child) = child_slot.as_mut() else {
        return Ok(None);
    };
    // Borrow, rather than take, so errors/timeouts retain both ownership
    // records. A replacement generation must never overwrite this tree.
    let status = stop_process_tree(spec, state, child)?;
    #[cfg(unix)]
    {
        let mut group = state.process_group_id.lock()
            .map_err(|_| io::Error::other("supervisor process-group state was poisoned"))?;
        if let Some(process_group) = *group {
            // The scan cannot see a member hidden by hidepid or by a
            // nondumpable process, yet we may still be able to signal it.
            // The unreaped leader still reserves this PGID, so a final
            // SIGKILL reaches only our own group.
            signal_process_group_direct(process_group as u32, libc::SIGKILL);
            unregister_process_group(process_group);
            group.take();
            // stop_process_tree only observes exit on Unix group leaders.
            // Release the PID only after the registry lock removed its PGID.
            child.wait()?;
        }
    }
    child_slot.take();
    Ok(status)
}

fn stop_process_tree(
    spec: &ProcessSpec,
    state: &SupervisorState,
    child: &mut Child,
) -> io::Result<Option<ExitStatus>> {
    let pid = child.id();
    let deadline = state
        .stop_deadline
        .lock()
        .ok()
        .and_then(|deadline| *deadline)
        .unwrap_or_else(|| Instant::now() + spec.stop.total);

    log::info!(
        "[{}] stopping process tree pid={} with a {:?} budget",
        spec.label,
        pid,
        deadline.saturating_duration_since(Instant::now())
    );

    #[cfg(unix)]
    if spec.process_group {
        log::info!("[{}] sending SIGTERM to process group {}", spec.label, pid);
        signal_process_group(pid, libc::SIGTERM);
    }

    #[cfg(not(unix))]
    if spec.process_group {
        log::warn!(
            "[{}] process_group requested, but this platform has no POSIX process-group implementation; stopping leader only",
            spec.label
        );
    }

    let graceful_deadline = deadline.min(Instant::now() + spec.stop.grace);
    if wait_for_process_tree_exit(child, pid, spec.process_group, graceful_deadline)? {
        log::info!("[{}] process tree exited after graceful stop", spec.label);
        return inspect_child_exit(child, spec.process_group);
    }

    log::warn!(
        "[{}] graceful stop exceeded {:?}; forcing process tree termination",
        spec.label,
        spec.stop.grace
    );
    #[cfg(unix)]
    if spec.process_group {
        log::info!("[{}] sending SIGKILL to process group {}", spec.label, pid);
        signal_process_group(pid, libc::SIGKILL);
    } else {
        let _ = child.kill();
    }
    #[cfg(not(unix))]
    {
        let _ = child.kill();
    }

    let escalate_deadline = deadline.min(Instant::now() + spec.stop.escalate);
    if wait_for_process_tree_exit(child, pid, spec.process_group, escalate_deadline)? {
        log::info!("[{}] process tree exited after force-kill", spec.label);
        return inspect_child_exit(child, spec.process_group);
    }

    log::error!(
        "[{}] process tree did not exit within its {:?} shutdown budget",
        spec.label,
        spec.stop.total
    );
    if inspect_child_exit(child, spec.process_group)?.is_none() {
        log::warn!(
            "[{}] retrying direct leader kill without waiting",
            spec.label
        );
        let _ = child.kill();
    }
    #[cfg(unix)]
    if spec.process_group {
        signal_process_group(pid, libc::SIGKILL);
    }
    Err(io::Error::new(
        io::ErrorKind::TimedOut,
        "process tree exit was not confirmed; retaining ownership",
    ))
}

fn wait_for_process_tree_exit(
    child: &mut Child,
    process_group: u32,
    has_process_group: bool,
    deadline: Instant,
) -> io::Result<bool> {
    loop {
        let leader_exited = inspect_child_exit(child, has_process_group)?.is_some();
        let group_exited = {
            #[cfg(unix)]
            {
                !has_process_group || !process_group_has_other_members(process_group)?
            }
            #[cfg(not(unix))]
            {
                true
            }
        };
        if leader_exited && group_exited {
            return Ok(true);
        }
        if Instant::now() >= deadline {
            return Ok(false);
        }
        thread::sleep(
            READINESS_POLL_INTERVAL.min(deadline.saturating_duration_since(Instant::now())),
        );
    }
}

#[cfg(unix)]
fn signal_process_group(pid: u32, signal: libc::c_int) {
    // Only signal registered identities, under the same lock as retirement
    // and shutdown. The unreaped leader reserves PID == PGID throughout.
    if let Some(Ok(registry)) = PROCESS_GROUP_REGISTRY.get() {
        let registry = registry.lock().unwrap_or_else(|error| error.into_inner());
        if registry.contains(&(pid as libc::pid_t)) {
            signal_process_group_direct(pid, signal);
        }
    }
}

#[cfg(unix)]
fn signal_process_group_direct(pid: u32, signal: libc::c_int) {
    unsafe {
        libc::kill(-(pid as libc::pid_t), signal);
    }
}

// Do not use kill(-pgid, 0) for cleanup: the zombie anchor itself exists.
// Enumeration errors fail closed, retaining ownership and the anchor.
// Test seam: process groups whose members the procfs scan must not see,
// standing in for hidepid or nondumpable members.
#[cfg(all(test, target_os = "linux"))]
static SCAN_HIDDEN_GROUPS: Mutex<BTreeSet<u32>> = Mutex::new(BTreeSet::new());

#[cfg(target_os = "linux")]
fn process_group_has_other_members(process_group: u32) -> io::Result<bool> {
    #[cfg(test)]
    if SCAN_HIDDEN_GROUPS.lock().unwrap_or_else(|error| error.into_inner()).contains(&process_group) {
        return Ok(false);
    }
    for entry in std::fs::read_dir("/proc")? {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) if proc_stat_error_skips_entry(&error) => continue,
            Err(error) => return Err(error),
        };
        let Some(pid) = entry.file_name().to_str().and_then(|name| name.parse::<u32>().ok()) else {
            continue;
        };
        if pid == process_group { continue; }
        let stat = match std::fs::read(entry.path().join("stat")) {
            Ok(stat) if stat.is_empty() => continue,
            Ok(stat) => stat,
            Err(error) if proc_stat_error_skips_entry(&error) => continue,
            Err(error) => return Err(error),
        };
        if proc_stat_pgrp_is_member(parse_proc_stat_pgrp(&stat)?, process_group) {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(target_os = "linux")]
fn parse_proc_stat_pgrp(stat: &[u8]) -> io::Result<i32> {
    // comm may contain spaces, parentheses, or non-UTF8 bytes.
    let end = stat.iter().rposition(|byte| *byte == b')')
        .ok_or_else(|| io::Error::other("malformed proc stat"))?;
    stat[end + 1..].split(|byte| byte.is_ascii_whitespace())
        .filter(|field| !field.is_empty()).nth(2)
        .and_then(|field| std::str::from_utf8(field).ok())
        .and_then(|field| field.parse::<i32>().ok())
        .ok_or_else(|| io::Error::other("missing proc stat pgrp"))
}

#[cfg(target_os = "linux")]
fn proc_stat_pgrp_is_member(pgrp: i32, process_group: u32) -> bool {
    // The kernel can emit -1 when the task is exiting.
    pgrp > 0 && pgrp as u32 == process_group
}

#[cfg(all(test, target_os = "linux"))]
mod proc_stat_pgrp_tests {
    use super::{parse_proc_stat_pgrp, proc_stat_pgrp_is_member};

    #[test]
    fn parses_signed_pgrps_and_matches_only_positive_owned_groups() {
        let cases: &[(&[u8], i32, bool)] = &[
            (b"4242 (node) X 0 -1\n", -1, false),
            (b"4242 (node) S 1 77\n", 77, true),
            (b"4242 (node) S 1 78\n", 78, false),
            (b"4242 (node) Z 1 77\n", 77, true),
            (b"4242 (a)b)) S 1 77\n", 77, true),
            (b"4242 (\xff) S 1 77\n", 77, true),
            (b"4242 (node) S 1 0\n", 0, false),
        ];
        for &(stat, expected_pgrp, expected_member) in cases {
            let pgrp = parse_proc_stat_pgrp(stat).unwrap();
            assert_eq!(pgrp, expected_pgrp);
            assert_eq!(proc_stat_pgrp_is_member(pgrp, 77), expected_member);
        }
        let mut full = b"4242 (node) X 0 -1".to_vec();
        full.extend_from_slice(&b" 0".repeat(47));
        full.push(b'\n');
        let pgrp = parse_proc_stat_pgrp(&full).unwrap();
        assert_eq!(pgrp, -1);
        assert!(!proc_stat_pgrp_is_member(pgrp, 77));
    }

    #[test]
    fn malformed_records_remain_errors() {
        let cases: &[&[u8]] = &[
            b"4242 (node) S 1\n",
            b"4242 (node) S 1 invalid\n",
            b"4242 (node S 1 77\n",
        ];
        for &stat in cases {
            assert!(parse_proc_stat_pgrp(stat).is_err());
        }
    }
}

// A vanished process is not a member. An entry we may not read (hidepid,
// a nondumpable or setuid member) is skipped: while it lives it still
// occupies the PGID, so skipping it cannot let a later signal reach a
// reused id. Cleanup sends a final SIGKILL to the anchored group before
// it unregisters, so a hidden member that we can signal is still killed.
#[cfg(target_os = "linux")]
fn proc_stat_error_skips_entry(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
    ) || error.raw_os_error() == Some(libc::ESRCH)
}

#[cfg(target_os = "macos")]
fn process_group_has_other_members(process_group: u32) -> io::Result<bool> {
    // sys/proc_info.h; libc exposes proc_listpids but not this selector.
    const PROC_PGRP_ONLY: u32 = 2;
    // Two slots suffice: at most one PID can be the excluded anchor.
    // XNU enumerates both allproc and zombproc and returns bytes copied.
    let mut pids = [0 as libc::pid_t; 2];
    let bytes = unsafe {
        libc::proc_listpids(PROC_PGRP_ONLY, process_group,
            pids.as_mut_ptr().cast(), std::mem::size_of_val(&pids) as libc::c_int)
    };
    if bytes <= 0 {
        return Err(io::Error::other("could not enumerate anchored process group"));
    }
    let count = bytes as usize / std::mem::size_of::<libc::pid_t>();
    if count > pids.len() || bytes as usize % std::mem::size_of::<libc::pid_t>() != 0 {
        return Err(io::Error::other("invalid process group enumeration"));
    }
    Ok(pids[..count].iter().any(|pid| *pid > 0 && *pid as u32 != process_group))
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
fn process_group_has_other_members(_process_group: u32) -> io::Result<bool> {
    Err(io::Error::other("process group enumeration unsupported on this Unix"))
}

#[cfg(all(test, unix))]
fn process_group_exists(process_group: u32) -> bool {
    let result = unsafe { libc::kill(-(process_group as libc::pid_t), 0) };
    if result == 0 {
        return true;
    }
    io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

/// The port `start_on_port` binds for a spec: an owner pin always wins and
/// fails loudly when taken; otherwise the preferred port when free; otherwise
/// a fresh one. A caller that must tell another process where this one will
/// listen before it starts calls this first, then passes the result back as
/// `preferred_port`.
pub(crate) fn pick_loopback_port(
    adjacent: bool,
    requested_port: Option<u16>,
    preferred_port: Option<u16>,
) -> io::Result<u16> {
    if requested_port.is_some() {
        return allocate_loopback_port(adjacent, requested_port);
    }
    match preferred_port {
        Some(port) if loopback_port_range_is_free(port, adjacent) => Ok(port),
        _ => allocate_loopback_port(adjacent, None),
    }
}

pub(crate) fn loopback_port_range_is_free(port: u16, adjacent: bool) -> bool {
    let required_ports = if adjacent { 2 } else { 1 };
    (0..required_ports).all(|offset| {
        port.checked_add(offset)
            .is_some_and(loopback_port_is_free)
    })
}

/// Resolve the loopback port (and, when `adjacent`, the port right after it)
/// this process will bind. `requested_port` pins the owner's chosen port: it
/// must be free, or this returns an error naming the exact port that
/// collided -- there is no silent fallback to a different port, because a
/// pinned port exists specifically so an external reverse proxy has a
/// stable, known target. Absent a request, an OS-assigned ephemeral port is
/// chosen as before.
pub(crate) fn allocate_loopback_port(
    adjacent: bool,
    requested_port: Option<u16>,
) -> io::Result<u16> {
    if let Some(port) = requested_port {
        return loopback_port_range_is_free(port, adjacent)
            .then_some(port)
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::AddrInUse,
                    format!("the pinned port {port} is already in use"),
                )
            });
    }
    for _ in 0..64 {
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let port = listener.local_addr()?.port();
        drop(listener);
        if loopback_port_range_is_free(port, adjacent) {
            return Ok(port);
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AddrNotAvailable,
        "could not allocate the required loopback port range",
    ))
}

fn loopback_port_is_free(port: u16) -> bool {
    loopback_port_is_free_with(port, Ipv6Addr::LOCALHOST)
}

/// `ipv6_loopback` is a parameter so a test can name an address this machine
/// does not have, which is what `::1` is where IPv6 is off.
fn loopback_port_is_free_with(port: u16, ipv6_loopback: Ipv6Addr) -> bool {
    if TcpListener::bind(("127.0.0.1", port)).is_err() {
        return false;
    }
    match TcpListener::bind((ipv6_loopback, port)) {
        Ok(_) => true,
        // Nothing can hold a port on an address that does not exist.
        Err(error) => ipv6_is_unavailable(&error),
    }
}

fn ipv6_is_unavailable(error: &io::Error) -> bool {
    #[cfg(unix)]
    let unsupported = error.raw_os_error() == Some(libc::EAFNOSUPPORT);
    // WSAEAFNOSUPPORT
    #[cfg(windows)]
    let unsupported = error.raw_os_error() == Some(10047);
    #[cfg(not(any(unix, windows)))]
    let unsupported = false;
    unsupported || error.kind() == io::ErrorKind::AddrNotAvailable
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::fs;
    use std::net::TcpStream;
    use std::path::Path;
    use std::sync::Mutex;
    use tempfile::{tempdir, NamedTempFile};

    #[derive(Default)]
    struct RecordingSink {
        events: Mutex<Vec<ProcessLifecycleEvent>>,
    }

    impl EventSink for RecordingSink {
        fn emit(&self, event: ProcessLifecycleEvent) {
            self.events.lock().unwrap().push(event);
        }
    }

    fn node_script(source: &str) -> NamedTempFile {
        let file = NamedTempFile::new().unwrap();
        fs::write(file.path(), source).unwrap();
        file
    }

    fn node_program() -> PathBuf {
        std::env::split_paths(&std::env::var_os("PATH").expect("test PATH"))
            .map(|directory| directory.join(if cfg!(windows) { "node.exe" } else { "node" }))
            .find(|candidate| candidate.is_file())
            .expect("node executable in test PATH")
    }

    fn base_spec(script: &Path, readiness: Readiness) -> ProcessSpec {
        let mut env = BTreeMap::new();
        env.insert(OsString::from("PORT"), OsString::from("{port}"));
        ProcessSpec {
            label: "test-sidecar".to_string(),
            program: node_program(),
            args: vec![script.as_os_str().to_os_string()],
            cwd: None,
            env: EnvironmentSpec::cleared(env),
            readiness,
            restart: RestartPolicy::Never,
            process_group: true,
            stop: StopPolicy {
                grace: Duration::from_millis(300),
                escalate: Duration::from_secs(1),
                total: Duration::from_secs(2),
            },
            requested_port: None,
        }
    }

    fn states(sink: &RecordingSink) -> Vec<LifecycleState> {
        sink.events
            .lock()
            .unwrap()
            .iter()
            .map(|event| event.state.clone())
            .collect()
    }

    #[test]
    fn stdout_marker_readiness_emits_ready_and_stopped() {
        let script =
            node_script(r#"process.stdout.write('READY-MARKER\n'); setInterval(() => {}, 1000);"#);
        let sink = Arc::new(RecordingSink::default());
        let spec = base_spec(
            script.path(),
            Readiness::StdoutMarker {
                marker: "READY-MARKER".to_string(),
                deadline: Duration::from_secs(3),
            },
        );
        let handle = Supervisor::new(spec, ArcSink(Arc::clone(&sink)))
            .start()
            .unwrap();
        handle.stop().unwrap();

        let events = states(&sink);
        assert!(matches!(events[0], LifecycleState::Starting));
        assert!(events
            .iter()
            .any(|event| matches!(event, LifecycleState::Ready)));
        assert!(events
            .iter()
            .any(|event| matches!(event, LifecycleState::Exited { .. })));
        assert!(events
            .iter()
            .any(|event| matches!(event, LifecycleState::Stopped)));
    }

    #[test]
    fn fast_exit_diagnostics_include_drained_stdout_stderr_and_exit_code() {
        let script = node_script(
            r#"process.stdout.write('fast stdout tail\n'); process.stderr.write('fast stderr tail\n'); process.exitCode = 23;"#,
        );
        let mut spec = base_spec(
            script.path(),
            Readiness::StdoutMarker {
                marker: "never emitted".to_string(),
                deadline: Duration::from_secs(3),
            },
        );
        spec.process_group = false;
        let state = SupervisorState::new();
        let spawned = spawn_process(&spec, 0, PREVIOUS_EXIT_OTHER).unwrap();
        state.child.lock().unwrap().replace(spawned.child);

        let ReadinessOutcome::Exited(status) =
            wait_for_readiness(&spec.readiness, 0, &state, &spawned.stdout_lines)
        else {
            panic!("fast child should exit before readiness");
        };
        let (stdout_tail, stderr_tail) = spawned.output.drain();
        let message =
            exit_before_readiness_message(&spec.label, Some(&status), &stdout_tail, &stderr_tail);

        assert_eq!(status.code(), Some(23));
        assert!(message.contains("exit_code=Some(23)"), "{message}");
        assert!(message.contains("fast stdout tail"), "{message}");
        assert!(message.contains("fast stderr tail"), "{message}");

        let Err(error) = Supervisor::new(spec, RecordingSink::default()).start() else {
            panic!("fast child should fail to start");
        };
        assert_eq!(
            error.to_string(),
            format!("test-sidecar exited before readiness ({status})")
        );
    }

    #[test]
    fn closed_stdout_reports_why_readiness_failed() {
        let script = node_script("require('node:fs').closeSync(1); setInterval(() => {}, 1000);");
        let spec = base_spec(
            script.path(),
            Readiness::StdoutMarker {
                marker: "never emitted".to_string(),
                deadline: Duration::from_secs(3),
            },
        );
        let Err(error) = Supervisor::new(spec, RecordingSink::default()).start() else {
            panic!("child with closed stdout should fail to start");
        };
        assert_eq!(
            error.to_string(),
            "test-sidecar: stdout closed before its readiness marker was seen"
        );
    }

    /// Waits for `child` to exit, killing it after `timeout` so a failing test
    /// does not leak a process.
    fn exited_within(child: &mut Child, timeout: Duration) -> Option<ExitStatus> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(status) = child.try_wait().unwrap() {
                return Some(status);
            }
            if Instant::now() > deadline {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            thread::sleep(Duration::from_millis(50));
        }
    }

    /// The parent lifeline: the child gets a stdin pipe the supervisor holds
    /// open, plus the flag that arms the child. Dropping the pipe is what the
    /// kernel does to it when the app dies.
    #[test]
    fn closing_the_lifeline_ends_a_child_that_watches_its_stdin() {
        let script = node_script(
            r#"process.stdout.write('lifeline=' + process.env.PDPP_PARENT_LIFELINE + '\n');
process.stdin.on('end', () => process.exit(0));
process.stdin.resume();"#,
        );
        let mut spec = base_spec(
            script.path(),
            Readiness::StdoutMarker {
                marker: "lifeline=".to_string(),
                deadline: Duration::from_secs(3),
            },
        );
        spec.process_group = false;
        // The spec cannot turn the lifeline off.
        spec.env.vars.insert(
            OsString::from(PARENT_LIFELINE_ENV),
            OsString::from("disabled"),
        );
        let mut spawned = spawn_process(&spec, 0, PREVIOUS_EXIT_OTHER).unwrap();

        let first_line = spawned
            .stdout_lines
            .recv_timeout(Duration::from_secs(10))
            .expect("child output");
        assert_eq!(first_line, "lifeline=stdin");

        thread::sleep(Duration::from_millis(500));
        assert!(
            spawned.child.try_wait().unwrap().is_none(),
            "child must stay up while the supervisor holds the lifeline"
        );

        drop(spawned.lifeline.take());
        let status = exited_within(&mut spawned.child, Duration::from_secs(10))
            .expect("child must exit once the lifeline closes");
        assert!(status.success(), "{status:?}");
    }

    /// Windows kernel backstop: the job kills a child that ignores stdin.
    #[cfg(windows)]
    #[test]
    fn closing_the_job_kills_a_child_that_ignores_its_stdin() {
        let script = node_script(
            r#"process.stdout.write('up\n'); setInterval(() => {}, 1000);"#,
        );
        let mut spec = base_spec(
            script.path(),
            Readiness::StdoutMarker {
                marker: "up".to_string(),
                deadline: Duration::from_secs(3),
            },
        );
        spec.process_group = false;
        let mut spawned = spawn_process(&spec, 0, PREVIOUS_EXIT_OTHER).unwrap();
        spawned
            .stdout_lines
            .recv_timeout(Duration::from_secs(10))
            .expect("child output");
        assert!(spawned.job.is_some(), "child was not placed in a job");

        thread::sleep(Duration::from_millis(300));
        assert!(
            spawned.child.try_wait().unwrap().is_none(),
            "child must stay up while the supervisor holds the job"
        );

        drop(spawned.job.take());
        assert!(
            exited_within(&mut spawned.child, Duration::from_secs(10)).is_some(),
            "child must be killed when the job handle closes"
        );
    }

    #[test]
    fn output_reader_caps_a_huge_line_and_total_tail_bytes() {
        let mut reader = BufReader::with_capacity(
            OUTPUT_READ_BUFFER_BYTES,
            std::io::Cursor::new(vec![b'x'; OUTPUT_LINE_MAX_BYTES * 128]),
        );
        let line = read_bounded_output_line(&mut reader).unwrap().unwrap();
        assert_eq!(line, OUTPUT_TRUNCATED_MARKER);
        assert!(line.len() <= OUTPUT_LINE_MAX_BYTES);

        let mut tail = OutputTail::default();
        for _ in 0..OUTPUT_TAIL_LINES {
            tail.push("x".repeat(OUTPUT_LINE_MAX_BYTES));
        }
        assert!(tail.bytes <= OUTPUT_STREAM_MAX_BYTES);
        assert!(tail
            .lines
            .iter()
            .all(|line| line.len() <= OUTPUT_LINE_MAX_BYTES));
    }

    #[test]
    fn readiness_diagnostic_redacts_setup_tokens_bearers_passwords_and_keys() {
        let child_line = r#"{"setupToken":"setup-token-value","authorization":"Bearer bearer-token-value","password":"owner-password-value","credentialEncryptionKey":"credential-key-value","apiKey":"api-key-value"}"#;
        let redacted = redact_child_output(child_line, &[]);
        let diagnostic = exit_before_readiness_message("test-sidecar", None, &[redacted], &[]);

        for secret in [
            "setup-token-value",
            "bearer-token-value",
            "owner-password-value",
            "credential-key-value",
            "api-key-value",
        ] {
            assert!(
                !diagnostic.contains(secret),
                "diagnostic leaked {secret}: {diagnostic}"
            );
        }
        assert!(diagnostic.contains("[REDACTED]"), "{diagnostic}");
    }

    #[test]
    fn readiness_diagnostic_redacts_auth_and_cookie_labels_conservatively() {
        let line_with_split_label = format!(
            "{}Authorization: Digest username=\"alice\", response=\"boundary-digest-secret\"",
            ".".repeat(OUTPUT_READ_BUFFER_BYTES - 6)
        );
        let mut reader = BufReader::with_capacity(
            OUTPUT_READ_BUFFER_BYTES,
            std::io::Cursor::new(line_with_split_label.into_bytes()),
        );
        let split_label_line = read_bounded_output_line(&mut reader)
            .unwrap()
            .unwrap();

        for child_line in [
            "Authorization: Bearer fixture-secret-0123456789".to_string(),
            "authorization: bearer x".to_string(),
            "Authorization: Basic base64".to_string(),
            "Authorization: Digest username=\"alice\", realm=\"api\", response=\"digest-response-probe\"".to_string(),
            r#"{"authorization":"Digest username=\"alice\", realm=\"api\", response=\"json-digest-secret\""}"#.to_string(),
            "Cookie: sessionid=cookie-session-secret; theme=dark; auth=cookie-auth-secret".to_string(),
            "Set-Cookie: sessionid=set-cookie-secret; HttpOnly; SameSite=Strict".to_string(),
            "Proxy-Authorization: token proxy-secret".to_string(),
            "request failed with Bearer inline-bearer-secret".to_string(),
            "response body contains Basic dXNlcjpwYXNz".to_string(),
            split_label_line,
        ] {
            let diagnostic = exit_before_readiness_message(
                "test-sidecar",
                None,
                &[redact_child_output(&child_line, &[])],
                &[],
            );
            for secret in [
                "fixture-secret-0123456789",
                "bearer x",
                "base64",
                "digest-response-probe",
                "json-digest-secret",
                "cookie-session-secret",
                "cookie-auth-secret",
                "set-cookie-secret",
                "boundary-digest-secret",
                "proxy-secret",
                "inline-bearer-secret",
                "dXNlcjpwYXNz",
            ] {
                assert!(
                    !diagnostic.contains(secret),
                    "diagnostic leaked {secret}: {diagnostic}"
                );
            }
        }

        let benign_line = "healthcheck: sidecar is ready";
        assert_eq!(redact_child_output(benign_line, &[]), benign_line);

        let redacted_with_scheme_secret =
            redact_child_output("Bearer configured-anchor-secret", &["Bearer".to_string()]);
        assert!(
            !redacted_with_scheme_secret.contains("configured-anchor-secret"),
            "credential scheme redaction leaked its value: {redacted_with_scheme_secret}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn output_drain_returns_when_descendant_keeps_pipe_open() {
        let directory = tempdir().unwrap();
        let pid_path = directory.path().join("descendant.pid");
        let script = node_script(&format!(
            r#"const fs = require('node:fs');
const {{ spawn }} = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {{}}, 1000)'], {{ stdio: 'inherit' }});
fs.writeFileSync({:?}, String(child.pid));
console.log('leader exited while descendant holds pipes');
process.exit(23);"#,
            pid_path
        ));
        let mut spec = base_spec(
            script.path(),
            Readiness::StdoutMarker {
                marker: "never emitted".to_string(),
                deadline: Duration::from_secs(3),
            },
        );
        spec.process_group = false;
        let state = SupervisorState::new();
        let spawned = spawn_process(&spec, 0, PREVIOUS_EXIT_OTHER).unwrap();
        state.child.lock().unwrap().replace(spawned.child);
        let ReadinessOutcome::Exited(status) =
            wait_for_readiness(&spec.readiness, 0, &state, &spawned.stdout_lines)
        else {
            panic!("leader should exit before readiness");
        };

        let started = Instant::now();
        let (stdout_tail, stderr_tail) = spawned.output.drain();
        let drain_elapsed = started.elapsed();
        let descendant_pid: i32 = fs::read_to_string(pid_path).unwrap().parse().unwrap();
        unsafe {
            libc::kill(descendant_pid, libc::SIGKILL);
        }

        assert_eq!(status.code(), Some(23));
        assert!(drain_elapsed < OUTPUT_DRAIN_DEADLINE + Duration::from_millis(250));
        assert!(stdout_tail
            .iter()
            .any(|line| line.contains("leader exited")));
        assert!(stderr_tail.is_empty());
    }

    #[cfg(unix)]
    #[test]
    #[ignore]
    fn unix_parent_signal_helper() {
        if std::env::var_os("DATACONNECT_PARENT_SIGNAL_HELPER").is_none() {
            return;
        }
        let pid_file = PathBuf::from(
            std::env::var_os("DATACONNECT_PARENT_SIGNAL_PID_FILE")
                .expect("parent-signal PID file path"),
        );
        let script = node_script(&format!(
            r#"const fs = require('node:fs');
const {{ spawn }} = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {{}}, 1000);'], {{ stdio: 'ignore' }});
fs.writeFileSync({:?}, JSON.stringify({{ leader: process.pid, child: child.pid }}));
console.log('PARENT-SIGNAL-READY');
setInterval(() => {{}}, 1000);
"#,
            pid_file
        ));
        let sink = Arc::new(RecordingSink::default());
        let handle = Supervisor::new(
            base_spec(
                script.path(),
                Readiness::StdoutMarker {
                    marker: "PARENT-SIGNAL-READY".to_string(),
                    deadline: Duration::from_secs(3),
                },
            ),
            ArcSink(sink),
        )
        .start()
        .expect("parent-signal helper supervisor should start");
        std::mem::forget(handle);
        loop {
            thread::sleep(Duration::from_secs(1));
        }
    }

    #[cfg(unix)]
    #[test]
    fn unix_parent_signal_terminates_sidecar_process_group() {
        let directory = tempdir().unwrap();
        let pid_file = directory.path().join("sidecar-pids.json");
        let mut helper = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "commands::process_supervisor::tests::unix_parent_signal_helper",
                "--nocapture",
                "--ignored",
            ])
            .env("DATACONNECT_PARENT_SIGNAL_HELPER", "1")
            .env("DATACONNECT_PARENT_SIGNAL_PID_FILE", &pid_file)
            .spawn()
            .unwrap();

        let deadline = Instant::now() + Duration::from_secs(5);
        while !pid_file.exists() && Instant::now() < deadline {
            if let Some(status) = helper.try_wait().unwrap() {
                panic!("parent-signal helper exited before spawning sidecar: {status}");
            }
            thread::sleep(Duration::from_millis(20));
        }
        let pids: Value = serde_json::from_str(&fs::read_to_string(&pid_file).unwrap()).unwrap();
        let leader = pids["leader"].as_i64().unwrap() as libc::pid_t;
        let child = pids["child"].as_i64().unwrap() as libc::pid_t;
        assert_eq!(unsafe { libc::kill(leader, 0) }, 0);
        assert_eq!(unsafe { libc::kill(child, 0) }, 0);

        unsafe { libc::kill(helper.id() as libc::pid_t, libc::SIGTERM) };
        let _ = helper.wait().unwrap();

        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline
            && (unsafe { libc::kill(leader, 0) } == 0 || unsafe { libc::kill(child, 0) } == 0)
        {
            thread::sleep(Duration::from_millis(20));
        }
        let leader_alive = unsafe { libc::kill(leader, 0) } == 0;
        let child_alive = unsafe { libc::kill(child, 0) } == 0;
        if leader_alive || child_alive {
            unsafe { libc::kill(-(leader as libc::pid_t), libc::SIGKILL) };
        }
        assert!(!leader_alive, "sidecar leader survived parent SIGTERM");
        assert!(!child_alive, "sidecar descendant survived parent SIGTERM");
    }

    /// The `STAT` field (3rd whitespace-separated field) from
    /// `/proc/<pid>/stat`, or `None` if the process no longer exists at
    /// all. Deliberately NOT a bare `kill(pid, 0)` existence check: per
    /// project_pdeathsig_thread_trap, a PDEATHSIG-killed child becomes a
    /// zombie (STAT=Z), which still "exists" as a PID and would make a
    /// naive existence check report it as alive, inverting the verdict.
    // Reads /proc/<pid>/stat, which only exists on Linux -- this helper
    // (and everything built on it below) exercises the PR_SET_PDEATHSIG
    // backstop, which is itself Linux-only. See the target_os = "linux"
    // gate on the pre_exec block in spawn_process above.
    #[cfg(target_os = "linux")]
    fn proc_stat_state(pid: libc::pid_t) -> Option<char> {
        let contents = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        // Format: "pid (comm) STATE ...". comm can itself contain spaces
        // and parens, so parse from the last ')' rather than splitting
        // naively on whitespace.
        let after_comm = contents.rsplit_once(')')?.1;
        after_comm.trim_start().chars().next()
    }

    /// Kills a set of PIDs on drop, unconditionally -- a panic-safe cleanup
    /// guard. Without this, a failed assertion partway through the SIGKILL
    /// test below would `panic!` out of the function and skip the ordinary
    /// end-of-test cleanup calls, leaking a real `node` process (and its
    /// child) for the remaining lifetime of the test binary. This bit a
    /// first draft of this test directly: a flaky sanity assertion panicked
    /// before cleanup ran, and the leaked helper/leader/child processes
    /// were then observed still alive (and reparented) minutes later.
    // Depends on proc_stat_state (Linux-only) to check liveness before
    // killing; only used by the two Linux-only PDEATHSIG tests below.
    #[cfg(target_os = "linux")]
    struct KillOnDrop(Vec<libc::pid_t>);

    #[cfg(target_os = "linux")]
    impl Drop for KillOnDrop {
        fn drop(&mut self) {
            for pid in self.0.drain(..) {
                if proc_stat_state(pid).is_some() {
                    unsafe { libc::kill(pid, libc::SIGKILL) };
                }
            }
        }
    }

    // Exercises PR_SET_PDEATHSIG, a Linux-only kernel mechanism (see the
    // target_os = "linux" gate on spawn_process's pre_exec block) -- this
    // is not a portable Unix test, unlike most of this module's #[cfg(unix)]
    // coverage.
    #[cfg(target_os = "linux")]
    #[test]
    fn unix_sigkill_of_parent_reaps_the_direct_child_via_pdeathsig() {
        // This is the scenario install_parent_signal_handlers() cannot
        // cover: SIGKILL of the app's own process delivers no catchable
        // signal to any of its threads, so the userspace SIGTERM/SIGINT/
        // SIGHUP handler in process_supervisor.rs never runs. PDEATHSIG is
        // a kernel-delivered signal to the CHILD, independent of whether
        // the parent got to run any of its own code on the way down.
        let directory = tempdir().unwrap();
        let pid_file = directory.path().join("sidecar-pids.json");
        let mut helper = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "commands::process_supervisor::tests::unix_parent_signal_helper",
                "--nocapture",
                "--ignored",
            ])
            .env("DATACONNECT_PARENT_SIGNAL_HELPER", "1")
            .env("DATACONNECT_PARENT_SIGNAL_PID_FILE", &pid_file)
            .spawn()
            .unwrap();
        // Covers the helper itself: if any assertion below panics before
        // the helper is killed by hand, this guard's Drop still cleans it
        // up (and transitively its node leader, since a plain SIGKILL of
        // the helper is exactly what the rest of this test does anyway).
        let _helper_guard = KillOnDrop(vec![helper.id() as libc::pid_t]);

        let deadline = Instant::now() + Duration::from_secs(5);
        while !pid_file.exists() && Instant::now() < deadline {
            if let Some(status) = helper.try_wait().unwrap() {
                panic!("parent-signal helper exited before spawning sidecar: {status}");
            }
            thread::sleep(Duration::from_millis(20));
        }
        let pids: Value = serde_json::from_str(&fs::read_to_string(&pid_file).unwrap()).unwrap();
        let leader = pids["leader"].as_i64().unwrap() as libc::pid_t;
        let child = pids["child"].as_i64().unwrap() as libc::pid_t;
        // Now guard the leader/child too -- from here on, ANY panic (an
        // assertion failure, a bad unwrap) still results in every real OS
        // process this test created being killed when the guards drop
        // during unwind.
        let _leader_guard = KillOnDrop(vec![leader, child]);

        // Sanity: both alive and not already zombies/gone before the kill
        // -- otherwise this test would trivially "pass" for the wrong
        // reason. Accept any non-terminal state (commonly 'S' sleeping or
        // 'R' running -- Node's event loop can be observed in either
        // depending on scheduling at the moment of the sample) rather than
        // asserting one exact state, which is inherently racy.
        let leader_state_before = proc_stat_state(leader);
        assert!(
            matches!(leader_state_before, Some(state) if state != 'Z'),
            "leader (node) should be alive and non-zombie before the kill, was {leader_state_before:?}"
        );
        let child_state_before = proc_stat_state(child);
        assert!(
            matches!(child_state_before, Some(state) if state != 'Z'),
            "child (node) should be alive and non-zombie before the kill, was {child_state_before:?}"
        );

        // The actual scenario: SIGKILL the parent app process directly,
        // simulating an OOM-kill/crash. Unlike the SIGTERM test above,
        // this signal cannot be caught by install_parent_signal_handlers's
        // signal_hook-based thread -- that thread dies with everything
        // else in the process, mid-signal-mask, without running a single
        // instruction of its handler.
        unsafe { libc::kill(helper.id() as libc::pid_t, libc::SIGKILL) };
        let _ = helper.wait().unwrap();

        // Give the kernel a moment to deliver PDEATHSIG and let the child
        // process it (SIGKILL is not catchable by the child either, so
        // this should be near-instant -- the poll just tolerates
        // scheduling jitter, not a real grace period the child needs).
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut leader_state = proc_stat_state(leader);
        while Instant::now() < deadline && !matches!(leader_state, None | Some('Z')) {
            thread::sleep(Duration::from_millis(20));
            leader_state = proc_stat_state(leader);
        }

        // Direct child of the killed parent: PDEATHSIG was armed on this
        // exact process in pre_exec, immediately after fork(). It must be
        // dead (zombie, since nothing reaps it -- reaping is not this
        // test's concern) or gone entirely. (Cleanup happens automatically
        // via the KillOnDrop guards above regardless of this assertion's
        // outcome.)
        let leader_dead = matches!(leader_state, None | Some('Z'));
        assert!(
            leader_dead,
            "direct child (node leader, pid {leader}) survived SIGKILL of its parent -- \
             PDEATHSIG backstop did not fire; STAT was {leader_state:?}"
        );

        // Grandchild coverage, measured rather than assumed: `child` is
        // the process the leader itself spawned via plain Node
        // `child_process.spawn` (no PDEATHSIG of its own -- our
        // `pre_exec` closure in `spawn_process` only runs for processes
        // THIS supervisor directly forks, and Node was not told to set
        // PR_SET_PDEATHSIG on anything it launches). PDEATHSIG is
        // documented as per-process, not inherited to further
        // descendants, so the honest expectation is that this grandchild
        // is NOT reaped by our change and instead gets orphaned/
        // reparented, exactly like before this PR. Give it the same
        // window as the leader, then record what actually happened
        // (this assertion documents the known gap rather than silently
        // hoping for either outcome).
        thread::sleep(Duration::from_millis(200));
        let child_state = proc_stat_state(child);
        let child_reparented = child_state.is_some()
            && fs::read_to_string(format!("/proc/{child}/status"))
                .ok()
                .and_then(|status| {
                    status
                        .lines()
                        .find_map(|line| line.strip_prefix("PPid:"))
                        .map(|ppid| ppid.trim().to_string())
                })
                .map(|ppid| ppid != leader.to_string())
                .unwrap_or(false);
        eprintln!(
            "[pdeathsig-test] grandchild (pid {child}) after parent SIGKILL: STAT={child_state:?} \
             reparented_away_from_dead_leader={child_reparented} -- expected and known-uncovered: \
             PDEATHSIG on the direct child does not propagate to processes IT spawns"
        );
        // Deliberately not asserted as pass/fail either way: the honest,
        // documented answer (see the PR description and report) is "not
        // covered by this change," not "covered" or "must be broken" --
        // this block exists to make that gap observable in test output,
        // not to gate CI on kernel/Node-version-dependent reparenting
        // timing.
    }

    #[test]
    fn prompt_sidecar_stop_returns_within_its_budget() {
        let script =
            node_script(r#"process.stdout.write('READY-MARKER\n'); setInterval(() => {}, 1000);"#);
        let sink = Arc::new(RecordingSink::default());
        let spec = base_spec(
            script.path(),
            Readiness::StdoutMarker {
                marker: "READY-MARKER".to_string(),
                deadline: Duration::from_secs(3),
            },
        );
        let budget = spec.stop.total;
        let handle = Supervisor::new(spec, ArcSink(Arc::clone(&sink)))
            .start()
            .unwrap();
        let started = Instant::now();
        handle.stop().unwrap();

        assert!(
            started.elapsed() <= budget,
            "prompt stop exceeded {:?}: {:?}",
            budget,
            started.elapsed()
        );
    }

    #[test]
    fn http_readiness_uses_the_allocated_port() {
        let script = node_script(
            r#"const http = require('node:http');
const server = http.createServer((request, response) => {
	response.writeHead(request.url === '/ready' ? 302 : 404, { location: '/login' });
  response.end('ok');
});
server.listen(Number(process.env.PORT), '127.0.0.1');
"#,
        );
        let sink = Arc::new(RecordingSink::default());
        let spec = base_spec(
            script.path(),
            Readiness::HttpGet {
                url_from_port: "http://127.0.0.1:{port}/ready".to_string(),
                deadline: Duration::from_secs(3),
                host_header: None,
            },
        );
        let handle = Supervisor::new(spec, ArcSink(Arc::clone(&sink)))
            .start()
            .unwrap();
        assert!(TcpListener::bind(("127.0.0.1", handle.port())).is_err());
        handle.stop().unwrap();
        assert!(states(&sink)
            .iter()
            .any(|event| matches!(event, LifecycleState::Ready)));
    }

    #[test]
    fn start_on_port_reuses_the_preferred_port_when_it_is_free() {
        // The shape `reuse_or_start_ngrok_provider` (unified.rs) depends on:
        // a fresh `Supervisor` for a NEW process instance still lands on the
        // SAME port a caller asks for, when nothing else has taken it in the
        // gap. This is what lets an ngrok tunnel forwarding to the previous
        // RI's port keep working after the RI restarts.
        let script = node_script(
            r#"const http = require('node:http');
const server = http.createServer((request, response) => {
  response.writeHead(request.url === '/ready' ? 302 : 404, { location: '/login' });
  response.end('ok');
});
server.listen(Number(process.env.PORT), '127.0.0.1');
"#,
        );
        let sink = Arc::new(RecordingSink::default());
        let readiness = Readiness::HttpGet {
            url_from_port: "http://127.0.0.1:{port}/ready".to_string(),
            deadline: Duration::from_secs(3),
            host_header: None,
        };
        let first = Supervisor::new(base_spec(script.path(), readiness.clone()), ArcSink(Arc::clone(&sink)))
            .start()
            .unwrap();
        let first_port = first.port();
        first.stop().unwrap();

        let second = Supervisor::new(base_spec(script.path(), readiness), ArcSink(Arc::clone(&sink)))
            .start_on_port(Some(first_port))
            .unwrap();
        assert_eq!(second.port(), first_port);
        second.stop().unwrap();
    }

    #[test]
    fn start_on_port_falls_back_to_a_fresh_port_when_the_preferred_one_is_taken() {
        let script = node_script(
            r#"const http = require('node:http');
const server = http.createServer((request, response) => {
  response.writeHead(request.url === '/ready' ? 302 : 404, { location: '/login' });
  response.end('ok');
});
server.listen(Number(process.env.PORT), '127.0.0.1');
"#,
        );
        let sink = Arc::new(RecordingSink::default());
        let readiness = Readiness::HttpGet {
            url_from_port: "http://127.0.0.1:{port}/ready".to_string(),
            deadline: Duration::from_secs(3),
            host_header: None,
        };
        // Occupy a port, then ask a fresh supervisor to prefer it -- it must
        // not fail, just fall back to an allocated port instead.
        let occupied = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let occupied_port = occupied.local_addr().unwrap().port();

        let handle = Supervisor::new(base_spec(script.path(), readiness), ArcSink(Arc::clone(&sink)))
            .start_on_port(Some(occupied_port))
            .unwrap();
        assert_ne!(handle.port(), occupied_port);
        drop(occupied);
        handle.stop().unwrap();
    }

    /// The console-port contract against a real child plus an injected
    /// collision plan: the port survives relaunches with no in-memory hint,
    /// a collision does not overwrite the persisted port, and the next
    /// launch after the collision clears returns to it.
    #[test]
    fn a_persisted_console_port_survives_relaunches_and_a_collision_is_not_persisted() {
        use crate::console_port::{
            plan_console_port, port_to_persist, read_persisted_console_port,
            write_persisted_console_port, DEFAULT_CONSOLE_PORT,
        };
        let script = node_script(
            r#"const http = require('node:http');
const server = http.createServer((request, response) => {
  response.writeHead(request.url === '/ready' ? 302 : 404, { location: '/login' });
  response.end('ok');
});
server.listen(Number(process.env.PORT), '127.0.0.1');
"#,
        );
        let dir = tempfile::tempdir().unwrap();
        // One app launch: plan, start, persist, stop. `previous` is always
        // None, as after a relaunch or rebuild. The default port is treated
        // as taken so the test does not depend on 7664 being free here.
        let launch = || {
            let persisted = read_persisted_console_port(dir.path());
            let plan = plan_console_port(
                None,
                persisted,
                None,
                |port| port != DEFAULT_CONSOLE_PORT && loopback_port_range_is_free(port, false),
                || allocate_loopback_port(false, None).ok(),
            );
            let readiness = Readiness::HttpGet {
                url_from_port: "http://127.0.0.1:{port}/ready".to_string(),
                deadline: Duration::from_secs(3),
                host_header: None,
            };
            let handle = Supervisor::new(
                base_spec(script.path(), readiness),
                ArcSink(Arc::new(RecordingSink::default())),
            )
            .start_on_port(plan.preferred)
            .unwrap();
            let actual = handle.port();
            if let Some(port) = port_to_persist(None, persisted, actual) {
                write_persisted_console_port(dir.path(), port).unwrap();
            }
            handle.stop().unwrap();
            (plan.stable, actual)
        };

        let (stable, first) = launch();
        assert_eq!(stable, first, "a first launch keeps the port it chose");
        assert_eq!(launch().1, first, "a relaunch reuses the persisted port");

        let collision_fallback = first.wrapping_add(1).max(1);
        let collision = plan_console_port(
            None,
            Some(first),
            None,
            |port| port != first,
            || Some(collision_fallback),
        );
        assert_eq!(collision.stable, first, "the console keeps its stable port");
        assert_eq!(collision.preferred, None);
        assert_eq!(
            port_to_persist(None, Some(first), collision_fallback),
            None,
            "a collision fallback must not replace the persisted port"
        );
        assert_eq!(read_persisted_console_port(dir.path()), Some(first));

        assert_eq!(
            launch().1,
            first,
            "the next launch returns to the stable port"
        );
    }

    #[test]
    fn a_pinned_port_is_bound_exactly_and_reused_across_restarts() {
        let script = node_script(
            r#"const http = require('node:http');
const server = http.createServer((request, response) => {
  response.writeHead(request.url === '/ready' ? 302 : 404, { location: '/login' });
  response.end('ok');
});
server.listen(Number(process.env.PORT), '127.0.0.1');
"#,
        );
        let sink = Arc::new(RecordingSink::default());
        // Free the port right before use rather than picking a fixed literal,
        // so the test cannot collide with another process already listening.
        let probe = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let pinned_port = probe.local_addr().unwrap().port();
        drop(probe);
        let mut spec = base_spec(
            script.path(),
            Readiness::HttpGet {
                url_from_port: "http://127.0.0.1:{port}/ready".to_string(),
                deadline: Duration::from_secs(3),
                host_header: None,
            },
        );
        spec.requested_port = Some(pinned_port);
        let handle = Supervisor::new(spec, ArcSink(Arc::clone(&sink)))
            .start()
            .unwrap();
        assert_eq!(handle.port(), pinned_port);
        handle.stop().unwrap();
    }

    /// Takes the port after the chosen one as soon as the child exists, before
    /// the child can bind it: another program that is quicker.
    struct TakesSecondPort(Mutex<Option<TcpListener>>);
    impl ProcessObserver for Arc<TakesSecondPort> {
        fn spawned(&self, _label: &str, _pid: u32, _pgid: Option<i32>, port: u16) {
            let mut held = self.0.lock().unwrap();
            if held.is_none() {
                *held = Some(TcpListener::bind(("127.0.0.1", port + 1)).unwrap());
            }
        }
        fn reaped(&self, _label: &str) {}
    }

    fn start_while_the_second_port_is_taken(
        pinned: Option<u16>,
        preferred: Option<u16>,
    ) -> (Result<SupervisorHandle, SupervisorError>, u16) {
        let script = node_script(
            r#"const http = require('node:http');
const answer = (_request, response) => response.end('ok');
setTimeout(() => {
  http.createServer(answer).listen(Number(process.env.SECOND_PORT), '127.0.0.1', () => {
    http.createServer(answer).listen(Number(process.env.PORT), '127.0.0.1');
  });
}, 200);
"#,
        );
        let mut spec = base_spec(
            script.path(),
            Readiness::HttpGet {
                url_from_port: "http://127.0.0.1:{port}/".to_string(),
                deadline: Duration::from_secs(5),
                host_header: None,
            },
        );
        spec.env.vars.insert("SECOND_PORT".into(), "{port+1}".into());
        spec.restart = RestartPolicy::Bounded {
            max: 1,
            backoff: Duration::from_millis(10),
            reset_after: Duration::from_secs(60),
        };
        spec.requested_port = pinned;
        let other = Arc::new(TakesSecondPort(Mutex::new(None)));
        let started = Supervisor::new(spec, ArcSink(Arc::new(RecordingSink::default())))
            .with_observer(Arc::clone(&other))
            .start_on_port(preferred);
        let taken = other.0.lock().unwrap().as_ref().unwrap().local_addr().unwrap().port();
        (started, taken)
    }

    #[test]
    fn a_port_taken_after_the_choice_moves_the_first_start_to_other_ports() {
        let (started, taken) = start_while_the_second_port_is_taken(None, None);
        let handle = started.expect("the retry uses free ports");
        assert_ne!(handle.port() + 1, taken);
        assert!(TcpStream::connect(("127.0.0.1", handle.port())).is_ok(), "the handle names the port in use");
        handle.stop().unwrap();
    }

    #[test]
    fn a_port_the_caller_named_is_kept_by_the_retries() {
        let named = allocate_loopback_port(true, None).unwrap();
        for (pinned, preferred) in [(Some(named), None), (None, Some(named))] {
            let (started, taken) = start_while_the_second_port_is_taken(pinned, preferred);
            assert_eq!(taken, named + 1);
            assert!(started.is_err());
        }
    }

    #[test]
    fn a_pinned_port_already_in_use_fails_loudly_instead_of_picking_another() {
        let script = node_script(
            r#"const http = require('node:http');
http.createServer((_req, res) => res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');
"#,
        );
        let occupied = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let occupied_port = occupied.local_addr().unwrap().port();
        let sink = Arc::new(RecordingSink::default());
        let mut spec = base_spec(
            script.path(),
            Readiness::HttpGet {
                url_from_port: "http://127.0.0.1:{port}/ready".to_string(),
                deadline: Duration::from_secs(1),
                host_header: None,
            },
        );
        spec.requested_port = Some(occupied_port);
        let result = Supervisor::new(spec, ArcSink(Arc::clone(&sink))).start();

        assert!(result.is_err());
        drop(occupied);
    }

    #[test]
    fn http_readiness_sends_the_configured_host_header() {
        // Simulates the reference server's reachability-contract host
        // allowlist: only succeeds (302) for the one Host it trusts, 400 for
        // anything else -- including the bare 127.0.0.1 a probe would send
        // with no override. Proves `host_header` actually reaches the wire,
        // not just that it's stored on the enum variant.
        let script = node_script(
            r#"const http = require('node:http');
const server = http.createServer((request, response) => {
  const trusted = request.headers.host === 'trusted.example';
  response.writeHead(trusted ? 302 : 400, { location: '/login' });
  response.end('ok');
});
server.listen(Number(process.env.PORT), '127.0.0.1');
"#,
        );
        let sink = Arc::new(RecordingSink::default());
        let spec = base_spec(
            script.path(),
            Readiness::HttpGet {
                url_from_port: "http://127.0.0.1:{port}/ready".to_string(),
                deadline: Duration::from_secs(3),
                host_header: Some("trusted.example".to_string()),
            },
        );
        let handle = Supervisor::new(spec, ArcSink(Arc::clone(&sink)))
            .start()
            .expect("readiness should succeed once the trusted Host header is presented");
        handle.stop().unwrap();
        assert!(states(&sink)
            .iter()
            .any(|event| matches!(event, LifecycleState::Ready)));
    }

    #[test]
    fn http_readiness_without_a_host_header_fails_against_a_host_allowlist() {
        // The inverse of the above: no override sent, so the probe presents
        // whatever the URL's own 127.0.0.1 authority implies, which a
        // trusted-host-only server rejects -- this is the exact failure mode
        // that motivated adding `host_header` (a restart after ngrok assigns
        // an origin, probed with no override, times out).
        let script = node_script(
            r#"const http = require('node:http');
const server = http.createServer((request, response) => {
  const trusted = request.headers.host === 'trusted.example';
  response.writeHead(trusted ? 302 : 400, { location: '/login' });
  response.end('ok');
});
server.listen(Number(process.env.PORT), '127.0.0.1');
"#,
        );
        let sink = Arc::new(RecordingSink::default());
        let spec = base_spec(
            script.path(),
            Readiness::HttpGet {
                url_from_port: "http://127.0.0.1:{port}/ready".to_string(),
                deadline: Duration::from_millis(300),
                host_header: None,
            },
        );
        let Err(error) = Supervisor::new(spec, ArcSink(Arc::clone(&sink))).start() else {
            panic!("probe without the trusted host header should fail to start");
        };
        assert!(error
            .to_string()
            .ends_with("did not respond successfully before the deadline"));
    }


    #[cfg(unix)]
    fn assert_exited_leader_tree_is_gone_before_restart(ready_first: bool) {
        let directory = tempdir().unwrap();
        let identity = directory.path().join("old-group");
        let exit_gate = directory.path().join("exit-leader");
        let result = directory.path().join("replacement");

        // Also clean up the old group if an assertion detects the regression.
        struct GroupCleanup(PathBuf);
        impl Drop for GroupCleanup {
            fn drop(&mut self) {
                if let Ok(text) = fs::read_to_string(&self.0) {
                    if let Ok(group) = text.trim().parse::<u32>() {
                        signal_process_group_direct(group, libc::SIGKILL);
                    }
                }
            }
        }
        let _cleanup = GroupCleanup(identity.clone());
        let script = node_script(&format!(
            r#"const fs = require('node:fs');
const {{ spawn }} = require('node:child_process');
const identity = {:?};
const exitGate = {:?};
const result = {:?};
const readyFirst = {};
if (!fs.existsSync(identity)) {{
  // Arm the descendant before exiting. The ready-crash case ignores TERM
  // so that recovery must also exercise the KILL escalation.
  const child = spawn(process.execPath, ['-e', readyFirst
    ? "process.on('SIGTERM', () => {{}}); console.log('ARMED'); setInterval(() => {{}}, 1000);"
    : "console.log('ARMED'); setInterval(() => {{}}, 1000);"],
    {{ stdio: ['ignore', 'pipe', 'ignore'] }});
  child.stdout.once('data', () => {{
    fs.writeFileSync(identity, String(process.pid));
    if (readyFirst) {{
      console.log('READY');
      setInterval(() => {{ if (fs.existsSync(exitGate)) process.exit(17); }}, 10);
    }} else {{
      process.exit(17);
    }}
  }});
}} else {{
  let oldGroup = 'alive';
  try {{ process.kill(-Number(fs.readFileSync(identity, 'utf8')), 0); }}
  catch (error) {{ if (error.code === 'ESRCH') oldGroup = 'gone'; }}
  fs.writeFileSync(result, oldGroup);
  console.log('READY');
  setInterval(() => {{}}, 1000);
}}
"#,
            identity.to_string_lossy(),
            exit_gate.to_string_lossy(),
            result.to_string_lossy(),
            ready_first,
        ));
        let sink = Arc::new(RecordingSink::default());
        let mut spec = base_spec(
            script.path(),
            Readiness::StdoutMarker {
                marker: "READY".to_string(),
                deadline: Duration::from_secs(15),
            },
        );
        spec.restart = RestartPolicy::Bounded {
            max: 1,
            backoff: Duration::ZERO,
            reset_after: Duration::from_secs(600),
        };
        // Allow the system's orphan reaper to remove killed descendants.
        spec.stop.escalate = Duration::from_secs(10);
        spec.stop.total = Duration::from_secs(12);
        let handle = Supervisor::new(spec, ArcSink(Arc::clone(&sink)))
            .start()
            .expect("the clean replacement should reach readiness");
        if ready_first {
            fs::write(&exit_gate, "exit").unwrap();
        }
        let deadline = Instant::now() + Duration::from_secs(15);
        while !result.exists() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        handle.stop().unwrap();

        assert_eq!(
            fs::read_to_string(&result).expect("a replacement must have started"),
            "gone",
            "the old descendant group must be empty before replacement code runs",
        );
        assert_eq!(
            states(&sink).iter()
                .filter(|event| matches!(event, LifecycleState::Starting))
                .count(),
            2,
        );
    }

    #[cfg(unix)]
    #[test]
    fn ready_leader_exit_kills_descendants_before_restart() {
        assert_exited_leader_tree_is_gone_before_restart(true);
    }

    #[cfg(unix)]
    #[test]
    fn pre_readiness_leader_exit_kills_descendants_before_restart() {
        assert_exited_leader_tree_is_gone_before_restart(false);
    }

    fn restarting_spec(script: &NamedTempFile, reset_after: Duration) -> ProcessSpec {
        let mut spec = base_spec(
            script.path(),
            Readiness::StdoutMarker {
                marker: "READY".to_string(),
                deadline: Duration::from_secs(20),
            },
        );
        spec.restart = RestartPolicy::Bounded {
            max: 1,
            backoff: Duration::from_millis(20),
            reset_after,
        };
        spec
    }

    /// A real process that says it is ready, then crashes.
    fn crash_after(alive_ms: u32) -> NamedTempFile {
        node_script(&format!(
            "console.log('READY'); setTimeout(() => process.exit(17), {alive_ms});"
        ))
    }

    fn wait_for_states(
        sink: &RecordingSink,
        done: impl Fn(&[LifecycleState]) -> bool,
    ) -> Vec<LifecycleState> {
        let deadline = Instant::now() + Duration::from_secs(40);
        loop {
            let seen = states(sink);
            if done(&seen) || Instant::now() >= deadline {
                return seen;
            }
            thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn a_ready_process_that_cannot_be_restarted_reports_that_it_gave_up() {
        let script = crash_after(50);
        let sink = Arc::new(RecordingSink::default());
        let handle = Supervisor::new(
            restarting_spec(&script, Duration::from_secs(600)),
            ArcSink(Arc::clone(&sink)),
        )
        .start()
        .unwrap();

        let seen = wait_for_states(&sink, |seen| seen.contains(&LifecycleState::GaveUp));

        assert_eq!(seen.last(), Some(&LifecycleState::GaveUp), "{seen:?}");
        assert_eq!(
            seen.iter().filter(|state| matches!(state, LifecycleState::Ready)).count(),
            2,
            "one start and the one restart it is allowed: {seen:?}"
        );
        assert!(handle.has_ended());
    }

    #[test]
    fn a_requested_stop_is_not_reported_as_giving_up() {
        let script = node_script("console.log('READY'); setInterval(() => {}, 1000);");
        let sink = Arc::new(RecordingSink::default());
        let handle = Supervisor::new(
            restarting_spec(&script, Duration::from_secs(600)),
            ArcSink(Arc::clone(&sink)),
        )
        .start()
        .unwrap();
        assert!(!handle.has_ended());
        handle.stop().unwrap();
        thread::sleep(Duration::from_millis(100));
        assert!(!states(&sink).contains(&LifecycleState::GaveUp));
    }

    #[test]
    fn a_process_that_ran_long_enough_has_all_its_restarts_again() {
        let script = crash_after(150);
        let sink = Arc::new(RecordingSink::default());
        // The limit is one restart, and each run outlasts `reset_after`.
        let handle = Supervisor::new(
            restarting_spec(&script, Duration::from_millis(100)),
            ArcSink(Arc::clone(&sink)),
        )
        .start()
        .unwrap();
        let restarts = |seen: &[LifecycleState]| {
            seen.iter().filter(|state| matches!(state, LifecycleState::Restarting)).count()
        };

        let seen = wait_for_states(&sink, |seen| {
            restarts(seen) >= 4 || seen.contains(&LifecycleState::GaveUp)
        });

        let _ = handle.stop();
        assert!(restarts(&seen) >= 4, "{seen:?}");
        assert!(!seen.contains(&LifecycleState::GaveUp), "{seen:?}");
    }

    /// 2001:db8::/32 is reserved for documentation, so this machine does not
    /// have it, as a machine without IPv6 does not have ::1.
    const ABSENT_IPV6: Ipv6Addr = Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 1);

    #[test]
    fn a_computer_without_ipv6_still_has_free_ports() {
        let port = allocate_loopback_port(false, None).unwrap();
        assert!(
            loopback_port_is_free_with(port, ABSENT_IPV6),
            "bind says {:?}",
            TcpListener::bind((ABSENT_IPV6, port)).err()
        );
        #[cfg(unix)]
        assert!(ipv6_is_unavailable(&io::Error::from_raw_os_error(libc::EAFNOSUPPORT)));
    }

    #[test]
    fn a_port_held_on_either_loopback_address_is_taken() {
        let held = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        assert!(!loopback_port_is_free_with(held.local_addr().unwrap().port(), ABSENT_IPV6));
        // Skipped only where ::1 does not exist.
        if let Ok(held) = TcpListener::bind((Ipv6Addr::LOCALHOST, 0)) {
            assert!(!loopback_port_is_free(held.local_addr().unwrap().port()));
        }
    }

    #[test]
    fn each_start_says_whether_the_last_child_ended_by_itself() {
        let report = NamedTempFile::new().unwrap();
        // Ends before it is ready, hangs until the app stops it, ends after
        // it was ready, then stays up until the app closes.
        let script = node_script(&format!(
            r#"const fs = require('node:fs');
const report = {:?};
fs.appendFileSync(report, process.env.PDPP_PREVIOUS_EXIT + '\n');
const start = fs.readFileSync(report, 'utf8').split('\n').length - 1;
if (start === 1) process.exit(3);
if (start !== 2) console.log('READY');
if (start === 3) setTimeout(() => process.exit(4), 50);
setInterval(() => {{}}, 1000);
"#,
            report.path().to_string_lossy()
        ));
        let sink = Arc::new(RecordingSink::default());
        let mut spec = base_spec(
            script.path(),
            Readiness::StdoutMarker {
                marker: "READY".to_string(),
                deadline: Duration::from_secs(2),
            },
        );
        spec.restart = RestartPolicy::Bounded {
            max: 5,
            backoff: Duration::from_millis(20),
            reset_after: Duration::from_secs(600),
        };
        let handle = Supervisor::new(spec, ArcSink(Arc::clone(&sink)))
            .start()
            .unwrap();
        let starts = || fs::read_to_string(report.path()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline
            && states(&sink)
                .iter()
                .filter(|event| matches!(event, LifecycleState::Ready))
                .count()
                < 2
        {
            thread::sleep(Duration::from_millis(20));
        }
        handle.stop().unwrap();

        // The app stopped the last one itself, so nothing started after it.
        assert_eq!(starts(), "other\nself\nother\nself\n");
    }

    #[test]
    fn bounded_restart_recovers_after_one_real_child_crash() {
        let marker = NamedTempFile::new().unwrap();
        fs::remove_file(marker.path()).unwrap();
        let script = node_script(&format!(
            r#"const fs = require('node:fs');
const marker = {:?};
if (!fs.existsSync(marker)) {{
  fs.writeFileSync(marker, 'first-start');
  console.log('READY');
  setTimeout(() => process.exit(17), 100);
}} else {{
  console.log('READY');
  setInterval(() => {{}}, 1000);
}}
"#,
            marker.path().to_string_lossy()
        ));
        let sink = Arc::new(RecordingSink::default());
        let mut spec = base_spec(
            script.path(),
            Readiness::StdoutMarker {
                marker: "READY".to_string(),
                deadline: Duration::from_secs(3),
            },
        );
        spec.restart = RestartPolicy::Bounded {
            max: 1,
            backoff: Duration::from_millis(50),
            reset_after: Duration::from_secs(600),
        };
        let handle = Supervisor::new(spec, ArcSink(Arc::clone(&sink)))
            .start()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline
            && states(&sink)
                .iter()
                .filter(|event| matches!(event, LifecycleState::Ready))
                .count()
                < 2
        {
            thread::sleep(Duration::from_millis(20));
        }
        handle.stop().unwrap();

        let events = states(&sink);
        assert!(events
            .iter()
            .any(|event| matches!(event, LifecycleState::Exited { code: Some(17) })));
        assert!(events
            .iter()
            .any(|event| matches!(event, LifecycleState::Restarting)));
        assert_eq!(
            events
                .iter()
                .filter(|event| matches!(event, LifecycleState::Ready))
                .count(),
            2
        );
    }

    /// Negative control for the PDEATHSIG addition in `spawn_process`: this
    /// test process IS the "app" (its PID is the child's real parent), and
    /// it stays alive throughout. If PDEATHSIG were armed from a
    /// short-lived, fire-and-forget helper thread that returns right after
    /// `Command::spawn()` -- the exact trap documented in
    /// project_pdeathsig_thread_trap and guarded against by installing it
    /// from `run_supervisor`'s long-lived `{label}-supervisor` thread
    /// instead -- then that thread returning (which happens routinely,
    /// once the child reaches readiness and the loop moves into
    /// `monitor_ready_process`'s poll, and again on every timer tick of
    /// that poll) would `PR_SET_PDEATHSIG`-kill a perfectly healthy child
    /// even though the real parent process never died. This test lets a
    /// real supervised child run, reach Ready, and sit in steady state for
    /// several multiples of the supervisor's own poll interval
    /// (`READINESS_POLL_INTERVAL` = 50ms) while this process stays alive,
    /// and asserts the child is still alive and non-zombie at the end.
    // Negative control for the same Linux-only PDEATHSIG backstop; see the
    // target_os = "linux" gate on spawn_process's pre_exec block.
    #[cfg(target_os = "linux")]
    #[test]
    fn healthy_child_survives_while_the_parent_process_stays_alive() {
        let child_pid = NamedTempFile::new().unwrap();
        let script = node_script(&format!(
            r#"const fs = require('node:fs');
fs.writeFileSync({:?}, String(process.pid));
console.log('READY');
setInterval(() => {{}}, 1000);
"#,
            child_pid.path().to_string_lossy()
        ));
        let sink = Arc::new(RecordingSink::default());
        let spec = base_spec(
            script.path(),
            Readiness::StdoutMarker {
                marker: "READY".to_string(),
                deadline: Duration::from_secs(3),
            },
        );
        let handle = Supervisor::new(spec, ArcSink(Arc::clone(&sink)))
            .start()
            .expect("supervisor should start");

        let ready_deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < ready_deadline
            && !states(&sink)
                .iter()
                .any(|event| matches!(event, LifecycleState::Ready))
        {
            thread::sleep(Duration::from_millis(20));
        }
        assert!(
            states(&sink)
                .iter()
                .any(|event| matches!(event, LifecycleState::Ready)),
            "child never reached Ready"
        );
        let pid = fs::read_to_string(child_pid.path())
            .unwrap()
            .trim()
            .parse::<libc::pid_t>()
            .expect("child should have written its own pid");
        let _guard = KillOnDrop(vec![pid]);

        // Sit in steady state for well over 10x the poll interval the
        // `{label}-supervisor` thread uses in monitor_ready_process's loop
        // (READINESS_POLL_INTERVAL = 50ms) -- if PDEATHSIG had been wired
        // to fire on that thread's per-tick wakeup/sleep cycle rather than
        // on the app process's own death, this window is where it would
        // show up as a spuriously killed child. Sample the child's real
        // /proc STAT throughout, not just the lifecycle event sink, so a
        // PDEATHSIG-induced kill (zombie) is caught directly even if it
        // happened to race with (or get masked by) event delivery.
        let observe_deadline = Instant::now() + Duration::from_millis(600);
        while Instant::now() < observe_deadline {
            let state = proc_stat_state(pid);
            assert!(
                matches!(state, Some(s) if s != 'Z'),
                "healthy child (pid {pid}) died or zombied while its parent process was alive \
                 -- PDEATHSIG likely fired on a spawning-thread exit rather than the app \
                 process's own death; STAT was {state:?}"
            );
            thread::sleep(Duration::from_millis(20));
        }

        let events = states(&sink);
        assert!(
            !events
                .iter()
                .any(|event| matches!(event, LifecycleState::Exited { .. })),
            "a healthy child must not exit on its own while its parent process is alive: {events:?}"
        );

        handle.stop().unwrap();
    }

    #[test]
    fn cleared_environment_contains_only_the_spec_allowlist() {
        let report = NamedTempFile::new().unwrap();
        let script = node_script(
            r#"const fs = require('node:fs');
fs.writeFileSync(process.env.REPORT_PATH, JSON.stringify(process.env));
console.log('ENV-READY');
setInterval(() => {}, 1000);
"#,
        );
        let sink = Arc::new(RecordingSink::default());
        let mut spec = base_spec(
            script.path(),
            Readiness::StdoutMarker {
                marker: "ENV-READY".to_string(),
                deadline: Duration::from_secs(3),
            },
        );
        spec.env.vars.insert(
            OsString::from("REPORT_PATH"),
            report.path().as_os_str().to_os_string(),
        );
        spec.env
            .vars
            .insert(OsString::from("ALLOWED"), OsString::from("yes"));
        spec.env
            .vars
            .insert(OsString::from("SECRET"), OsString::from("should-not-leak"));
        spec.env.vars.remove(OsStr::new("SECRET"));
        let handle = Supervisor::new(spec, ArcSink(Arc::clone(&sink)))
            .start()
            .unwrap();
        handle.stop().unwrap();

        let environment: Value =
            serde_json::from_str(&fs::read_to_string(report.path()).unwrap()).unwrap();
        let object = environment.as_object().unwrap();
        for key in object.keys() {
            assert!(
                [
                    "ALLOWED",
                    "PORT",
                    "REPORT_PATH",
                    PARENT_LIFELINE_ENV,
                    PREVIOUS_EXIT_ENV
                ]
                .contains(&key.as_str())
                    || is_windows_runtime_environment_key(OsStr::new(key)),
                "unexpected child environment variable: {key}"
            );
        }
        assert_eq!(object.get("ALLOWED").and_then(Value::as_str), Some("yes"));
        assert!(object.get("SECRET").is_none());
        assert!(object
            .get("PORT")
            .and_then(Value::as_str)
            .unwrap()
            .parse::<u16>()
            .is_ok());
        assert_eq!(
            object.get("REPORT_PATH").and_then(Value::as_str),
            Some(report.path().to_str().unwrap())
        );
    }

    #[test]
    fn windows_cleared_environment_preserves_runtime_variables() {
        let inherited = [
            ("sYsTeMrOoT", "C:\\Windows"),
            ("SystemDrive", "C:"),
            ("windir", "C:\\Windows"),
            ("temp", "C:\\Temp"),
            ("TMP", "C:\\Temp"),
            ("Path", "C:\\Windows\\System32"),
            ("PATHEXT", ".COM;.EXE;.BAT;.CMD"),
            ("UNRELATED_SECRET", "do-not-forward"),
        ]
        .map(|(key, value)| (OsString::from(key), OsString::from(value)));
        let configured =
            BTreeMap::from([(OsString::from("NODE_ENV"), OsString::from("production"))]);
        let environment = windows_child_environment(inherited, &configured);

        for required in WINDOWS_RUNTIME_ENVIRONMENT_KEYS {
            assert!(
                environment
                    .keys()
                    .any(|key| key.to_string_lossy().eq_ignore_ascii_case(required)),
                "Windows child environment must preserve {required}"
            );
        }
        assert_eq!(
            environment.get(OsStr::new("NODE_ENV")),
            Some(&OsString::from("production"))
        );
        assert!(!environment.keys().any(|key| key
            .to_string_lossy()
            .eq_ignore_ascii_case("UNRELATED_SECRET")));
    }

    #[cfg(unix)]
    #[test]
    fn unix_process_group_stop_kills_a_child_of_a_child() {
        let child_pid = NamedTempFile::new().unwrap();
        let grandchild_done = NamedTempFile::new().unwrap();
        let script = node_script(&format!(
            r#"const fs = require('node:fs');
const {{ spawn }} = require('node:child_process');
const done = {:?};
const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {{ require('node:fs').writeFileSync(process.env.DONE, 'terminated'); process.exit(0); }}); process.stdout.write('armed'); setInterval(() => {{}}, 1000);"], {{ env: {{ DONE: done }}, stdio: ['ignore', 'pipe', 'ignore'] }});
// Report ready only after the grandchild has installed its SIGTERM handler.
child.stdout.once('data', () => {{
  fs.writeFileSync({:?}, String(child.pid));
  console.log('GROUP-READY');
}});
setInterval(() => {{}}, 1000);
"#,
            grandchild_done.path().to_string_lossy(),
            child_pid.path().to_string_lossy()
        ));
        let sink = Arc::new(RecordingSink::default());
        let spec = base_spec(
            script.path(),
            Readiness::StdoutMarker {
                marker: "GROUP-READY".to_string(),
                deadline: Duration::from_secs(15),
            },
        );
        let handle = Supervisor::new(spec, ArcSink(Arc::clone(&sink)))
            .start()
            .unwrap();
        handle.stop().unwrap();

        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline
            && fs::read_to_string(grandchild_done.path())
                .unwrap()
                .is_empty()
        {
            thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(
            fs::read_to_string(grandchild_done.path()).unwrap(),
            "terminated"
        );
        let pid = fs::read_to_string(child_pid.path())
            .unwrap()
            .parse::<libc::pid_t>()
            .unwrap();
        // The orphaned grandchild stays a zombie until its new parent reaps it,
        // so poll until the pid is gone instead of checking once.
        let deadline = Instant::now() + Duration::from_secs(15);
        let mut errno = None;
        while Instant::now() < deadline {
            if unsafe { libc::kill(pid, 0) } == -1 {
                errno = io::Error::last_os_error().raw_os_error();
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(errno, Some(libc::ESRCH));
    }

    #[cfg(unix)]
    #[test]
    fn unix_force_kill_terminates_signal_ignoring_descendant_within_budget() {
        let child_pid = NamedTempFile::new().unwrap();
        let script = node_script(&format!(
            r#"const fs = require('node:fs');
const {{ spawn }} = require('node:child_process');
const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {{}}); setInterval(() => {{}}, 1000);"], {{ stdio: 'ignore' }});
fs.writeFileSync({:?}, String(child.pid));
process.on('SIGTERM', () => {{}});
console.log('FORCE-READY');
setInterval(() => {{}}, 1000);
"#,
            child_pid.path().to_string_lossy()
        ));
        let sink = Arc::new(RecordingSink::default());
        let mut spec = base_spec(
            script.path(),
            Readiness::StdoutMarker {
                marker: "FORCE-READY".to_string(),
                deadline: Duration::from_secs(3),
            },
        );
        spec.stop = StopPolicy {
            grace: Duration::from_millis(100),
            escalate: Duration::from_millis(300),
            total: Duration::from_millis(750),
        };
        let budget = spec.stop.total;
        let handle = Supervisor::new(spec, ArcSink(Arc::clone(&sink)))
            .start()
            .unwrap();
        let pid_deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < pid_deadline
            && fs::read_to_string(child_pid.path())
                .unwrap()
                .trim()
                .is_empty()
        {
            thread::sleep(Duration::from_millis(20));
        }
        let pid = fs::read_to_string(child_pid.path())
            .unwrap()
            .parse::<libc::pid_t>()
            .unwrap();

        let started = Instant::now();
        handle.stop().unwrap();

        assert!(
            started.elapsed() <= budget + Duration::from_millis(250),
            "force stop exceeded {:?}: {:?}",
            budget,
            started.elapsed()
        );
        assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
        assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
    }


    // Own the surviving group member here so a zombie reliably holds the
    // group until the test explicitly reaps it, independently of PID 1.
    #[cfg(unix)]
    fn failed_group_fixture() -> (ProcessSpec, Arc<SupervisorState>, Child, libc::pid_t) {
        use std::os::unix::process::CommandExt;
        install_parent_signal_handlers().unwrap();
        let mut leader = Command::new("/bin/sh")
            .args(["-c", "read line"])
            .stdin(Stdio::piped())
            .process_group(0)
            .spawn().unwrap();
        let pgid = leader.id() as libc::pid_t;
        let member = Command::new("/bin/sh")
            .args(["-c", "exec sleep 60"])
            .process_group(pgid)
            .spawn().unwrap();
        register_process_group(pgid as u32).unwrap();
        drop(leader.stdin.take());
        let deadline = Instant::now() + Duration::from_secs(2);
        while !leader_is_waitable(pgid) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        assert!(leader_is_waitable(pgid));
        let state = Arc::new(SupervisorState::new());
        *state.child.lock().unwrap() = Some(leader);
        *state.process_group_id.lock().unwrap() = Some(pgid);
        let mut spec = base_spec(Path::new("unused"), Readiness::StdoutMarker {
            marker: "READY".into(), deadline: Duration::from_secs(1),
        });
        spec.stop = StopPolicy {
            grace: Duration::ZERO, escalate: Duration::ZERO, total: Duration::ZERO,
        };
        (spec, state, member, pgid)
    }

    #[cfg(unix)]
    fn group_is_registered(pgid: libc::pid_t) -> bool {
        PROCESS_GROUP_REGISTRY.get().unwrap().as_ref().unwrap()
            .lock().unwrap().contains(&pgid)
    }

    #[cfg(unix)]
    fn leader_is_waitable(pid: libc::pid_t) -> bool {
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        unsafe {
            libc::waitid(libc::P_PID, pid as libc::id_t, &mut info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT) == 0
                && info.si_pid() == pid
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn stop_kills_a_term_ignoring_member_hidden_from_the_group_scan() {
        let leader_pid = NamedTempFile::new().unwrap();
        let member_pid = NamedTempFile::new().unwrap();
        let script = node_script(&format!(
            r#"const fs = require('node:fs');
const {{ spawn }} = require('node:child_process');
const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {{}}); process.stdout.write('armed'); setInterval(() => {{}}, 1000);"], {{ stdio: ['ignore', 'pipe', 'ignore'] }});
child.stdout.once('data', () => {{
  fs.writeFileSync({:?}, String(child.pid));
  fs.writeFileSync({:?}, String(process.pid));
  console.log('GROUP-READY');
}});
setInterval(() => {{}}, 1000);
"#,
            member_pid.path().to_string_lossy(),
            leader_pid.path().to_string_lossy()
        ));
        let spec = base_spec(
            script.path(),
            Readiness::StdoutMarker {
                marker: "GROUP-READY".to_string(),
                deadline: Duration::from_secs(15),
            },
        );
        let handle = Supervisor::new(spec, ArcSink(Arc::new(RecordingSink::default())))
            .start()
            .unwrap();
        let pgid = fs::read_to_string(leader_pid.path()).unwrap().parse::<u32>().unwrap();
        let member = fs::read_to_string(member_pid.path()).unwrap().parse::<libc::pid_t>().unwrap();
        SCAN_HIDDEN_GROUPS.lock().unwrap().insert(pgid);
        let stopped = handle.stop();
        SCAN_HIDDEN_GROUPS.lock().unwrap().remove(&pgid);
        stopped.unwrap();
        // The member ignores SIGTERM and the scan cannot see it, so only the
        // final SIGKILL before unregistering can end it. It may linger as a
        // zombie until its new parent reaps it, so poll.
        let deadline = Instant::now() + Duration::from_secs(15);
        let mut errno = None;
        while Instant::now() < deadline {
            if unsafe { libc::kill(member, 0) } == -1 {
                errno = io::Error::last_os_error().raw_os_error();
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        if errno.is_none() {
            unsafe { libc::kill(member, libc::SIGKILL) };
        }
        assert_eq!(errno, Some(libc::ESRCH), "hidden SIGTERM-ignoring member survived stop");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn unreadable_or_vanished_proc_entries_do_not_fail_group_cleanup() {
        assert!(proc_stat_error_skips_entry(&io::Error::from(io::ErrorKind::NotFound)));
        assert!(proc_stat_error_skips_entry(&io::Error::from(io::ErrorKind::PermissionDenied)));
        assert!(proc_stat_error_skips_entry(&io::Error::from_raw_os_error(libc::ESRCH)));
        assert!(proc_stat_error_skips_entry(&io::Error::from_raw_os_error(libc::EACCES)));
        assert!(!proc_stat_error_skips_entry(&io::Error::from_raw_os_error(libc::EIO)));
        assert!(!proc_stat_error_skips_entry(&io::Error::from_raw_os_error(libc::EMFILE)));
        // No process can be in a group above pid_max; a full scan of this
        // host's procfs, including entries of other users, must succeed.
        assert!(!process_group_has_other_members(0x7fff_fff0).unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn failed_cleanup_keeps_zombie_anchor_until_registry_removal() {
        let (spec, state, mut member, pgid) = failed_group_fixture();
        let cleanup = stop_current_child(&spec, &state);
        let registry = PROCESS_GROUP_REGISTRY.get().unwrap().as_ref().unwrap();
        let registered = registry.lock().unwrap();
        let anchored_before = leader_is_waitable(pgid);
        let retained = registered.contains(&pgid);
        let _ = member.kill();
        member.wait().unwrap();
        // Holding the registry lock prevents removal. Reaping must wait too.
        thread::sleep(Duration::from_millis(60));
        let anchored_until_removal = leader_is_waitable(pgid);
        drop(registered);
        let deadline = Instant::now() + Duration::from_secs(2);
        while (group_is_registered(pgid) || leader_is_waitable(pgid))
            && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        let retired = !group_is_registered(pgid) && !leader_is_waitable(pgid);
        unregister_process_group(pgid);
        assert!(cleanup.is_err());
        assert!(retained);
        assert!(anchored_before, "registered leader was already reaped");
        assert!(anchored_until_removal, "leader reaped before registry removal");
        assert!(retired, "leader not reaped after registry removal");
    }

    #[cfg(unix)]
    #[test]
    fn retirement_spawn_failure_returns_without_reaping_anchor() {
        let (spec, state, mut member, pgid) = failed_group_fixture();
        state.fail_retirement_spawn.store(true, Ordering::Release);
        let worker_state = Arc::clone(&state);
        let (tx, rx) = mpsc::channel();
        let caller = thread::spawn(move || {
            let result = stop_current_child(&spec, &worker_state);
            tx.send(result.is_err()).unwrap();
        });
        let returned = rx.recv_timeout(Duration::from_millis(200));
        let anchored = leader_is_waitable(pgid);
        let retained = group_is_registered(pgid);
        let _ = member.kill();
        member.wait().unwrap();
        caller.join().unwrap();
        // Explicit test teardown: unregister before reaping our leader.
        unregister_process_group(pgid);
        if let Some(mut leader) = state.child.lock().unwrap().take() {
            leader.wait().unwrap();
        }
        assert_eq!(returned.ok(), Some(true), "spawn failure blocked cleanup");
        assert!(anchored, "spawn failure reaped registered leader");
        assert!(retained, "spawn failure discarded registration");
        assert!(state.cleanup_error.lock().unwrap().is_some());
    }

    #[cfg(unix)]
    #[test]
    fn failed_cleanup_registration_retires_without_another_supervisor_call() {
        let (spec, state, mut member, pgid) = failed_group_fixture();
        let cleanup = stop_current_child(&spec, &state);
        let held = process_group_exists(pgid as u32) && group_is_registered(pgid);
        // Reap even on a regression so this test never leaves a live process.
        let _ = member.kill();
        member.wait().unwrap();
        assert!(cleanup.is_err());
        assert!(held, "the surviving group must stay registered");
        // The leader itself remains a zombie until retirement unregisters.
        let deadline = Instant::now() + Duration::from_secs(2);
        while group_is_registered(pgid) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        let retired = !group_is_registered(pgid);
        unregister_process_group(pgid); // failure-path test hygiene
        assert!(retired, "empty failed group remained in the shutdown registry");
    }

    #[cfg(unix)]
    #[test]
    fn stop_reports_post_crash_cleanup_failure_after_finished() {
        let (spec, state, mut member, pgid) = failed_group_fixture();
        let sink: Arc<dyn EventSink> = Arc::new(RecordingSink::default());
        let mut restart_count = 0;
        assert!(!monitor_ready_process(&spec, &state, &sink, &mut restart_count));
        state.finish();
        let handle = SupervisorHandle {
            state, port: 0, stop_budget: Duration::from_secs(1),
        };
        let result = handle.stop();
        let _ = member.kill();
        member.wait().unwrap();
        // Don't unregister early on the fixed implementation: let its worker
        // observe ESRCH before this test returns.
        let deadline = Instant::now() + Duration::from_secs(2);
        while group_is_registered(pgid) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        unregister_process_group(pgid);
        assert!(result.is_err(), "post-crash cleanup failure was reported as success");
    }

    #[derive(Clone)]
    struct ArcSink(Arc<RecordingSink>);

    impl EventSink for ArcSink {
        fn emit(&self, event: ProcessLifecycleEvent) {
            self.0.emit(event);
        }
    }
}


#[cfg(test)]
#[test]
fn staged_server_disk_full_exit_is_typed() {
    assert!(startup_disk_full_exit("reference-implementation", Some(74)));
    assert!(!startup_disk_full_exit("console", Some(74)));
    assert!(!startup_disk_full_exit("reference-implementation", Some(1)));
    assert!(!startup_disk_full_exit("reference-implementation", None));
}
