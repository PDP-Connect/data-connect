// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
use std::path::{Path, PathBuf};

/// Get system browser path (Chrome/Edge)
pub(crate) fn get_system_browser_path() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let paths = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"];
        for p in paths {
            let path = PathBuf::from(p);
            if path.exists() {
                return Some(path);
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        let paths = [
            "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
            "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        ];
        for p in paths {
            let path = PathBuf::from(p);
            if path.exists() {
                return Some(path);
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        let paths = [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
        ];
        for p in paths {
            let path = PathBuf::from(p);
            if path.exists() {
                return Some(path);
            }
        }
    }

    None
}

/// Get downloaded Chromium path from ~/.dataconnect/browsers
pub(crate) fn get_downloaded_chromium_path() -> Option<PathBuf> {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .ok()?;

    get_downloaded_chromium_path_in_home(Path::new(&home), current_browser_platform())
}

fn get_downloaded_chromium_path_in_home(home: &Path, platform: &str) -> Option<PathBuf> {
    let browsers_dir = home.join(".dataconnect").join("browsers");
    find_chromium_executable(&browsers_dir, platform)
}

fn get_bundled_chromium_path(resource_dir: &Path) -> Option<PathBuf> {
    get_bundled_chromium_path_for_platform(resource_dir, current_browser_platform())
}

pub(crate) fn get_bundled_chromium_path_for_platform(
    resource_dir: &Path,
    platform: &str,
) -> Option<PathBuf> {
    let browser_roots = [
        resource_dir
            .join("playwright-runner")
            .join("dist")
            .join("browsers"),
        resource_dir.join("binaries").join("browsers"),
        resource_dir
            .join("_up_")
            .join("playwright-runner")
            .join("dist")
            .join("browsers"),
    ];

    browser_roots
        .iter()
        .find_map(|root| find_chromium_executable(root, platform))
}

fn current_browser_platform() -> &'static str {
    #[cfg(target_os = "macos")]
    return "macos";
    #[cfg(target_os = "windows")]
    return "windows";
    #[cfg(target_os = "linux")]
    return "linux";
    #[allow(unreachable_code)]
    "unsupported"
}

fn find_chromium_executable(browsers_dir: &Path, platform: &str) -> Option<PathBuf> {
    if !browsers_dir.exists() {
        return None;
    }

    let entries = std::fs::read_dir(&browsers_dir).ok()?;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with("chromium-") && !name.contains("headless") {
            let chromium_dir = entry.path();
            let relative_paths: &[&str] = match platform {
                "macos" => &[
                    "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
                    "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
                    "chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
                    "chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium",
                    "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
                ],
                "windows" => &["chrome-win/chrome.exe", "chrome-win64/chrome.exe"],
                "linux" => &["chrome-linux/chrome", "chrome-linux64/chrome"],
                _ => &[],
            };
            for relative_path in relative_paths {
                let executable = chromium_dir.join(relative_path);
                if executable.exists() {
                    return Some(executable);
                }
            }
        }
    }

    None
}

/// Shared executable discovery only. PDPP browser leases intentionally do not
/// reuse the legacy runner's page API or persistent connector profiles.
pub(crate) fn resolve_automation_browser_path(resource_dir: Option<&Path>) -> Option<PathBuf> {
    resolve_automation_browser_path_from(
        get_system_browser_path(),
        get_downloaded_chromium_path(),
        resource_dir.and_then(get_bundled_chromium_path),
    )
}

fn resolve_automation_browser_path_from(
    system: Option<PathBuf>,
    downloaded: Option<PathBuf>,
    bundled: Option<PathBuf>,
) -> Option<PathBuf> {
    // An earlier version may have left a downloaded browser that nothing updates any more.
    system.or(bundled).or(downloaded)
}

#[cfg(test)]
mod tests {
    use super::{
        get_bundled_chromium_path_for_platform, get_downloaded_chromium_path_in_home,
        resolve_automation_browser_path_from,
    };
    use std::path::{Path, PathBuf};
    use tempfile::tempdir;

    fn create_file(root: &Path, relative_path: &str) -> PathBuf {
        let path = root.join(relative_path);
        std::fs::create_dir_all(path.parent().expect("file parent")).expect("create parent");
        std::fs::write(&path, "fixture").expect("write fixture");
        path
    }

    #[test]
    fn browser_discovery_prefers_system_then_bundled_then_an_old_download() {
        let system = PathBuf::from("system-browser");
        let downloaded = PathBuf::from("downloaded-browser");
        let bundled = PathBuf::from("bundled-browser");

        assert_eq!(
            resolve_automation_browser_path_from(
                Some(system.clone()),
                Some(downloaded.clone()),
                Some(bundled.clone()),
            ),
            Some(system)
        );
        assert_eq!(
            resolve_automation_browser_path_from(
                None,
                Some(downloaded.clone()),
                Some(bundled.clone())
            ),
            Some(bundled)
        );
        assert_eq!(
            resolve_automation_browser_path_from(None, Some(downloaded.clone()), None),
            Some(downloaded)
        );
    }

    #[test]
    fn downloaded_browser_lookup_supports_intel_mac_layout() {
        let temp = tempdir().expect("tempdir");
        let executable = create_file(
            temp.path(),
            ".dataconnect/browsers/chromium-1200/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        );

        assert_eq!(
            get_downloaded_chromium_path_in_home(temp.path(), "macos"),
            Some(executable)
        );
    }

    #[test]
    fn bundled_browser_lookup_supports_intel_mac_layout() {
        let temp = tempdir().expect("tempdir");
        let executable = create_file(
            temp.path(),
            "playwright-runner/dist/browsers/chromium-1200/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        );

        assert_eq!(
            get_bundled_chromium_path_for_platform(temp.path(), "macos"),
            Some(executable)
        );
    }

    #[test]
    fn bundled_browser_lookup_supports_release_platform_layouts() {
        for (platform, relative_path) in [
            ("linux", "playwright-runner/dist/browsers/chromium-1200/chrome-linux64/chrome"),
            ("windows", "playwright-runner/dist/browsers/chromium-1200/chrome-win64/chrome.exe"),
            ("macos", "playwright-runner/dist/browsers/chromium-1200/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
            ("macos", "playwright-runner/dist/browsers/chromium-1200/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
        ] {
            let temp = tempdir().expect("tempdir");
            let executable = create_file(temp.path(), relative_path);

            assert_eq!(
                get_bundled_chromium_path_for_platform(temp.path(), platform),
                Some(executable)
            );
        }
    }

    #[test]
    fn pdpp_browser_discovery_uses_bundled_chromium_on_fresh_install() {
        let bundled = PathBuf::from("bundled-browser");

        assert_eq!(
            resolve_automation_browser_path_from(None, None, Some(bundled.clone())),
            Some(bundled)
        );
    }
}
