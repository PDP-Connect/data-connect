// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
//! A record of each running host browser, so that the next start of the app can
//! end a browser that outlived the app that started it.
//!
//! One `RunLease` per profile, in `browser-surface/run/`. It is apart from the
//! servers' leases because the startup reaper ends those by process id and
//! start time alone. A browser is ended only when its process id, its start
//! time and the profile folder on its command line all match its record.

use std::path::Path;
use std::process::Child;
use std::time::{Duration, Instant};

use crate::run_lease::{decide, is_same_process, process_start_ticks, ReapDecision, RunLease};

const POLL_INTERVAL: Duration = Duration::from_millis(20);

/// Record a browser right after its spawn. `segment` names its profile folder.
pub(super) fn record(surface_root: &Path, segment: &str, child: &Child) {
    let owner_pid = std::process::id() as i32;
    let pid = child.id() as i32;
    let Some(started_at_ticks) = process_start_ticks(pid) else {
        log::warn!("No start time for host browser {pid}; the next start cannot end it");
        return;
    };
    let lease = RunLease {
        label: segment.to_string(),
        pid,
        // The browser leads its own process group, so `pid` names the group.
        pgid: None,
        started_at_ticks,
        owner_pid,
        owner_started_at_ticks: process_start_ticks(owner_pid).unwrap_or(0),
        port: None,
    };
    if let Err(error) = lease.publish(surface_root) {
        log::warn!("Host browser {pid} has no lease: {error}");
    }
}

/// Drop the record of a browser that has ended.
pub(super) fn forget(surface_root: &Path, pid: u32) {
    for (path, lease) in RunLease::load_all(surface_root) {
        if lease.is_some_and(|lease| lease.pid == pid as i32) {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// End the browsers that a dead app session left over, for one profile or for
/// all. Returns false while a recorded browser may still hold its profile.
pub(super) fn end_left_over_browsers(
    surface_root: &Path,
    profile_root: &Path,
    only_segment: Option<&str>,
) -> bool {
    // The command line carries the canonical profile path.
    let Ok(profile_root) = std::fs::canonicalize(profile_root) else {
        return true;
    };
    let mut all_ended = true;
    for (path, lease) in RunLease::load_all(surface_root) {
        let Some(segment) = path.file_stem().and_then(|stem| stem.to_str()) else {
            continue;
        };
        if only_segment.is_some_and(|only| only != segment) {
            continue;
        }
        let ended = lease
            .as_ref()
            .is_none_or(|lease| end_if_left_over(lease, &profile_root.join(segment)));
        if ended {
            let _ = std::fs::remove_file(&path);
        } else {
            log::warn!("Host browser of profile {segment} is still running");
            all_ended = false;
        }
    }
    all_ended
}

fn end_if_left_over(lease: &RunLease, profile_dir: &Path) -> bool {
    let is_recorded_browser = || {
        is_same_process(lease.pid, lease.started_at_ticks)
            && process_uses_profile(lease.pid, profile_dir) == Some(true)
    };
    // 0 and negative numbers name process groups, and 1 is the system's own.
    if lease.pid <= 1 || !is_recorded_browser() {
        return true;
    }
    match decide(lease, std::process::id() as i32) {
        ReapDecision::Reaped { pid, .. } => {
            log::warn!("Ending host browser {pid}, left over by app session {}", lease.owner_pid);
            end_process_group(pid, is_recorded_browser)
        }
        _ => false,
    }
}

/// Ask the browser to quit, then force it. The match is checked again before
/// each signal.
#[cfg(unix)]
fn end_process_group(pid: i32, is_recorded_browser: impl Fn() -> bool) -> bool {
    use super::pdpp_browser::{wait_for_process_group_members_exit, BROWSER_STOP_WAIT};

    for signal in [libc::SIGTERM, libc::SIGKILL] {
        if unsafe { libc::getpgid(pid) } != pid || !is_recorded_browser() {
            break;
        }
        unsafe {
            libc::kill(-pid, signal);
        }
        let deadline = Instant::now() + BROWSER_STOP_WAIT;
        while is_recorded_browser() && Instant::now() < deadline {
            std::thread::sleep(POLL_INTERVAL);
        }
    }
    if is_recorded_browser() {
        return false;
    }
    // The helpers follow the browser. They do not hold the profile.
    wait_for_process_group_members_exit(pid as u32, pid as u32, BROWSER_STOP_WAIT);
    true
}

/// Windows ends the browser with the app (`KillOnCloseJob`), and has no start
/// time to match, so no lease is ever written there.
#[cfg(not(unix))]
fn end_process_group(_pid: i32, _is_recorded_browser: impl Fn() -> bool) -> bool {
    let _ = (POLL_INTERVAL, Instant::now());
    false
}

/// Whether the live process was started on this profile. `None` when its
/// command line cannot be read. An ended process that nobody has collected yet
/// has an empty command line and uses no profile.
pub(super) fn process_uses_profile(pid: i32, profile_dir: &Path) -> Option<bool> {
    let expected = format!("--user-data-dir={}", profile_dir.display());
    #[cfg(target_os = "linux")]
    {
        let command_line = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
        Some(
            command_line
                .split(|byte| *byte == 0)
                .any(|argument| argument == expected.as_bytes()),
        )
    }
    #[cfg(target_os = "macos")]
    {
        let system = sysinfo::System::new_all().ok()?;
        let process = system.process(sysinfo::Pid::from_u32(pid.try_into().ok()?))?;
        Some(process.cmd().iter().any(|argument| *argument == *expected))
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (pid, expected);
        None
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    use tempfile::TempDir;

    const SEGMENT: &str = "0123abcd";

    /// A real process, in its own group as the host starts browsers.
    struct TestBrowser(Child);

    impl TestBrowser {
        fn start(profile_dir: &Path) -> Self {
            Self(
                Command::new("python3")
                    .args(["-c", "import time; time.sleep(60)", "browser"])
                    .arg(format!("--user-data-dir={}", profile_dir.display()))
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .process_group(0)
                    .spawn()
                    .expect("start a test browser"),
            )
        }

        fn is_running(&mut self) -> bool {
            self.0.try_wait().expect("check the test browser").is_none()
        }
    }

    impl Drop for TestBrowser {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    struct Surface {
        _temp: TempDir,
        root: std::path::PathBuf,
        profiles: std::path::PathBuf,
    }

    impl Surface {
        fn new() -> Self {
            let temp = tempfile::tempdir().expect("temp dir");
            let root = temp.path().canonicalize().expect("canonical temp dir");
            let profiles = root.join("profiles");
            std::fs::create_dir_all(profiles.join(SEGMENT)).expect("profile dir");
            Self {
                _temp: temp,
                root,
                profiles,
            }
        }

        fn profile(&self) -> std::path::PathBuf {
            self.profiles.join(SEGMENT)
        }

        /// The record the host writes, with a dead app session as its owner.
        fn record_left_over(&self, browser: &TestBrowser, change: impl FnOnce(&mut RunLease)) {
            record(&self.root, SEGMENT, &browser.0);
            let mut lease = self.lease().expect("the host records the browser");
            let mut dead_app = Command::new("sleep").arg("60").spawn().expect("app");
            lease.owner_pid = dead_app.id() as i32;
            lease.owner_started_at_ticks =
                process_start_ticks(lease.owner_pid).expect("app start time");
            dead_app.kill().expect("end the app");
            dead_app.wait().expect("collect the app");
            change(&mut lease);
            lease.publish(&self.root).expect("write the record");
        }

        fn lease(&self) -> Option<RunLease> {
            RunLease::load_all(&self.root).pop().and_then(|(_, lease)| lease)
        }

        fn end_left_over(&self) -> bool {
            end_left_over_browsers(&self.root, &self.profiles, Some(SEGMENT))
        }
    }

    #[test]
    fn a_browser_that_matches_its_record_is_ended() {
        let surface = Surface::new();
        let mut browser = TestBrowser::start(&surface.profile());
        surface.record_left_over(&browser, |_| {});

        assert!(surface.end_left_over());
        assert!(!browser.is_running());
        assert_eq!(surface.lease(), None);
    }

    #[test]
    fn a_browser_on_another_profile_is_left_running() {
        let surface = Surface::new();
        let mut browser = TestBrowser::start(&surface.profiles.join("another"));
        surface.record_left_over(&browser, |_| {});

        assert!(surface.end_left_over());
        assert!(browser.is_running());
    }

    #[test]
    fn a_process_that_started_at_another_time_is_left_running() {
        let surface = Surface::new();
        let mut browser = TestBrowser::start(&surface.profile());
        surface.record_left_over(&browser, |lease| lease.started_at_ticks -= 1);

        assert!(surface.end_left_over());
        assert!(browser.is_running());
    }

    #[test]
    fn a_record_with_a_group_number_ends_nothing() {
        let surface = Surface::new();
        let mut browser = TestBrowser::start(&surface.profile());
        for pid in [-(browser.0.id() as i32), -1, 0, 1] {
            surface.record_left_over(&browser, |lease| lease.pid = pid);
            assert!(surface.end_left_over());
        }
        assert!(browser.is_running());
    }

    #[test]
    fn a_browser_of_a_running_app_is_left_running() {
        let surface = Surface::new();
        let mut browser = TestBrowser::start(&surface.profile());
        let mut app = Command::new("sleep").arg("60").spawn().expect("app");
        surface.record_left_over(&browser, |lease| {
            lease.owner_pid = app.id() as i32;
            lease.owner_started_at_ticks = process_start_ticks(lease.owner_pid).expect("start time");
        });

        let ended = surface.end_left_over();
        let _ = app.kill();
        let _ = app.wait();
        assert!(!ended, "the profile is still in use");
        assert!(browser.is_running());
        assert!(surface.lease().is_some());
    }
}
