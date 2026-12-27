//! Starting and stopping the browser processes that the browser surface host
//! runs for sign-ins. Each browser leads its own process group, so stopping it
//! ends every process it started.

#[cfg(target_os = "linux")]
use std::fs;
#[cfg(unix)]
use std::io;
use std::path::Path;
#[cfg(target_os = "linux")]
use std::path::PathBuf;
#[cfg(windows)]
use std::process::Stdio;
use std::process::{Child, Command};
use std::thread;
use std::time::{Duration, Instant};

pub(super) const BROWSER_STOP_WAIT: Duration = Duration::from_secs(2);

pub(crate) fn terminate_browser(child: &mut Child) -> bool {
    #[cfg(unix)]
    {
        return terminate_unix_browser(child, signal_process_group);
    }

    #[cfg(not(unix))]
    {
        #[cfg(windows)]
        {
            // `child` retains the process handle through both tree-kill attempts,
            // which keeps this PID bound to the launched process object.
            run_windows_taskkill(child.id(), BROWSER_STOP_WAIT);
        }
        #[cfg(not(windows))]
        {
            let _ = child.kill();
        }
        if wait_for_child_exit(child, BROWSER_STOP_WAIT) {
            return true;
        }
        #[cfg(windows)]
        {
            run_windows_taskkill(child.id(), BROWSER_STOP_WAIT);
        }
        #[cfg(not(windows))]
        {
            let _ = child.kill();
        }
        wait_for_child_exit(child, BROWSER_STOP_WAIT)
    }
}

#[cfg(unix)]
fn terminate_unix_browser(
    child: &mut Child,
    mut signal_group: impl FnMut(u32, libc::c_int),
) -> bool {
    // WNOWAIT keeps the leader's PID reserved while numeric PGID signals are possible.
    if child_exited_without_reaping(child).is_err() {
        return false;
    }
    let process_group = child.id();
    // Reap the leader only after every other group member has exited.
    // Reaping it as soon as it exits reports success while a descendant
    // still runs.
    signal_group(process_group, libc::SIGTERM);
    if wait_for_child_exit_without_reaping(child, BROWSER_STOP_WAIT)
        && wait_for_process_group_members_exit(process_group, child.id(), BROWSER_STOP_WAIT)
    {
        return child.wait().is_ok();
    }
    // Do not signal if the child identity was lost while waiting.
    if child_exited_without_reaping(child).is_err() {
        return false;
    }
    signal_group(process_group, libc::SIGKILL);
    if !wait_for_child_exit_without_reaping(child, BROWSER_STOP_WAIT)
        || !wait_for_process_group_members_exit(process_group, child.id(), BROWSER_STOP_WAIT)
    {
        return false;
    }
    child.wait().is_ok()
}

pub(crate) fn browser_command(browser: &Path, profile_dir: &Path, headless: bool) -> Command {
    browser_command_with_args(browser, profile_dir, headless, &[])
}

pub(crate) fn browser_command_with_args(
    browser: &Path,
    profile_dir: &Path,
    headless: bool,
    additional_args: &[&str],
) -> Command {
    let mut command = Command::new(browser);
    command
        .arg(format!("--user-data-dir={}", profile_dir.display()))
        .args([
            "--remote-debugging-address=127.0.0.1",
            "--remote-debugging-port=0",
            "--no-first-run",
            "--no-default-browser-check",
            // The profile belongs to DataConnect, not to the user's everyday
            // browser. Keep its keys out of the OS wallet: on Linux the Secret
            // portal or KWallet can block cookie reads waiting for an unlock
            // prompt, and on macOS the Keychain can prompt. Playwright,
            // Puppeteer and ChromeDriver launch Chrome with the same pair.
            "--password-store=basic",
            "--use-mock-keychain",
        ])
        .args(additional_args);
    if headless {
        command.arg("--headless=new");
    }
    command.arg("about:blank");
    prepare_host_program(&mut command);
    command
}

/// Set up `command` to run a program of the system rather than of the app:
/// without the paths of an AppImage, and as the leader of its own process group.
pub(super) fn prepare_host_program(command: &mut Command) {
    #[cfg(target_os = "linux")]
    if let Some(appdir) = appimage_dir() {
        remove_appimage_paths(command, std::env::vars_os(), &appdir);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(not(unix))]
    let _ = command;
}

/// The mount directory of the running AppImage, if the app runs from one.
#[cfg(target_os = "linux")]
fn appimage_dir() -> Option<PathBuf> {
    std::env::var_os("APPIMAGE")?;
    let appdir = PathBuf::from(std::env::var_os("APPDIR")?);
    appdir.is_absolute().then_some(appdir)
}

/// The AppImage runtime points LD_LIBRARY_PATH, PATH, the GTK module paths and
/// similar lists at its bundled libraries. The browser is a host program: the
/// system Chrome launcher is a shell script, and host coreutils fail to load
/// against the bundled libsystemd. Drop every list entry inside the AppImage,
/// and the variable when no entry is left.
#[cfg(target_os = "linux")]
fn remove_appimage_paths(
    command: &mut Command,
    vars: impl IntoIterator<Item = (std::ffi::OsString, std::ffi::OsString)>,
    appdir: &Path,
) {
    for (key, value) in vars {
        let entries: Vec<PathBuf> = std::env::split_paths(&value).collect();
        let host: Vec<&PathBuf> = entries
            .iter()
            .filter(|entry| !entry.starts_with(appdir))
            .collect();
        if host.len() == entries.len() {
            continue;
        }
        match std::env::join_paths(host) {
            Ok(joined) if !joined.is_empty() => command.env(key, joined),
            _ => command.env_remove(key),
        };
    }
}

#[cfg(unix)]
fn signal_process_group(process_group: u32, signal: libc::c_int) {
    unsafe {
        libc::kill(-(process_group as i32), signal);
    }
}

#[cfg(target_os = "linux")]
fn process_group_has_other_members(process_group: u32, leader_pid: u32) -> io::Result<bool> {
    for entry in fs::read_dir("/proc")? {
        let entry = entry?;
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<u32>().ok())
        else {
            continue;
        };
        if pid == leader_pid {
            continue;
        }
        let stat = match fs::read_to_string(entry.path().join("stat")) {
            Ok(stat) => stat,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        let Some((_, fields)) = stat.rsplit_once(") ") else {
            continue;
        };
        let mut fields = fields.split_whitespace();
        let Some(state) = fields.next() else { continue };
        let Some(_) = fields.next() else { continue };
        let Some(pgrp) = fields.next().and_then(|value| value.parse::<u32>().ok()) else {
            continue;
        };
        if pgrp == process_group && state != "Z" && state != "X" {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(target_os = "macos")]
fn process_group_has_other_members(process_group: u32, leader_pid: u32) -> io::Result<bool> {
    const PROC_PGRP_ONLY: u32 = 2;
    let mut pids = vec![0 as libc::pid_t; 4096];
    loop {
        let size = std::mem::size_of_val(pids.as_slice());
        let bytes = unsafe {
            libc::proc_listpids(
                PROC_PGRP_ONLY,
                process_group,
                pids.as_mut_ptr().cast(),
                size as libc::c_int,
            )
        };
        if bytes < 0 {
            return Err(io::Error::last_os_error());
        }
        if bytes as usize >= size {
            pids.resize(pids.len() * 2, 0);
            continue;
        }
        for pid in pids
            .iter()
            .copied()
            .take(bytes as usize / std::mem::size_of::<libc::pid_t>())
        {
            if pid <= 0 || pid as u32 == leader_pid {
                continue;
            }
            let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
            let read = unsafe {
                libc::proc_pidinfo(
                    pid,
                    libc::PROC_PIDTBSDINFO,
                    0,
                    (&mut info as *mut libc::proc_bsdinfo).cast(),
                    std::mem::size_of_val(&info) as libc::c_int,
                )
            };
            if read == std::mem::size_of_val(&info) as libc::c_int {
                if info.pbi_pgid == process_group && info.pbi_status != libc::SZOMB {
                    return Ok(true);
                }
            } else if read < 0 {
                return Err(io::Error::last_os_error());
            } else if read == 0 {
                let result = unsafe { libc::kill(pid, 0) };
                if result != 0 && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
                    continue;
                }
                return Err(io::Error::new(
                    io::ErrorKind::Other,
                    "could not inspect a process group member",
                ));
            } else {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "short process group member record",
                ));
            }
        }
        return Ok(false);
    }
}

#[cfg(unix)]
pub(super) fn wait_for_process_group_members_exit(
    process_group: u32,
    leader_pid: u32,
    timeout: Duration,
) -> bool {
    let deadline = Instant::now() + timeout;
    let mut saw_empty_group = false;
    loop {
        match process_group_has_other_members(process_group, leader_pid) {
            Ok(false) if saw_empty_group => return true,
            Ok(false) if Instant::now() < deadline => {
                saw_empty_group = true;
                thread::sleep(Duration::from_millis(20));
            }
            Ok(true) if Instant::now() < deadline => {
                saw_empty_group = false;
                thread::sleep(Duration::from_millis(20));
            }
            Ok(false) | Ok(true) | Err(_) => return false,
        }
    }
}

#[cfg(unix)]
fn wait_for_child_exit_without_reaping(child: &Child, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if child_exited_without_reaping(child).unwrap_or(false) {
            return true;
        }
        thread::sleep(Duration::from_millis(20));
    }
    false
}

#[cfg(not(unix))]
fn wait_for_child_exit(child: &mut Child, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if child.try_wait().ok().flatten().is_some() {
            return true;
        }
        thread::sleep(Duration::from_millis(20));
    }
    false
}

#[cfg(unix)]
pub(crate) fn child_exited_without_reaping(child: &Child) -> io::Result<bool> {
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    let result = unsafe {
        libc::waitid(
            libc::P_PID,
            child.id() as libc::id_t,
            &mut info,
            libc::WEXITED | libc::WNOWAIT | libc::WNOHANG,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(info.si_signo == libc::SIGCHLD)
}

pub(crate) fn browser_child_exited(child: &mut Child) -> bool {
    #[cfg(unix)]
    {
        child_exited_without_reaping(child).unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        child.try_wait().ok().flatten().is_some()
    }
}

#[cfg(windows)]
fn run_windows_taskkill(pid: u32, timeout: Duration) {
    let (program, args) = windows_taskkill_command(pid);
    let Ok(mut taskkill) = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return;
    };
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if taskkill.try_wait().ok().flatten().is_some() {
            return;
        }
        thread::sleep(Duration::from_millis(20));
    }
    let _ = taskkill.kill();
    let _ = wait_for_child_exit(&mut taskkill, Duration::from_millis(200));
}

fn windows_taskkill_command(pid: u32) -> (&'static str, Vec<String>) {
    (
        "taskkill",
        vec!["/PID".into(), pid.to_string(), "/T".into(), "/F".into()],
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::process::CommandExt;
    use std::process::Command;

    #[test]
    fn browser_command_keeps_profile_keys_out_of_the_os_wallet() {
        let command = browser_command(Path::new("chrome"), Path::new("profile"), true);
        let args: Vec<_> = command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert!(
            args.iter().any(|arg| arg == "--password-store=basic"),
            "{args:?}"
        );
        assert!(
            args.iter().any(|arg| arg == "--use-mock-keychain"),
            "{args:?}"
        );
        assert_eq!(args.last().map(String::as_str), Some("about:blank"));
    }

    #[test]
    fn windows_tree_cleanup_targets_only_the_browser_process_tree() {
        let (program, args) = windows_taskkill_command(4242);

        assert_eq!(program, "taskkill");
        assert_eq!(args, ["/PID", "4242", "/T", "/F"]);
    }

    #[cfg(unix)]
    #[test]
    fn terminate_does_not_signal_after_the_leader_was_reaped() {
        let mut child = Command::new("true").spawn().expect("spawn test leader");
        child.wait().expect("reap test leader");
        let mut signals = Vec::new();

        assert!(!terminate_unix_browser(&mut child, |group, signal| {
            signals.push((group, signal));
        }));

        assert!(
            signals.is_empty(),
            "a reaped leader no longer identifies its PGID"
        );
    }

    #[cfg(unix)]
    #[test]
    fn terminate_browser_waits_for_descendant_process_group_exit() {
        let mut command = Command::new("sh");
        command.args(["-c", "trap '' TERM; (trap '' TERM; sleep 30) & exit 0"]);
        command.process_group(0);
        let mut child = command.spawn().expect("spawn test browser process tree");
        let process_group = child.id();

        assert!(terminate_browser(&mut child));
        assert!(!process_group_has_other_members(process_group, child.id()).unwrap());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn terminate_does_not_report_success_while_group_member_remains() {
        let temp = tempfile::tempdir().unwrap();
        let pid_file = temp.path().join("descendant-pid");
        let pid_file_arg = pid_file.to_string_lossy().into_owned();
        let mut command = Command::new("sh");
        command.args([
            "-c",
            "trap '' TERM; (trap '' TERM; exec sleep 30) & echo $! > \"$1\"; while ! kill -0 \"$(cat \"$1\")\" 2>/dev/null; do :; done; exit 0",
            "sh",
            &pid_file_arg,
        ]);
        command.process_group(0);
        let mut child = command.spawn().expect("spawn test browser process tree");
        let process_group = child.id();
        let deadline = Instant::now() + Duration::from_secs(2);
        while !pid_file.exists() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        while !child_exited_without_reaping(&child).unwrap() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        assert!(pid_file.exists(), "descendant must start before cleanup");
        assert!(
            child_exited_without_reaping(&child).unwrap(),
            "leader must exit first"
        );

        // A no-op signaller keeps the descendant alive past both signal
        // attempts. Cleanup must refuse success while it remains.
        let terminated = terminate_unix_browser(&mut child, |_, _| {});
        signal_process_group(process_group, libc::SIGKILL);
        let _ = child.wait();
        assert!(
            !terminated,
            "a live descendant must prevent cleanup success"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn browser_command_drops_appimage_library_paths() {
        use std::ffi::{OsStr, OsString};
        let appdir = Path::new("/tmp/.mount_DataCo1");
        let vars = [
            (
                "LD_LIBRARY_PATH",
                "/tmp/.mount_DataCo1/usr/lib/:/tmp/.mount_DataCo1/lib64/",
            ),
            (
                "PATH",
                "/tmp/.mount_DataCo1/usr/bin/:/usr/local/bin:/usr/bin",
            ),
            ("GTK_PATH", "/tmp/.mount_DataCo1//usr/lib/gtk-3.0"),
            ("XDG_DATA_DIRS", "/tmp/.mount_DataCo1/usr/share:/usr/share"),
            ("APPIMAGE", "/home/user/DataConnect.AppImage"),
            ("SIBLING", "/tmp/.mount_DataCo12/usr/lib"),
            ("HOME", "/home/user"),
        ]
        .map(|(key, value)| (OsString::from(key), OsString::from(value)));
        let mut command = Command::new("browser");
        remove_appimage_paths(&mut command, vars, appdir);
        let mut changes: Vec<(&OsStr, Option<&OsStr>)> = command.get_envs().collect();
        changes.sort();
        assert_eq!(
            changes,
            vec![
                (OsStr::new("GTK_PATH"), None),
                (OsStr::new("LD_LIBRARY_PATH"), None),
                (
                    OsStr::new("PATH"),
                    Some(OsStr::new("/usr/local/bin:/usr/bin"))
                ),
                (OsStr::new("XDG_DATA_DIRS"), Some(OsStr::new("/usr/share"))),
            ]
        );
    }
}
