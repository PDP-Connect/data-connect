// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//! The two questions a terminal can ask the app: `--help` and `--version`.
//! `main` answers them before it calls `run`, so no window, file or server is touched.

use std::ffi::OsString;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Question {
    Help,
    Version,
}

/// The first question among the launch arguments. Everything else (a
/// `dataconnect://` link, an argument the desktop environment adds) opens the
/// app as before.
pub(crate) fn question(args: impl IntoIterator<Item = OsString>) -> Option<Question> {
    args.into_iter().find_map(|arg| match arg.to_str() {
        Some("--help" | "-h") => Some(Question::Help),
        Some("--version" | "-V") => Some(Question::Version),
        _ => None,
    })
}

impl Question {
    pub(crate) fn answer(&self, app: &tauri::PackageInfo) -> String {
        let version = format!("{} {}\n", app.name, app.version);
        match self {
            Self::Version => version,
            Self::Help => format!(
                "{version}\n\
                 Usage: dataconnect [option]\n\n\
                 Without an option, this opens the DataConnect app.\n\n  \
                 -h, --help     Show this help\n  \
                 -V, --version  Show the version\n"
            ),
        }
    }
}

pub(crate) fn print(text: &str) {
    use std::io::Write;
    // A Windows release build has no console of its own (main.rs), so its
    // output goes nowhere unless it borrows the terminal that started it.
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::Console::{AttachConsole, ATTACH_PARENT_PROCESS};
        AttachConsole(ATTACH_PARENT_PROCESS);
    }
    // Not `println!`: that panics when the reader has already closed the pipe.
    let _ = std::io::stdout().write_all(text.as_bytes());
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(args: &[&str]) -> Option<Question> {
        question(args.iter().map(OsString::from))
    }

    #[test]
    fn only_help_and_version_are_answered_in_the_terminal() {
        assert_eq!(asked(&["--help"]), Some(Question::Help));
        assert_eq!(asked(&["-h"]), Some(Question::Help));
        assert_eq!(asked(&["--version"]), Some(Question::Version));
        assert_eq!(asked(&["-V"]), Some(Question::Version));
    }

    #[test]
    fn a_plain_start_a_link_and_an_unknown_argument_open_the_app() {
        assert_eq!(asked(&[]), None);
        assert_eq!(asked(&["dataconnect://connect?next=--help"]), None);
        assert_eq!(asked(&["-psn_0_12345"]), None);
    }
}
