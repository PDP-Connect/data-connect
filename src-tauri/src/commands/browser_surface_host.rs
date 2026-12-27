// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Host-owned browser surfaces for the unified desktop stack. The reference
// implementation talks to this narrow loopback capability endpoint and keeps
// the returned surface id opaque.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
#[cfg(test)]
use std::net::SocketAddr;
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

const BROWSER_SURFACE_PATH: &str = "/browser-surface/leases";
/// `DELETE /browser-surface/profiles/<connector_id>/<connection_id>` resets one
/// connection's persistent profile after the owner deletes or revokes it.
const BROWSER_PROFILE_PATH: &str = "/browser-surface/profiles/";
/// `GET` tells what this host can do, so that the RI asks for nothing else.
const CAPABILITIES_PATH: &str = "/browser-surface/capabilities";
const CAPABILITIES_PROTOCOL_VERSION: u32 = 1;
const MAX_HTTP_REQUEST_BYTES: usize = 64 * 1024;
const BROWSER_START_TIMEOUT: Duration = Duration::from_secs(10);
const DEVTOOLS_PROBE_TIMEOUT: Duration = Duration::from_millis(300);
const HTTP_READ_TIMEOUT: Duration = Duration::from_secs(5);
/// Bytes of browser stderr kept for diagnosing a failed launch.
const STDERR_TAIL_BYTES: usize = 8 * 1024;
/// Chromium prints this when it cannot create its sandbox, for example when
/// AppArmor restricts unprivileged user namespaces (Ubuntu 23.10+).
const NO_USABLE_SANDBOX_SIGNATURE: &str = "No usable sandbox!";
pub(crate) const BROWSER_SANDBOX_UNAVAILABLE: &str = "browser_sandbox_unavailable";
const SURFACE_START_FAILED: &str = "surface_start_failed";
const BROWSER_PROFILE_IN_USE: &str = "browser_profile_in_use";
/// The request asked for a private display and the host cannot give one.
const PRIVATE_DISPLAY_UNAVAILABLE: &str = "private_display_unavailable";
/// The run was released, so the host refuses to start a browser for it again.
const RUN_RELEASED: &str = "run_released";
/// How long a released run stays refused. The RI's host allocator gives each
/// start request a 5 s timeout and sends no start for a run after it has
/// released it, so no start of a released run can still be on its way 15
/// minutes later. Only ids older than this are forgotten; a count cap would
/// forget a run that could still arrive.
const RELEASED_RUN_FENCE: Duration = Duration::from_secs(15 * 60);
const BROWSER_PROFILE_IN_USE_MESSAGE: &str =
    "A DataConnect browser window for this account is still open. Close it and try again.";

#[derive(Debug, Deserialize)]
struct AcquireRequest {
    /// Stable idempotency key for acquisition and cancellation.
    run_id: String,
    connector_id: String,
    /// The RI connection (account) the run collects for. Every connection has
    /// its own profile, so an acquire without one is refused.
    connection_id: String,
    // Older children may still send migrate_connector_profile. Serde ignores it.
    #[serde(default)]
    headless: bool,
    /// Show the browser's window on a display of its own, never on the
    /// person's screen, or refuse. Such a browser is not headless.
    #[serde(default)]
    private_display: bool,
}

#[derive(Debug, Serialize)]
struct Capabilities {
    protocol_version: u32,
    private_display: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
struct AcquireResponse {
    surface_id: String,
    cdp_url: String,
}

#[derive(Debug, Serialize)]
struct ErrorResponse<'a> {
    error: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

/// A browser launch failure with a stable, machine-readable code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct BrowserLaunchError {
    pub code: &'static str,
    pub message: String,
}

impl BrowserLaunchError {
    fn start_failed(message: impl Into<String>) -> Self {
        Self {
            code: SURFACE_START_FAILED,
            message: message.into(),
        }
    }

    fn sandbox_unavailable() -> Self {
        Self {
            code: BROWSER_SANDBOX_UNAVAILABLE,
            message: sandbox_unavailable_message(),
        }
    }

    fn private_display_unavailable(message: impl Into<String>) -> Self {
        Self {
            code: PRIVATE_DISPLAY_UNAVAILABLE,
            message: message.into(),
        }
    }

    fn run_released() -> Self {
        Self {
            code: RUN_RELEASED,
            message: "Run id has already been released".into(),
        }
    }

    fn profile_in_use() -> Self {
        Self {
            code: BROWSER_PROFILE_IN_USE,
            message: BROWSER_PROFILE_IN_USE_MESSAGE.into(),
        }
    }
}

impl From<String> for BrowserLaunchError {
    fn from(message: String) -> Self {
        Self::start_failed(message)
    }
}

impl From<&str> for BrowserLaunchError {
    fn from(message: &str) -> Self {
        Self::start_failed(message)
    }
}

pub(crate) fn sandbox_unavailable_message() -> String {
    "This Linux distribution blocks the sandbox of the browser that DataConnect \
     bundles or downloads. Install Google Chrome or Chromium from a .deb package; \
     DataConnect uses the first of /usr/bin/google-chrome, \
     /usr/bin/google-chrome-stable, /usr/bin/chromium or /usr/bin/chromium-browser."
        .into()
}

/// Run ids the host released, each refused for `RELEASED_RUN_FENCE` after its
/// latest release. There is one entry per run id: releasing a run again moves
/// its entry, so memory follows the distinct runs released in the last window
/// (the RI gives each run its own id and releases it once or twice), not the
/// number of release calls. Entries expire on every call and on the idle tick
/// of the server loop (`HostState::expire_released_runs`). The caller passes
/// the time, so the fence is testable without waiting. A run id names one run:
/// a released id that is used again for new work is refused for the window.
#[derive(Default)]
struct ReleasedRuns {
    released: HashMap<String, (Instant, u64)>,
    /// The same entries in expiry order. The sequence number keeps two
    /// releases at one instant apart.
    by_time: BTreeMap<(Instant, u64), String>,
    next_sequence: u64,
}

impl ReleasedRuns {
    fn insert(&mut self, run_id: String, now: Instant) {
        self.expire(now);
        if let Some(previous) = self.released.remove(&run_id) {
            self.by_time.remove(&previous);
        }
        let key = (now, self.next_sequence);
        self.next_sequence += 1;
        self.by_time.insert(key, run_id.clone());
        self.released.insert(run_id, key);
    }

    fn contains(&mut self, run_id: &str, now: Instant) -> bool {
        self.expire(now);
        self.released.contains_key(run_id)
    }

    fn expire(&mut self, now: Instant) {
        loop {
            let Some(&(released, sequence)) = self.by_time.keys().next() else {
                break;
            };
            if now.saturating_duration_since(released) < RELEASED_RUN_FENCE {
                break;
            }
            if let Some(run_id) = self.by_time.remove(&(released, sequence)) {
                self.released.remove(&run_id);
            }
        }
    }
}

struct BrowserSurfaceLease {
    run_id: String,
    connector_id: String,
    connection_id: String,
    headless: bool,
    private_display: bool,
    /// None means startup failed and process cleanup is still pending.
    response: Option<AcquireResponse>,
    /// What must end, in this order, before the profile is free: the browser,
    /// then its private display. Each goes from the list once it has ended.
    processes: Vec<u32>,
    /// A release could not terminate the browser. The lease is kept, but it is
    /// no longer a usable surface: the next acquire for its connection
    /// retries the termination before it checks for a conflict.
    cleanup_pending: bool,
}

#[derive(Debug)]
enum ProfileResetError {
    Invalid(String),
    InUse,
    Failed(String),
}

struct HostState {
    /// Holds the profiles, and the leases that let the next start of the app
    /// end a browser this one leaves over.
    surface_root: PathBuf,
    profile_root: PathBuf,
    resource_dir: Option<PathBuf>,
    browser_path_override: Option<PathBuf>,
    leases: Mutex<HashMap<String, BrowserSurfaceLease>>,
    /// Cookies and records of the private displays.
    displays_root: PathBuf,
    /// The browsers and their private displays.
    /// Keep process handles and leases until termination is verified, so
    /// cleanup retries cannot expose a still-live profile to reset.
    browsers: Mutex<HashMap<u32, Child>>,
    /// Windows ends each browser when the app's handle to its job closes.
    #[cfg(windows)]
    jobs: Mutex<HashMap<u32, super::process_supervisor::windows_job::KillOnCloseJob>>,
    #[cfg(test)]
    fail_termination: AtomicBool,
    /// Where tests look for Xvfb.
    #[cfg(test)]
    xvfb_directory: Mutex<Option<PathBuf>>,
    /// Prevent a late POST from recreating a lease after its run was released.
    cancelled_runs: Mutex<ReleasedRuns>,
    closed: AtomicBool,
    /// Moves the fence clock forward in tests.
    #[cfg(test)]
    clock_skew: Mutex<Duration>,
}

impl HostState {
    fn new(
        surface_root: PathBuf,
        resource_dir: Option<PathBuf>,
        browser_path_override: Option<PathBuf>,
    ) -> Self {
        Self {
            profile_root: surface_root.join("profiles"),
            displays_root: surface_root.join("displays"),
            surface_root,
            resource_dir,
            browser_path_override,
            leases: Mutex::new(HashMap::new()),
            browsers: Mutex::new(HashMap::new()),
            #[cfg(windows)]
            jobs: Mutex::new(HashMap::new()),
            #[cfg(test)]
            fail_termination: AtomicBool::new(false),
            #[cfg(test)]
            xvfb_directory: Mutex::new(None),
            cancelled_runs: Mutex::new(ReleasedRuns::default()),
            closed: AtomicBool::new(false),
            #[cfg(test)]
            clock_skew: Mutex::new(Duration::ZERO),
        }
    }

    fn now(&self) -> Instant {
        #[cfg(test)]
        {
            Instant::now() + *self.clock_skew.lock().expect("test clock")
        }
        #[cfg(not(test))]
        {
            Instant::now()
        }
    }

    /// Forget the released runs whose window ended, so an idle host does not
    /// keep them until the next request.
    fn expire_released_runs(&self) {
        if let Ok(mut released) = self.cancelled_runs.lock() {
            released.expire(self.now());
        }
    }

    #[cfg(test)]
    fn advance_clock(&self, by: Duration) {
        *self.clock_skew.lock().expect("test clock") += by;
    }

    fn acquire(&self, request: AcquireRequest) -> Result<AcquireResponse, BrowserLaunchError> {
        validate_request_field("run_id", &request.run_id)?;
        validate_request_field("connector_id", &request.connector_id)?;
        validate_request_field("connection_id", &request.connection_id)?;

        // Admission and launch are serialized. A connection has exactly one
        // persistent profile, so a second launch must not race the first
        // launch or reuse its profile while the first browser is still alive.
        let mut leases = self
            .leases
            .lock()
            .map_err(|_| "Browser surface lease state is unavailable".to_string())?;
        if self.closed.load(Ordering::Acquire) {
            return Err("Browser surface host is shutting down".into());
        }
        if self
            .cancelled_runs
            .lock()
            .map_err(|_| "Browser surface lease state is unavailable".to_string())?
            .contains(&request.run_id, self.now())
        {
            return Err(BrowserLaunchError::run_released());
        }
        // Failed launches own the profile even though no surface was returned.
        // Retry their cleanup before either idempotent reuse or a fresh launch.
        leases.retain(|_, lease| {
            (lease.response.is_some() && !lease.cleanup_pending)
                || lease.connector_id != request.connector_id
                || lease.connection_id != request.connection_id
                || !self.end_processes(lease)
        });
        if let Some(lease) = leases.values().find(|lease| lease.run_id == request.run_id) {
            if lease.connector_id != request.connector_id
                || lease.connection_id != request.connection_id
                || lease.headless != request.headless
                || lease.private_display != request.private_display
            {
                return Err("Run id is already bound to a different browser request".into());
            }
            return lease
                .response
                .clone()
                .filter(|_| !lease.cleanup_pending)
                .ok_or_else(BrowserLaunchError::profile_in_use);
        }
        if leases.values().any(|lease| {
            lease.connector_id == request.connector_id
                && lease.connection_id == request.connection_id
        }) {
            return Err(BrowserLaunchError::profile_in_use());
        }

        let profile_dir = self.profile_dir(&request.connector_id, &request.connection_id)?;
        let segment = connection_profile_segment(&request.connector_id, &request.connection_id);
        if !self.end_left_over_processes(Some(&segment)) {
            return Err(BrowserLaunchError::profile_in_use());
        }
        self.recover_or_refuse_profile(&profile_dir, &leases)?;
        let _ = fs::remove_file(profile_dir.join("DevToolsActivePort"));

        let browser = self.browser_path().ok_or_else(|| {
            BrowserLaunchError::start_failed(
                "No system, downloaded, or bundled Chromium browser is available for host browser surfaces",
            )
        })?;
        // Acquire the process lock before spawning: every live child must have
        // an available owner, including when startup or cleanup fails.
        let mut browsers = self.browsers.lock()
            .map_err(|_| BrowserLaunchError::start_failed("Browser process state is unavailable"))?;
        let mut unended = Vec::new();
        let started = self.start_browser(&browser, &profile_dir, &segment, &request, &mut unended);
        let (response, processes) = match started {
            Ok((endpoint, processes)) => {
                let response = AcquireResponse {
                    surface_id: format!("host-surface-{}", Uuid::new_v4().as_simple()),
                    cdp_url: endpoint,
                };
                (Ok(response), processes)
            }
            Err(error) if unended.is_empty() => return Err(error),
            Err(error) => (Err(error), unended),
        };
        let surface_id = match &response {
            Ok(response) => response.surface_id.clone(),
            Err(_) => format!("host-pending-{}", Uuid::new_v4().as_simple()),
        };
        leases.insert(
            surface_id,
            BrowserSurfaceLease {
                run_id: request.run_id,
                connector_id: request.connector_id,
                connection_id: request.connection_id,
                headless: request.headless,
                private_display: request.private_display,
                response: response.as_ref().ok().cloned(),
                processes: processes.iter().map(Child::id).collect(),
                cleanup_pending: false,
            },
        );
        browsers.extend(processes.into_iter().map(|child| (child.id(), child)));
        response
    }

    /// Start the browser of a request, on a private display when it asks for
    /// one. Returns the endpoint with the processes in the order they must end.
    /// After a failure, `unended` holds in the same order what did not end.
    fn start_browser(
        &self,
        browser: &Path,
        profile_dir: &Path,
        segment: &str,
        request: &AcquireRequest,
        unended: &mut Vec<Child>,
    ) -> Result<(String, Vec<Child>), BrowserLaunchError> {
        let mut display = if request.private_display {
            Some(self.start_display(segment, unended)?)
        } else {
            None
        };
        let launched = launch_browser_with_cleanup(
            browser,
            profile_dir,
            request.headless && display.is_none(),
            display.as_ref(),
            |child| self.record_browser(segment, child),
            |mut child, mut error| {
                if !self.terminate_child(&mut child) {
                    error.message.push_str("; termination failed");
                    unended.push(child);
                }
                error
            },
        );
        match launched {
            Ok((child, endpoint)) => {
                let display = display.map(|display| display.child);
                Ok((endpoint, std::iter::once(child).chain(display).collect()))
            }
            Err(mut error) => {
                if let Some(display) = &mut display {
                    if error.code == SURFACE_START_FAILED
                        && super::pdpp_browser::browser_child_exited(&mut display.child)
                    {
                        error = BrowserLaunchError::private_display_unavailable(
                            "The private display ended while the browser started",
                        );
                    }
                }
                if let Some(mut display) = display {
                    if !unended.is_empty() || !self.terminate_child(&mut display.child) {
                        unended.push(display.child);
                    }
                }
                Err(error)
            }
        }
    }

    fn start_display(
        &self,
        segment: &str,
        unended: &mut Vec<Child>,
    ) -> Result<super::private_display::PrivateDisplay, BrowserLaunchError> {
        let program = self.xvfb_path().ok_or_else(|| {
            BrowserLaunchError::private_display_unavailable("Xvfb is not installed")
        })?;
        super::private_display::start(&program, &self.displays_root, segment, |child| {
            super::browser_lease::record(&self.displays_root, segment, child)
        })
        .map_err(|failure| {
            if let Some(mut child) = failure.child {
                if !self.terminate_child(&mut child) {
                    unended.push(child);
                }
            }
            BrowserLaunchError::private_display_unavailable(failure.message)
        })
    }

    fn xvfb_path(&self) -> Option<PathBuf> {
        #[cfg(test)]
        if let Some(directory) = self.xvfb_directory.lock().expect("test Xvfb").clone() {
            return super::private_display::find_program_in([directory]);
        }
        super::private_display::find_program()
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            protocol_version: CAPABILITIES_PROTOCOL_VERSION,
            private_display: self.xvfb_path().is_some(),
        }
    }

    /// Returns true once the lease is gone: it was already absent, or its
    /// browser was verified terminated. Returns false while the browser is
    /// still tracked, so the caller keeps its record and asks again.
    fn release(&self, surface_id: &str) -> bool {
        let Ok(mut leases) = self.leases.lock() else {
            log::error!("Browser surface lease state is poisoned during release");
            return false;
        };
        let Some(lease) = leases.get_mut(surface_id) else {
            // DELETE is deliberately idempotent for RI cleanup retries.
            return true;
        };
        // Fence the run like a run release does, so a delayed acquire for a
        // stopped run is refused instead of starting a browser under its id.
        let Ok(mut cancelled_runs) = self.cancelled_runs.lock() else {
            log::error!("Browser surface cancellation state is poisoned during release");
            return false;
        };
        cancelled_runs.insert(lease.run_id.clone(), self.now());
        drop(cancelled_runs);
        if self.end_processes(lease) {
            leases.remove(surface_id);
            true
        } else {
            // The retained lease is cleanup-pending and protects the profile.
            lease.cleanup_pending = true;
            log::warn!("Browser surface {surface_id} did not terminate cleanly");
            false
        }
    }

    /// Returns true once nothing of this run is left on the host: it had no
    /// lease, or its browser was verified terminated. Returns false while a
    /// browser of the run is still tracked, so the caller keeps its own
    /// record and asks again.
    fn release_run(&self, run_id: &str) -> bool {
        let Ok(mut leases) = self.leases.lock() else {
            log::error!("Browser surface lease state is poisoned during run release");
            return false;
        };
        let Ok(mut cancelled_runs) = self.cancelled_runs.lock() else {
            log::error!("Browser surface cancellation state is poisoned during run release");
            return false;
        };
        cancelled_runs.insert(run_id.to_string(), self.now());
        let lease = leases.iter_mut().find(|(_, lease)| lease.run_id == run_id);
        if let Some((surface_id, lease)) = lease {
            let surface_id = surface_id.clone();
            if self.end_processes(lease) {
                leases.remove(&surface_id);
            } else {
                lease.cleanup_pending = true;
                log::warn!("Browser surface {surface_id} did not terminate cleanly");
                return false;
            }
        }
        true
    }

    fn shutdown(&self) {
        self.closed.store(true, Ordering::Release);
        self.release_all_leases();
        // Leased children that failed cleanup must retain both ownership
        // records for another shutdown/release retry. Also clean up orphans.
        if let Ok(leases) = self.leases.lock() {
            if let Ok(mut browsers) = self.browsers.lock() {
                browsers.retain(|pid, child| {
                    if leases.values().any(|lease| lease.processes.contains(pid)) {
                        return true;
                    }
                    let terminated = self.terminate_child(child);
                    if !terminated {
                        log::warn!("Tracked browser {pid} did not terminate cleanly during shutdown");
                    }
                    !terminated
                });
            }
        }
    }

    fn release_all_leases(&self) {
        let Ok(mut leases) = self.leases.lock() else {
            log::error!("Browser surface lease state is poisoned during stack teardown");
            return;
        };
        leases.retain(|surface_id, lease| {
            if let Ok(mut cancelled_runs) = self.cancelled_runs.lock() {
                cancelled_runs.insert(lease.run_id.clone(), self.now());
            }
            let terminated = self.end_processes(lease);
            if !terminated {
                lease.cleanup_pending = true;
                log::warn!(
                    "Browser surface {surface_id} did not terminate cleanly during stack teardown"
                );
            }
            !terminated
        });
    }

    fn terminate_child(&self, child: &mut Child) -> bool {
        #[cfg(test)]
        if self.fail_termination.load(Ordering::Acquire) {
            return false;
        }
        let terminated = super::pdpp_browser::terminate_browser(child);
        if terminated {
            super::browser_lease::forget(&self.surface_root, child.id());
            if let Some(segment) = super::browser_lease::forget(&self.displays_root, child.id()) {
                super::private_display::remove_cookie(&self.displays_root, &segment);
            }
            #[cfg(windows)]
            if let Ok(mut jobs) = self.jobs.lock() {
                jobs.remove(&child.id());
            }
        }
        terminated
    }

    /// Make sure the browser cannot outlive the app for good, however the app
    /// ends: Windows ends it with the app, elsewhere the next start does.
    fn record_browser(&self, segment: &str, child: &Child) {
        if let Err(error) = super::browser_lease::record(&self.surface_root, segment, child) {
            log::warn!("The next start cannot end this browser. {error}");
        }
        #[cfg(windows)]
        match super::process_supervisor::windows_job::KillOnCloseJob::adopt(child) {
            Ok(job) => {
                if let Ok(mut jobs) = self.jobs.lock() {
                    jobs.insert(child.id(), job);
                }
            }
            Err(error) => log::warn!("Host browser {} has no job: {error}", child.id()),
        }
    }

    /// End what an earlier session of the app left over: the browsers, then
    /// their displays.
    fn end_left_over_processes(&self, only_segment: Option<&str>) -> bool {
        let browsers_ended = super::browser_lease::end_left_over_browsers(
            &self.surface_root,
            &self.profile_root,
            only_segment,
        );
        let displays_ended = super::browser_lease::end_left_over_displays(
            &self.surface_root,
            &self.displays_root,
            only_segment,
        );
        browsers_ended && displays_ended
    }

    /// End the processes of a lease in their order. Stops at the first that
    /// does not end, so a display is never taken from a running browser.
    fn end_processes(&self, lease: &mut BrowserSurfaceLease) -> bool {
        while let Some(pid) = lease.processes.first().copied() {
            if !self.terminate_tracked_process(pid) {
                return false;
            }
            lease.processes.remove(0);
        }
        true
    }

    fn terminate_tracked_process(&self, pid: u32) -> bool {
        let Ok(mut browsers) = self.browsers.lock() else {
            log::error!("Browser process state is poisoned during termination");
            return false;
        };
        let Some(child) = browsers.get_mut(&pid) else {
            log::error!("Browser process {pid} is missing from host state");
            return false;
        };
        if self.terminate_child(child) {
            browsers.remove(&pid);
            true
        } else {
            false
        }
    }

    fn recover_or_refuse_profile(
        &self,
        profile_dir: &Path,
        leases: &HashMap<String, BrowserSurfaceLease>,
    ) -> Result<(), BrowserLaunchError> {
        #[cfg(target_os = "linux")]
        {
            let lock = profile_dir.join("SingletonLock");
            let target = match fs::read_link(&lock) {
                Ok(target) => target,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                Err(_) => return Err(BrowserLaunchError::profile_in_use()),
            };
            let hostname = fs::read_to_string("/proc/sys/kernel/hostname")
                .map_err(|_| BrowserLaunchError::profile_in_use())?;
            let Some(pid) = target
                .to_string_lossy()
                .strip_prefix(&format!("{}-", hostname.trim()))
                .and_then(|pid| pid.parse::<u32>().ok())
            else {
                return Ok(());
            };
            if !Path::new("/proc").join(pid.to_string()).exists() {
                return Ok(());
            }
            match i32::try_from(pid)
                .ok()
                .and_then(|pid| super::browser_lease::process_uses_profile(pid, profile_dir))
            {
                Some(true) => {}
                // The number now belongs to another program: the lock is stale.
                // Remove it, or the new browser may take that program for the
                // lock's owner.
                Some(false) => {
                    return fs::remove_file(&lock).map_err(|_| BrowserLaunchError::profile_in_use());
                }
                None => return Err(BrowserLaunchError::profile_in_use()),
            }
            let process_group =
                process_group_for_pid(pid).ok_or_else(BrowserLaunchError::profile_in_use)?;

            let mut browsers = self
                .browsers
                .lock()
                .map_err(|_| BrowserLaunchError::profile_in_use())?;
            let Some(child) = browsers.get_mut(&process_group) else {
                return Err(BrowserLaunchError::profile_in_use());
            };
            if leases
                .values()
                .any(|lease| lease.processes.contains(&process_group))
            {
                return Err(BrowserLaunchError::profile_in_use());
            }
            if !super::pdpp_browser::terminate_browser(child) {
                return Err(BrowserLaunchError::profile_in_use());
            }
            browsers.remove(&process_group);
        }
        #[cfg(not(target_os = "linux"))]
        let _ = (profile_dir, leases);
        Ok(())
    }

    /// Deletes one connection's persistent profile (its logged-in session).
    /// Refuses while that connection has a live lease, and holds the lease lock
    /// so an acquire cannot race the removal. Never follows a symlink out of
    /// the profile root. Returns whether the connection's profile existed.
    fn reset_profile(
        &self,
        connector_id: &str,
        connection_id: &str,
    ) -> Result<bool, ProfileResetError> {
        validate_request_field("connector_id", connector_id).map_err(ProfileResetError::Invalid)?;
        validate_request_field("connection_id", connection_id)
            .map_err(ProfileResetError::Invalid)?;
        let leases = self.leases.lock().map_err(|_| {
            ProfileResetError::Failed("Browser surface lease state is unavailable".into())
        })?;
        if leases
            .values()
            .any(|lease| lease.connector_id == connector_id && lease.connection_id == connection_id)
        {
            return Err(ProfileResetError::InUse);
        }
        let segment = connection_profile_segment(connector_id, connection_id);
        if !self.end_left_over_processes(Some(&segment)) {
            return Err(ProfileResetError::InUse);
        }
        let result = self.remove_profile_segment(&segment);
        drop(leases);
        result
    }

    fn remove_profile_segment(&self, segment: &str) -> Result<bool, ProfileResetError> {
        let candidate = self.profile_root.join(segment);
        let metadata = match fs::symlink_metadata(&candidate) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(error) => {
                return Err(ProfileResetError::Failed(format!(
                    "Failed to inspect browser profile: {error}"
                )))
            }
        };
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err(ProfileResetError::Failed(
                "Browser surface profile is not a real directory".into(),
            ));
        }
        let canonical_root = fs::canonicalize(&self.profile_root).map_err(|error| {
            ProfileResetError::Failed(format!("Failed to confine browser surface root: {error}"))
        })?;
        let canonical_profile = fs::canonicalize(&candidate).map_err(|error| {
            ProfileResetError::Failed(format!("Failed to confine browser profile: {error}"))
        })?;
        if canonical_profile == canonical_root || !canonical_profile.starts_with(&canonical_root) {
            return Err(ProfileResetError::Failed(
                "Browser surface profile escaped its root".into(),
            ));
        }
        fs::remove_dir_all(&canonical_profile).map_err(|error| {
            ProfileResetError::Failed(format!("Failed to delete browser profile: {error}"))
        })?;
        Ok(true)
    }

    /// The connection's profile directory. Old connector-wide profiles have
    /// no recorded connection owner and stay where they are.
    fn profile_dir(&self, connector_id: &str, connection_id: &str) -> Result<PathBuf, String> {
        fs::create_dir_all(&self.profile_root)
            .map_err(|error| format!("Failed to create browser surface root: {error}"))?;
        let canonical_root = fs::canonicalize(&self.profile_root)
            .map_err(|error| format!("Failed to confine browser surface root: {error}"))?;
        let profile_dir =
            canonical_root.join(connection_profile_segment(connector_id, connection_id));
        fs::create_dir_all(&profile_dir)
            .map_err(|error| format!("Failed to create browser profile: {error}"))?;
        let canonical_profile = fs::canonicalize(&profile_dir)
            .map_err(|error| format!("Failed to confine browser profile: {error}"))?;
        if !canonical_profile.starts_with(&canonical_root) {
            return Err("Browser surface profile escaped its root".into());
        }
        Ok(canonical_profile)
    }

    fn browser_path(&self) -> Option<PathBuf> {
        self.browser_path_override.clone().or_else(|| {
            super::connector::resolve_automation_browser_path(self.resource_dir.as_deref())
        })
    }
}

/// The loopback host capability endpoint owned by the Tauri process.
pub struct BrowserSurfaceHost {
    state: Arc<HostState>,
    #[cfg(test)]
    address: SocketAddr,
    endpoint: String,
    token: String,
    stop: Arc<AtomicBool>,
    server_thread: Mutex<Option<JoinHandle<()>>>,
}

impl BrowserSurfaceHost {
    /// Start a host endpoint on an OS-assigned loopback port.
    pub fn start(app_data_dir: PathBuf, resource_dir: Option<PathBuf>) -> Result<Self, String> {
        Self::start_with_browser(app_data_dir, resource_dir, None)
    }

    fn start_with_browser(
        app_data_dir: PathBuf,
        resource_dir: Option<PathBuf>,
        browser_path_override: Option<PathBuf>,
    ) -> Result<Self, String> {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .map_err(|error| format!("Failed to bind browser surface host: {error}"))?;
        listener
            .set_nonblocking(true)
            .map_err(|error| format!("Failed to configure browser surface host: {error}"))?;
        let address = listener
            .local_addr()
            .map_err(|error| format!("Failed to read browser surface host address: {error}"))?;
        let token = host_token();
        let state = Arc::new(HostState::new(
            app_data_dir.join("browser-surface"),
            resource_dir,
            browser_path_override,
        ));
        let stop = Arc::new(AtomicBool::new(false));
        let server_state = Arc::clone(&state);
        let server_stop = Arc::clone(&stop);
        let server_token = token.clone();
        let server_thread = thread::Builder::new()
            .name("pdpp-browser-surface-host".into())
            .spawn(move || run_server(listener, server_state, server_token, server_stop))
            .map_err(|error| format!("Failed to start browser surface host: {error}"))?;

        Ok(Self {
            state,
            #[cfg(test)]
            address,
            endpoint: format!("http://{address}"),
            token,
            stop,
            server_thread: Mutex::new(Some(server_thread)),
        })
    }

    /// Return the environment pairs the supervisor must pass to the RI.
    pub fn env_pairs(&self) -> Vec<(&'static str, String)> {
        vec![
            ("PDPP_BROWSER_SURFACE_MODE", "host".into()),
            ("PDPP_BROWSER_SURFACE_HOST_ENDPOINT", self.endpoint.clone()),
            ("PDPP_BROWSER_SURFACE_HOST_TOKEN", self.token.clone()),
        ]
    }

    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }

    /// Stop the HTTP listener and kill every browser owned by this host.
    pub fn shutdown(&self) {
        self.stop.store(true, Ordering::Release);
        self.state.shutdown();
        if let Ok(mut server_thread) = self.server_thread.lock() {
            if let Some(server_thread) = server_thread.take() {
                let _ = server_thread.join();
            }
        }
    }

    #[cfg(test)]
    fn address(&self) -> SocketAddr {
        self.address
    }
}

impl Drop for BrowserSurfaceHost {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Get host-mode environment pairs from the Tauri-managed host, if enabled.
/// The supervisor owns applying these pairs to the RI child process.
pub fn browser_surface_host_env_pairs(app: &AppHandle) -> Option<Vec<(&'static str, String)>> {
    app.try_state::<BrowserSurfaceHost>()
        .map(|host| host.env_pairs())
}

pub fn cleanup_browser_surface_host(app: &AppHandle) {
    if let Some(host) = app.try_state::<BrowserSurfaceHost>() {
        host.shutdown();
    }
}

/// Release all browsers after the managed RI stack stops while keeping the
/// app-level host available for the replacement RI process.
pub fn release_browser_surface_host_leases<R: tauri::Runtime>(app: &AppHandle<R>) {
    if let Some(host) = app.try_state::<BrowserSurfaceHost>() {
        host.state.release_all_leases();
    }
}

fn host_token() -> String {
    format!(
        "{}{}",
        Uuid::new_v4().as_simple(),
        Uuid::new_v4().as_simple()
    )
}

fn validate_request_field(name: &str, value: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > 256
        || !value.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '_' | '-' | '.')
        })
    {
        return Err(format!("{name} must be a non-empty URL-safe value"));
    }
    Ok(())
}

/// One profile per connection: the connector id and the RI connection id
/// together name the directory, so two accounts never share a session.
fn connection_profile_segment(connector_id: &str, connection_id: &str) -> String {
    stable_segment(&format!("{connector_id}:{connection_id}"))
}

fn stable_segment(value: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(value.as_bytes()))
}

#[cfg(test)]
fn launch_browser(
    browser: &Path,
    profile_dir: &Path,
    headless: bool,
) -> Result<(Child, String), BrowserLaunchError> {
    launch_browser_with_cleanup(browser, profile_dir, headless, None, |_| {}, |mut child, error| {
        terminate_failed_launch(&mut child, error)
    })
}

fn launch_browser_with_cleanup(
    browser: &Path,
    profile_dir: &Path,
    headless: bool,
    display: Option<&super::private_display::PrivateDisplay>,
    on_spawn: impl FnOnce(&Child),
    mut on_failure: impl FnMut(Child, BrowserLaunchError) -> BrowserLaunchError,
) -> Result<(Child, String), BrowserLaunchError> {
    let mut arguments = vec![
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
    ];
    if display.is_some() {
        arguments.push(super::private_display::PrivateDisplay::BROWSER_ARGUMENT);
    }
    let mut command = super::pdpp_browser::browser_command_with_args(
        browser,
        profile_dir,
        headless,
        &arguments,
    );
    if let Some(display) = display {
        display.show_windows_of(&mut command);
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    // The browser may be a Chromium that was just extracted.
    let mut child = crate::spawn_retry::spawn_retrying_while_busy(&mut command)
        .map_err(|error| format!("Failed to launch host browser: {error}"))?;
    on_spawn(&child);
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        return Err(on_failure(child, "Host browser output was not piped".into()));
    };
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if sender.send(line).is_err() {
                break;
            }
        }
    });
    let stderr_tail = StderrTail::default();
    let stderr_reader = stderr_tail.clone();
    // Keep draining after readiness so a chatty browser never blocks on a
    // full pipe; only the bounded tail is retained.
    thread::spawn(move || {
        let mut reader = BufReader::new(stderr);
        let mut line = Vec::new();
        while matches!(reader.read_until(b'\n', &mut line), Ok(read) if read > 0) {
            stderr_reader.push_line(&String::from_utf8_lossy(&line));
            line.clear();
        }
    });

    wait_for_devtools_endpoint(profile_dir, child, receiver, &stderr_tail, on_failure)
}

/// The last `STDERR_TAIL_BYTES` of browser stderr, with URL query strings
/// removed. Chromium stderr can name the pages it loads.
#[derive(Clone, Default)]
struct StderrTail(Arc<Mutex<std::collections::VecDeque<String>>>);

impl StderrTail {
    fn push_line(&self, line: &str) {
        let line = redact_query_strings(line.trim_end());
        let Ok(mut lines) = self.0.lock() else {
            return;
        };
        lines.push_back(line);
        let mut total: usize = lines.iter().map(String::len).sum();
        while total > STDERR_TAIL_BYTES {
            match lines.pop_front() {
                Some(dropped) => total -= dropped.len(),
                None => break,
            }
        }
    }

    fn snapshot(&self) -> String {
        self.0
            .lock()
            .map(|lines| lines.iter().cloned().collect::<Vec<_>>().join("\n"))
            .unwrap_or_default()
    }
}

fn redact_query_strings(line: &str) -> String {
    line.split(' ')
        .map(|word| match (word.contains("://"), word.find(['?', '#'])) {
            (true, Some(index)) => format!("{}?<redacted>", &word[..index]),
            _ => word.to_string(),
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn wait_for_devtools_endpoint(
    profile_dir: &Path,
    mut child: Child,
    receiver: mpsc::Receiver<String>,
    stderr_tail: &StderrTail,
    mut on_failure: impl FnMut(Child, BrowserLaunchError) -> BrowserLaunchError,
) -> Result<(Child, String), BrowserLaunchError> {
    let deadline = Instant::now() + BROWSER_START_TIMEOUT;
    let active_port = profile_dir.join("DevToolsActivePort");
    let probe = match reqwest::blocking::Client::builder().no_proxy().build() {
        Ok(probe) => probe,
        Err(error) => {
            return Err(on_failure(child, BrowserLaunchError::start_failed(error.to_string())));
        }
    };
    while Instant::now() < deadline {
        if super::pdpp_browser::browser_child_exited(&mut child) {
            let error = exited_before_ready(stderr_tail);
            return Err(on_failure(child, error));
        }
        for line in receiver.try_iter().take(1) {
            if let Some(url) = cdp_url_from_json(&line) {
                if devtools_http_ready(&probe, &url, deadline) {
                    if super::pdpp_browser::browser_child_exited(&mut child) {
                        let error = exited_before_ready(stderr_tail);
                        return Err(on_failure(child, error));
                    }
                    return Ok((child, url));
                }
            }
        }
        if let Ok(contents) = fs::read_to_string(&active_port) {
            if let Some(port) = contents
                .lines()
                .next()
                .and_then(|port| port.trim().parse::<u16>().ok())
                .filter(|port| *port != 0)
            {
                let url = format!("http://127.0.0.1:{port}");
                if devtools_http_ready(&probe, &url, deadline) {
                    if super::pdpp_browser::browser_child_exited(&mut child) {
                        let error = exited_before_ready(stderr_tail);
                        return Err(on_failure(child, error));
                    }
                    return Ok((child, url));
                }
            }
        }
        if super::pdpp_browser::browser_child_exited(&mut child) {
            let error = exited_before_ready(stderr_tail);
            return Err(on_failure(child, error));
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        thread::sleep(Duration::from_millis(25).min(remaining));
    }

    Err(on_failure(
        child,
        BrowserLaunchError::start_failed("Timed out waiting for host browser CDP endpoint"),
    ))
}

#[cfg(test)]
fn terminate_failed_launch(child: &mut Child, mut error: BrowserLaunchError) -> BrowserLaunchError {
    if !super::pdpp_browser::terminate_browser(child) {
        error.message.push_str("; termination failed");
    }
    error
}

#[cfg(target_os = "linux")]
fn process_group_for_pid(pid: u32) -> Option<u32> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let (_, fields) = stat.rsplit_once(") ")?;
    fields.split_whitespace().nth(2)?.parse().ok()
}

fn devtools_http_ready(
    client: &reqwest::blocking::Client,
    cdp_url: &str,
    deadline: Instant,
) -> bool {
    let Some(timeout) = devtools_probe_timeout(deadline) else {
        return false;
    };
    let request = client
        .get(format!("{cdp_url}/json/version"))
        .timeout(timeout);
    if Instant::now() >= deadline {
        return false;
    }
    let Ok(response) = request.send() else {
        return false;
    };
    if !response.status().is_success() {
        return false;
    }
    let Ok(version) = response.json::<serde_json::Value>() else {
        return false;
    };
    let has_browser_websocket = version
        .get("webSocketDebuggerUrl")
        .and_then(serde_json::Value::as_str)
        .is_some_and(is_websocket_url);
    if !has_browser_websocket {
        return false;
    }

    let Some(timeout) = devtools_probe_timeout(deadline) else {
        return false;
    };
    let request = client.get(format!("{cdp_url}/json/list")).timeout(timeout);
    if Instant::now() >= deadline {
        return false;
    }
    let Ok(response) = request.send() else {
        return false;
    };
    if !response.status().is_success() {
        return false;
    }
    let Ok(targets) = response.json::<Vec<serde_json::Value>>() else {
        return false;
    };
    targets.iter().any(|target| {
        target.get("type").and_then(serde_json::Value::as_str) == Some("page")
            && target
                .get("webSocketDebuggerUrl")
                .and_then(serde_json::Value::as_str)
                .is_some_and(is_websocket_url)
    })
}

fn devtools_probe_timeout(deadline: Instant) -> Option<Duration> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    (!remaining.is_zero()).then_some(DEVTOOLS_PROBE_TIMEOUT.min(remaining))
}

fn is_websocket_url(url: &str) -> bool {
    url.starts_with("ws://") || url.starts_with("wss://")
}

fn exited_before_ready(stderr_tail: &StderrTail) -> BrowserLaunchError {
    // The stderr reader may still hold the last lines; give it a moment.
    let deadline = Instant::now() + Duration::from_millis(500);
    let mut tail = stderr_tail.snapshot();
    while !tail.contains(NO_USABLE_SANDBOX_SIGNATURE) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(25));
        tail = stderr_tail.snapshot();
    }
    log::warn!("Host browser exited before becoming ready; stderr tail:\n{tail}");
    if tail.contains(NO_USABLE_SANDBOX_SIGNATURE) {
        BrowserLaunchError::sandbox_unavailable()
    } else {
        BrowserLaunchError::start_failed("Host browser exited before becoming ready")
    }
}

fn cdp_url_from_json(line: &str) -> Option<String> {
    let value = serde_json::from_str::<serde_json::Value>(line.trim()).ok()?;
    let candidate = value
        .as_str()
        .or_else(|| value.get("cdp_url").and_then(serde_json::Value::as_str))
        .or_else(|| value.get("cdpUrl").and_then(serde_json::Value::as_str))
        .or_else(|| value.get("url").and_then(serde_json::Value::as_str))
        .or_else(|| value.get("endpoint").and_then(serde_json::Value::as_str))?;
    is_http_url(candidate).then(|| candidate.to_string())
}

fn is_http_url(value: &str) -> bool {
    if value.chars().any(char::is_whitespace) {
        return false;
    }
    let Ok(url) = reqwest::Url::parse(value) else {
        return false;
    };
    matches!(url.scheme(), "http" | "https") && url.host_str().is_some()
}

fn run_server(listener: TcpListener, state: Arc<HostState>, token: String, stop: Arc<AtomicBool>) {
    // Before the first request, and off the thread that starts the app.
    state.end_left_over_processes(None);
    while !stop.load(Ordering::Acquire) {
        match listener.accept() {
            Ok((stream, _)) => {
                let connection_state = Arc::clone(&state);
                let connection_token = token.clone();
                thread::spawn(move || {
                    handle_connection(stream, connection_state, &connection_token)
                });
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                state.expire_released_runs();
                thread::sleep(Duration::from_millis(25));
            }
            Err(error) => {
                log::error!("Browser surface host listener failed: {error}");
                break;
            }
        }
    }
}

struct HttpRequest {
    method: String,
    path: String,
    authorization: Option<String>,
    body: Vec<u8>,
}

fn handle_connection(mut stream: TcpStream, state: Arc<HostState>, token: &str) {
    let _ = stream.set_read_timeout(Some(HTTP_READ_TIMEOUT));
    let response = match read_request(&mut stream) {
        Ok(request) if request.authorization.as_deref() != Some(&format!("Bearer {token}")) => {
            json_response(
                "401 Unauthorized",
                &ErrorResponse {
                    error: "unauthorized",
                    message: None,
                },
                Some("WWW-Authenticate: Bearer\r\n"),
            )
        }
        Ok(request) => dispatch_request(request, state),
        Err(error) => json_response(
            "400 Bad Request",
            &ErrorResponse {
                error: "bad_request",
                message: Some(error),
            },
            None,
        ),
    };
    let _ = stream.write_all(&response);
}

fn dispatch_request(request: HttpRequest, state: Arc<HostState>) -> Vec<u8> {
    match (request.method.as_str(), request.path.as_str()) {
        ("POST", BROWSER_SURFACE_PATH) => {
            let Ok(payload) = serde_json::from_slice::<AcquireRequest>(&request.body) else {
                return json_response(
                    "400 Bad Request",
                    &ErrorResponse {
                        error: "bad_request",
                        message: Some("Invalid acquire request JSON".into()),
                    },
                    None,
                );
            };
            let run_id = payload.run_id.clone();
            let connector_id = payload.connector_id.clone();
            let connection_id = payload.connection_id.clone();
            match state.acquire(payload) {
                Ok(response) => json_response("200 OK", &response, None),
                Err(error) => {
                    log::warn!(
                        "Refused browser surface lease for run {run_id} ({connector_id}/{connection_id}): {} ({})",
                        error.message,
                        error.code
                    );
                    json_response(
                        "500 Internal Server Error",
                        &ErrorResponse {
                            error: error.code,
                            message: Some(error.message),
                        },
                        None,
                    )
                }
            }
        }
        ("GET", CAPABILITIES_PATH) => json_response("200 OK", &state.capabilities(), None),
        ("DELETE", path) if path.starts_with("/browser-surface/leases/") => {
            let surface_id = &path[BROWSER_SURFACE_PATH.len() + 1..];
            if surface_id.is_empty() || surface_id.contains('/') {
                return json_response(
                    "400 Bad Request",
                    &ErrorResponse {
                        error: "bad_request",
                        message: Some("Invalid surface id".into()),
                    },
                    None,
                );
            }
            release_response(state.release(surface_id))
        }
        ("DELETE", path) if path.starts_with("/browser-surface/runs/") => {
            let run_id = &path["/browser-surface/runs/".len()..];
            if run_id.is_empty() || run_id.contains('/') {
                return json_response(
                    "400 Bad Request",
                    &ErrorResponse {
                        error: "bad_request",
                        message: Some("Invalid run id".into()),
                    },
                    None,
                );
            }
            release_response(state.release_run(run_id))
        }
        ("DELETE", path) if path.starts_with(BROWSER_PROFILE_PATH) => {
            let target = &path[BROWSER_PROFILE_PATH.len()..];
            // Older children may still send a query. Only the connection path matters.
            let target = target.split_once('?').map_or(target, |(path, _)| path);
            let Some((connector_id, connection_id)) = target.split_once('/') else {
                return json_response(
                    "400 Bad Request",
                    &ErrorResponse {
                        error: "bad_request",
                        message: Some(
                            "Expected /browser-surface/profiles/<connector>/<connection>".into(),
                        ),
                    },
                    None,
                );
            };
            match state.reset_profile(connector_id, connection_id) {
                Ok(true) => empty_response("204 No Content"),
                Ok(false) => empty_response("404 Not Found"),
                Err(ProfileResetError::Invalid(message)) => json_response(
                    "400 Bad Request",
                    &ErrorResponse {
                        error: "bad_request",
                        message: Some(message),
                    },
                    None,
                ),
                Err(ProfileResetError::InUse) => json_response(
                    "409 Conflict",
                    &ErrorResponse {
                        error: "profile_in_use",
                        message: Some(
                            "A browser surface for this connection is still running".into(),
                        ),
                    },
                    None,
                ),
                Err(ProfileResetError::Failed(message)) => {
                    log::error!("Browser profile reset failed: {message}");
                    json_response(
                        "500 Internal Server Error",
                        &ErrorResponse {
                            error: "profile_reset_failed",
                            message: Some(message),
                        },
                        None,
                    )
                }
            }
        }
        _ => empty_response("404 Not Found"),
    }
}

fn read_request(stream: &mut TcpStream) -> Result<HttpRequest, String> {
    let mut bytes = Vec::with_capacity(4096);
    let header_end = loop {
        let mut chunk = [0u8; 4096];
        let read = stream
            .read(&mut chunk)
            .map_err(|error| format!("Failed to read HTTP request: {error}"))?;
        if read == 0 {
            return Err("HTTP request ended before headers".into());
        }
        bytes.extend_from_slice(&chunk[..read]);
        if bytes.len() > MAX_HTTP_REQUEST_BYTES {
            return Err("HTTP request is too large".into());
        }
        if let Some(index) = find_header_end(&bytes) {
            break index;
        }
    };

    let header_text = std::str::from_utf8(&bytes[..header_end])
        .map_err(|_| "HTTP headers are not UTF-8".to_string())?;
    let mut lines = header_text.split("\r\n");
    let request_line = lines.next().ok_or("HTTP request line is missing")?;
    let mut request_parts = request_line.split_whitespace();
    let method = request_parts
        .next()
        .ok_or("HTTP method is missing")?
        .to_string();
    let path = request_parts
        .next()
        .ok_or("HTTP path is missing")?
        .to_string();
    let version = request_parts.next().ok_or("HTTP version is missing")?;
    if version != "HTTP/1.1" && version != "HTTP/1.0" {
        return Err("Unsupported HTTP version".into());
    }

    let mut authorization = None;
    let mut content_length = 0usize;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            return Err("Malformed HTTP header".into());
        };
        match name.trim().to_ascii_lowercase().as_str() {
            "authorization" => authorization = Some(value.trim().to_string()),
            "content-length" => {
                content_length = value
                    .trim()
                    .parse()
                    .map_err(|_| "Invalid content length".to_string())?;
            }
            _ => {}
        }
    }
    let body_start = header_end + 4;
    let total_length = body_start
        .checked_add(content_length)
        .ok_or("HTTP request length overflow")?;
    if total_length > MAX_HTTP_REQUEST_BYTES {
        return Err("HTTP request is too large".into());
    }
    while bytes.len() < total_length {
        let mut chunk = [0u8; 4096];
        let read = stream
            .read(&mut chunk)
            .map_err(|error| format!("Failed to read HTTP body: {error}"))?;
        if read == 0 {
            return Err("HTTP request ended before body".into());
        }
        bytes.extend_from_slice(&chunk[..read]);
    }

    Ok(HttpRequest {
        method,
        path,
        authorization,
        body: bytes[body_start..total_length].to_vec(),
    })
}

fn find_header_end(bytes: &[u8]) -> Option<usize> {
    bytes.windows(4).position(|window| window == b"\r\n\r\n")
}

/// The one result of both release endpoints. A 204 means nothing of the
/// lease or run is left on the host. While its browser cannot be terminated
/// the host keeps it and answers 409 `cleanup_pending`, so the caller keeps
/// its own record and asks again.
fn release_response(released: bool) -> Vec<u8> {
    if released {
        return empty_response("204 No Content");
    }
    json_response(
        "409 Conflict",
        &ErrorResponse {
            error: "cleanup_pending",
            message: Some("The browser did not terminate yet".into()),
        },
        None,
    )
}

fn json_response<T: Serialize>(status: &str, body: &T, extra_headers: Option<&str>) -> Vec<u8> {
    let body = serde_json::to_vec(body).expect("JSON response types are serializable");
    let extra_headers = extra_headers.unwrap_or("");
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{extra_headers}\r\n",
        body.len()
    )
    .into_bytes()
    .into_iter()
    .chain(body)
    .collect()
}

fn empty_response(status: &str) -> Vec<u8> {
    format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").into_bytes()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use serde_json::json;
    use std::os::unix::fs::symlink;
    use std::process::Command;
    use tempfile::TempDir;

    #[cfg(target_os = "linux")]
    fn hostname() -> String {
        fs::read_to_string("/proc/sys/kernel/hostname")
            .expect("read isolated test hostname")
            .trim()
            .to_string()
    }

    struct TestResponse {
        status: u16,
        body: Vec<u8>,
    }

    fn fake_browser(temp: &TempDir) -> PathBuf {
        let path = temp.path().join("fake-browser.sh");
        fs::write(
            temp.path().join("fake-devtools.py"),
            r#"from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path
import sys
import time

profile = Path(sys.argv[1])
started = time.monotonic()

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/json/version":
            value = {"webSocketDebuggerUrl": f"ws://127.0.0.1:{self.server.server_port}/devtools/browser/test"}
        elif self.path == "/json/list":
            value = [] if time.monotonic() - started < 0.3 else [{
                "type": "page",
                "webSocketDebuggerUrl": f"ws://127.0.0.1:{self.server.server_port}/devtools/page/test",
            }]
        else:
            self.send_error(404)
            return
        body = json.dumps(value).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass

server = HTTPServer(("127.0.0.1", 0), Handler)
(profile / "DevToolsActivePort").write_text(f"{server.server_port}\n/devtools/browser/test\n")
server.serve_forever()
"#,
        )
        .expect("write fake DevTools server");
        crate::test_executable::write(
            &path,
            r#"#!/bin/sh
profile=""
for arg in "$@"; do
  case "$arg" in
    --user-data-dir=*) profile="${arg#*=}" ;;
  esac
done
printf '%s\n' "$@" > "$profile/args.txt"
python3 "$(dirname "$0")/fake-devtools.py" "$profile" &
server_pid=$!
trap 'kill "$server_pid" 2>/dev/null || true; wait "$server_pid" 2>/dev/null || true; exit 0' TERM INT
wait "$server_pid"
"#,
        );
        path
    }

    /// `fake_browser` with the command line of a real Chromium on Linux, which
    /// is one text, joined with spaces.
    fn fake_browser_with_a_joined_command_line(temp: &TempDir) {
        let path = fake_browser(temp);
        fs::write(
            temp.path().join("fake-browser-body.sh"),
            r#"python3 "$FAKE_DEVTOOLS" "$FAKE_PROFILE" &
server_pid=$!
trap 'kill "$server_pid" 2>/dev/null || true; wait "$server_pid" 2>/dev/null || true; exit 0' TERM INT
wait "$server_pid"
"#,
        )
        .expect("write fake browser body");
        crate::test_executable::write(
            &path,
            r#"#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    --user-data-dir=*) export FAKE_PROFILE="${arg#*=}" ;;
  esac
done
export FAKE_DEVTOOLS="$(dirname "$0")/fake-devtools.py"
exec python3 -c 'import os, sys; os.execv("/bin/sh", [" ".join(sys.argv[1:])])' "$0" "$@" \
  < "$(dirname "$0")/fake-browser-body.sh"
"#,
        );
    }

    fn start_test_host(temp: &TempDir) -> BrowserSurfaceHost {
        BrowserSurfaceHost::start_with_browser(
            temp.path().join("app-data"),
            None,
            Some(fake_browser(temp)),
        )
        .expect("start test host")
    }

    fn request(
        host: &BrowserSurfaceHost,
        method: &str,
        path: &str,
        authorization: Option<&str>,
        body: serde_json::Value,
    ) -> TestResponse {
        let mut stream = TcpStream::connect(host.address()).expect("connect host");
        let body = serde_json::to_vec(&body).expect("serialize request");
        let authorization = authorization
            .map(|value| format!("Authorization: Bearer {value}\r\n"))
            .unwrap_or_default();
        write!(
            stream,
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n{authorization}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .expect("write request headers");
        stream.write_all(&body).expect("write request body");
        let mut response = Vec::new();
        stream.read_to_end(&mut response).expect("read response");
        let header_end = find_header_end(&response).expect("response headers");
        let headers = std::str::from_utf8(&response[..header_end]).expect("response utf8");
        let status = headers
            .split_whitespace()
            .nth(1)
            .expect("response status")
            .parse()
            .expect("numeric response status");
        TestResponse {
            status,
            body: response[header_end + 4..].to_vec(),
        }
    }

    fn host_token(host: &BrowserSurfaceHost) -> &str {
        &host.token
    }

    fn acquire(host: &BrowserSurfaceHost, connector_id: &str) -> (String, String, u32) {
        acquire_with_headless(host, connector_id, true)
    }

    fn acquire_with_headless(
        host: &BrowserSurfaceHost,
        connector_id: &str,
        headless: bool,
    ) -> (String, String, u32) {
        acquire_connection(
            host,
            connector_id,
            &format!("cin-{connector_id}"),
            headless,
            false,
        )
    }

    fn acquire_connection(
        host: &BrowserSurfaceHost,
        connector_id: &str,
        connection_id: &str,
        headless: bool,
        migrate_connector_profile: bool,
    ) -> (String, String, u32) {
        acquire_connection_for_run(
            host,
            &format!("run-{connector_id}-{connection_id}"),
            connector_id,
            connection_id,
            headless,
            migrate_connector_profile,
        )
    }

    fn acquire_connection_for_run(
        host: &BrowserSurfaceHost,
        run_id: &str,
        connector_id: &str,
        connection_id: &str,
        headless: bool,
        migrate_connector_profile: bool,
    ) -> (String, String, u32) {
        let response = request(
            host,
            "POST",
            BROWSER_SURFACE_PATH,
            Some(host_token(host)),
            json!({
                "run_id": run_id,
                "connector_id": connector_id,
                "connection_id": connection_id,
                "migrate_connector_profile": migrate_connector_profile,
                "headless": headless,
            }),
        );
        assert_eq!(response.status, 200, "{}", String::from_utf8_lossy(&response.body));
        let value: AcquireResponse = serde_json::from_slice(&response.body).expect("acquire body");
        let pid = host
            .state
            .leases
            .lock()
            .expect("lease state")
            .get(&value.surface_id)
            .expect("lease exists")
            .processes[0];
        (value.surface_id, value.cdp_url, pid)
    }

    #[test]
    fn token_is_required_for_host_requests() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let response = request(
            &host,
            "POST",
            BROWSER_SURFACE_PATH,
            None,
            json!({
                "run_id": "run-1",
                "connector_id": "github",
                "connection_id": "cin-github",
                "headless": true,
            }),
        );
        assert_eq!(response.status, 401);

        let response = request(
            &host,
            "POST",
            BROWSER_SURFACE_PATH,
            Some("wrong-token"),
            json!({}),
        );
        assert_eq!(response.status, 401);
    }

    #[test]
    fn acquire_launches_fake_browser_and_returns_cdp_url() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let started = Instant::now();
        let (surface_id, cdp_url, _) = acquire(&host, "github");
        assert!(
            started.elapsed() >= Duration::from_millis(300),
            "acquire must wait until /json/list has a usable page target"
        );
        assert!(cdp_url.starts_with("http://127.0.0.1:"));
        let response = request(
            &host,
            "DELETE",
            &format!("{BROWSER_SURFACE_PATH}/{surface_id}"),
            Some(host_token(&host)),
            json!({}),
        );
        assert_eq!(response.status, 204);

        let profile_dir = host
            .state
            .profile_dir("github", "cin-github")
            .expect("profile dir");
        let args = fs::read_to_string(profile_dir.join("args.txt")).expect("fake args");
        assert!(args.contains("--headless=new"));
        assert!(args.contains("--remote-debugging-port=0"));
        assert!(args.contains("--disable-background-timer-throttling"));
        assert!(args.contains("--disable-renderer-backgrounding"));
        assert!(args.contains("--disable-backgrounding-occluded-windows"));

        let (surface_id, cdp_url, _) = acquire_with_headless(&host, "chase", false);
        assert!(cdp_url.starts_with("http://127.0.0.1:"));
        let response = request(
            &host,
            "DELETE",
            &format!("{BROWSER_SURFACE_PATH}/{surface_id}"),
            Some(host_token(&host)),
            json!({}),
        );
        assert_eq!(response.status, 204);
        let profile_dir = host
            .state
            .profile_dir("chase", "cin-chase")
            .expect("profile dir");
        let args = fs::read_to_string(profile_dir.join("args.txt")).expect("fake args");
        assert!(!args.contains("--headless=new"));
    }

    #[test]
    fn slow_stdout_probes_do_not_extend_the_launch_deadline() {
        let temp = tempfile::tempdir().expect("tempdir");
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind slow DevTools server");
        let address = listener.local_addr().expect("server address");
        let stop_server = Arc::new(AtomicBool::new(false));
        let server_stop = Arc::clone(&stop_server);
        let server = thread::spawn(move || {
            listener
                .set_nonblocking(true)
                .expect("make slow server nonblocking");
            let deadline = Instant::now() + BROWSER_START_TIMEOUT + Duration::from_secs(1);
            while Instant::now() < deadline && !server_stop.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let mut request = [0; 1024];
                        let _ = stream.read(&mut request);
                        thread::sleep(Duration::from_millis(250));
                        let _ = stream.write_all(
                            b"HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        );
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => return,
                }
            }
        });
        let browser = temp.path().join("fake-browser-slow.sh");
        crate::test_executable::write(
            &browser,
            format!(
                "#!/bin/sh\nfor i in $(seq 1 100); do printf '{{\"cdp_url\":\"http://{address}\"}}\\n'; done\ntrap 'exit 0' TERM INT\nwhile :; do sleep 1; done\n"
            ),
        );
        let profile = temp.path().join("profile");
        fs::create_dir_all(&profile).expect("create profile");

        let started = Instant::now();
        let result = launch_browser(&browser, &profile, true);
        let elapsed = started.elapsed();
        stop_server.store(true, Ordering::Release);
        let server_joined = server.join();

        assert!(result.is_err(), "unready endpoint must time out");
        assert!(
            elapsed <= BROWSER_START_TIMEOUT + Duration::from_millis(300),
            "launch took {elapsed:?}, beyond the deadline and one short probe"
        );
        server_joined.expect("slow server thread");
    }

    #[test]
    fn acquire_waits_until_the_devtools_http_endpoint_is_ready() {
        let temp = tempfile::tempdir().expect("tempdir");
        let reservation = TcpListener::bind("127.0.0.1:0").expect("reserve port");
        let address = reservation.local_addr().expect("port address");
        drop(reservation);

        // Written before the server's 200 ms delay starts, so the time the
        // write takes cannot shorten the measured wait.
        let browser = temp.path().join("fake-browser-delayed.sh");
        crate::test_executable::write(
            &browser,
            format!(
                "#!/bin/sh\nprofile=\"\"\nfor arg in \"$@\"; do\n  case \"$arg\" in\n    --user-data-dir=*) profile=\"${{arg#*=}}\" ;;\n  esac\ndone\nprintf '%s\\n' {} > \"$profile/DevToolsActivePort\"\ntrap 'exit 0' TERM INT\nwhile :; do sleep 1; done\n",
                address.port()
            ),
        );

        let ready_server = thread::spawn(move || {
            thread::sleep(Duration::from_millis(200));
            let listener = TcpListener::bind(address).expect("bind delayed DevTools endpoint");
            listener
                .set_nonblocking(true)
                .expect("make DevTools endpoint nonblocking");
            let deadline = Instant::now() + Duration::from_secs(2);
            let mut requests = 0;
            while Instant::now() < deadline {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let mut request = [0; 1024];
                        let _ = stream.read(&mut request);
                        let body = if request.starts_with(b"GET /json/version ") {
                            format!(
                                r#"{{"webSocketDebuggerUrl":"ws://{}/devtools/browser/test"}}"#,
                                address
                            )
                        } else {
                            format!(
                                r#"[{{"type":"page","webSocketDebuggerUrl":"ws://{}/devtools/page/test"}}]"#,
                                address
                            )
                        };
                        write!(
                            stream,
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        )
                        .expect("write DevTools version response");
                        requests += 1;
                        if requests == 2 {
                            return true;
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => return false,
                }
            }
            false
        });

        let profile = temp.path().join("profile");
        fs::create_dir_all(&profile).expect("create profile");

        let started = Instant::now();
        let launched = launch_browser(&browser, &profile, true);
        let elapsed = started.elapsed();
        let launch_succeeded = match launched {
            Ok((mut child, endpoint)) => {
                let _ = super::super::pdpp_browser::terminate_browser(&mut child);
                assert_eq!(endpoint, format!("http://{address}"));
                true
            }
            Err(_) => false,
        };
        let server_ready = ready_server.join().expect("DevTools server thread");

        assert!(
            server_ready,
            "host must wait for a live /json/version response"
        );
        assert!(elapsed >= Duration::from_millis(200));
        assert!(launch_succeeded);
    }

    #[test]
    fn failed_launch_retains_profile_until_release_all_retry() {
        failed_launch_cleanup_retry("all");
    }

    #[test]
    fn failed_launch_retains_profile_until_shutdown_retry() {
        failed_launch_cleanup_retry("shutdown");
    }

    #[test]
    fn failed_launch_retains_profile_until_acquire_retry() {
        failed_launch_cleanup_retry("acquire");
    }

    #[test]
    fn failed_launch_retains_profile_until_run_release_retry() {
        failed_launch_cleanup_retry("run");
    }

    #[test]
    fn failed_launch_retains_profile_until_another_runs_acquire_retry() {
        failed_launch_cleanup_retry("other");
    }

    fn failed_launch_cleanup_retry(retry: &str) {
        let temp = tempfile::tempdir().expect("tempdir");
        let browser = temp.path().join("not-ready.sh");
        crate::test_executable::write(
            &browser,
            "#!/bin/sh\nfor arg in \"$@\"; do\ncase \"$arg\" in\n--user-data-dir=*) profile=\"${arg#*=}\" ;;\nesac\ndone\necho $$ > \"$profile/browser.pid\"\nexec sleep 60\n",
        );
        let state = HostState::new(temp.path().to_path_buf(), None, Some(browser.clone()));
        let profile = state.profile_dir("github", "cin-github").expect("profile");
        fs::write(profile.join("Cookies"), "session").expect("seed cookie");
        let acquire_request = || AcquireRequest {
            run_id: "failed-launch".into(),
            connector_id: "github".into(),
            connection_id: "cin-github".into(),
            headless: true,
            private_display: false,
        };
        state.fail_termination.store(true, Ordering::Release);
        let launch = state.acquire(acquire_request());
        let pid: u32 = fs::read_to_string(profile.join("browser.pid"))
            .expect("launched process pid").trim().parse().expect("pid");
        let alive = unsafe { libc::kill(pid as libc::pid_t, 0) == 0 };
        let reset = state.reset_profile("github", "cin-github");
        let cookie = fs::read_to_string(profile.join("Cookies"));
        // No second process may launch, even for the same idempotency key.
        let refused = if matches!(reset, Err(ProfileResetError::InUse)) {
            Some(state.acquire(acquire_request()))
        } else {
            None
        };
        state.fail_termination.store(false, Ordering::Release);
        // A retry must clean up the old process before attempting a new launch.
        fs::remove_file(&browser).expect("remove launch executable");
        match retry {
            "all" => state.release_all_leases(),
            "shutdown" => state.shutdown(),
            "run" => { state.release_run("failed-launch"); }
            "other" => {
                let mut other = acquire_request();
                other.run_id = "other-run".into();
                let _ = state.acquire(other);
            }
            _ => { let _ = state.acquire(acquire_request()); }
        }
        let gone = unsafe { libc::kill(pid as libc::pid_t, 0) != 0 };
        let reset_after = state.reset_profile("github", "cin-github");
        // Clean up on the unfixed implementation before reporting failures.
        if !gone {
            unsafe {
                libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
                libc::waitpid(pid as libc::pid_t, std::ptr::null_mut(), 0);
            }
        }
        state.shutdown();
        wait_for_process_exit(pid);

        assert_eq!(launch.expect_err("CDP startup must fail").code, SURFACE_START_FAILED);
        assert!(alive, "failed termination must leave a real process alive");
        assert!(matches!(reset, Err(ProfileResetError::InUse)),
            "{retry}: reset must refuse while failed launch owns the profile");
        assert_eq!(cookie.expect("profile contents preserved"), "session");
        assert_eq!(refused.expect("retry attempted").expect_err("profile in use").code,
            BROWSER_PROFILE_IN_USE);
        assert!(gone, "{retry}: cleanup retry must terminate and reap the process");
        assert!(reset_after.expect("reset after verified termination"));
        assert!(!profile.exists());
    }

    #[test]
    fn failed_termination_keeps_profile_until_cleanup_retry_succeeds() {
        for release_kind in ["surface", "run", "all"] {
            let temp = tempfile::tempdir().expect("tempdir");
            let host = start_test_host(&temp);
            let (surface_id, _, pid) = acquire(&host, "github");
            let run_id = host.state.leases.lock().expect("leases")
                .get(&surface_id).expect("lease").run_id.clone();
            let profile = host.state.profile_dir("github", "cin-github")
                .expect("profile");
            fs::write(profile.join("Cookies"), "session").expect("seed cookie");

            host.state.fail_termination.store(true, Ordering::Release);
            match release_kind {
                "surface" => {
                    host.state.release(&surface_id);
                }
                "run" => {
                    host.state.release_run(&run_id);
                }
                _ => host.state.release_all_leases(),
            }
            let reset = host.state.reset_profile("github", "cin-github");
            let cookie = fs::read_to_string(profile.join("Cookies"));
            let retained = host.state.leases.lock().expect("leases")
                .contains_key(&surface_id);
            let alive = host.state.browsers.lock().expect("browsers")
                .get_mut(&pid).expect("tracked browser")
                .try_wait().expect("poll browser").is_none();

            // Clean up before assertions, even against the old behavior.
            host.state.fail_termination.store(false, Ordering::Release);
            match release_kind {
                "surface" => {
                    host.state.release(&surface_id);
                }
                "run" => {
                    host.state.release_run(&run_id);
                }
                _ => host.state.release_all_leases(),
            }
            let released = !host.state.leases.lock().expect("leases")
                .contains_key(&surface_id);
            host.shutdown();
            wait_for_process_exit(pid);

            assert!(alive, "{release_kind}: failed termination leaves browser alive");
            assert!(matches!(reset, Err(ProfileResetError::InUse)),
                "{release_kind}: reset must refuse pending cleanup");
            assert_eq!(cookie.expect("profile cookie kept"), "session");
            assert!(retained, "{release_kind}: cleanup ownership is retained");
            assert!(released, "{release_kind}: successful retry releases ownership");
            assert!(host.state.reset_profile("github", "cin-github")
                .expect("reset after verified termination"));
            assert!(!profile.exists());
        }
    }

    #[test]
    fn run_release_is_not_acknowledged_while_its_browser_cannot_be_terminated() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let (_, _, pid) = acquire(&host, "github");
        let path = "/browser-surface/runs/run-github-cin-github";

        host.state.fail_termination.store(true, Ordering::Release);
        let pending = request(&host, "DELETE", path, Some(host_token(&host)), json!({}));
        host.state.fail_termination.store(false, Ordering::Release);
        let retried = request(&host, "DELETE", path, Some(host_token(&host)), json!({}));
        host.shutdown();
        wait_for_process_exit(pid);

        assert_eq!(pending.status, 409, "a failed termination is not a 204");
        assert_eq!(retried.status, 204, "the retry terminates the browser and is acknowledged");
    }

    #[test]
    fn lease_release_is_not_acknowledged_while_its_browser_cannot_be_terminated() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let (surface_id, _, pid) = acquire(&host, "github");
        let path = format!("{BROWSER_SURFACE_PATH}/{surface_id}");

        host.state.fail_termination.store(true, Ordering::Release);
        let pending = request(&host, "DELETE", &path, Some(host_token(&host)), json!({}));
        let retained = host.state.leases.lock().expect("leases").contains_key(&surface_id);
        host.state.fail_termination.store(false, Ordering::Release);
        let retried = request(&host, "DELETE", &path, Some(host_token(&host)), json!({}));
        let again = request(&host, "DELETE", &path, Some(host_token(&host)), json!({}));
        host.shutdown();
        wait_for_process_exit(pid);

        assert_eq!(pending.status, 409, "a failed termination is not a 204");
        assert!(retained, "the host keeps the lease while its browser is alive");
        assert_eq!(retried.status, 204, "the retry terminates the browser and is acknowledged");
        assert_eq!(again.status, 204, "releasing an absent lease stays idempotent");
    }

    #[test]
    fn a_failed_release_is_retried_by_the_next_acquire_on_the_profile_without_a_second_delete() {
        for release_kind in ["lease", "run"] {
            let temp = tempfile::tempdir().expect("tempdir");
            let host = start_test_host(&temp);
            let (surface_id, _, pid_a) = acquire(&host, "github");
            let path = if release_kind == "lease" {
                format!("{BROWSER_SURFACE_PATH}/{surface_id}")
            } else {
                "/browser-surface/runs/run-github-cin-github".to_string()
            };

            // Run A is ready. Its release gets a 409 because the browser cannot be terminated yet.
            host.state.fail_termination.store(true, Ordering::Release);
            let pending = request(&host, "DELETE", &path, Some(host_token(&host)), json!({}));
            // Teardown becomes possible. Nobody sends a second DELETE.
            host.state.fail_termination.store(false, Ordering::Release);

            // A different run on the same profile now succeeds: its acquire retries A's cleanup first.
            let (surface_b, _, pid_b) =
                acquire_connection_for_run(&host, "run-b", "github", "cin-github", true, false);
            let a_gone = !host.state.leases.lock().expect("leases").contains_key(&surface_id);
            host.shutdown();
            wait_for_process_exit(pid_a);
            wait_for_process_exit(pid_b);

            assert_eq!(pending.status, 409, "{release_kind}: the first release is not acknowledged");
            assert!(a_gone, "{release_kind}: the pending lease was cleaned up by the acquire");
            assert_ne!(surface_b, surface_id, "{release_kind}: run B has its own surface");
        }
    }

    #[test]
    fn a_lease_release_fences_its_run_so_a_delayed_acquire_is_refused() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let (surface_id, _, pid_a) = acquire(&host, "github");
        let lease_path = format!("{BROWSER_SURFACE_PATH}/{surface_id}");
        let run_a = json!({
            "run_id": "run-github-cin-github",
            "connector_id": "github",
            "connection_id": "cin-github",
            "migrate_connector_profile": false,
            "headless": true,
        });
        let run_b = json!({
            "run_id": "run-b",
            "connector_id": "github",
            "connection_id": "cin-github",
            "migrate_connector_profile": false,
            "headless": true,
        });
        let post = |body: &serde_json::Value| {
            request(&host, "POST", BROWSER_SURFACE_PATH, Some(host_token(&host)), body.clone())
        };

        // Run A is ready. Its lease release gets a 409: the browser cannot be terminated yet.
        host.state.fail_termination.store(true, Ordering::Release);
        let pending = request(&host, "DELETE", &lease_path, Some(host_token(&host)), json!({}));
        // A delayed POST for A is refused, and so is run B while the profile is still held.
        let late_a_while_failing = post(&run_a);
        let b_while_failing = post(&run_b);
        let b_body: serde_json::Value = serde_json::from_slice(&b_while_failing.body).expect("error body");

        // Teardown becomes possible. A delayed POST for A is still refused and spawns nothing:
        // the pending lease of A is the only lease, and no second browser is tracked.
        host.state.fail_termination.store(false, Ordering::Release);
        let late_a = post(&run_a);
        let late_a_body: serde_json::Value = serde_json::from_slice(&late_a.body).expect("error body");
        let leases_after_late_a = host.state.leases.lock().expect("leases").len();
        let browsers_after_late_a = host.state.browsers.lock().expect("browsers").len();

        // Positive control: run B succeeds, because its acquire retries A's cleanup first.
        let (surface_b, _, pid_b) =
            acquire_connection_for_run(&host, "run-b", "github", "cin-github", true, false);
        host.shutdown();
        wait_for_process_exit(pid_a);
        wait_for_process_exit(pid_b);

        assert_eq!(pending.status, 409);
        assert_eq!(late_a_while_failing.status, 500, "a delayed acquire for A is refused");
        assert_eq!(b_while_failing.status, 500, "run B is refused while the browser cannot be terminated");
        assert_eq!(b_body["error"], BROWSER_PROFILE_IN_USE);
        assert_eq!(late_a.status, 500, "a delayed acquire for A is refused after teardown became possible");
        assert_eq!(late_a_body["error"], RUN_RELEASED);
        assert_eq!(late_a_body["message"], "Run id has already been released");
        assert_eq!(leases_after_late_a, 1, "no lease was added for the stopped run");
        assert_eq!(browsers_after_late_a, 1, "no browser was spawned for the stopped run");
        assert_ne!(surface_b, surface_id);
    }

    #[test]
    fn a_released_run_is_fenced_for_its_whole_window_however_many_runs_follow() {
        let start = Instant::now();
        let mut released = ReleasedRuns::default();
        released.insert("run-first".into(), start);
        for index in 0..5000 {
            released.insert(format!("run-{index}"), start + Duration::from_secs(1));
        }
        let almost = start + RELEASED_RUN_FENCE - Duration::from_secs(1);

        assert!(released.contains("run-first", almost), "no count cap forgets a run inside its window");
        assert!(released.contains("run-0", almost));
        assert!(
            !released.contains("run-first", start + RELEASED_RUN_FENCE),
            "an id older than the window is forgotten"
        );
        assert!(
            released.contains("run-0", start + RELEASED_RUN_FENCE),
            "a later release keeps its own window"
        );
        assert!(!released.contains("run-0", start + RELEASED_RUN_FENCE + Duration::from_secs(1)));
        assert!(released.by_time.is_empty() && released.released.is_empty(), "nothing is kept after every window ended");
    }

    #[test]
    fn releasing_a_run_again_starts_its_window_again() {
        let start = Instant::now();
        let mut released = ReleasedRuns::default();
        released.insert("run-x".into(), start);
        released.insert("run-x".into(), start + RELEASED_RUN_FENCE - Duration::from_secs(1));
        for _ in 0..1000 {
            released.insert("run-x".into(), start + RELEASED_RUN_FENCE - Duration::from_secs(1));
        }

        assert_eq!(released.by_time.len(), 1, "one expiry entry per run id");
        assert_eq!(released.released.len(), 1);
        assert!(released.contains("run-x", start + RELEASED_RUN_FENCE + Duration::from_secs(60)));
        assert!(!released.contains("run-x", start + RELEASED_RUN_FENCE * 2));
    }

    #[test]
    fn an_idle_host_forgets_released_runs_when_their_window_ends() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        host.state.release_run("run-idle");
        host.state.advance_clock(RELEASED_RUN_FENCE - Duration::from_secs(1));
        host.state.expire_released_runs();
        let kept = host.state.cancelled_runs.lock().expect("released runs").released.len();
        host.state.advance_clock(Duration::from_secs(2));
        host.state.expire_released_runs();
        let left = host.state.cancelled_runs.lock().expect("released runs").released.len();
        host.shutdown();

        assert_eq!(kept, 1, "the run is still fenced inside its window");
        assert_eq!(left, 0, "no request was needed to forget it");
    }

    #[test]
    fn a_delayed_acquire_for_a_released_run_is_refused_until_its_window_ends() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let request_for = |run_id: &str| AcquireRequest {
            run_id: run_id.into(),
            connector_id: "github".into(),
            connection_id: "cin-github".into(),
            headless: true,
            private_display: false,
        };

        host.state.release_run("run-old");
        let at_release = host.state.acquire(request_for("run-old"));
        // Thousands of later releases do not push the older run out of its window.
        host.state.advance_clock(RELEASED_RUN_FENCE - Duration::from_secs(1));
        for index in 0..5000 {
            host.state.release_run(&format!("run-other-{index}"));
        }
        let inside_window = host.state.acquire(request_for("run-old"));
        host.state.advance_clock(Duration::from_secs(2));
        let after_window = host.state.acquire(request_for("run-old"));
        host.shutdown();

        assert_eq!(at_release.expect_err("refused at release").code, RUN_RELEASED);
        assert_eq!(
            inside_window.expect_err("still refused one second before the window ends").code,
            RUN_RELEASED
        );
        assert!(after_window.is_ok(), "an id whose window ended is let in");
    }

    #[test]
    fn a_released_run_stays_fenced_and_idle_and_closed_hosts_answer_acquire_definitely() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let request_for = |run_id: &str, headless: bool| AcquireRequest {
            run_id: run_id.into(),
            connector_id: "github".into(),
            connection_id: "cin-github".into(),
            headless,
            private_display: false,
        };

        // A run release with no lease still fences the run.
        host.state.release_run("run-never-started");
        let fenced = host.state.acquire(request_for("run-never-started", true));

        // A ready run answers its own repeat, and refuses the same run id with a different request.
        let (_, _, pid) = acquire_connection_for_run(&host, "run-x", "github", "cin-github", true, false);
        let repeat = host.state.acquire(request_for("run-x", true));
        let different = host.state.acquire(request_for("run-x", false));

        // Once the host is closed every acquire is refused and nothing is spawned.
        host.state.shutdown();
        wait_for_process_exit(pid);
        let closed = host.state.acquire(request_for("run-after-close", true));
        let tracked = host.state.browsers.lock().expect("browsers").len();
        host.shutdown();

        let fenced = fenced.expect_err("a released run is refused");
        assert_eq!(fenced.code, RUN_RELEASED);
        assert_eq!(fenced.message, "Run id has already been released");
        assert!(repeat.is_ok(), "the same run and request returns the same surface");
        assert_eq!(
            different.expect_err("a different request for the same run is refused").message,
            "Run id is already bound to a different browser request"
        );
        assert_eq!(closed.expect_err("a closed host refuses").message, "Browser surface host is shutting down");
        assert_eq!(tracked, 0, "no browser is tracked after shutdown");
    }

    #[test]
    fn releasing_a_refused_run_leaves_the_running_one_alive() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let (surface_id, _, pid) = acquire(&host, "github");

        let refused = request(
            &host,
            "POST",
            BROWSER_SURFACE_PATH,
            Some(host_token(&host)),
            json!({
                "run_id": "run-b",
                "connector_id": "github",
                "connection_id": "cin-github",
                "migrate_connector_profile": false,
                "headless": true,
            }),
        );
        let released = request(
            &host,
            "DELETE",
            "/browser-surface/runs/run-b",
            Some(host_token(&host)),
            json!({}),
        );
        let first_alive = host.state.leases.lock().expect("leases").contains_key(&surface_id);
        host.shutdown();
        wait_for_process_exit(pid);

        assert_eq!(refused.status, 500, "a second run on a held profile is refused");
        assert_eq!(released.status, 204);
        assert!(first_alive, "releasing run B leaves run A's lease");
    }

    #[test]
    fn profile_reset_deletes_the_connector_profile_and_refuses_a_live_lease() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let (surface_id, _, _) = acquire(&host, "amazon");
        let profile_dir = host
            .state
            .profile_dir("amazon", "cin-amazon")
            .expect("profile dir");
        fs::write(profile_dir.join("Cookies"), "session").expect("seed cookie");
        let other_profile = host
            .state
            .profile_dir("reddit", "cin-reddit")
            .expect("other profile dir");

        let refused = request(
            &host,
            "DELETE",
            &format!("{BROWSER_PROFILE_PATH}amazon/cin-amazon"),
            Some(host_token(&host)),
            json!({}),
        );
        assert_eq!(refused.status, 409);
        assert!(
            profile_dir.join("Cookies").exists(),
            "a live lease keeps its profile"
        );

        let released = request(
            &host,
            "DELETE",
            &format!("{BROWSER_SURFACE_PATH}/{surface_id}"),
            Some(host_token(&host)),
            json!({}),
        );
        assert_eq!(released.status, 204);

        let unauthorized = request(
            &host,
            "DELETE",
            &format!("{BROWSER_PROFILE_PATH}amazon/cin-amazon"),
            None,
            json!({}),
        );
        assert_eq!(unauthorized.status, 401);
        assert!(profile_dir.exists());

        let reset = request(
            &host,
            "DELETE",
            &format!("{BROWSER_PROFILE_PATH}amazon/cin-amazon"),
            Some(host_token(&host)),
            json!({}),
        );
        assert_eq!(reset.status, 204);
        assert!(!profile_dir.exists(), "the profile is gone");
        assert!(
            other_profile.exists(),
            "another connector's profile is untouched"
        );

        let again = request(
            &host,
            "DELETE",
            &format!("{BROWSER_PROFILE_PATH}amazon/cin-amazon"),
            Some(host_token(&host)),
            json!({}),
        );
        assert_eq!(
            again.status, 404,
            "an absent profile is reported, not an error"
        );
    }

    #[test]
    fn profile_reset_refuses_path_escapes_and_symlinks() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        for target in [
            "../cin",
            "a%2F../cin",
            "a/b/c",
            "",
            "amazon",
            "amazon/..",
            "amazon/",
        ] {
            let response = request(
                &host,
                "DELETE",
                &format!("{BROWSER_PROFILE_PATH}{target}"),
                Some(host_token(&host)),
                json!({}),
            );
            assert!(
                response.status == 400 || response.status == 404,
                "{target:?} must be refused, got {}",
                response.status
            );
        }

        let outside = temp.path().join("outside");
        fs::create_dir_all(&outside).expect("outside dir");
        fs::write(outside.join("keep"), "precious").expect("outside file");
        fs::create_dir_all(&host.state.profile_root).expect("profile root");
        std::os::unix::fs::symlink(
            &outside,
            host.state
                .profile_root
                .join(connection_profile_segment("linked", "cin-linked")),
        )
        .expect("symlink");
        let response = request(
            &host,
            "DELETE",
            &format!("{BROWSER_PROFILE_PATH}linked/cin-linked"),
            Some(host_token(&host)),
            json!({}),
        );
        assert_eq!(response.status, 500);
        assert!(outside.join("keep").exists(), "the symlink target survives");
    }

    fn profile_dirs(host: &BrowserSurfaceHost) -> Vec<PathBuf> {
        let mut dirs: Vec<PathBuf> = fs::read_dir(&host.state.profile_root)
            .map(|entries| {
                entries
                    .filter_map(|entry| entry.ok().map(|entry| entry.path()))
                    .filter(|path| path.is_dir())
                    .collect()
            })
            .unwrap_or_default();
        dirs.sort();
        dirs
    }

    fn release_surface(host: &BrowserSurfaceHost, surface_id: &str) {
        let response = request(
            host,
            "DELETE",
            &format!("{BROWSER_SURFACE_PATH}/{surface_id}"),
            Some(host_token(host)),
            json!({}),
        );
        assert_eq!(response.status, 204);
    }

    /// The owner's test: two accounts of one connector each keep their own
    /// signed-in profile, and removing one leaves the other signed in.
    #[test]
    fn two_connections_of_one_connector_keep_separate_profiles_and_reset_removes_only_one() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);

        let (surface_a, _, _) = acquire_connection(&host, "amazon", "cin_a", true, false);
        let dirs = profile_dirs(&host);
        assert_eq!(dirs.len(), 1);
        let dir_a = dirs[0].clone();
        fs::write(dir_a.join("Cookies"), "session-a").expect("seed cookie a");
        release_surface(&host, &surface_a);

        let (surface_b, _, _) = acquire_connection(&host, "amazon", "cin_b", true, false);
        let dirs = profile_dirs(&host);
        assert_eq!(
            dirs.len(),
            2,
            "each connection gets its own profile directory"
        );
        let dir_b = dirs
            .iter()
            .find(|dir| **dir != dir_a)
            .expect("second profile")
            .clone();
        assert!(
            !dir_b.join("Cookies").exists(),
            "connection b does not see connection a's session"
        );
        fs::write(dir_b.join("Cookies"), "session-b").expect("seed cookie b");
        release_surface(&host, &surface_b);

        let reset = request(
            &host,
            "DELETE",
            &format!("{BROWSER_PROFILE_PATH}amazon/cin_a"),
            Some(host_token(&host)),
            json!({}),
        );
        assert_eq!(reset.status, 204);
        assert!(!dir_a.exists(), "the removed connection's profile is gone");
        assert_eq!(
            fs::read_to_string(dir_b.join("Cookies")).expect("cookie b"),
            "session-b",
            "the other connection's session is untouched"
        );

        // A released lease fences its run, so the later start is a new run.
        let (surface_b, _, _) =
            acquire_connection_for_run(&host, "run-amazon-cin_b-again", "amazon", "cin_b", true, false);
        assert_eq!(profile_dirs(&host), vec![dir_b.clone()]);
        assert_eq!(
            fs::read_to_string(dir_b.join("Cookies")).expect("cookie b"),
            "session-b",
            "the other connection can still acquire its signed-in profile"
        );
        release_surface(&host, &surface_b);
    }

    #[test]
    fn two_connections_of_one_connector_can_hold_surfaces_at_once() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let (surface_a, _, _) = acquire_connection(&host, "amazon", "cin_a", true, false);
        let (surface_b, _, _) = acquire_connection(&host, "amazon", "cin_b", true, false);
        assert_ne!(surface_a, surface_b);
        let refused = request(
            &host,
            "DELETE",
            &format!("{BROWSER_PROFILE_PATH}amazon/cin_a"),
            Some(host_token(&host)),
            json!({}),
        );
        assert_eq!(refused.status, 409, "a live connection keeps its profile");
        release_surface(&host, &surface_a);
        release_surface(&host, &surface_b);
    }

    #[test]
    fn acquire_without_a_connection_id_is_refused() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let response = request(
            &host,
            "POST",
            BROWSER_SURFACE_PATH,
            Some(host_token(&host)),
            json!({ "run_id": "run-1", "connector_id": "amazon", "headless": true }),
        );
        assert_eq!(response.status, 400);
        let response = request(
            &host,
            "POST",
            BROWSER_SURFACE_PATH,
            Some(host_token(&host)),
            json!({ "run_id": "run-2", "connector_id": "amazon", "connection_id": "../x", "headless": true }),
        );
        assert_eq!(response.status, 500);
        assert!(
            profile_dirs(&host).is_empty(),
            "no shared profile is created"
        );
    }

    fn seed_legacy_profile(host: &BrowserSurfaceHost, connector_id: &str) -> PathBuf {
        let legacy = host.state.profile_root.join(stable_segment(connector_id));
        fs::create_dir_all(legacy.join("Default")).expect("legacy profile");
        fs::write(legacy.join("Default").join("Cookies"), "legacy-session").expect("legacy cookie");
        legacy
    }

    #[test]
    fn older_acquire_request_preserves_unverified_profile_and_reuses_the_connection_profile() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let legacy = seed_legacy_profile(&host, "amazon");

        let (surface, _, _) = acquire_connection(&host, "amazon", "cin_only", true, true);
        release_surface(&host, &surface);

        assert_eq!(
            fs::read_to_string(legacy.join("Default").join("Cookies")).expect("legacy marker"),
            "legacy-session"
        );
        let current = host
            .state
            .profile_dir("amazon", "cin_only")
            .expect("profile dir");
        let marker = current.join("Default").join("Cookies");
        assert!(
            !marker.exists(),
            "the connection starts with a fresh profile"
        );
        fs::create_dir_all(marker.parent().expect("profile marker parent")).expect("marker parent");
        fs::write(&marker, "connection-session").expect("connection marker");

        let (next, _, _) =
            acquire_connection_for_run(&host, "run-amazon-next", "amazon", "cin_only", true, false);
        release_surface(&host, &next);
        assert_eq!(
            fs::read_to_string(marker).expect("reused marker"),
            "connection-session"
        );
    }

    #[test]
    fn with_several_connections_the_old_profile_is_left_and_each_starts_clean() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let legacy = seed_legacy_profile(&host, "amazon");

        let (surface_a, _, _) = acquire_connection(&host, "amazon", "cin_a", true, false);
        let (surface_b, _, _) = acquire_connection(&host, "amazon", "cin_b", true, false);
        release_surface(&host, &surface_a);
        release_surface(&host, &surface_b);

        assert!(legacy.join("Default").join("Cookies").exists());
        for connection in ["cin_a", "cin_b"] {
            let dir = host
                .state
                .profile_dir("amazon", connection)
                .expect("profile dir");
            assert!(!dir.join("Default").join("Cookies").exists());
        }
    }

    #[test]
    fn older_reset_request_removes_only_the_connection_profile() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let legacy = seed_legacy_profile(&host, "amazon");
        let current = host
            .state
            .profile_dir("amazon", "cin_only")
            .expect("profile dir");

        let reset = || {
            request(
                &host,
                "DELETE",
                &format!("{BROWSER_PROFILE_PATH}amazon/cin_only?legacy=remove"),
                Some(host_token(&host)),
                json!({}),
            )
        };
        assert_eq!(reset().status, 204);
        assert!(!current.exists(), "the connection's own profile is removed");
        assert_eq!(
            reset().status,
            404,
            "an unverified profile is outside the reset"
        );
        assert_eq!(
            fs::read_to_string(legacy.join("Default").join("Cookies")).expect("legacy marker"),
            "legacy-session"
        );
    }

    /// A browser that aborts the way Chromium does when AppArmor blocks its
    /// user-namespace sandbox. The FATAL line is truncated before Chromium's
    /// own workaround advice.
    fn sandbox_blocked_browser(temp: &TempDir) -> PathBuf {
        let path = temp.path().join("sandbox-blocked-browser.sh");
        crate::test_executable::write(
            &path,
            r#"#!/bin/sh
echo '[1:1:0928/165834.918776:FATAL:content/browser/zygote_host/zygote_host_impl_linux.cc:129] No usable sandbox! If you are running on Ubuntu 23.10+ or another Linux distro that has disabled unprivileged user namespaces with AppArmor, see https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md?from=test' >&2
exit 133
"#,
        );
        path
    }

    #[test]
    fn sandbox_abort_returns_browser_sandbox_unavailable() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = BrowserSurfaceHost::start_with_browser(
            temp.path().join("app-data"),
            None,
            Some(sandbox_blocked_browser(&temp)),
        )
        .expect("start test host");
        let response = request(
            &host,
            "POST",
            BROWSER_SURFACE_PATH,
            Some(host_token(&host)),
            json!({
                "run_id": "run-sandbox",
                "connector_id": "github",
                "connection_id": "cin-github",
                "headless": false,
            }),
        );
        assert_eq!(response.status, 500);
        let body: serde_json::Value = serde_json::from_slice(&response.body).expect("error body");
        assert_eq!(body["error"], "browser_sandbox_unavailable");
        let message = body["message"].as_str().expect("error message");
        assert!(message.contains("Install Google Chrome or Chromium from a .deb package"));
        assert!(message.contains("/usr/bin/google-chrome"));
    }

    /// Live check against a real Chromium, for example Playwright's, on a
    /// host that restricts unprivileged user namespaces:
    /// `DATACONNECT_LIVE_BROWSER=/path/to/chrome cargo test --lib live_browser -- --ignored`.
    /// Run it on a private display with an isolated HOME.
    #[test]
    #[ignore = "needs a real Chromium in DATACONNECT_LIVE_BROWSER"]
    fn live_browser_launch_is_ready_or_reports_sandbox_unavailable() {
        let browser = PathBuf::from(
            std::env::var("DATACONNECT_LIVE_BROWSER").expect("DATACONNECT_LIVE_BROWSER"),
        );
        let temp = tempfile::tempdir().expect("tempdir");
        let host = BrowserSurfaceHost::start_with_browser(
            temp.path().join("app-data"),
            None,
            Some(browser),
        )
        .expect("start test host");
        let response = request(
            &host,
            "POST",
            BROWSER_SURFACE_PATH,
            Some(host_token(&host)),
            json!({
                "run_id": "run-live",
                "connector_id": "github",
                "connection_id": "cin-github",
                "headless": false,
            }),
        );
        let body: serde_json::Value = serde_json::from_slice(&response.body).expect("body");
        eprintln!("live host response: HTTP {} {body}", response.status);
        assert!(
            response.status == 200 || body["error"] == "browser_sandbox_unavailable",
            "unexpected host response: HTTP {} {body}",
            response.status
        );
    }

    #[test]
    fn early_exit_without_sandbox_signature_stays_surface_start_failed() {
        let temp = tempfile::tempdir().expect("tempdir");
        let path = temp.path().join("crashing-browser.sh");
        crate::test_executable::write(&path, "#!/bin/sh\necho 'some other failure' >&2\nexit 1\n");
        let error = launch_browser(&path, temp.path(), true).expect_err("launch must fail");
        assert_eq!(error.code, "surface_start_failed");
        assert!(error.message.contains("exited before becoming ready"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn acquire_refuses_a_live_foreign_process_holding_the_profile() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let profile = host
            .state
            .profile_dir("github", "cin-github")
            .expect("profile dir");
        let mut owner = Command::new("python3")
            .args([
                "-c",
                "import time; time.sleep(30)",
                "fake-chrome",
                &format!("--user-data-dir={}", profile.display()),
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start isolated fake profile owner");
        let lock = profile.join("SingletonLock");
        symlink(format!("{}-{}", hostname(), owner.id()), &lock).expect("write fake Chromium lock");

        let response = request(
            &host,
            "POST",
            BROWSER_SURFACE_PATH,
            Some(host_token(&host)),
            json!({
                "run_id": "run-foreign-profile",
                "connector_id": "github",
                "connection_id": "cin-github",
                "headless": true,
            }),
        );
        let body: serde_json::Value = serde_json::from_slice(&response.body).expect("body");
        let owner_still_running = owner.try_wait().expect("check owner").is_none();
        let _ = owner.kill();
        let _ = owner.wait();
        assert_eq!(body["error"], "browser_profile_in_use");
        assert_eq!(
            body["message"],
            "A DataConnect browser window for this account is still open. Close it and try again."
        );
        assert!(
            owner_still_running,
            "foreign profile owner must not be killed"
        );
    }

    /// What a killed app leaves behind: this test is the app, in a process of
    /// its own that the next test kills.
    #[test]
    #[ignore = "started by a_browser_left_over_by_a_killed_app_does_not_block_the_next_sync"]
    fn an_app_that_is_killed_while_it_syncs() {
        let Some(directory) = std::env::var_os("DATACONNECT_TEST_KILLED_APP") else {
            return;
        };
        let directory = PathBuf::from(directory);
        let host = BrowserSurfaceHost::start_with_browser(
            directory.join("app-data"),
            None,
            Some(directory.join("fake-browser.sh")),
        )
        .expect("start the app's browser host");
        let (_, _, pid) = acquire(&host, "github");
        fs::write(directory.join("ready.tmp"), pid.to_string()).expect("write pid");
        fs::rename(directory.join("ready.tmp"), directory.join("ready")).expect("publish pid");
        thread::sleep(Duration::from_secs(60));
    }

    #[test]
    fn a_browser_left_over_by_a_killed_app_does_not_block_the_next_sync() {
        let temp = tempfile::tempdir().expect("tempdir");
        if cfg!(target_os = "linux") {
            fake_browser_with_a_joined_command_line(&temp);
        } else {
            fake_browser(&temp);
        }
        let mut app = Command::new(std::env::current_exe().expect("test binary"))
            .args([
                "--ignored",
                "--exact",
                "commands::browser_surface_host::tests::an_app_that_is_killed_while_it_syncs",
            ])
            .env("DATACONNECT_TEST_KILLED_APP", temp.path())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start the app");
        let deadline = Instant::now() + Duration::from_secs(30);
        while !temp.path().join("ready").exists() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        app.kill().expect("kill the app");
        app.wait().expect("collect the app");
        let left_over: u32 = fs::read_to_string(temp.path().join("ready"))
            .expect("the app started a browser")
            .parse()
            .expect("browser pid");
        assert_eq!(unsafe { libc::kill(left_over as libc::pid_t, 0) }, 0, "the browser outlives the app");

        let host = start_test_host(&temp);
        // Chromium's own mark on the profile, which the test browser does not make.
        #[cfg(target_os = "linux")]
        {
            let profile = host.state.profile_dir("github", "cin-github").expect("profile dir");
            symlink(format!("{}-{left_over}", hostname()), profile.join("SingletonLock"))
                .expect("write fake Chromium lock");
        }
        let (_, _, next) = acquire(&host, "github");

        assert_ne!(next, left_over);
        let profile = host.state.profile_dir("github", "cin-github").expect("profile dir");
        let uses_profile = super::super::browser_lease::process_uses_profile;
        assert_eq!(uses_profile(next as i32, &profile), Some(true));
        assert_ne!(uses_profile(left_over as i32, &profile), Some(true), "it was ended");
        #[cfg(target_os = "linux")]
        assert!(
            fs::read(format!("/proc/{left_over}/cmdline")).unwrap_or_default().is_empty(),
            "it was ended"
        );
    }

    /// A browser that the app has no record of, for example from an older version.
    #[cfg(target_os = "linux")]
    #[test]
    fn an_unknown_browser_with_a_joined_command_line_keeps_its_profile() {
        use std::os::unix::process::CommandExt;
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let profile = host.state.profile_dir("github", "cin-github").expect("profile dir");
        let lock = profile.join("SingletonLock");
        for argument in [format!("--user-data-dir={}", profile.display()), "--unreadable".into()] {
            let mut owner = Command::new("sh")
                .arg0(format!("/opt/google/chrome/chrome {argument} about:blank"))
                .stdin(Stdio::piped())
                .spawn()
                .expect("start isolated fake profile owner");
            let deadline = Instant::now() + Duration::from_secs(30);
            let cmdline = format!("/proc/{}/cmdline", owner.id());
            while !fs::read(&cmdline).is_ok_and(|bytes| !bytes.is_empty()) {
                if Instant::now() >= deadline {
                    let _ = owner.kill();
                    let _ = owner.wait();
                    panic!("fake profile owner did not publish its command line before the deadline");
                }
                thread::sleep(Duration::from_millis(20));
            }
            symlink(format!("{}-{}", hostname(), owner.id()), &lock).expect("write fake Chromium lock");

            let refused = host
                .state
                .recover_or_refuse_profile(&profile, &HashMap::new())
                .is_err();

            let still_running = owner.try_wait().expect("check owner").is_none();
            let _ = owner.kill();
            let _ = owner.wait();
            assert!(refused, "{argument}");
            assert!(still_running, "{argument}");
            fs::remove_file(&lock).expect("the lock is left in place");
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_profile_lock_whose_number_belongs_to_another_program_is_stale() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let profile = host.state.profile_dir("github", "cin-github").expect("profile dir");
        let mut other = Command::new("sleep").arg("30").spawn().expect("start another program");
        symlink(format!("{}-{}", hostname(), other.id()), profile.join("SingletonLock"))
            .expect("write fake Chromium lock");

        acquire(&host, "github");

        let other_still_running = other.try_wait().expect("check the program").is_none();
        let _ = other.kill();
        let _ = other.wait();
        assert!(other_still_running);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn acquire_terminates_a_tracked_orphan_holding_the_profile() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let profile = host
            .state
            .profile_dir("github", "cin-github")
            .expect("profile dir");
        let browser = temp.path().join("orphan-browser.sh");
        let pid_file = profile.join("orphan.pid");
        crate::test_executable::write(
            &browser,
            format!(
                "#!/bin/sh\nprofile=\"\"\nfor arg in \"$@\"; do case \"$arg\" in --user-data-dir=*) profile=\"${{arg#*=}}\" ;; esac; done\npython3 -c 'import time; time.sleep(30)' --user-data-dir=\"$profile\" &\necho $! > {}\nexit 0\n",
                pid_file.display()
            ),
        );
        let mut command = Command::new(&browser);
        command.arg(format!("--user-data-dir={}", profile.display()));
        use std::os::unix::process::CommandExt;
        command.process_group(0);
        let owner = command.spawn().expect("start tracked fake browser");
        let group_id = owner.id();
        let deadline = Instant::now() + Duration::from_secs(2);
        while !pid_file.exists() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        let pid = fs::read_to_string(&pid_file)
            .expect("orphan browser pid")
            .trim()
            .parse::<u32>()
            .expect("valid pid");
        symlink(
            format!("{}-{pid}", hostname()),
            profile.join("SingletonLock"),
        )
        .expect("write fake Chromium lock");
        host.state
            .browsers
            .lock()
            .expect("browser state")
            .insert(group_id, owner);

        let response = request(
            &host,
            "POST",
            BROWSER_SURFACE_PATH,
            Some(host_token(&host)),
            json!({
                "run_id": "run-after-orphan",
                "connector_id": "github",
                "connection_id": "cin-github",
                "headless": true,
            }),
        );

        assert_eq!(response.status, 200);
        wait_for_process_exit(pid);
    }

    #[test]
    fn readiness_failure_terminates_descendant_browser_processes() {
        let temp = tempfile::tempdir().expect("tempdir");
        let profile = temp.path().join("profile");
        fs::create_dir_all(&profile).expect("profile dir");
        let pid_file = profile.join("orphan.pid");
        let browser = temp.path().join("handoff-browser.sh");
        crate::test_executable::write(
            &browser,
            format!(
                "#!/bin/sh\npython3 -c 'import time; time.sleep(30)' --user-data-dir={} &\necho $! > {}\nexit 1\n",
                profile.display(),
                pid_file.display()
            ),
        );

        assert!(launch_browser(&browser, &profile, true).is_err());
        let pid = fs::read_to_string(pid_file)
            .expect("handoff process pid")
            .trim()
            .parse::<u32>()
            .expect("valid pid");
        wait_for_process_exit(pid);
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "requires real Chromium and an isolated Xvfb display"]
    fn real_chrome_profile_reuse_does_not_add_blank_targets() {
        let temp = tempfile::tempdir().expect("isolated tempdir");
        let browser = PathBuf::from(
            std::env::var("DATACONNECT_REAL_BROWSER").expect("DATACONNECT_REAL_BROWSER"),
        );
        let host = BrowserSurfaceHost::start_with_browser(
            temp.path().join("app-data"),
            None,
            Some(browser.clone()),
        )
        .expect("start isolated test host");
        let profile = host
            .state
            .profile_dir("reddit", "cin-isolated")
            .expect("isolated profile dir");
        let mut owner = super::super::pdpp_browser::browser_command(&browser, &profile, false)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .expect("start isolated real Chromium");

        let result = (|| {
            let deadline = Instant::now() + Duration::from_secs(15);
            let active_port = profile.join("DevToolsActivePort");
            let port = loop {
                if let Ok(contents) = fs::read_to_string(&active_port) {
                    if let Some(port) = contents
                        .lines()
                        .next()
                        .and_then(|value| value.parse::<u16>().ok())
                    {
                        break port;
                    }
                }
                if Instant::now() >= deadline {
                    return Err("isolated Chromium did not publish its DevTools port".to_string());
                }
                if let Ok(Some(status)) = owner.try_wait() {
                    let mut stderr = String::new();
                    if let Some(mut stream) = owner.stderr.take() {
                        let _ = stream.read_to_string(&mut stderr);
                    }
                    let sandbox_unavailable = stderr.contains(NO_USABLE_SANDBOX_SIGNATURE);
                    let diagnostic = stderr
                        .lines()
                        .find(|line| {
                            ["ERROR", "FATAL", "sandbox", "X11", "display"]
                                .iter()
                                .any(|needle| line.contains(needle))
                        })
                        .unwrap_or("<no matching browser diagnostic>");
                    return Err(format!(
                        "isolated Chromium exited before DevTools became ready ({status}); sandbox_unavailable={sandbox_unavailable}; {diagnostic}"
                    ));
                }
                thread::sleep(Duration::from_millis(25));
            };
            let cdp_url = format!("http://127.0.0.1:{port}");
            let client = reqwest::blocking::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(1))
                .build()
                .map_err(|error| error.to_string())?;
            let mut targets = real_browser_page_targets(&client, &cdp_url);
            let ready_deadline = Instant::now() + Duration::from_secs(5);
            while targets.is_empty() && Instant::now() < ready_deadline {
                thread::sleep(Duration::from_millis(25));
                targets = real_browser_page_targets(&client, &cdp_url);
            }
            if targets.is_empty() {
                return Err("isolated Chromium has no DevTools page target".to_string());
            }

            let expected_mode = std::env::var("DATACONNECT_PROFILE_REUSE_MODE")
                .expect("DATACONNECT_PROFILE_REUSE_MODE");
            if expected_mode != "base" && expected_mode != "fixed" {
                return Err("DATACONNECT_PROFILE_REUSE_MODE must be base or fixed".to_string());
            }
            let mut measurements = Vec::new();
            for retry in 1..=2 {
                let before = targets
                    .iter()
                    .filter(|target| target.as_str() == "about:blank")
                    .count();
                let response = request(
                    &host,
                    "POST",
                    BROWSER_SURFACE_PATH,
                    Some(host_token(&host)),
                    json!({
                        "run_id": format!("run-real-retry-{retry}"),
                        "connector_id": "reddit",
                        "connection_id": "cin-isolated",
                        "headless": false,
                    }),
                );
                let body: serde_json::Value =
                    serde_json::from_slice(&response.body).map_err(|error| error.to_string())?;
                thread::sleep(Duration::from_millis(250));
                targets = real_browser_page_targets(&client, &cdp_url);
                let after = targets
                    .iter()
                    .filter(|target| target.as_str() == "about:blank")
                    .count();
                let code = body["error"].as_str().unwrap_or("acquired");
                eprintln!(
                    "real Chromium retry {retry}: about:blank targets {before} -> {after}; {code}"
                );
                measurements.push((before, after, code.to_string()));
            }

            for (before, after, code) in &measurements {
                if expected_mode == "base" {
                    if code.as_str() != SURFACE_START_FAILED || *after != *before + 1 {
                        return Err(format!(
                            "base retry expected surface_start_failed and one new blank target, got {code} and {before}->{after}"
                        ));
                    }
                } else if expected_mode == "fixed"
                    && (code.as_str() != "browser_profile_in_use" || after != before)
                {
                    return Err(format!(
                        "fixed retry expected browser_profile_in_use and no new blank target, got {code} and {before}->{after}"
                    ));
                }
            }
            Ok(measurements)
        })();

        host.shutdown();
        let owner_stopped = super::super::pdpp_browser::terminate_browser(&mut owner);
        assert!(owner_stopped, "isolated Chromium process group must stop");
        result.expect("real Chromium profile reuse measurements");
    }

    #[cfg(target_os = "linux")]
    fn real_browser_page_targets(client: &reqwest::blocking::Client, cdp_url: &str) -> Vec<String> {
        client
            .get(format!("{cdp_url}/json/list"))
            .send()
            .and_then(reqwest::blocking::Response::error_for_status)
            .and_then(|response| response.json::<Vec<serde_json::Value>>())
            .map(|targets| {
                targets
                    .iter()
                    .filter(|target| target["type"] == "page")
                    .filter_map(|target| target["url"].as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default()
    }

    #[test]
    fn stderr_tail_is_bounded_and_redacts_query_strings() {
        let tail = StderrTail::default();
        tail.push_line("loading https://bank.example/login?session=secret#frag done\n");
        assert_eq!(
            tail.snapshot(),
            "loading https://bank.example/login?<redacted> done"
        );
        for _ in 0..2_000 {
            tail.push_line("0123456789");
        }
        let snapshot = tail.snapshot();
        assert!(snapshot.len() <= STDERR_TAIL_BYTES + 2_000);
        assert!(!snapshot.contains("secret"));
    }

    #[test]
    fn retry_after_lost_response_reuses_surface_and_run_delete_releases_it() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let payload = json!({
            "run_id": "run-lost-response",
            "connector_id": "github",
                "connection_id": "cin-github",
            "headless": true,
        });

        // The first response is deliberately discarded, matching a client
        // that timed out after the host launched the browser.
        let discarded = request(
            &host,
            "POST",
            BROWSER_SURFACE_PATH,
            Some(host_token(&host)),
            payload.clone(),
        );
        assert_eq!(discarded.status, 200);

        let retry = request(
            &host,
            "POST",
            BROWSER_SURFACE_PATH,
            Some(host_token(&host)),
            payload,
        );
        assert_eq!(retry.status, 200);
        assert_eq!(retry.body, discarded.body);
        let response: AcquireResponse = serde_json::from_slice(&retry.body).expect("response");
        let pid = host
            .state
            .leases
            .lock()
            .expect("lease state")
            .get(&response.surface_id)
            .expect("single owned surface")
            .processes[0];
        assert_eq!(host.state.leases.lock().expect("lease state").len(), 1);

        let released = request(
            &host,
            "DELETE",
            "/browser-surface/runs/run-lost-response",
            Some(host_token(&host)),
            json!({}),
        );
        assert_eq!(released.status, 204);
        wait_for_process_exit(pid);
        assert!(host.state.leases.lock().expect("lease state").is_empty());

        // A late POST cannot resurrect a run whose cancellation was already
        // observed by the host.
        let late_acquire = request(
            &host,
            "POST",
            BROWSER_SURFACE_PATH,
            Some(host_token(&host)),
            json!({
                "run_id": "run-lost-response",
                "connector_id": "github",
                "connection_id": "cin-github",
                "headless": true,
            }),
        );
        assert_eq!(late_acquire.status, 500);
        assert!(host.state.leases.lock().expect("lease state").is_empty());
    }

    #[test]
    fn release_kills_browser_and_is_idempotent() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let (surface_id, _, pid) = acquire(&host, "github");
        let response = request(
            &host,
            "DELETE",
            &format!("{BROWSER_SURFACE_PATH}/{surface_id}"),
            Some(host_token(&host)),
            json!({}),
        );
        assert_eq!(response.status, 204);
        wait_for_process_exit(pid);

        let response = request(
            &host,
            "DELETE",
            &format!("{BROWSER_SURFACE_PATH}/{surface_id}"),
            Some(host_token(&host)),
            json!({}),
        );
        assert_eq!(response.status, 204);
    }

    #[test]
    fn shutdown_kills_all_leased_browsers() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let (_, _, first_pid) = acquire(&host, "github");
        let (_, _, second_pid) = acquire(&host, "chase");
        host.shutdown();
        wait_for_process_exit(first_pid);
        wait_for_process_exit(second_pid);
    }

    #[test]
    fn duplicate_live_connection_lease_is_refused_by_the_host_guard() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let (_, _, first_pid) = acquire_connection_for_run(
            &host,
            "run-before-restart",
            "reddit",
            "cin_shared",
            true,
            false,
        );

        let response = request(
            &host,
            "POST",
            BROWSER_SURFACE_PATH,
            Some(host_token(&host)),
            json!({
                "run_id": "run-after-restart",
                "connector_id": "reddit",
                "connection_id": "cin_shared",
                "headless": true,
            }),
        );

        assert_eq!(response.status, 500);
        let body: serde_json::Value = serde_json::from_slice(&response.body).expect("error body");
        assert_eq!(body["error"], BROWSER_PROFILE_IN_USE);
        assert_eq!(body["message"], BROWSER_PROFILE_IN_USE_MESSAGE);
        host.shutdown();
        wait_for_process_exit(first_pid);
    }

    #[test]
    fn stack_restart_release_allows_the_connection_to_acquire_again() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let (_, _, old_pid) = acquire_connection_for_run(
            &host,
            "run-before-restart",
            "reddit",
            "cin_shared",
            true,
            false,
        );

        let app = tauri::test::mock_app();
        app.manage(host);
        let host = app.state::<BrowserSurfaceHost>();
        crate::unified::teardown_config_change_without_stack_for_test(&app.handle().clone())
            .expect("stack restart teardown");
        wait_for_process_exit(old_pid);
        let (surface_id, _, new_pid) = acquire_connection_for_run(
            &host,
            "run-after-restart",
            "reddit",
            "cin_shared",
            true,
            false,
        );

        assert!(host
            .state
            .leases
            .lock()
            .expect("lease state")
            .contains_key(&surface_id));
        assert_ne!(old_pid, new_pid);
        host.shutdown();
        wait_for_process_exit(new_pid);
    }

    #[test]
    fn env_pairs_describe_the_host_endpoint_and_secret() {
        let temp = tempfile::tempdir().expect("tempdir");
        let host = start_test_host(&temp);
        let pairs = host.env_pairs();
        assert_eq!(pairs[0], ("PDPP_BROWSER_SURFACE_MODE", "host".into()));
        assert_eq!(pairs[1].0, "PDPP_BROWSER_SURFACE_HOST_ENDPOINT");
        assert_eq!(pairs[1].1, host.endpoint());
        assert_eq!(pairs[2].0, "PDPP_BROWSER_SURFACE_HOST_TOKEN");
        assert!(!pairs[2].1.is_empty());
    }

    #[cfg(unix)]
    fn wait_for_process_exit(pid: u32) {
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            let alive = unsafe { libc::kill(pid as libc::pid_t, 0) == 0 };
            if !alive {
                return;
            }
            thread::sleep(Duration::from_millis(20));
        }
        panic!("process {pid} did not exit");
    }

    /// Requests for a private display, with an Xvfb and a browser that write
    /// down how they were started, and in which order they ended.
    #[cfg(target_os = "linux")]
    mod private_display {
        use super::*;
        use std::process::Command;

        const READY: &str = "echo 42";

        /// `answer` is what this Xvfb does instead of opening a display.
        fn fake_xvfb(directory: &Path, answer: &str) {
            fs::create_dir_all(directory).expect("directory of the fake Xvfb");
            crate::test_executable::write(
                &directory.join("Xvfb"),
                format!(
                    r#"#!/bin/sh
here="$(dirname "$0")"
for cookie in "$@"; do :; done
name="$(basename "$cookie" .xauth)"
env > "$here/$name.env"
printf '%s\n' "$@" > "$here/$name.args"
echo $$ > "$here/$name.pid"
trap 'echo "display ended" >> "$here/events"; exit 0' TERM
{answer}
sleep 60 &
wait $!
# The helper can end before the signal arrives here, so the end is written on both ways out, once.
trap '' TERM
echo "display ended" >> "$here/events"
"#
                ),
            );
        }

        /// The fake browser, which also writes down its environment and its end.
        fn recording_browser(temp: &TempDir) -> PathBuf {
            fake_browser(temp);
            let path = temp.path().join("recording-browser.sh");
            crate::test_executable::write(
                &path,
                r#"#!/bin/sh
here="$(dirname "$0")"
for arg in "$@"; do
  case "$arg" in
    --user-data-dir=*) profile="${arg#*=}" ;;
  esac
done
printf '%s\n' "$@" > "$profile/args.txt"
env > "$profile/env.txt"
python3 "$here/fake-devtools.py" "$profile" &
server_pid=$!
# The helper can end before the signal arrives here, so the end is written on both ways out.
trap ':' TERM INT
wait "$server_pid"
kill "$server_pid" 2>/dev/null
wait "$server_pid" 2>/dev/null
echo "browser ended" >> "$here/xvfb/events"
"#,
            );
            path
        }

        fn start_host(temp: &TempDir, browser: PathBuf) -> BrowserSurfaceHost {
            let host = BrowserSurfaceHost::start_with_browser(
                temp.path().join("app-data"),
                None,
                Some(browser),
            )
            .expect("start test host");
            *host.state.xvfb_directory.lock().expect("test Xvfb") = Some(temp.path().join("xvfb"));
            host
        }

        fn host_with(temp: &TempDir, answer: &str) -> BrowserSurfaceHost {
            fake_xvfb(&temp.path().join("xvfb"), answer);
            start_host(temp, recording_browser(temp))
        }

        fn post(host: &BrowserSurfaceHost, run_id: &str, connector_id: &str) -> TestResponse {
            request(
                host,
                "POST",
                BROWSER_SURFACE_PATH,
                Some(host_token(host)),
                json!({
                    "run_id": run_id,
                    "connector_id": connector_id,
                    "connection_id": format!("cin-{connector_id}"),
                    "headless": false,
                    "private_display": true,
                }),
            )
        }

        /// The surface, and its processes in the order they must end.
        fn acquire_private(host: &BrowserSurfaceHost, connector_id: &str) -> (String, Vec<u32>) {
            let response = post(host, &format!("run-{connector_id}"), connector_id);
            assert_eq!(response.status, 200, "{}", String::from_utf8_lossy(&response.body));
            let surface: AcquireResponse =
                serde_json::from_slice(&response.body).expect("acquire body");
            let processes = processes_of(host, &surface.surface_id);
            assert_eq!(processes.len(), 2, "a browser and its display");
            (surface.surface_id, processes)
        }

        fn processes_of(host: &BrowserSurfaceHost, surface_id: &str) -> Vec<u32> {
            let leases = host.state.leases.lock().expect("lease state");
            leases.get(surface_id).expect("lease exists").processes.clone()
        }

        fn refusal(host: &BrowserSurfaceHost, run_id: &str) -> String {
            let response = post(host, run_id, "github");
            assert_eq!(response.status, 500);
            let body: serde_json::Value = serde_json::from_slice(&response.body).expect("body");
            body["error"].as_str().expect("error code").to_string()
        }

        fn segment(connector_id: &str) -> String {
            connection_profile_segment(connector_id, &format!("cin-{connector_id}"))
        }

        fn environment(path: &Path) -> HashMap<String, String> {
            fs::read_to_string(path)
                .expect("recorded environment")
                .lines()
                .filter_map(|line| line.split_once('='))
                .map(|(key, value)| (key.to_string(), value.to_string()))
                .collect()
        }

        fn events(temp: &TempDir) -> String {
            fs::read_to_string(temp.path().join("xvfb/events")).unwrap_or_default()
        }

        fn is_alive(pid: u32) -> bool {
            unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
        }

        fn browser_was_started(host: &BrowserSurfaceHost) -> bool {
            host.state.profile_root.join(segment("github")).join("args.txt").exists()
        }

        fn nothing_is_left(host: &BrowserSurfaceHost) {
            assert!(host.state.leases.lock().expect("leases").is_empty());
            assert!(host.state.browsers.lock().expect("browsers").is_empty());
            // Cookies lie in the folder, records in `run/`; before the first display neither exists.
            let displays = &host.state.displays_root;
            let left: Vec<_> = [displays.clone(), displays.join("run")]
                .iter()
                .filter_map(|folder| fs::read_dir(folder).ok())
                .flatten()
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| path.is_file())
                .collect();
            assert_eq!(left, Vec::<PathBuf>::new(), "no cookie and no record");
        }

        #[test]
        fn the_host_says_whether_it_has_a_private_display() {
            let temp = tempfile::tempdir().expect("tempdir");
            let host = start_host(&temp, recording_browser(&temp));
            let ask = |token| {
                request(&host, "GET", "/browser-surface/capabilities", token, json!({}))
            };
            assert_eq!(ask(None).status, 401);
            let answer = || {
                let response = ask(Some(host_token(&host)));
                assert_eq!(response.status, 200);
                serde_json::from_slice::<serde_json::Value>(&response.body).expect("capabilities")
            };
            assert_eq!(answer(), json!({"protocol_version": 1, "private_display": false}));
            // Installing Xvfb helps without a restart of the app.
            fake_xvfb(&temp.path().join("xvfb"), READY);
            assert_eq!(answer(), json!({"protocol_version": 1, "private_display": true}));
        }

        #[test]
        fn a_background_browser_shows_on_its_private_display_and_ends_before_it() {
            let temp = tempfile::tempdir().expect("tempdir");
            let host = host_with(&temp, READY);
            let (surface_id, processes) = acquire_private(&host, "github");

            let profile = host.state.profile_dir("github", "cin-github").expect("profile dir");
            let args = fs::read_to_string(profile.join("args.txt")).expect("browser arguments");
            assert!(args.contains("--ozone-platform=x11"));
            assert!(!args.contains("--headless"));
            let browser = environment(&profile.join("env.txt"));
            let cookie = fs::canonicalize(&host.state.displays_root)
                .expect("displays")
                .join(format!("{}.xauth", segment("github")));
            assert_eq!(browser["DISPLAY"], ":42");
            assert_eq!(browser["XAUTHORITY"], cookie.to_string_lossy());
            assert!(!browser.contains_key("WAYLAND_DISPLAY"));

            let recorded = temp.path().join("xvfb").join(segment("github"));
            let args = fs::read_to_string(recorded.with_extension("args")).expect("Xvfb arguments");
            let args: Vec<&str> = args.lines().collect();
            assert!(args.windows(2).any(|pair| pair == ["-nolisten", "tcp"]));
            assert!(args.windows(2).any(|pair| pair == ["-displayfd", "1"]));
            assert!(args.windows(2).any(|pair| pair == ["-auth", &*cookie.to_string_lossy()]));
            assert!(cookie.exists());

            // The same run asks again after a lost answer.
            let again: AcquireResponse =
                serde_json::from_slice(&post(&host, "run-github", "github").body).expect("body");
            assert_eq!(again.surface_id, surface_id);

            assert!(host.state.release(&surface_id));
            assert_eq!(events(&temp), "browser ended\ndisplay ended\n");
            assert!(processes.iter().all(|pid| !is_alive(*pid)));
            nothing_is_left(&host);
        }

        #[test]
        fn an_ordinary_request_starts_no_display_and_keeps_the_persons_screen() {
            let temp = tempfile::tempdir().expect("tempdir");
            let host = host_with(&temp, READY);
            let (surface_id, _, _) = acquire_with_headless(&host, "github", false);

            assert_eq!(processes_of(&host, &surface_id).len(), 1);
            assert!(!host.state.displays_root.exists());
            let profile = host.state.profile_dir("github", "cin-github").expect("profile dir");
            let args = fs::read_to_string(profile.join("args.txt")).expect("browser arguments");
            assert!(!args.contains("--ozone-platform"));
            let browser = environment(&profile.join("env.txt"));
            for key in ["DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "XDG_SESSION_TYPE", "GDK_BACKEND"] {
                assert_eq!(browser.get(key), std::env::var(key).ok().as_ref(), "{key}");
            }
        }

        #[test]
        fn a_run_cannot_change_between_the_screen_and_a_private_display() {
            let temp = tempfile::tempdir().expect("tempdir");
            let host = host_with(&temp, READY);
            acquire_connection_for_run(&host, "run-github", "github", "cin-github", false, false);
            assert_eq!(refusal(&host, "run-github"), SURFACE_START_FAILED);
        }

        #[test]
        fn without_xvfb_the_request_is_refused_and_no_browser_starts() {
            let temp = tempfile::tempdir().expect("tempdir");
            let host = start_host(&temp, recording_browser(&temp));
            assert_eq!(refusal(&host, "run-1"), PRIVATE_DISPLAY_UNAVAILABLE);
            assert!(!browser_was_started(&host));
            nothing_is_left(&host);
        }

        #[test]
        fn a_display_that_does_not_start_is_ended_and_no_browser_starts() {
            for answer in ["", "exit 1", "echo broken", "printf 4; exit 1"] {
                let temp = tempfile::tempdir().expect("tempdir");
                let host = host_with(&temp, answer);
                let started = Instant::now();
                assert_eq!(refusal(&host, "run-1"), PRIVATE_DISPLAY_UNAVAILABLE, "{answer}");
                assert!(started.elapsed() < Duration::from_secs(9), "{answer}");
                assert!(!browser_was_started(&host), "{answer}");
                let pid = temp.path().join("xvfb").join(segment("github")).with_extension("pid");
                let pid = fs::read_to_string(pid).expect("Xvfb pid").trim().parse().expect("pid");
                assert!(!is_alive(pid), "{answer}");
                nothing_is_left(&host);
            }
        }

        #[test]
        fn a_display_that_cannot_be_recorded_is_ended_and_no_browser_starts() {
            let temp = tempfile::tempdir().expect("tempdir");
            let host = host_with(&temp, READY);
            fs::create_dir_all(&host.state.displays_root).expect("displays folder");
            // The records lie in the folder `run`. A file in its place takes none.
            let blocked = host.state.displays_root.join("run");
            fs::write(&blocked, "").expect("block the records");
            assert_eq!(refusal(&host, "run-1"), PRIVATE_DISPLAY_UNAVAILABLE);
            assert!(!browser_was_started(&host));
            fs::remove_file(&blocked).expect("unblock the records");
            nothing_is_left(&host);
            acquire_private(&host, "github");
        }

        #[test]
        fn a_display_that_cannot_be_ended_keeps_the_profile_until_a_retry() {
            let temp = tempfile::tempdir().expect("tempdir");
            let host = host_with(&temp, "echo broken");
            host.state.fail_termination.store(true, Ordering::Release);
            assert_eq!(refusal(&host, "run-1"), PRIVATE_DISPLAY_UNAVAILABLE);
            assert_eq!(refusal(&host, "run-2"), BROWSER_PROFILE_IN_USE);
            assert!(!host.state.release_run("run-1"));
            host.state.fail_termination.store(false, Ordering::Release);
            assert!(host.state.release_run("run-1"));
            nothing_is_left(&host);
        }

        #[test]
        fn a_browser_that_does_not_start_takes_its_display_with_it() {
            let temp = tempfile::tempdir().expect("tempdir");
            fake_xvfb(&temp.path().join("xvfb"), READY);
            let browser = temp.path().join("broken-browser.sh");
            crate::test_executable::write(&browser, "#!/bin/sh\nexit 1\n");
            let host = start_host(&temp, browser.clone());
            assert_eq!(refusal(&host, "run-1"), SURFACE_START_FAILED);
            nothing_is_left(&host);
            // Not even a process.
            fs::remove_file(&browser).expect("remove the browser");
            assert_eq!(refusal(&host, "run-2"), SURFACE_START_FAILED);
            assert_eq!(events(&temp), "display ended\ndisplay ended\n");
            nothing_is_left(&host);
        }

        #[test]
        fn a_browser_that_loses_its_display_at_the_start_is_a_display_failure() {
            let temp = tempfile::tempdir().expect("tempdir");
            fake_xvfb(&temp.path().join("xvfb"), "echo 42; sleep 0.2; exit 1");
            let browser = temp.path().join("browser-without-display.sh");
            crate::test_executable::write(&browser, "#!/bin/sh\nsleep 1\nexit 1\n");
            let host = start_host(&temp, browser);
            assert_eq!(refusal(&host, "run-1"), PRIVATE_DISPLAY_UNAVAILABLE);
            nothing_is_left(&host);
        }

        #[test]
        fn a_display_that_dies_during_the_sync_does_not_block_the_next_one() {
            let temp = tempfile::tempdir().expect("tempdir");
            let host = host_with(&temp, READY);
            let (_, processes) = acquire_private(&host, "github");
            unsafe {
                libc::kill(-(processes[1] as libc::pid_t), libc::SIGKILL);
            }
            assert!(host.state.release_run("run-github"));
            nothing_is_left(&host);
            let response = post(&host, "run-next", "github");
            assert_eq!(response.status, 200);
        }

        #[test]
        fn a_display_stays_while_its_browser_does_not_end() {
            let temp = tempfile::tempdir().expect("tempdir");
            let host = host_with(&temp, READY);
            let (surface_id, processes) = acquire_private(&host, "github");
            host.state.fail_termination.store(true, Ordering::Release);
            assert!(!host.state.release(&surface_id));
            assert_eq!(processes_of(&host, &surface_id), processes);
            assert!(processes.iter().all(|pid| is_alive(*pid)));
            assert!(matches!(
                host.state.reset_profile("github", "cin-github"),
                Err(ProfileResetError::InUse)
            ));

            host.state.fail_termination.store(false, Ordering::Release);
            // As if the browser had ended and its display had not.
            let mut browser = {
                let mut leases = host.state.leases.lock().expect("leases");
                leases.get_mut(&surface_id).expect("lease").processes.remove(0);
                host.state.browsers.lock().expect("browsers").remove(&processes[0]).expect("browser")
            };
            assert!(host.state.terminate_child(&mut browser));
            assert!(matches!(
                host.state.reset_profile("github", "cin-github"),
                Err(ProfileResetError::InUse)
            ));
            assert!(host.state.release(&surface_id));
            nothing_is_left(&host);
        }

        #[test]
        fn two_background_syncs_have_two_displays_and_shutdown_ends_all() {
            let temp = tempfile::tempdir().expect("tempdir");
            let host = host_with(&temp, READY);
            let (github, first) = acquire_private(&host, "github");
            let (_, second) = acquire_private(&host, "chase");
            assert_eq!(fs::read_dir(&host.state.displays_root).expect("displays").count(), 3);
            assert!(host.state.release(&github));
            assert!(first.iter().all(|pid| !is_alive(*pid)));
            assert!(second.iter().all(|pid| is_alive(*pid)));
            host.shutdown();
            assert!(second.iter().all(|pid| !is_alive(*pid)));
            nothing_is_left(&host);
        }

        /// The app of the two tests below, in a process of its own.
        #[test]
        #[ignore = "started by start_app_and_kill_it"]
        fn an_app_that_is_killed_during_a_background_sync() {
            let Some(directory) = std::env::var_os("DATACONNECT_TEST_KILLED_APP") else {
                return;
            };
            let directory = PathBuf::from(directory);
            let host = BrowserSurfaceHost::start_with_browser(
                directory.join("app-data"),
                None,
                Some(directory.join("recording-browser.sh")),
            )
            .expect("start the app's browser host");
            *host.state.xvfb_directory.lock().expect("test Xvfb") = Some(directory.join("xvfb"));
            let (_, processes) = acquire_private(&host, "github");
            let text = serde_json::to_string(&processes).expect("processes");
            fs::write(directory.join("ready.tmp"), text).expect("write pids");
            fs::rename(directory.join("ready.tmp"), directory.join("ready")).expect("publish pids");
            thread::sleep(Duration::from_secs(60));
        }

        fn start_app_and_kill_it(temp: &TempDir) -> Vec<u32> {
            fake_xvfb(&temp.path().join("xvfb"), READY);
            recording_browser(temp);
            let mut app = Command::new(std::env::current_exe().expect("test binary"))
                .args(["--ignored", "--exact"])
                .arg(concat!(
                    "commands::browser_surface_host::tests::private_display::",
                    "an_app_that_is_killed_during_a_background_sync"
                ))
                .env("DATACONNECT_TEST_KILLED_APP", temp.path())
                .env("APPIMAGE", "/opt/DataConnect.AppImage")
                .env("APPDIR", "/tmp/.mount_DataCo1")
                .env("LD_LIBRARY_PATH", "/tmp/.mount_DataCo1/usr/lib")
                .env("DISPLAY", ":the-persons-screen")
                .env("WAYLAND_DISPLAY", "the-persons-screen")
                .env("XAUTHORITY", "/the-persons-cookie")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("start the app");
            let deadline = Instant::now() + Duration::from_secs(30);
            while !temp.path().join("ready").exists() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(20));
            }
            app.kill().expect("kill the app");
            app.wait().expect("collect the app");
            let text = fs::read_to_string(temp.path().join("ready")).expect("the app was ready");
            serde_json::from_str(&text).expect("processes")
        }

        #[test]
        fn what_a_killed_app_left_over_is_ended_at_the_next_start_in_the_same_order() {
            let temp = tempfile::tempdir().expect("tempdir");
            let left_over = start_app_and_kill_it(&temp);
            assert!(left_over.iter().all(|pid| is_alive(*pid)), "both outlive the app");
            // A display of the person: the same program, but no record of ours.
            let mut other = Command::new(temp.path().join("xvfb/Xvfb"))
                .args(["-auth", "/the-persons.xauth"])
                .stdout(Stdio::null())
                .spawn()
                .expect("start another display");

            let host = start_host(&temp, temp.path().join("recording-browser.sh"));
            let deadline = Instant::now() + Duration::from_secs(10);
            while events(&temp).lines().count() < 2 && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(20));
            }
            let order = events(&temp);
            let other_still_running = other.try_wait().expect("check the display").is_none();
            let (_, next) = acquire_private(&host, "github");
            let _ = Command::new("kill").arg(other.id().to_string()).status();
            let _ = other.wait();

            assert_eq!(order, "browser ended\ndisplay ended\n");
            assert!(other_still_running);
            assert!(next.iter().all(|pid| !left_over.contains(pid)));
        }

        #[test]
        fn neither_program_gets_the_appimage_or_the_persons_screen() {
            let temp = tempfile::tempdir().expect("tempdir");
            start_app_and_kill_it(&temp);
            let recorded = temp.path().join("xvfb").join(segment("github")).with_extension("env");
            let display = environment(&recorded);
            let profile = temp.path().join("app-data/browser-surface/profiles").join(segment("github"));
            let browser = environment(&profile.join("env.txt"));
            for key in ["LD_LIBRARY_PATH", "WAYLAND_DISPLAY"] {
                assert_eq!(display.get(key), None, "{key}");
                assert_eq!(browser.get(key), None, "{key}");
            }
            assert_eq!(display.get("DISPLAY"), None);
            assert_eq!(display.get("XAUTHORITY"), None);
            assert_eq!(browser["DISPLAY"], ":42");

            // End what the app left over.
            start_host(&temp, temp.path().join("recording-browser.sh"))
                .state
                .end_left_over_processes(None);
        }

        /// Whether the display accepts a client that shows this cookie.
        fn accepts(number: &str, cookie: &[u8]) -> bool {
            let name: &[u8] = if cookie.is_empty() { b"" } else { b"MIT-MAGIC-COOKIE-1" };
            let mut hello = vec![b'l', 0, 11, 0, 0, 0];
            hello.extend((name.len() as u16).to_le_bytes());
            hello.extend((cookie.len() as u16).to_le_bytes());
            hello.extend([0, 0]);
            for field in [name, cookie] {
                hello.extend(field);
                hello.resize(hello.len().next_multiple_of(4), 0);
            }
            let mut socket =
                std::os::unix::net::UnixStream::connect(format!("/tmp/.X11-unix/X{number}"))
                    .expect("connect to the display");
            socket.set_read_timeout(Some(Duration::from_secs(5))).expect("read timeout");
            socket.write_all(&hello).expect("ask for a connection");
            let mut answer = [0];
            socket.read_exact(&mut answer).expect("answer of the display");
            answer[0] == 1
        }

        #[test]
        fn the_real_xvfb_opens_a_display_for_its_browser_only() {
            if super::super::super::private_display::find_program().is_none() {
                eprintln!("skipped: Xvfb is not installed");
                return;
            }
            let temp = tempfile::tempdir().expect("tempdir");
            let host = host_with(&temp, READY);
            *host.state.xvfb_directory.lock().expect("test Xvfb") = None;
            let (surface_id, processes) = acquire_private(&host, "github");

            let profile = host.state.profile_dir("github", "cin-github").expect("profile dir");
            let browser = environment(&profile.join("env.txt"));
            let number = browser["DISPLAY"].trim_start_matches(':').to_string();
            let entry = fs::read(&browser["XAUTHORITY"]).expect("cookie file");
            assert!(accepts(&number, &entry[entry.len() - 16..]));
            assert!(!accepts(&number, &[]));
            assert!(!accepts(&number, &[7; 16]));

            assert!(host.state.release(&surface_id));
            assert!(processes.iter().all(|pid| !is_alive(*pid)));
            assert!(!Path::new(&format!("/tmp/.X11-unix/X{number}")).exists());
            nothing_is_left(&host);
        }

        /// A look at the whole with the installed Chrome or Chromium.
        #[test]
        #[ignore = "starts the installed browser on the real Xvfb"]
        fn a_real_browser_opens_its_window_on_the_private_display() {
            let temp = tempfile::tempdir().expect("tempdir");
            let installed = crate::commands::connector::resolve_automation_browser_path(None)
                .expect("an installed browser");
            // Chrome writes its title over its own environment, so note it before.
            let browser = temp.path().join("browser.sh");
            crate::test_executable::write(
                &browser,
                format!(
                    "#!/bin/sh\nenv > \"$(dirname \"$0\")/env.txt\"\nexec \"{}\" \"$@\"\n",
                    installed.display()
                ),
            );
            let host = BrowserSurfaceHost::start_with_browser(
                temp.path().join("app-data"),
                None,
                Some(browser),
            )
            .expect("host");
            let (surface_id, _) = acquire_private(&host, "github");
            let environment = environment(&temp.path().join("env.txt"));
            let windows = Command::new("xwininfo")
                .args(["-root", "-tree"])
                .env("DISPLAY", &environment["DISPLAY"])
                .env("XAUTHORITY", &environment["XAUTHORITY"])
                .output()
                .expect("list the windows");
            assert!(host.state.release(&surface_id));
            let windows = String::from_utf8_lossy(&windows.stdout).to_string();
            // The window class names the profile. The title comes later.
            assert!(windows.contains("app-data/browser-surface/profiles/"), "{windows}");
            nothing_is_left(&host);
        }
    }
}
