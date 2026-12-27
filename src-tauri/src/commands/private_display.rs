// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
//! A display of its own (Xvfb) for the browser of a background sync on Linux,
//! so that its window never shows on the person's screen.
//!
//! Each display has one cookie file, named after the browser profile it serves.
//! Only a program that holds the cookie can open the display. The path of the
//! file on the command line is also the proof, together with the process id and
//! the start time, that a display left over by a crash is ours to end.

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

const PROGRAM: &str = "Xvfb";
/// Where distributions install Xvfb. A desktop session can have a short PATH.
const STANDARD_DIRECTORIES: [&str; 2] = ["/usr/bin", "/usr/local/bin"];
/// Xvfb is ready in well under a second, also on a slow computer.
const READY_TIMEOUT: Duration = Duration::from_secs(5);
/// An ordinary screen, the same for every background sync.
const SCREEN: &str = "1920x1080x24";
const COOKIE_NAME: &[u8] = b"MIT-MAGIC-COOKIE-1";

/// A running display. The host owns its process like that of a browser.
pub(super) struct PrivateDisplay {
    pub child: Child,
    number: u32,
    cookie_file: PathBuf,
}

/// Why there is no display. A process that was started comes along: the host
/// ends it, and keeps it for a retry when it cannot be ended.
pub(super) struct StartFailure {
    pub message: String,
    pub child: Option<Child>,
}

impl From<String> for StartFailure {
    fn from(message: String) -> Self {
        Self { message, child: None }
    }
}

impl PrivateDisplay {
    /// Chromium must be told to use X11: without WAYLAND_DISPLAY it still finds
    /// the person's screen by the default socket name.
    pub(super) const BROWSER_ARGUMENT: &'static str = "--ozone-platform=x11";

    /// Send the windows of `command` to this display, and nowhere else.
    pub(super) fn show_windows_of(&self, command: &mut Command) {
        command
            .env("DISPLAY", format!(":{}", self.number))
            .env("XAUTHORITY", &self.cookie_file)
            .env("XDG_SESSION_TYPE", "x11")
            .env("GDK_BACKEND", "x11")
            .env_remove("WAYLAND_DISPLAY")
            .env_remove("WAYLAND_SOCKET");
    }
}

/// The installed Xvfb. It is looked up for each request, so that installing it
/// helps without a restart of the app.
pub(super) fn find_program() -> Option<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    // An AppImage puts its own folders first. Xvfb is a program of the system.
    let bundled = std::env::var_os("APPDIR").map(PathBuf::from).filter(|dir| dir.is_absolute());
    let directories = std::env::split_paths(&path)
        .filter(|dir| dir.is_absolute() && bundled.as_ref().is_none_or(|own| !dir.starts_with(own)))
        .chain(STANDARD_DIRECTORIES.iter().map(PathBuf::from));
    find_program_in(directories)
}

pub(super) fn find_program_in(directories: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    directories
        .into_iter()
        .map(|directory| directory.join(PROGRAM))
        .find(|program| is_executable(program))
}

#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    fs::metadata(path).is_ok_and(|file| file.is_file() && file.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn is_executable(path: &Path) -> bool {
    path.is_file()
}

/// Start a display and wait until it takes connections. `segment` names the
/// browser profile it serves; `on_spawn` records the process. A display without
/// a record would stay for good after a crash of the app, so it does not start.
pub(super) fn start(
    program: &Path,
    displays_root: &Path,
    segment: &str,
    on_spawn: impl FnOnce(&Child) -> Result<(), String>,
) -> Result<PrivateDisplay, StartFailure> {
    let cookie_file = write_cookie(displays_root, segment)
        .map_err(|error| format!("Could not write the cookie of the private display: {error}"))?;
    let mut command = Command::new(program);
    command
        // Xvfb picks a free number itself, and writes it once it is ready.
        .args(["-displayfd", "1", "-screen", "0", SCREEN, "-nolisten", "tcp", "-noreset", "-auth"])
        .arg(&cookie_file);
    super::pdpp_browser::prepare_host_program(&mut command);
    command
        .env_remove("DISPLAY")
        .env_remove("WAYLAND_DISPLAY")
        .env_remove("WAYLAND_SOCKET")
        .env_remove("XAUTHORITY")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match crate::spawn_retry::spawn_retrying_while_busy(&mut command) {
        Ok(child) => child,
        Err(error) => {
            let _ = fs::remove_file(&cookie_file);
            return Err(format!("Could not start Xvfb: {error}").into());
        }
    };
    if let Err(message) = on_spawn(&child) {
        // The host removes the cookie of a recorded display only.
        let _ = fs::remove_file(&cookie_file);
        return Err(StartFailure { message, child: Some(child) });
    }
    if let Some(stderr) = child.stderr.take() {
        thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                log::debug!("Xvfb: {line}");
            }
        });
    }
    match wait_for_number(&mut child) {
        Ok(number) => Ok(PrivateDisplay { child, number, cookie_file }),
        Err(message) => Err(StartFailure { message, child: Some(child) }),
    }
}

fn wait_for_number(child: &mut Child) -> Result<u32, String> {
    let stdout = child.stdout.take().ok_or("The output of Xvfb was not piped")?;
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let mut line = String::new();
        // A display number is short. More is not an answer.
        let _ = BufReader::new(stdout.take(32)).read_line(&mut line);
        let _ = sender.send(line);
    });
    let deadline = Instant::now() + READY_TIMEOUT;
    let line = receiver
        .recv_timeout(READY_TIMEOUT)
        .map_err(|_| "Xvfb was not ready in time".to_string())?;
    let number = line.strip_suffix('\n').and_then(|number| number.parse::<u32>().ok());
    // An empty answer is the end of its output: it is ending, or has ended.
    while line.is_empty() && Instant::now() < deadline {
        if super::pdpp_browser::browser_child_exited(child) {
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
    if super::pdpp_browser::browser_child_exited(child) {
        return Err("Xvfb ended while it started".into());
    }
    number.ok_or_else(|| "Xvfb did not name its display".into())
}

fn cookie_path(displays_root: &Path, segment: &str) -> PathBuf {
    displays_root.join(format!("{segment}.xauth"))
}

/// Write the file that both Xvfb (`-auth`) and the browser (XAUTHORITY) read.
fn write_cookie(displays_root: &Path, segment: &str) -> std::io::Result<PathBuf> {
    fs::create_dir_all(displays_root)?;
    let path = cookie_path(&fs::canonicalize(displays_root)?, segment);
    if let Err(error) = fs::remove_file(&path) {
        if error.kind() != std::io::ErrorKind::NotFound {
            return Err(error);
        }
    }
    let mut cookie = [0u8; 16];
    getrandom::fill(&mut cookie).map_err(std::io::Error::other)?;
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(&path)?.write_all(&cookie_entry(&cookie))?;
    Ok(path)
}

/// One Xauthority entry: the family, then address, display number, name and
/// data, each with its length. The family "wild" with an empty address and
/// number fits every display, because Xvfb chooses its number only later.
fn cookie_entry(cookie: &[u8; 16]) -> Vec<u8> {
    const FAMILY_WILD: [u8; 2] = [0xff, 0xff];
    let mut entry = FAMILY_WILD.to_vec();
    for field in [&b""[..], &b""[..], COOKIE_NAME, &cookie[..]] {
        entry.extend((field.len() as u16).to_be_bytes());
        entry.extend(field);
    }
    entry
}

/// Remove the cookie of a display that has ended.
pub(super) fn remove_cookie(displays_root: &Path, segment: &str) {
    let _ = fs::remove_file(cookie_path(displays_root, segment));
}

/// Whether the live process is the display of this profile. `None` when its
/// command line cannot be read, or does not tell.
pub(super) fn process_is_display_of(pid: i32, displays_root: &Path, segment: &str) -> Option<bool> {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::ffi::OsStrExt;
        let command_line = fs::read(format!("/proc/{pid}/cmdline")).ok()?;
        if command_line.iter().all(|byte| *byte == 0) {
            return super::browser_lease::empty_command_line_answer(pid);
        }
        let cookie_file = cookie_path(displays_root, segment);
        let arguments: Vec<&[u8]> = command_line.split(|byte| *byte == 0).collect();
        Some(
            arguments
                .windows(2)
                .any(|pair| pair[0] == b"-auth" && pair[1] == cookie_file.as_os_str().as_bytes()),
        )
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (pid, displays_root, segment);
        None
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn the_cookie_entry_fits_every_display_and_only_the_owner_reads_it() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().expect("tempdir");
        let first = write_cookie(temp.path(), "segment").expect("write a cookie");
        let entry = fs::read(&first).expect("read the cookie");

        assert_eq!(entry[..8], [0xff, 0xff, 0, 0, 0, 0, 0, 18]);
        assert_eq!(&entry[8..26], COOKIE_NAME);
        assert_eq!(entry[26..28], [0, 16]);
        assert_eq!(entry.len(), 28 + 16);
        assert_eq!(fs::metadata(&first).expect("cookie file").permissions().mode() & 0o777, 0o600);

        let second = write_cookie(temp.path(), "segment").expect("write the next cookie");
        assert_eq!(first, second);
        assert_ne!(fs::read(second).expect("read the next cookie"), entry, "a new secret each time");
    }

    #[test]
    fn only_an_executable_file_counts_as_xvfb() {
        let temp = tempfile::tempdir().expect("tempdir");
        let directories = || vec![temp.path().join("missing"), temp.path().to_path_buf()];
        assert_eq!(find_program_in(directories()), None);
        fs::write(temp.path().join(PROGRAM), "text").expect("write a file");
        assert_eq!(find_program_in(directories()), None);
        fs::remove_file(temp.path().join(PROGRAM)).expect("remove the file");
        crate::test_executable::write(&temp.path().join(PROGRAM), "#!/bin/sh\n");
        assert_eq!(find_program_in(directories()), Some(temp.path().join(PROGRAM)));
    }
}
