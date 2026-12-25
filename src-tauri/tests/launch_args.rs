// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//! Runs the real app binary: a question asked in a terminal is answered there, and the app does not start.
#![cfg(unix)]

use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// Runs the app with no display, no session bus and an empty home, so a build that ignores `flag` cannot open
/// a window or reach an installed DataConnect. Returns what it printed.
fn ask(flag: &str) -> String {
    let home = tempfile::tempdir().expect("home");
    let mut child = Command::new(env!("CARGO_BIN_EXE_dataconnect"))
        .arg(flag)
        .env_clear()
        .env("HOME", home.path())
        .env("XDG_RUNTIME_DIR", home.path())
        .env("DBUS_SESSION_BUS_ADDRESS", "unix:path=/nonexistent")
        .current_dir(home.path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("start the app binary");
    let deadline = Instant::now() + Duration::from_secs(20);
    while child.try_wait().expect("wait").is_none() {
        if Instant::now() > deadline {
            let _ = child.kill();
            panic!("{flag} did not exit: the app started instead");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let output = child.wait_with_output().expect("output");
    let errors = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{flag} failed: {errors}");
    assert_eq!(errors, "", "{flag} wrote errors");
    let left: Vec<_> = std::fs::read_dir(home.path()).expect("home").collect();
    assert!(left.is_empty(), "{flag} wrote files: {left:?}");
    String::from_utf8(output.stdout).expect("text")
}

#[test]
fn version_prints_the_released_version_and_exits() {
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json");
    let expected = format!(
        "DataConnect {}\n",
        config["version"].as_str().expect("version")
    );
    assert_eq!(ask("--version"), expected);
    assert_eq!(ask("-V"), expected);
}

#[test]
fn help_prints_the_usage_and_exits() {
    let help = ask("--help");
    assert!(help.contains("Usage: dataconnect"), "{help}");
    assert!(help.contains("--version"), "{help}");
    assert_eq!(ask("-h"), help);
}
