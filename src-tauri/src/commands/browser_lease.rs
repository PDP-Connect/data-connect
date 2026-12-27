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
//!
//! A private display (`private_display.rs`) has the same record, in
//! `browser-surface/displays/run/`, and its cookie file as the proof.

use std::path::Path;
use std::process::Child;
use std::time::{Duration, Instant};

use crate::run_lease::{
    current_boot_id, decide, is_from_another_boot, is_same_process, process_start_ticks,
    ReapDecision, RunLease,
};

const POLL_INTERVAL: Duration = Duration::from_millis(20);
/// How long an unclear look at a command line is repeated.
#[cfg(unix)]
const UNCLEAR_LOOK_WAIT: Duration = Duration::from_secs(1);

/// Record a browser, or its display, right after its spawn. `segment` names the
/// profile folder. An error means that the next start of the app cannot end it.
pub(super) fn record(surface_root: &Path, segment: &str, child: &Child) -> Result<(), String> {
    let owner_pid = std::process::id() as i32;
    let pid = child.id() as i32;
    let Some(started_at_ticks) = process_start_ticks(pid) else {
        return Err(format!("No start time for host process {pid}"));
    };
    let lease = RunLease {
        label: segment.to_string(),
        pid,
        // The browser leads its own process group, so `pid` names the group.
        pgid: None,
        started_at_ticks,
        owner_pid,
        owner_started_at_ticks: process_start_ticks(owner_pid).unwrap_or(0),
        boot_id: current_boot_id(),
        port: None,
    };
    lease
        .publish(surface_root)
        .map_err(|error| format!("Host process {pid} has no lease: {error}"))
}

/// Drop the record of a process that has ended. Returns the segment it had.
pub(super) fn forget(surface_root: &Path, pid: u32) -> Option<String> {
    let mut segment = None;
    for (path, lease) in RunLease::load_all(surface_root) {
        if let Some(lease) = lease.filter(|lease| lease.pid == pid as i32) {
            let _ = std::fs::remove_file(path);
            segment = Some(lease.label);
        }
    }
    segment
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
    let matches = |pid, segment: &str| {
        look_again_while_unclear(|| process_uses_profile(pid, &profile_root.join(segment)))
    };
    end_left_over(surface_root, only_segment, matches, |_| {})
}

/// A process has no command line for a moment while it starts or ends. One such
/// look must not leave the browser running and its profile in use.
#[cfg(unix)]
fn look_again_while_unclear(look: impl Fn() -> Option<bool>) -> Option<bool> {
    let deadline = Instant::now() + UNCLEAR_LOOK_WAIT;
    loop {
        let answer = look();
        if answer.is_some() || Instant::now() >= deadline {
            return answer;
        }
        std::thread::sleep(POLL_INTERVAL);
    }
}

/// Windows cannot read the command line at all, so a second look says no more.
#[cfg(not(unix))]
fn look_again_while_unclear(look: impl Fn() -> Option<bool>) -> Option<bool> {
    look()
}

/// The same for the private displays. A display stays while the browser that
/// shows on it may still run.
pub(super) fn end_left_over_displays(
    surface_root: &Path,
    displays_root: &Path,
    only_segment: Option<&str>,
) -> bool {
    use super::private_display::{process_is_display_of, remove_cookie};

    // The command line carries the canonical path of the cookie file.
    let Ok(displays_root) = std::fs::canonicalize(displays_root) else {
        return true;
    };
    let matches = |pid, segment: &str| {
        let has_browser = RunLease::load_all(surface_root)
            .iter()
            .any(|(path, _)| path.file_stem().and_then(|stem| stem.to_str()) == Some(segment));
        if has_browser {
            return None;
        }
        process_is_display_of(pid, &displays_root, segment)
    };
    end_left_over(&displays_root, only_segment, matches, |segment| {
        remove_cookie(&displays_root, segment)
    })
}

/// `matches` tells whether a live process is the one of the segment's record.
fn end_left_over(
    records_root: &Path,
    only_segment: Option<&str>,
    matches: impl Fn(i32, &str) -> Option<bool>,
    on_ended: impl Fn(&str),
) -> bool {
    let mut all_ended = true;
    for (path, lease) in RunLease::load_all(records_root) {
        let Some(segment) = path.file_stem().and_then(|stem| stem.to_str()) else {
            continue;
        };
        if only_segment.is_some_and(|only| only != segment) {
            continue;
        }
        let ended = lease
            .as_ref()
            .is_none_or(|lease| end_if_left_over(lease, |pid| matches(pid, segment)));
        if ended {
            on_ended(segment);
            let _ = std::fs::remove_file(&path);
        } else {
            log::warn!("Host process of {} is still running", path.display());
            all_ended = false;
        }
    }
    all_ended
}

fn end_if_left_over(lease: &RunLease, matches: impl Fn(i32) -> Option<bool>) -> bool {
    // `None`: the recorded process runs, but not whether it uses the profile.
    // It gets no signal then, and it does not count as ended.
    let holds_profile = || {
        if !is_same_process(lease.pid, lease.started_at_ticks) {
            return Some(false);
        }
        matches(lease.pid)
    };
    // 0 and negative numbers name process groups, and 1 is the system's own.
    if lease.pid <= 1 || is_from_another_boot(lease) {
        return true;
    }
    match holds_profile() {
        Some(true) => {}
        Some(false) => return true,
        None => return false,
    }
    match decide(lease, std::process::id() as i32) {
        ReapDecision::Reaped { pid, .. } => {
            log::warn!("Ending host process {pid}, left over by app session {}", lease.owner_pid);
            end_process_group(pid, holds_profile)
        }
        _ => false,
    }
}

/// Ask the process to quit, then force it. The match is checked again before
/// each signal.
#[cfg(unix)]
fn end_process_group(pid: i32, holds_profile: impl Fn() -> Option<bool>) -> bool {
    use super::pdpp_browser::{wait_for_process_group_members_exit, BROWSER_STOP_WAIT};

    for signal in [libc::SIGTERM, libc::SIGKILL] {
        if unsafe { libc::getpgid(pid) } != pid || holds_profile() != Some(true) {
            break;
        }
        unsafe {
            libc::kill(-pid, signal);
        }
        let deadline = Instant::now() + BROWSER_STOP_WAIT;
        while holds_profile() != Some(false) && Instant::now() < deadline {
            std::thread::sleep(POLL_INTERVAL);
        }
    }
    if holds_profile() != Some(false) {
        return false;
    }
    // The helpers follow the browser. They do not hold the profile.
    wait_for_process_group_members_exit(pid as u32, pid as u32, BROWSER_STOP_WAIT);
    true
}

/// Windows ends the browser with the app (`KillOnCloseJob`), and has no start
/// time to match, so no lease is ever written there.
#[cfg(not(unix))]
fn end_process_group(_pid: i32, _holds_profile: impl Fn() -> Option<bool>) -> bool {
    let _ = (POLL_INTERVAL, Instant::now());
    false
}

/// Whether the live process was started on this profile. `None` when its
/// command line cannot be read, or does not tell.
pub(super) fn process_uses_profile(pid: i32, profile_dir: &Path) -> Option<bool> {
    #[cfg(target_os = "linux")]
    {
        let command_line = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
        if command_line.iter().all(|byte| *byte == 0) {
            return empty_command_line_answer(pid);
        }
        let arguments: Vec<&[u8]> = command_line.split(|byte| *byte == 0).collect();
        arguments_name_profile(&arguments, profile_dir)
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        let system = sysinfo::System::new_all().ok()?;
        let process = system.process(sysinfo::Pid::from_u32(pid.try_into().ok()?))?;
        let arguments: Vec<&[u8]> = process.cmd().iter().map(|argument| argument.as_bytes()).collect();
        if arguments.iter().all(|argument| argument.is_empty()) {
            use sysinfo::ProcessStatus::{Dead, Zombie};
            return empty_command_line_uses_profile(matches!(process.status(), Dead | Zombie));
        }
        arguments_name_profile(&arguments, profile_dir)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (pid, profile_dir);
        None
    }
}

/// An ended process that nobody has collected yet has no command line and uses
/// no profile. A process that is just starting has none either, for a moment:
/// it may be a browser on this profile, so that is not known.
#[cfg(unix)]
fn empty_command_line_uses_profile(has_ended: bool) -> Option<bool> {
    has_ended.then_some(false)
}

#[cfg(target_os = "linux")]
pub(super) fn empty_command_line_answer(pid: i32) -> Option<bool> {
    empty_command_line_uses_profile(process_has_ended(pid))
}

/// Whether the process has ended and only waits to be collected (or is gone).
#[cfg(target_os = "linux")]
fn process_has_ended(pid: i32) -> bool {
    let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
        return true;
    };
    // The state follows the name, which stands in brackets and may hold any character.
    stat.rfind(')')
        .and_then(|end| stat[end + 1..].split_whitespace().next())
        .is_some_and(|state| matches!(state, "Z" | "X"))
}

/// Chromium on Linux replaces its arguments by one text, joined with spaces, so
/// a single argument that does not name the profile proves nothing.
#[cfg(unix)]
fn arguments_name_profile(arguments: &[&[u8]], profile_dir: &Path) -> Option<bool> {
    use std::os::unix::ffi::OsStrExt;

    let expected = [b"--user-data-dir=", profile_dir.as_os_str().as_bytes()].concat();
    let arguments: Vec<&[u8]> = arguments.iter().copied().filter(|argument| !argument.is_empty()).collect();
    if arguments.iter().any(|argument| *argument == expected) {
        return Some(true);
    }
    let [joined] = arguments[..] else {
        return Some(false);
    };
    let expected = [b" ", &expected[..], b" "].concat();
    let joined = [joined, b" "].concat();
    joined.windows(expected.len()).any(|part| part == expected).then_some(true)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    use tempfile::TempDir;

    const SEGMENT: &str = "0123abcd";

    #[cfg(target_os = "linux")]
    fn shows_argument(pid: u32, expected: &str) -> bool {
        std::fs::read(format!("/proc/{pid}/cmdline")).is_ok_and(|line| {
            line.split(|byte| *byte == 0).any(|argument| argument == expected.as_bytes())
        })
    }

    #[cfg(target_os = "macos")]
    fn shows_argument(pid: u32, expected: &str) -> bool {
        sysinfo::System::new_all().is_ok_and(|system| {
            system
                .process(sysinfo::Pid::from_u32(pid))
                .is_some_and(|process| process.cmd().iter().any(|argument| argument == expected))
        })
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    fn shows_argument(_pid: u32, _expected: &str) -> bool {
        true
    }

    /// For the message of a failed test: what the host could see of the process.
    fn what_it_shows(browser: &TestBrowser) -> String {
        let pid = browser.0.id() as i32;
        let read = |name: &str| std::fs::read_to_string(format!("/proc/{pid}/{name}"));
        format!(
            "process {pid} in group {}: cmdline {:?}, stat {:?}",
            unsafe { libc::getpgid(pid) },
            read("cmdline"),
            read("stat")
        )
    }

    /// A real process, in its own group as the host starts browsers.
    struct TestBrowser(Child);

    impl TestBrowser {
        /// Like Chromium on Linux: all of its command line is one argument.
        fn start_joined(command_line: &str) -> Self {
            Self::running(
                Command::new("sh")
                    .arg0(command_line)
                    // Without arguments, `sh` reads this pipe, and waits.
                    .stdin(Stdio::piped())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .process_group(0)
                    .spawn()
                    .expect("start a test browser"),
                command_line,
            )
        }

        fn start(profile_dir: &Path) -> Self {
            let profile_argument = format!("--user-data-dir={}", profile_dir.display());
            Self::running(
                Command::new("python3")
                    .args(["-c", "import time; time.sleep(60)", "browser"])
                    .arg(&profile_argument)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .process_group(0)
                    .spawn()
                    .expect("start a test browser"),
                &profile_argument,
            )
        }

        /// For a moment after its start a process still shows the command line
        /// of the process that started it, and then none at all. Until it shows
        /// its own, nobody can tell which profile it uses.
        fn running(child: Child, own_argument: &str) -> Self {
            let browser = Self(child);
            let deadline = Instant::now() + Duration::from_secs(10);
            while !shows_argument(browser.0.id(), own_argument) {
                assert!(Instant::now() < deadline, "the test browser does not show its own command line");
                std::thread::sleep(POLL_INTERVAL);
            }
            browser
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
            record(&self.root, SEGMENT, &browser.0).expect("record the browser");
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

        assert!(surface.end_left_over(), "{}", what_it_shows(&browser));
        assert!(!browser.is_running());
        assert_eq!(surface.lease(), None);
    }

    #[test]
    fn an_unclear_look_is_repeated_until_it_is_clear() {
        let looks = std::cell::Cell::new(0);
        let clear_at_the_third = || {
            looks.set(looks.get() + 1);
            (looks.get() == 3).then_some(true)
        };
        assert_eq!(look_again_while_unclear(clear_at_the_third), Some(true));
        assert_eq!(looks.get(), 3);
        assert_eq!(look_again_while_unclear(|| None), None, "it ends without an answer too");
    }

    #[test]
    fn a_browser_with_a_joined_command_line_is_ended() {
        let surface = Surface::new();
        for rest in ["", " --no-first-run about:blank"] {
            let mut browser = TestBrowser::start_joined(&format!(
                "/opt/google/chrome/chrome --headless=new --user-data-dir={}{rest}",
                surface.profile().display()
            ));
            surface.record_left_over(&browser, |_| {});

            assert!(surface.end_left_over());
            assert!(!browser.is_running());
            assert_eq!(surface.lease(), None);
        }
    }

    #[test]
    fn a_joined_command_line_that_does_not_name_the_profile_keeps_it_in_use() {
        let surface = Surface::new();
        let profile = surface.profile();
        for command_line in [
            format!("/opt/chrome --user-data-dir={}4 about:blank", profile.display()),
            format!("/opt/chrome --user-data-dir={}/Default", profile.display()),
            "/opt/chrome --type=browser".to_string(),
        ] {
            let mut browser = TestBrowser::start_joined(&command_line);
            surface.record_left_over(&browser, |_| {});

            assert_eq!(process_uses_profile(browser.0.id() as i32, &profile), None, "{command_line}");
            assert!(!surface.end_left_over(), "{command_line}");
            assert!(browser.is_running(), "{command_line}");
            assert!(surface.lease().is_some());
        }
    }

    /// A browser between its start and its command line looks like an ended one.
    #[test]
    fn an_empty_command_line_says_no_only_for_an_ended_process() {
        assert_eq!(empty_command_line_uses_profile(false), None);
        assert_eq!(empty_command_line_uses_profile(true), Some(false));

        #[cfg(target_os = "linux")]
        {
            let surface = Surface::new();
            let mut ended = Command::new("true").spawn().expect("start a process");
            let pid = ended.id() as i32;
            let deadline = Instant::now() + Duration::from_secs(10);
            while !process_has_ended(pid) && Instant::now() < deadline {
                std::thread::sleep(POLL_INTERVAL);
            }
            assert_eq!(process_uses_profile(pid, &surface.profile()), Some(false));
            ended.wait().expect("collect the process");
            assert!(!process_has_ended(std::process::id() as i32));
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_record_of_another_boot_ends_nothing() {
        let surface = Surface::new();
        let mut browser = TestBrowser::start(&surface.profile());
        surface.record_left_over(&browser, |lease| lease.boot_id = Some("another-boot".into()));

        assert!(surface.end_left_over());
        assert!(browser.is_running());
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
