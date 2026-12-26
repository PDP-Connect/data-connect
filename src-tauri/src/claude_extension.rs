// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

//! "Add to Claude" in the desktop window: take the extension file from the
//! console, save it in Downloads and open it, so the Claude desktop app shows
//! its install window. The webview cannot do this: it has no downloads, and it
//! may not open a file.

use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

/// The address the console page asks at. No page is served there.
pub(crate) const REQUEST_PATH: &str = "/__desktop/add-to-claude";
const FILE_PATH: &str = "/claude-extension/DataConnect.mcpb";
const FILE_NAME: &str = "DataConnect.mcpb";
const FETCH_TIMEOUT: Duration = Duration::from_secs(10);

const NOT_SAVED: &str = "DataConnect could not save the file for Claude. Try again.";
const DOWNLOADS_PERMISSION: &str =
    "DataConnect could not save the file for Claude. Check System Settings > Privacy & Security > Files and Folders > DataConnect > Downloads Folder, then press “Add to Claude” again.";
// Darwin EPERM. EACCES (13), a full disk, and download errors have other causes.
const MAC_EPERM: i32 = 1;

#[derive(Debug)]
enum SaveError {
    Other(String),
    Write(io::Error),
}
impl std::fmt::Display for SaveError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Other(error) => f.write_str(error),
            Self::Write(error) => write!(f, "{error}"),
        }
    }
}

fn save_error_message(error: &SaveError, macos: bool) -> &'static str {
    match error {
        SaveError::Write(error) if macos && error.raw_os_error() == Some(MAC_EPERM) => {
            DOWNLOADS_PERMISSION
        }
        _ => NOT_SAVED,
    }
}

/// Shown when no app here opens the file: the Claude app is missing, or too old to know it.
const NOT_OPENED: &str =
    "Claude did not open. Get or update the Claude app, then press “Add to Claude” again.";

/// Runs apart from the navigation handler, which is on the UI thread.
pub(crate) fn save_and_open(app: AppHandle, console_origin: tauri::Url) {
    tauri::async_runtime::spawn(async move {
        let problem = match save(&app, &console_origin).await {
            Err(error) => {
                log::error!("claude extension: not saved: {error}");
                Some(save_error_message(&error, cfg!(target_os = "macos")))
            }
            Ok(file) => {
                // `open::that` waits for the opener, so its refusal ("no app for this file") is known.
                match tauri::async_runtime::spawn_blocking(move || open::that(file)).await {
                    Ok(Ok(())) => None,
                    Ok(Err(error)) => {
                        log::warn!("claude extension: not opened: {error}");
                        Some(NOT_OPENED)
                    }
                    Err(error) => {
                        log::error!("claude extension: opener stopped: {error}");
                        Some(NOT_OPENED)
                    }
                }
            }
        };
        if let Some(message) = problem {
            app.dialog()
                .message(message)
                .title("Add to Claude")
                .kind(MessageDialogKind::Warning)
                .show(|_| {});
        }
    });
}

async fn save(app: &AppHandle, console_origin: &tauri::Url) -> Result<PathBuf, SaveError> {
    let folder = app
        .path()
        .download_dir()
        .map_err(|error| SaveError::Other(error.to_string()))?;
    let content = fetch(console_origin).await.map_err(SaveError::Other)?;
    write(&folder, &content).map_err(SaveError::Write)
}

async fn fetch(console_origin: &tauri::Url) -> Result<Vec<u8>, String> {
    let url = console_origin
        .join(FILE_PATH)
        .map_err(|error| error.to_string())?;
    let response = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(FETCH_TIMEOUT)
        .build()
        .and_then(|client| client.get(url).build().map(|request| (client, request)))
        .map_err(|error| error.to_string())?;
    let (client, request) = response;
    let response = client
        .execute(request)
        .await
        .map_err(|error| error.to_string())?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(format!("the console answered {}", response.status()));
    }
    let content = response.bytes().await.map_err(|error| error.to_string())?;
    Ok(content.to_vec())
}

fn write(folder: &Path, content: &[u8]) -> io::Result<PathBuf> {
    std::fs::create_dir_all(folder)?;
    let file = folder.join(FILE_NAME);
    std::fs::write(&file, content)?;
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    #[test]
    fn only_a_macos_write_eperm_suggests_downloads_permission() {
        let refused = SaveError::Write(io::Error::from_raw_os_error(MAC_EPERM));
        assert_eq!(save_error_message(&refused, true), DOWNLOADS_PERMISSION);
        assert_eq!(save_error_message(&refused, false), NOT_SAVED);
        for errno in [13, 28, 30] {
            let error = SaveError::Write(io::Error::from_raw_os_error(errno));
            assert_eq!(save_error_message(&error, true), NOT_SAVED);
        }
        assert_eq!(
            save_error_message(&SaveError::Other("Operation not permitted".into()), true),
            NOT_SAVED
        );
    }

    /// Answers one request with `status` and `body`, and returns the request's first line.
    fn console(
        status: &'static str,
        body: &'static [u8],
    ) -> (tauri::Url, std::thread::JoinHandle<String>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("listener");
        let origin = format!("http://{}/", listener.local_addr().expect("address"))
            .parse()
            .expect("origin");
        let served = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("request");
            let mut buffer = [0_u8; 4096];
            let read = stream.read(&mut buffer).expect("read");
            write!(
                stream,
                "HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                body.len()
            )
            .expect("head");
            stream.write_all(body).expect("body");
            String::from_utf8_lossy(&buffer[..read])
                .lines()
                .next()
                .unwrap_or_default()
                .to_string()
        });
        (origin, served)
    }

    #[test]
    fn the_file_comes_from_the_console_and_replaces_an_older_one() {
        let folder = tempfile::tempdir().expect("folder");
        std::fs::write(folder.path().join(FILE_NAME), b"an older, longer file")
            .expect("older file");
        let (origin, served) = console("200 OK", b"PK-extension");
        let content = tauri::async_runtime::block_on(fetch(&origin)).expect("content");
        let file = write(folder.path(), &content).expect("file");
        assert_eq!(
            served.join().expect("served"),
            "GET /claude-extension/DataConnect.mcpb HTTP/1.1"
        );
        assert_eq!(std::fs::read(file).expect("saved"), b"PK-extension");
    }

    #[test]
    fn an_error_page_is_never_saved_as_the_file() {
        let (origin, served) = console("404 Not Found", b"no");
        assert!(tauri::async_runtime::block_on(fetch(&origin)).is_err());
        served.join().expect("served");
    }
}
