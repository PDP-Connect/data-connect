// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

//! The desktop tray agent, staged reference stack, and authenticated console.
//!
//! Explicit RI/console URLs are supported for attach-only development.

use crate::commands::process_supervisor::{
    allocate_loopback_port, loopback_port_range_is_free, pick_loopback_port, EnvironmentSpec, EventSink,
    LifecycleState, ProcessLifecycleEvent, ProcessSpec, Readiness, RestartPolicy, StopPolicy,
    Supervisor, SupervisorError, SupervisorHandle, DESKTOP_PROCESS_GROUP_GRACE,
};
use crate::commands::{
    attach_reference_server, login_reference_server_with_password,
    login_reference_server_with_password_and_host, DESKTOP_OWNER_SESSION_LABEL,
};
use crate::owner_credential::{
    configured_owner_password, credential_encryption_key_path,
    load_or_create_credential_encryption_key, load_or_create_owner_credential,
    load_startup_secrets, owner_credential_path, DatabaseKeyError,
};
use crate::remote_access::{
    load_remote_access_config, off_remote_access_config, save_remote_access_config,
    CredentialReference, RemoteAccessConfig,
};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::{OsStr, OsString};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::webview::Cookie;
use tauri::{AppHandle, Emitter, Manager, Runtime, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_notification::NotificationExt;

pub(crate) const CONSOLE_WINDOW_LABEL: &str = "console";
const STARTUP_WINDOW_LABEL: &str = "startup";
pub(crate) const RECOVERY_WINDOW_LABEL: &str = "recovery";
const TRAY_ICON_ID: &str = "dataconnect-tray";

/// The tray id names the icon file the desktop environment reads
/// (`$XDG_RUNTIME_DIR/tray-icon/tray-icon-<id>-0.png`), and that directory is
/// shared by every app of the user. A profile build gets its own id so it never
/// rewrites or deletes the installed app's icon file.
fn tray_icon_id() -> String {
    crate::profile::scoped_id(TRAY_ICON_ID)
}
const DEFAULT_CONSOLE_URL: &str = "http://localhost:3001";
/// How long one readiness ROUND waits before reporting the console as not
/// yet answering. Reaching it is not a verdict that the console is broken
/// -- see `wait_for_console_with_retry`.
const CONSOLE_WAIT_TIMEOUT: Duration = Duration::from_secs(45);
const CONSOLE_POLL_INTERVAL: Duration = Duration::from_millis(250);
/// Total time a console is given to answer across all rounds before
/// bootstrap gives up.
///
/// A fixed 45s budget whose failure mode is a destructive teardown is the
/// shape that cost real debugging time: a console that is merely SLOW gets
/// killed, and killing it does not make the next attempt faster. Ten
/// minutes is chosen to sit well above a cold first boot (a from-scratch
/// console build is tens of seconds on a warm machine and minutes on a
/// cold one), so the timeout stops being a race against machine speed.
const CONSOLE_TOTAL_WAIT_BUDGET: Duration = Duration::from_secs(600);
/// Pause between readiness rounds, doubling up to `CONSOLE_RETRY_MAX_BACKOFF`.
const CONSOLE_RETRY_INITIAL_BACKOFF: Duration = Duration::from_secs(2);
const CONSOLE_RETRY_MAX_BACKOFF: Duration = Duration::from_secs(30);

const UNIFIED_PROFILE_ENV: &str = "TAURI_PROFILE";
const DEFAULT_PROFILE: &str = "release";
const RI_LABEL: &str = "reference-implementation";
const CONSOLE_LABEL: &str = "console";
const RI_HEALTH_PATH: &str = "/.well-known/oauth-protected-resource";
// pub(crate): src-tauri/src/remote_access.rs's `remote_access_config_path`
// also joins this directory, so the desktop supervisor and the reference
// server (which is given this same path as PDPP_DATA_DIR -- see
// `ri_environment` below) read and write the exact same remote-access.json.
pub(crate) const UNIFIED_DB_DIRECTORY: &str = "unified";
const UNIFIED_DB_FILE: &str = "pdpp.sqlite";
const CREDENTIAL_ENCRYPTION_KEY_ENV: &str = "PDPP_CREDENTIAL_ENCRYPTION_KEY";
const DATABASE_ENCRYPTION_KEY_ENV: &str = "PDPP_DATABASE_ENCRYPTION_KEY";
// Read by `applyRecoveryOwnerSessionReset` in
// `reference-implementation/server/index.ts`: with the env var set to "1" and
// the reset file present, the RI revokes every owner session and owner bearer
// after DB initialization and before its listeners and scheduler start.
const RECOVERY_REVOKE_OWNER_SESSIONS_ENV: &str = "PDPP_RECOVERY_REVOKE_OWNER_SESSIONS";
const RECOVERY_OWNER_SESSION_RESET_FILE: &str = "owner-session-recovery-reset.json";
// Read by `readCredentialRecoveryStateMarker` in
// `reference-implementation/server/index.ts`, which accepts only
// `{ "version": 1, "cause": "legacy_v1_kit_missing_credential_key" }` and
// renames the file to `.applied` once the credential rows are rejected.
const CREDENTIAL_RECOVERY_STATE_FILE: &str = "credential-recovery-state.json";
const CREDENTIAL_KEY_LOST_CAUSE: &str = "legacy_v1_kit_missing_credential_key";
// Read by `inspectNgrok` in `reference-implementation/server/remote-access-config.ts`
// to tell a browser-reached self-hoster honestly that ngrok cannot activate
// without this supervisor's config watcher and native tunnel supervision. Set
// only when `remote_access_configuration_supported()` (see `ri_process_spec`)
// -- an attach-mode RI has no watcher and no supervisor-owned config file
// either, so it is exactly as unable to activate ngrok as a plain self-hosted
// deployment, and must report the same honest "unavailable" answer.
const MANAGED_DESKTOP_HOST_ENV: &str = "PDPP_MANAGED_DESKTOP_HOST";
const DESKTOP_LAUNCH_ID_ENV: &str = "PDPP_DESKTOP_LAUNCH_ID";
// Stable for this DataConnect process so the console can distinguish a new app
// launch from a page reload.
static DESKTOP_LAUNCH_ID: LazyLock<String> =
    LazyLock::new(|| uuid::Uuid::new_v4().as_simple().to_string());
// With `MANAGED_DESKTOP_HOST_ENV`, tells the RI and the console that the
// desktop keychain supplies `PDPP_OWNER_PASSWORD`. The value stays
// `desktop_generated` after the owner sets their own password in the
// password window: read it as "the desktop manages this password", not
// "the desktop generated the current value".
const OWNER_PASSWORD_SOURCE_ENV: &str = "PDPP_OWNER_PASSWORD_SOURCE";
const OWNER_PASSWORD_SOURCE_DESKTOP_GENERATED: &str = "desktop_generated";
const OWNER_CREDENTIAL_REVEAL_PROOF_ENV: &str = "PDPP_OWNER_CREDENTIAL_REVEAL_PROOF";
const OWNER_CREDENTIAL_REVEAL_COOKIE: &str = "pdpp_owner_credential_reveal";
const OWNER_SESSION_COOKIE: &str = "pdpp_owner_session";
/// A server that ran this long before it stopped has all its restarts again.
const RESTART_COUNT_RESET: Duration = Duration::from_secs(600);
const UNIFIED_SHUTDOWN_BUDGET: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum StartupFailureKind {
    Unknown,
    Server,
    DiskFull,
    SignIn,
    Console,
    Window,
    Recovery(RecoveryPage),
}

#[derive(Clone, Debug, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StartupWindowCopy {
    pub(crate) message: &'static str,
    pub(crate) failed: bool,
    /// Why this start takes longer than usual, shown under the message while the server prepares a large store.
    pub(crate) detail: Option<String>,
}

/// `copy` with the server's "preparing your records" note, only while the app is starting or restarting.
fn with_preparing_note(
    mut copy: StartupWindowCopy,
    status: UnifiedStatus,
    database_path: Option<&Path>,
) -> StartupWindowCopy {
    if matches!(status, UnifiedStatus::Starting | UnifiedStatus::Restarting) {
        copy.detail = database_path.and_then(crate::startup_wait::preparing_records_note);
    }
    copy
}

fn startup_window_copy_with_note(app: &AppHandle, status: UnifiedStatus) -> StartupWindowCopy {
    let database_path = unified_database_path(app).ok();
    with_preparing_note(
        startup_window_copy(status, startup_failure(app)),
        status,
        database_path.as_deref(),
    )
}

fn startup_window_copy(
    status: UnifiedStatus,
    failure: Option<StartupFailureKind>,
) -> StartupWindowCopy {
    let (message, failed) = match status {
        UnifiedStatus::Starting => ("Starting DataConnect on this computer", false),
        UnifiedStatus::Restarting => ("DataConnect is restarting on this computer.", false),
        UnifiedStatus::Ready => ("DataConnect is ready", false),
        UnifiedStatus::Error => (
            match failure {
                Some(StartupFailureKind::DiskFull) => {
                    "This computer has no free disk space. Free some space, then try again."
                }
                Some(StartupFailureKind::Server) => {
                    "DataConnect couldn't start its server. Try again or show the log."
                }
                Some(StartupFailureKind::SignIn) => {
                    "DataConnect couldn't sign in to its server. Try again or show the log."
                }
                Some(StartupFailureKind::Console) | Some(StartupFailureKind::Window) => {
                    "DataConnect couldn't open its window. Try again or show the log."
                }
                Some(StartupFailureKind::Unknown | StartupFailureKind::Recovery(_)) | None => {
                    "DataConnect couldn't start. Try again or show the log."
                }
            },
            true,
        ),
        UnifiedStatus::NeedsRecovery => (
            "DataConnect needs your recovery code to open this computer's vault",
            false,
        ),
        UnifiedStatus::NeedsPairing => ("Connect DataConnect to your server", false),
        UnifiedStatus::Quitting => ("Closing DataConnect", false),
        UnifiedStatus::Stopped => ("DataConnect has stopped", false),
    };
    StartupWindowCopy {
        message,
        failed,
        detail: None,
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
enum UnifiedStatus {
    #[default]
    Starting,
    Ready,
    Restarting,
    // Quitting is distinct from Stopped: Stopped is the terminal state after
    // shutdown finishes, Quitting covers the up-to-UNIFIED_SHUTDOWN_BUDGET
    // window while sidecars are still winding down. Without this the tray
    // silently freezes on whatever status it last had (usually "Ready")
    // for up to 10s after the window vanishes, which reads as a hang -- see
    // ai/research/desktop-app-packaging/quit-window-hide-vs-progress-indicator-2026.md
    // (NN/G: waits should show a progress indicator, not silence).
    Quitting,
    Stopped,
    Error,
    // Distinct from Error: this is the one startup failure with a real
    // owner-actionable next step (a dedicated recovery window is already
    // open waiting for a recovery code), so the tray should say so rather
    // than reuse the generic "something went wrong, nothing to do" label.
    NeedsRecovery,
    // Attached, and the server ended this computer's session: the attach
    // window is open with "Connect again". Never retried on its own.
    NeedsPairing,
}

impl UnifiedStatus {
    fn label(self) -> &'static str {
        match self {
            Self::Starting => "Status: Starting",
            Self::Ready => "Status: Ready",
            Self::Restarting => "Status: Restarting",
            Self::Quitting => "Status: Quitting…",
            Self::Stopped => "Status: Stopped",
            Self::Error => "Status: Error",
            Self::NeedsRecovery => "Status: Needs recovery code",
            Self::NeedsPairing => "Status: Connect again",
        }
    }
}

#[derive(Default)]
struct UnifiedRuntimeState {
    status: Mutex<UnifiedStatus>,
    startup_failure: Mutex<Option<StartupFailureKind>>,
    console_origin: Mutex<Option<String>>,
    console_initialized: Mutex<bool>,
    /// The RI's own loopback origin from the last successful bootstrap --
    /// mirrors `console_origin`'s role, but for the RI's port. Needed
    /// because `HeldNgrok.forward_port` now tracks the CONSOLE's port (the
    /// tunnel's actual forward target -- see `start_ngrok_provider`'s doc
    /// comment), not the RI's, so the RI's own port-stability preference can
    /// no longer piggyback on the held tunnel's state the way it used to.
    ri_origin: Mutex<Option<String>>,
    session_cookie: Mutex<Option<String>>,
    sidecars_ready: Mutex<BTreeSet<String>>,
    stack: Mutex<Option<UnifiedStack>>,
    /// Serializes every operation that can start the managed stack. The
    /// config watcher can observe tunnel fields before bootstrap has stored
    /// its handles, so teardown and restart must wait for that bootstrap.
    stack_start_gate: std::sync::Arc<tokio::sync::Mutex<()>>,
    shutdown: Mutex<ShutdownState>,
    /// The live ngrok session, held OUTSIDE `stack` so a config-change
    /// restart (`restart_after_remote_access_config`, which tears down and
    /// rebuilds `stack` via `stop_stack`/`start_managed_stack`) does not drop
    /// it. On a FREE ngrok plan a new tunnel gets a new random hostname, so
    /// tearing this down on every restart the reference server needs (to
    /// pick up the previous restart's discovered origin) made the origin the
    /// owner just adopted stale before the console ever loaded it. See
    /// `reuse_or_start_ngrok_provider`.
    ngrok: Mutex<Option<HeldNgrok>>,
}

fn set_console_initialized(app: &AppHandle, initialized: bool) -> Result<(), String> {
    *app.state::<UnifiedRuntimeState>()
        .console_initialized
        .lock()
        .map_err(|_| "Unified runtime state is poisoned".to_string())? = initialized;
    Ok(())
}

/// Run a stack lifecycle operation while holding the shared gate.
/// The operation future provides a controllable seam for lifecycle tests.
async fn with_stack_start_gate<T, Fut>(
    gate: std::sync::Arc<tokio::sync::Mutex<()>>,
    operation: impl FnOnce() -> Fut,
) -> T
where
    Fut: std::future::Future<Output = T>,
{
    let _guard = gate.lock_owned().await;
    operation().await
}

async fn try_with_stack_start_gate<T, Fut>(
    gate: std::sync::Arc<tokio::sync::Mutex<()>>,
    operation: impl FnOnce() -> Fut,
) -> Result<T, ()>
where
    Fut: std::future::Future<Output = T>,
{
    let Ok(_guard) = gate.try_lock_owned() else {
        return Err(());
    };
    Ok(operation().await)
}

async fn try_recovery_start<T, Fut>(
    gate: std::sync::Arc<tokio::sync::Mutex<()>>,
    operation: impl FnOnce() -> Fut,
) -> Result<T, String>
where
    Fut: std::future::Future<Output = T>,
{
    try_with_stack_start_gate(gate, operation)
        .await
        .map_err(|()| "A DataConnect stack start or restart is already in progress".to_string())
}

/// A live ngrok tunnel plus enough of its own configuration to tell whether
/// the NEXT `start_managed_stack` call can keep using it unchanged, or must
/// tear it down and start a new one.
struct HeldNgrok {
    provider:
        crate::remote_access_ngrok::NgrokProvider<crate::remote_access::KeychainCredentialResolver>,
    /// The loopback CONSOLE port this tunnel currently forwards to (not the
    /// RI's -- see `start_ngrok_provider`'s doc comment for why the console
    /// is the correct forward target). The console's port is re-allocated on
    /// every `Supervisor::start`, so reuse is only valid when the next
    /// console instance can be brought up on this SAME port (see
    /// `Supervisor::start_on_port`) -- otherwise the tunnel would keep
    /// forwarding to a port nothing is listening on anymore.
    forward_port: u16,
    /// Identifies the provider settings (endpoint mode, reserved domain) this
    /// tunnel was started with. A config change that alters either requires
    /// a fresh tunnel -- reuse is only correct when the owner's request is
    /// "restart the stack" (posture/provider/fields unrelated to the tunnel
    /// itself), not "change how the tunnel behaves".
    fingerprint: NgrokFingerprint,
    fields: crate::remote_access::ReachabilityFields,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct NgrokFingerprint {
    endpoint_mode: crate::remote_access_providers::NgrokEndpointModeConfig,
    reserved_domain: Option<String>,
}

impl NgrokFingerprint {
    fn from_options(options: &crate::remote_access_providers::NgrokOptions) -> Self {
        Self {
            endpoint_mode: options.endpoint_mode,
            reserved_domain: options.reserved_domain.clone(),
        }
    }
}

#[derive(Default)]
struct ShutdownState {
    requested: bool,
    complete: bool,
}

struct UnifiedStack {
    ri: SupervisorHandle,
    console: SupervisorHandle,
    // A supervised RI restart uses the same process spec and output directory.
    _startup_identity_dir: tempfile::TempDir,
    /// Unlike ngrok's `HeldNgrok` (held OUTSIDE `stack` in
    /// `UnifiedRuntimeState.ngrok` so a config-change restart can reuse it
    /// and avoid ngrok's free-tier random-hostname churn), a named
    /// Cloudflare tunnel has a STABLE, owner-configured hostname -- there is
    /// no churn to avoid by reusing the process across a restart, so it
    /// lives here instead and is torn down and restarted with the RI/console
    /// on every `start_managed_stack` call. Simpler, and equally correct:
    /// the origin never changes across that restart either way.
    cloudflare_tunnel: Option<
        crate::remote_access_cloudflare::CloudflareTunnelProvider<
            crate::remote_access::KeychainCredentialResolver,
        >,
    >,
}

impl UnifiedStack {
    /// Which failure to show when one of the servers has ended for good.
    fn ended(&self) -> Option<StartupFailureKind> {
        if self.ri.has_ended() {
            Some(StartupFailureKind::Server)
        } else if self.console.has_ended() {
            Some(StartupFailureKind::Console)
        } else {
            None
        }
    }

    fn stop(&mut self) -> Result<(), String> {
        self.stop_until(std::time::Instant::now() + UNIFIED_SHUTDOWN_BUDGET)
    }

    fn stop_until(&mut self, deadline: std::time::Instant) -> Result<(), String> {
        log::info!(
            "Unified sidecar shutdown started with a {:?} budget",
            UNIFIED_SHUTDOWN_BUDGET
        );
        let (console_error, ri_error) = std::thread::scope(|scope| {
            let console = scope.spawn(|| self.console.stop_until(deadline));
            let ri = scope.spawn(|| self.ri.stop_until(deadline));
            (
                console.join().unwrap_or_else(|_| {
                    Err(SupervisorError::Message(
                        "console stop thread panicked".to_string(),
                    ))
                }),
                ri.join().unwrap_or_else(|_| {
                    Err(SupervisorError::Message(
                        "RI stop thread panicked".to_string(),
                    ))
                }),
            )
        });
        if let Some(mut provider) = self.cloudflare_tunnel.take() {
            if let Err(error) =
                crate::remote_access::RemoteAccessProvider::stop(&mut provider)
            {
                log::error!("Failed to stop the Cloudflare tunnel: {error}");
            }
        }
        let console_error = console_error.err().map(|error| error.to_string());
        let ri_error = ri_error.err().map(|error| error.to_string());
        match (console_error, ri_error) {
            (None, None) => {
                log::info!("Unified sidecar shutdown completed");
                Ok(())
            }
            (Some(error), None) | (None, Some(error)) => Err(error),
            (Some(console), Some(ri)) => Err(format!(
                "console stop failed: {console}; RI stop failed: {ri}"
            )),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum TrayAction {
    OpenConsole,
    OpenBrowser,
    ShowLogs,
    AttachServer,
    DetachServer,
    Quit,
    Unknown,
}

fn tray_action_for_menu_id(id: &str) -> TrayAction {
    match id {
        "open-console" => TrayAction::OpenConsole,
        "open-browser" => TrayAction::OpenBrowser,
        "show-logs" => TrayAction::ShowLogs,
        "attach-server" => TrayAction::AttachServer,
        "detach-server" => TrayAction::DetachServer,
        "quit" => TrayAction::Quit,
        _ => TrayAction::Unknown,
    }
}

pub(crate) fn remote_access_configuration_supported() -> bool {
    !attach_mode()
}

fn browser_url_from_runtime_origin(console_origin: Option<&str>) -> Result<String, String> {
    console_origin
        .filter(|origin| !origin.trim().is_empty())
        .map(ToOwned::to_owned)
        .ok_or_else(|| "Console is not ready".to_string())
}

fn browser_console_url(app: &AppHandle) -> Result<String, String> {
    let runtime_origin = {
        let state = app
            .try_state::<UnifiedRuntimeState>()
            .ok_or_else(|| "Unified runtime state is unavailable".to_string())?;
        let console_origin = state
            .console_origin
            .lock()
            .map_err(|_| "Unified runtime state is poisoned".to_string())?
            .clone();
        console_origin
    };
    if runtime_origin.is_some() {
        return browser_url_from_runtime_origin(runtime_origin.as_deref());
    }
    if attach_mode() {
        return configured_console_url();
    }
    browser_url_from_runtime_origin(None)
}

/// Parse the loopback port out of a previously bootstrapped origin
/// (`http://127.0.0.1:{port}`), so the NEXT `start_managed_stack` call can
/// ask `Supervisor::start_on_port` to reuse it for either sidecar --
/// `read_preferred_console_port` and `read_preferred_ri_port` are thin
/// wrappers over this for `UnifiedRuntimeState.console_origin`/`ri_origin`
/// respectively. For the console this in-memory hint is now only the
/// fallback when its persisted port (`crate::console_port`) is taken: it
/// lives only as long as the app process, so on its own it could not keep
/// the port across a relaunch or rebuild.
///
/// Confirmed live, 2026-09-19, for the console specifically: without this,
/// the console supervisor always called plain `Supervisor::start()` (no
/// preferred port), so a dev-domain owner's config-change restart (adopting
/// the discovered origin) silently moved the console from one random port to
/// another (43667 -> 44863). Any browser tab or bookmark pointed at the old
/// port broke with "refused to connect", and since the previous window was
/// tied to the old origin, no window reappeared automatically -- the owner
/// had to reopen from the tray. `None` (never bootstrapped yet, or the
/// stored origin does not parse) lets `start_on_port` fall back to its
/// normal fresh-allocation behavior.
///
/// The RI needed the identical fix for a different reason, confirmed live,
/// 2026-09-20: before `start_ngrok_provider` retargeted the tunnel to the
/// console's port, the RI's own port stability piggybacked on
/// `HeldNgrok.forward_port` (then still named `ri_port`) purely because that
/// field happened to hold the RI's port -- an accidental coupling, not a
/// deliberate mechanism, that broke the moment the tunnel's actual forward
/// target changed. `ri_origin` in `UnifiedRuntimeState` now gives the RI the
/// same independent, origin-based stability the console already has, rather
/// than the RI's port stability depending on an ngrok tunnel existing at
/// all.
fn preferred_port_from_origin(origin: Option<&str>) -> Option<u16> {
    origin
        .and_then(|origin| origin.parse::<tauri::Url>().ok())
        .and_then(|url| url.port())
}

fn read_preferred_console_port(app: &AppHandle) -> Option<u16> {
    let state = app.try_state::<UnifiedRuntimeState>()?;
    let console_origin = state.console_origin.lock().ok()?.clone();
    preferred_port_from_origin(console_origin.as_deref())
}

/// The RI's earlier port, unless the RI (which also listens on the next port)
/// would then sit on the console's port. An owner can save any port for the
/// console, also one that the RI had until now.
fn ri_port_beside_console(earlier: Option<u16>, console_port: u16) -> Option<u16> {
    earlier.filter(|port| *port != console_port && port.checked_add(1) != Some(console_port))
}

fn read_preferred_ri_port(app: &AppHandle) -> Option<u16> {
    let state = app.try_state::<UnifiedRuntimeState>()?;
    let ri_origin = state.ri_origin.lock().ok()?.clone();
    preferred_port_from_origin(ri_origin.as_deref())
}

/// Persist the console's port when `crate::console_port::port_to_persist`
/// says so, and never let a lost stable port pass silently: a tunnel route
/// or proxy that points at `stable` stops working the moment the console
/// lands elsewhere. The console's Settings page names both ports as well
/// (it receives `stable` in `STABLE_PORT_ENV`); the notification covers an
/// owner who does not open Settings.
fn report_console_port_outcome(
    app: &AppHandle,
    data_dir: &Path,
    pinned: Option<u16>,
    persisted: Option<u16>,
    stable: u16,
    actual: u16,
) {
    if let Some(port) = crate::console_port::port_to_persist(pinned, persisted, actual) {
        if let Err(error) = crate::console_port::write_persisted_console_port(data_dir, port) {
            log::error!("{error}; the console may use a different port on the next launch");
        }
    }
    if actual == stable {
        return;
    }
    let message = crate::console_port::moved_port_message(stable, actual);
    log::warn!("{message}");
    if let Err(error) = app
        .notification()
        .builder()
        .title("DataConnect is on a different port")
        .body(&message)
        .show()
    {
        log::warn!("Failed to show the console port notification: {error}");
    }
}

/// The console URL when no local stack runs: `DATACONNECT_CONSOLE_URL`,
/// else the saved server (only without an environment override), else the
/// default.
fn console_url_source(environment: Option<String>, target: &crate::attach::AttachTarget) -> String {
    match (environment, target) {
        (Some(url), _) => url,
        (None, crate::attach::AttachTarget::Saved(attachment)) => attachment.origin.clone(),
        (None, _) => DEFAULT_CONSOLE_URL.to_string(),
    }
}

fn configured_console_url() -> Result<String, String> {
    let raw = console_url_source(
        std::env::var("DATACONNECT_CONSOLE_URL").ok(),
        &crate::attach::current_target(),
    );
    let mut url: tauri::Url = raw
        .parse()
        .map_err(|error| format!("Invalid DATACONNECT_CONSOLE_URL: {error}"))?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("DATACONNECT_CONSOLE_URL must be an http(s) URL with a host".to_string());
    }
    url.set_path("/");
    url.set_query(None);
    url.set_fragment(None);
    Ok(url.to_string().trim_end_matches('/').to_string())
}

/// Which server the tray speaks for.
#[derive(Debug, Clone, PartialEq, Eq)]
enum TrayScope {
    Local,
    Attached {
        host: String,
    },
    /// `DATACONNECT_RI_URL` / `DATACONNECT_CONSOLE_URL`: not changed here.
    Environment {
        host: String,
    },
}

fn tray_scope_for(target: &crate::attach::AttachTarget, console_url: Option<String>) -> TrayScope {
    use crate::attach::AttachTarget;
    match target {
        AttachTarget::Local => TrayScope::Local,
        AttachTarget::Saved(attachment) => TrayScope::Attached {
            host: attachment.host(),
        },
        AttachTarget::Environment => TrayScope::Environment {
            host: console_url
                .and_then(|url| url.parse::<tauri::Url>().ok())
                .and_then(|url| {
                    let host = url.host_str()?.to_string();
                    Some(match url.port() {
                        Some(port) => format!("{host}:{port}"),
                        None => host,
                    })
                })
                .unwrap_or_else(|| "a server".to_string()),
        },
    }
}

fn tray_scope() -> TrayScope {
    let target = crate::attach::current_target();
    let console_url = match target {
        crate::attach::AttachTarget::Environment => configured_console_url().ok(),
        _ => None,
    };
    tray_scope_for(&target, console_url)
}

fn build_tray_menu<M, R>(manager: &M, status: UnifiedStatus) -> tauri::Result<Menu<R>>
where
    M: Manager<R>,
    R: Runtime,
{
    build_tray_menu_for(manager, status, &tray_scope())
}

fn build_tray_menu_for<M, R>(
    manager: &M,
    status: UnifiedStatus,
    scope: &TrayScope,
) -> tauri::Result<Menu<R>>
where
    M: Manager<R>,
    R: Runtime,
{
    let quitting = status == UnifiedStatus::Quitting;
    let scope_label = match scope {
        TrayScope::Local => "This computer".to_string(),
        TrayScope::Attached { host } => format!("Connected to {host}"),
        TrayScope::Environment { host } => format!("Connected to {host} (set by environment)"),
    };
    let scope_item = MenuItem::with_id(manager, "server-scope", scope_label, false, None::<&str>)?;
    let server_item = match scope {
        TrayScope::Local => Some(MenuItem::with_id(
            manager,
            "attach-server",
            "Connect to a server...",
            !quitting,
            None::<&str>,
        )?),
        TrayScope::Attached { host } => Some(MenuItem::with_id(
            manager,
            "detach-server",
            format!("Disconnect from {host}"),
            !quitting,
            None::<&str>,
        )?),
        TrayScope::Environment { .. } => None,
    };
    let status_item = MenuItem::with_id(manager, "status", status.label(), false, None::<&str>)?;
    let open_console = MenuItem::with_id(
        manager,
        "open-console",
        "Open DataConnect",
        !quitting,
        None::<&str>,
    )?;
    let open_browser = MenuItem::with_id(
        manager,
        "open-browser",
        "Open in browser",
        status == UnifiedStatus::Ready,
        None::<&str>,
    )?;
    let show_logs = MenuItem::with_id(manager, "show-logs", "Show logs", true, None::<&str>)?;
    // Disabled (not hidden) while quitting: a visible-but-inert "Quit" is
    // the field-observed pattern for "your quit request already landed,
    // there's nothing more to click" (Docker Desktop's tray shows a
    // disabled/greyed state during its own "stopping" phase) -- see
    // ai/research/desktop-app-packaging/quit-window-hide-vs-progress-indicator-2026.md.
    // A second click while disabled is a no-op, not a second concurrent
    // shutdown, because request_shutdown (lib.rs/unified.rs) is idempotent.
    let quit = MenuItem::with_id(manager, "quit", "Quit", !quitting, None::<&str>)?;
    // Only a test-profile build has a header, so its tray menu says which
    // build it is before any item can be clicked.
    let header_item = match crate::profile::current() {
        Some(_) => Some(MenuItem::with_id(
            manager,
            "profile-header",
            crate::profile::decorate("DataConnect"),
            false,
            None::<&str>,
        )?),
        None => None,
    };
    let mut items: Vec<&dyn tauri::menu::IsMenuItem<R>> = Vec::new();
    if let Some(header_item) = &header_item {
        items.push(header_item);
    }
    items.extend([
        &scope_item as &dyn tauri::menu::IsMenuItem<R>,
        &status_item,
        &open_console,
        &open_browser,
    ]);
    if let Some(server_item) = &server_item {
        items.push(server_item);
    }
    items.push(&show_logs);
    items.push(&quit);
    Menu::with_items(manager, &items)
}

pub(crate) fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    app.manage(UnifiedRuntimeState::default());
    app.manage(crate::attach_window::AttachWindowState::default());
    // Before the tray and the bootstrap read it: which server this process
    // uses is fixed for its lifetime.
    crate::attach::init_keyring_service(&app.config().identifier);
    crate::attach::init_saved_attachment(&app.path().app_data_dir()?);
    let menu = build_tray_menu(app, UnifiedStatus::Starting)?;
    let mut tray_builder = TrayIconBuilder::with_id(tray_icon_id())
        .menu(&menu)
        .tooltip(crate::profile::decorate("DataConnect"))
        .on_menu_event(handle_tray_menu_event);
    if let Some(icon) = app.default_window_icon().cloned() {
        tray_builder = tray_builder.icon(icon);
    }
    tray_builder.build(app)?;
    handle_deep_links(app);

    // Seed the in-memory closeToTray cache once, synchronously, at startup
    // -- before any window can receive a CloseRequested event -- so the
    // window-event loop (which owns titlebar hit-testing/redraw) never has
    // to do a blocking config-file read. See
    // ai/research/desktop-app-packaging/tauri-linux-unresponsive-titlebar-is-a-tao-wayland-csd-overlay-bug-not-a-blocked-main-thread-2026.md.
    crate::commands::init_close_to_tray_cache();

    // Read once, synchronously, before spawning: this is the one bootstrap
    // call that represents "the app just launched", which is the only time
    // the start-minimized preference should suppress the initial show().
    // Every other caller of bootstrap_and_open_console (focus_or_bootstrap,
    // reached from the tray "Open console" item or single-instance
    // re-focus) is a user explicitly asking to see the window, so it always
    // passes should_show = true regardless of this preference.
    let should_show = !crate::commands::read_start_minimized_preference();
    let app_handle = app.handle().clone();
    let _ = NAVIGATION_DIALOG_APP.set(app_handle.clone());
    if should_show
        && !opens_attach_window_at_launch(crate::profile::current(), &crate::attach::current_target())
    {
        if let Err(error) = open_startup_window(&app_handle) {
            log::warn!("Failed to open startup progress: {error}");
        }
    }
    // Before anything is spawned: a previous session's orphan may still be
    // holding the loopback port this session is about to ask for.
    reap_orphans_from_dead_sessions(&app_handle);
    spawn_remote_access_config_watcher(app_handle.clone());
    spawn_autostart_watcher(app_handle.clone());
    spawn_origin_verification_watcher(app_handle.clone());
    crate::commands::recovery_key::spawn_recovery_export_watcher(app_handle.clone());
    // The console asks for the password window, OS re-auth and a stack
    // restart by writing request files under the data directory. Only these
    // watchers act on them; v0.7.59 never started them.
    // A restart request left by the last session is carried out by the
    // startup bootstrap below: `bootstrap_and_open_console` reads it, and
    // completes it only once the stack is ready.
    crate::owner_credential::spawn_owner_password_window_watcher(app_handle.clone());
    crate::owner_credential::spawn_owner_os_reauth_watcher(app_handle.clone());
    crate::owner_credential::spawn_owner_password_stack_restart_watcher(app_handle.clone());
    // A profile build has no local stack and nothing saved yet: ask which
    // server to connect to instead of showing only a tray icon.
    if opens_attach_window_at_launch(crate::profile::current(), &crate::attach::current_target()) {
        set_status(&app_handle, UnifiedStatus::NeedsPairing);
        crate::attach_window::open_attach_window(&app_handle, Default::default());
        return Ok(());
    }
    spawn_console_bootstrap(app_handle, should_show, false);
    Ok(())
}

/// The scheme the app registers for its deep links (RFC 8252 section 7.1).
pub(crate) const DEEP_LINK_SCHEME: &str = "dataconnect";

/// A provider sign-in that finished in the system browser, handed to the app by the link
/// `dataconnect://provider-auth/claim?connector=<id>&secret=<one-time secret>` that the server's return page opens.
/// The secret is what lets this app's window claim the return; it never goes in a log or in a console address.
#[derive(Debug, PartialEq, Eq)]
struct ProviderClaimLink {
    connector: String,
    secret: String,
}

impl ProviderClaimLink {
    /// Accepts only that exact shape. Anything else is not ours to act on.
    fn parse(url: &tauri::Url) -> Option<Self> {
        if url.scheme() != DEEP_LINK_SCHEME
            || url.host_str() != Some("provider-auth")
            || url.path() != "/claim"
            || url.fragment().is_some()
        {
            return None;
        }
        let mut connector = None;
        let mut secret = None;
        for (key, value) in url.query_pairs() {
            match key.as_ref() {
                "connector" if connector.is_none() => connector = Some(value.into_owned()),
                "secret" if secret.is_none() => secret = Some(value.into_owned()),
                _ => return None,
            }
        }
        let (connector, secret) = (connector?, secret?);
        let connector_is_plain = !connector.is_empty()
            && connector.len() <= 128
            && connector
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'));
        let secret_is_plain = secret.starts_with("pcs_")
            && (20..=132).contains(&secret.len())
            && secret
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'));
        (connector_is_plain && secret_is_plain).then_some(Self { connector, secret })
    }

    /// The console page that finishes the sign-in. The origin always comes from the console this process runs.
    /// The secret goes in the fragment: a fragment never reaches a server, a log or a referrer, and the page
    /// removes it from the address before it does anything else.
    fn console_url(&self, console_origin: &tauri::Url) -> tauri::Url {
        let mut url = console_origin.clone();
        url.set_path(&format!("/connect/provider-auth/{}", self.connector));
        url.set_query(None);
        url.set_fragment(Some(&format!("claim={}", self.secret)));
        url
    }
}

/// Opens the console's provider page with the one-time secret, in the app's own window. Does nothing visible
/// if the console is not up: the sign-in was started in this app, so it is running.
fn open_provider_claim(app: &AppHandle, link: ProviderClaimLink) {
    let Some(origin) = current_console_origin(app) else {
        log::warn!("Ignoring a provider sign-in link: the console is not running");
        return;
    };
    let Some(window) = app.get_webview_window(CONSOLE_WINDOW_LABEL) else {
        log::warn!("Ignoring a provider sign-in link: there is no console window");
        return;
    };
    let url = link.console_url(&origin);
    log::info!("Finishing the provider sign-in for {} from its link", link.connector);
    tauri::async_runtime::spawn(async move {
        if let Err(error) =
            navigate_console_window(&window, url, ConsoleAuthentication::with_cookies(Vec::new())).await
        {
            log::warn!("Could not open the provider sign-in in the console: {error}");
            return;
        }
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    });
}

fn handle_deep_link(app: &AppHandle, url: &tauri::Url) {
    match ProviderClaimLink::parse(url) {
        Some(link) => open_provider_claim(app, link),
        None => log::warn!("{}", unhandled_deep_link_notice(url)),
    }
}

/// Acts on the links the OS delivers (the registered `dataconnect` scheme); records any other that arrives so a
/// dropped link shows in the log instead of vanishing.
fn handle_deep_links(app: &tauri::App) {
    use tauri_plugin_deep_link::DeepLinkExt;
    // Linux and Windows development builds and AppImages are not registered by an installer: do it at startup.
    #[cfg(any(target_os = "linux", all(debug_assertions, windows)))]
    if let Err(error) = app.deep_link().register_all() {
        log::warn!("Could not register the {DEEP_LINK_SCHEME} link scheme: {error}");
    }
    let handle = app.handle().clone();
    if let Ok(Some(urls)) = app.deep_link().get_current() {
        for url in &urls {
            handle_deep_link(&handle, url);
        }
    }
    let handle = app.handle().clone();
    app.deep_link().on_open_url(move |event| {
        for url in &event.urls() {
            handle_deep_link(&handle, url);
        }
    });
}

/// Log line for an unhandled deep link. Links can carry a secret in the
/// query, so only the scheme and host are included.
fn unhandled_deep_link_notice(url: &tauri::Url) -> String {
    format!(
        "Ignoring a {} link: unified mode does not handle it",
        log_url_origin(url)
    )
}

/// Safe common prefix for URL logs: no userinfo, query, or fragment.
fn log_url_origin(url: &tauri::Url) -> String {
    format!("{}://{}", url.scheme(), url.host_str().unwrap_or(""))
}

fn unified_status(app: &AppHandle) -> UnifiedStatus {
    app.try_state::<UnifiedRuntimeState>()
        .and_then(|state| state.status.lock().ok().map(|status| *status))
        .unwrap_or_default()
}

fn startup_failure(app: &AppHandle) -> Option<StartupFailureKind> {
    app.try_state::<UnifiedRuntimeState>()
        .and_then(|state| state.startup_failure.lock().ok().and_then(|failure| *failure))
}

pub(crate) fn focus_or_bootstrap(app: AppHandle) {
    let status = unified_status(&app);
    if matches!(status, UnifiedStatus::Error | UnifiedStatus::NeedsRecovery)
        && startup_failure(&app).is_some()
    {
        // The tray callback runs on the event loop. A new webview must be
        // built from an async task, and bootstrap owns the window during an attempt.
        let gate = app.state::<UnifiedRuntimeState>().stack_start_gate.clone();
        tauri::async_runtime::spawn(with_stack_start_gate(gate, move || async move {
            if !shutdown_has_been_requested(&app)
                && matches!(unified_status(&app), UnifiedStatus::Error | UnifiedStatus::NeedsRecovery)
            {
                if let Some(kind) = startup_failure(&app) {
                    show_startup_failure(&app, kind);
                }
            }
        }));
        return;
    }
    let opening = matches!(status, UnifiedStatus::Starting | UnifiedStatus::Restarting)
        && startup_is_in_progress(&app);
    let window = app
        .get_webview_window(STARTUP_WINDOW_LABEL)
        .or_else(|| app.get_webview_window(RECOVERY_WINDOW_LABEL))
        .or_else(|| app.get_webview_window(crate::attach_window::ATTACH_WINDOW_LABEL))
        .or_else(|| {
            (!opening && status != UnifiedStatus::Error)
                .then(|| app.get_webview_window(CONSOLE_WINDOW_LABEL))
                .flatten()
        });
    if let Some(window) = window {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    } else if !opening {
        spawn_console_bootstrap(app, true, false);
    }
}

fn open_startup_window(app: &AppHandle) -> tauri::Result<()> {
    let window = if let Some(window) = app.get_webview_window(STARTUP_WINDOW_LABEL) {
        window.unminimize()?;
        window
    } else {
        WebviewWindowBuilder::new(
            app,
            STARTUP_WINDOW_LABEL,
            WebviewUrl::App("startup.html".into()),
        )
        .title(crate::profile::decorate("DataConnect"))
        .inner_size(520.0, 300.0)
        .min_inner_size(440.0, 260.0)
        .center()
        .build()?
    };
    window.show()?;
    window.set_focus()?;
    Ok(())
}

#[tauri::command]
pub(crate) fn startup_window_status(app: AppHandle) -> StartupWindowCopy {
    startup_window_copy_with_note(&app, unified_status(&app))
}

#[tauri::command]
pub(crate) fn startup_retry(app: AppHandle) {
    spawn_console_bootstrap(app, true, true);
}

#[tauri::command]
pub(crate) fn startup_show_logs(app: AppHandle) -> Result<(), String> {
    open_log_file(&app)
}

/// Show the appropriate recovery page or report the failure in the startup window.
fn handle_bootstrap_failure(app: &AppHandle, context: &str, failure: BootstrapFailure) {
    if let Some(kind) = record_bootstrap_failure(app, context, failure) {
        show_startup_failure(app, kind);
    }
}

/// Keep the failure for the tray and the next window. `None` while quitting.
fn record_bootstrap_failure(
    app: &AppHandle,
    context: &str,
    failure: BootstrapFailure,
) -> Option<StartupFailureKind> {
    if shutdown_has_been_requested(app) {
        return None;
    }
    let (kind, status, message) = match failure {
        BootstrapFailure::Recovery { page, message } => {
            let status = match page {
                RecoveryPage::Vault => UnifiedStatus::NeedsRecovery,
                RecoveryPage::StartupSecrets => UnifiedStatus::Error,
            };
            (StartupFailureKind::Recovery(page), status, message)
        }
        BootstrapFailure::Other { message, kind } => (kind, UnifiedStatus::Error, message),
    };
    log::error!("{context} failed: {message}");
    if let Ok(mut failure) = app.state::<UnifiedRuntimeState>().startup_failure.lock() {
        *failure = Some(kind);
    }
    set_status(app, status);
    Some(kind)
}

fn show_startup_failure(app: &AppHandle, kind: StartupFailureKind) {
    if let StartupFailureKind::Recovery(page) = kind {
        open_recovery_window(app, page);
        close_startup_window(app);
    } else if let Err(error) = open_startup_window(app) {
        log::error!("Failed to open the startup error window: {error}");
    }
}

/// Say that a tray action failed. It does not touch the status: the servers
/// are as they were, and `UnifiedStatus::Error` would hide the working console.
fn report_failed_tray_action(app: &AppHandle, action: &str, error: &dyn std::fmt::Display) {
    log::error!("Tray action failed: could not {action}: {error}");
    crate::attach_window::show_notification(app, "DataConnect", &format!("DataConnect couldn’t {action}."));
}

fn handle_tray_menu_event(app: &AppHandle, event: tauri::menu::MenuEvent) {
    match tray_action_for_menu_id(event.id().as_ref()) {
        TrayAction::OpenConsole => focus_or_bootstrap(app.clone()),
        TrayAction::OpenBrowser => match browser_console_url(app) {
            Ok(url) => {
                if let Err(error) = open::that_detached(url) {
                    report_failed_tray_action(app, "open DataConnect in your browser", &error);
                }
            }
            Err(error) => {
                report_failed_tray_action(app, "open DataConnect in your browser", &error);
            }
        },
        TrayAction::ShowLogs => {
            if let Err(error) = open_log_file(app) {
                report_failed_tray_action(app, "show the log", &error);
            }
        }
        TrayAction::AttachServer => crate::attach_window::open_attach_window(
            app,
            crate::attach_window::AttachPrefill::default(),
        ),
        TrayAction::DetachServer => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = crate::attach_window::detach_and_restart(&app).await {
                    report_failed_tray_action(&app, "disconnect from the server", &error);
                }
            });
        }
        TrayAction::Quit => {
            log::info!("Unified tray quit requested; deferring shutdown to exit handler");
            app.exit(0);
        }
        TrayAction::Unknown => {}
    }
}

/// A profile build with no saved attachment and no environment override has
/// no server to show, so it opens the "Connect to a server" window.
fn opens_attach_window_at_launch(
    profile: Option<&str>,
    target: &crate::attach::AttachTarget,
) -> bool {
    profile.is_some() && *target == crate::attach::AttachTarget::Local
}

/// No local stack: an environment override or a saved server attachment.
pub(crate) fn attach_mode() -> bool {
    crate::attach::current_target() != crate::attach::AttachTarget::Local
}

fn unified_profile() -> String {
    let fallback = || {
        if cfg!(debug_assertions) {
            "debug".to_string()
        } else {
            DEFAULT_PROFILE.to_string()
        }
    };
    std::env::var(UNIFIED_PROFILE_ENV)
        .ok()
        .filter(|profile| is_valid_profile(profile))
        .unwrap_or_else(fallback)
}

fn is_valid_profile(profile: &str) -> bool {
    !profile.is_empty()
        && profile
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn resolve_staged_root(resource_dir: &Path, profile: &str, sidecar: &str) -> Option<PathBuf> {
    [
        resource_dir.join("reference-stack").join(sidecar),
        resource_dir
            .join("_up_")
            .join("reference-stack")
            .join(sidecar),
        resource_dir
            .join(profile)
            .join("reference-stack")
            .join(sidecar),
        resource_dir
            .join("_up_")
            .join(profile)
            .join("reference-stack")
            .join(sidecar),
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(profile)
            .join("reference-stack")
            .join(sidecar),
    ]
    .into_iter()
    .find(|root| root.join("launch.mjs").is_file())
}

fn resolve_node_binary(resource_dir: &Path) -> Option<PathBuf> {
    let executable_dir = std::env::current_exe()
        .ok()
        .and_then(|executable| executable.parent().map(Path::to_path_buf));
    resolve_node_binary_from(resource_dir, executable_dir.as_deref())
}

fn resolve_node_binary_from(
    resource_dir: &Path,
    executable_dir: Option<&Path>,
) -> Option<PathBuf> {
    let mut binary_roots = Vec::with_capacity(5);
    if let Some(executable_dir) = executable_dir {
        // Launch the actual helper path: an outer MacOS/pdpp-node symlink
        // still inherits the foreground app's LaunchServices identity.
        let helper =
            executable_dir.join("../Helpers/DataConnect Helper.app/Contents/MacOS/DataConnect");
        if helper.is_file() {
            return Some(helper);
        }
        // Tauri places externalBin beside the app executable (Contents/MacOS
        // on macOS), not in the resource directory.
        binary_roots.push(executable_dir.to_path_buf());
    }
    binary_roots.extend([
        resource_dir.join("binaries"),
        resource_dir.join("_up_").join("binaries"),
        resource_dir.to_path_buf(),
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries"),
    ]);
    for root in binary_roots {
        for name in ["pdpp-node", "pdpp-node.exe"] {
            let candidate = root.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        let Ok(entries) = fs::read_dir(&root) else {
            continue;
        };
        let mut sidecars = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|candidate| {
                candidate.is_file()
                    && candidate
                        .file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(|name| {
                            name.starts_with("pdpp-node-") && !name.ends_with("-LICENSE")
                        })
            })
            .collect::<Vec<_>>();
        sidecars.sort();
        if let Some(sidecar) = sidecars.into_iter().next() {
            return Some(sidecar);
        }
    }
    None
}

fn env_map(entries: Vec<(OsString, OsString)>) -> BTreeMap<OsString, OsString> {
    entries.into_iter().collect()
}

fn add_browser_host_environment(app: &AppHandle, env: &mut BTreeMap<OsString, OsString>) {
    if let Some(pairs) = crate::commands::browser_surface_host_env_pairs(app) {
        env.extend(
            pairs
                .into_iter()
                .map(|(name, value)| (OsString::from(name), OsString::from(value))),
        );
    }
}

/// The environment variable the RI reads to learn where its console is.
const CONSOLE_PUBLIC_URL_ENV: &str = "CONSOLE_PUBLIC_URL";

/// Tell the RI where the console it redirects owners to really listens.
/// The RI starts first, so the console's port is chosen before this runs.
fn add_console_origin_environment(env: &mut BTreeMap<OsString, OsString>, console_port: u16) {
    env.insert(
        OsString::from(CONSOLE_PUBLIC_URL_ENV),
        OsString::from(format!("http://127.0.0.1:{console_port}")),
    );
}

const LAN_PAUSE_REASON_ENV: &str = "PDPP_DESKTOP_LAN_PAUSED";

fn set_ri_remote_access_environment(
    env: &mut BTreeMap<OsString, OsString>,
    remote_access: &RemoteAccessConfig,
) {
    env.extend(remote_access.fields.reference_server_environment());
    if let Some(reason) = remote_access.lan_pause_reason() {
        env.insert(
            OsString::from(LAN_PAUSE_REASON_ENV),
            OsString::from(reason.env_value()),
        );
    } else {
        env.remove(OsStr::new(LAN_PAUSE_REASON_ENV));
    }
}

fn ri_process_spec(
    app: &AppHandle,
    node_binary: &Path,
    root: &Path,
    mut env: BTreeMap<OsString, OsString>,
    remote_access: &RemoteAccessConfig,
) -> ProcessSpec {
    set_ri_remote_access_environment(&mut env, remote_access);
    add_browser_host_environment(app, &mut env);
    // The server may build its record lookups once before it listens (see startup_wait.rs). The wait grows with the
    // database file, so a large store keeps showing "Starting" instead of being killed mid-build and started again.
    let ri_readiness_deadline = crate::startup_wait::startup_wait_for_database(
        CONSOLE_WAIT_TIMEOUT,
        env.get(OsStr::new("PDPP_DB_PATH")).map(Path::new),
    );
    ProcessSpec {
        label: RI_LABEL.to_string(),
        program: node_binary.to_path_buf(),
        args: vec![root.join("launch.mjs").into_os_string()],
        cwd: Some(root.to_path_buf()),
        env: EnvironmentSpec::cleared(env),
        readiness: Readiness::HttpGet {
            url_from_port: format!("http://127.0.0.1:{{port+1}}{RI_HEALTH_PATH}"),
            deadline: ri_readiness_deadline,
            host_header: ri_readiness_host_header(&remote_access.fields.trusted_hosts),
        },
        restart: RestartPolicy::Bounded {
            max: 3,
            backoff: Duration::from_millis(500),
            reset_after: RESTART_COUNT_RESET,
        },
        process_group: true,
        stop: StopPolicy {
            grace: DESKTOP_PROCESS_GROUP_GRACE,
            escalate: Duration::from_secs(3),
            total: Duration::from_secs(8),
        },
        // AS/RS stay internal (never a reverse-proxy target), so they always
        // use dynamic loopback allocation.
        requested_port: None,
    }
}

/// Once a public origin is configured, the RI's own reachability contract
/// (`reachability-contract.ts::isAllowedRequestHost`) rejects any request
/// whose `Host` header isn't in `PDPP_TRUSTED_HOSTS` -- correctly, since an
/// untrusted `Host` on a loopback connection is indistinguishable from a
/// DNS-rebound attacker request and that check exists specifically to catch
/// it. But this process's OWN readiness probe of the RI it just spawned is
/// also a loopback connection with an untrusted `Host` (`127.0.0.1`) by
/// default, so without this override the probe fails every attempt
/// post-restart and the whole stack cannot come back up after ngrok assigns
/// an origin. Presenting the trusted host here is not a security exemption
/// -- it's telling the probe to identify itself the way every other trusted
/// caller already must. `None` while `trusted_hosts` is empty (posture off,
/// or the first start before ngrok has discovered an origin) sends whatever
/// the URL's own `127.0.0.1` authority implies, which is what an ungated RI
/// expects.
fn ri_readiness_host_header(trusted_hosts: &str) -> Option<String> {
    let trimmed = trusted_hosts.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

/// Why a start revokes every owner session and bearer. The RI logs the
/// reason from the reset file.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum OwnerSessionReset {
    /// A recovery-code start (#280), or a password saved from the recovery
    /// window.
    Recovery,
    /// The owner replaced the password in Settings, or chose their first
    /// password while remote access was already on.
    PasswordChange,
}

impl OwnerSessionReset {
    fn reason(self) -> &'static str {
        match self {
            Self::Recovery => "recovery",
            Self::PasswordChange => "password_change",
        }
    }
}

/// Prepare `data_dir` for one RI start and return that start's RI
/// environment. A start with an `owner_session_reset` also writes the
/// owner-session reset file with its reason; the RI revokes owner sessions
/// and bearers only when it sees both that file and
/// `PDPP_RECOVERY_REVOKE_OWNER_SESSIONS`.
/// Both inputs are made here, together, so a test of this function covers
/// what `start_managed_stack` gives the RI.
pub(crate) fn prepare_ri_start(
    data_dir: &Path,
    owner_password: &str,
    owner_password_source: OwnerPasswordSource,
    owner_credential_reveal_proof: &str,
    credential_encryption_key: &str,
    database_encryption_key: &str,
    owner_session_reset: Option<OwnerSessionReset>,
) -> Result<BTreeMap<OsString, OsString>, BootstrapFailure> {
    fs::create_dir_all(data_dir)
        .map_err(|error| bootstrap_io_failure("Failed to create unified data directory", error))?;
    if let Some(reset) = owner_session_reset {
        crate::atomic_write::write_json_atomically(
            &data_dir.join(RECOVERY_OWNER_SESSION_RESET_FILE),
            &serde_json::json!({ "version": 1, "reason": reset.reason() }),
            "Failed to write owner-session reset state",
        )?;
    }
    Ok(ri_environment(
        data_dir,
        owner_password,
        owner_password_source,
        owner_credential_reveal_proof,
        credential_encryption_key,
        database_encryption_key,
        owner_session_reset.is_some(),
    ))
}

/// The owner-session reset one start of the managed stack carries out, and
/// the pending stack-restart request that start settles. A revoking request
/// stays pending until a start that revokes reaches Ready, so a failed
/// start, a restart watcher that gave up, or a quit cannot drop the
/// revocation. Any start reads the saved password, so it also settles a
/// request that does not revoke.
pub(crate) fn owner_session_reset_for_start<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    requested: Option<OwnerSessionReset>,
) -> (Option<OwnerSessionReset>, Option<u64>) {
    match crate::owner_credential::pending_owner_password_stack_restart_request(app) {
        Ok(Some(pending)) => {
            log::info!(
                "Owner password stack-restart request {} is carried out by this start",
                pending.request_id
            );
            (
                requested.or(pending.owner_session_reset),
                Some(pending.request_id),
            )
        }
        Ok(None) => (requested, None),
        Err(error) => {
            log::warn!("Could not read the owner password stack-restart request: {error}");
            (requested, None)
        }
    }
}

fn ri_environment(
    data_dir: &Path,
    owner_password: &str,
    owner_password_source: OwnerPasswordSource,
    owner_credential_reveal_proof: &str,
    credential_encryption_key: &str,
    database_encryption_key: &str,
    revoke_existing_sessions: bool,
) -> BTreeMap<OsString, OsString> {
    let mut env = env_map(vec![
        (OsString::from("AS_PORT"), OsString::from("{port}")),
        (OsString::from("RS_PORT"), OsString::from("{port+1}")),
        (
            OsString::from("PDPP_DB_PATH"),
            data_dir.join(UNIFIED_DB_FILE).into_os_string(),
        ),
        (
            OsString::from("PDPP_OWNER_PASSWORD"),
            OsString::from(owner_password),
        ),
        (
            OsString::from(CREDENTIAL_ENCRYPTION_KEY_ENV),
            OsString::from(credential_encryption_key),
        ),
        (
            OsString::from(DATABASE_ENCRYPTION_KEY_ENV),
            OsString::from(database_encryption_key),
        ),
        (
            OsString::from(OWNER_CREDENTIAL_REVEAL_PROOF_ENV),
            OsString::from(owner_credential_reveal_proof),
        ),
        (
            OsString::from("PDPP_BIND_HOST"),
            OsString::from("127.0.0.1"),
        ),
        (
            OsString::from("PDPP_EMBEDDING_DOWNLOAD_ALLOWED"),
            OsString::from("0"),
        ),
        (
            OsString::from("PATCHRIGHT_SKIP_BROWSER_DOWNLOAD"),
            OsString::from("1"),
        ),
        (
            OsString::from("PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD"),
            OsString::from("1"),
        ),
    ]);
    if revoke_existing_sessions {
        env.insert(
            OsString::from(RECOVERY_REVOKE_OWNER_SESSIONS_ENV),
            OsString::from("1"),
        );
    }
    env.extend(managed_desktop_environment(data_dir, owner_password_source));
    // Remote access providers find their programs (`cloudflared`, `ssh`,
    // `tailscale`) on `PATH` from inside the RI, so a cleared environment
    // without it reports every installed program as missing.
    if let Some(path) = std::env::var_os("PATH") {
        env.insert(OsString::from("PATH"), path);
    }
    env
}

/// The data directory and the managed-desktop flags, for both the RI and the
/// console. One source keeps the two processes in agreement about who
/// manages the owner password and where the request files the desktop
/// watchers read are. In v0.7.59 only the RI got the flags: the console fell
/// back to the RI's "env" answer, hid the password controls, and refused every
/// desktop-mediated action.
fn managed_desktop_environment(
    data_dir: &Path,
    owner_password_source: OwnerPasswordSource,
) -> BTreeMap<OsString, OsString> {
    let mut env = env_map(vec![(
        OsString::from("PDPP_DATA_DIR"),
        data_dir.as_os_str().to_os_string(),
    )]);
    if remote_access_configuration_supported() {
        env.insert(
            OsString::from(MANAGED_DESKTOP_HOST_ENV),
            OsString::from("1"),
        );
        env.insert(
            OsString::from(DESKTOP_LAUNCH_ID_ENV),
            OsString::from(DESKTOP_LAUNCH_ID.as_str()),
        );
        if matches!(owner_password_source, OwnerPasswordSource::DesktopGenerated) {
            env.insert(
                OsString::from(OWNER_PASSWORD_SOURCE_ENV),
                OsString::from(OWNER_PASSWORD_SOURCE_DESKTOP_GENERATED),
            );
        }
    }
    env
}

fn console_process_spec(
    node_binary: &Path,
    root: &Path,
    ri_origin: &str,
    rs_origin: &str,
    owner_password: &str,
    owner_password_source: OwnerPasswordSource,
    owner_credential_reveal_proof: &str,
    data_dir: &Path,
    remote_access: &RemoteAccessConfig,
    stable_port: u16,
) -> ProcessSpec {
    let mut env = env_map(vec![
        (OsString::from("NODE_ENV"), OsString::from("production")),
        (OsString::from("HOSTNAME"), OsString::from("127.0.0.1")),
        (OsString::from("PORT"), OsString::from("{port}")),
        (OsString::from("PDPP_AS_URL"), OsString::from(ri_origin)),
        (OsString::from("PDPP_RS_URL"), OsString::from(rs_origin)),
        (
            OsString::from("PDPP_DESKTOP_RESTART_VIA_NAVIGATION"),
            OsString::from("1"),
        ),
        (
            OsString::from("PDPP_OWNER_PASSWORD"),
            OsString::from(owner_password),
        ),
        (
            OsString::from(ORIGIN_PROOF_KEY_ENV),
            OsString::from(origin_proof_key()),
        ),
        (
            OsString::from(OWNER_CREDENTIAL_REVEAL_PROOF_ENV),
            OsString::from(owner_credential_reveal_proof),
        ),
        (
            OsString::from(crate::console_port::STABLE_PORT_ENV),
            OsString::from(stable_port.to_string()),
        ),
    ]);
    env.extend(managed_desktop_environment(data_dir, owner_password_source));
    if let Some(provider) = remote_access.provider.as_deref() {
        env.insert(
            OsString::from("PDPP_ACTIVE_TUNNEL_PROVIDER"),
            OsString::from(provider),
        );
    }
    env.extend(remote_access.fields.environment());
    ProcessSpec {
        label: CONSOLE_LABEL.to_string(),
        program: node_binary.to_path_buf(),
        args: vec![root.join("launch.mjs").into_os_string()],
        cwd: Some(root.to_path_buf()),
        env: EnvironmentSpec::cleared(env),
        readiness: Readiness::HttpGet {
            url_from_port: "http://127.0.0.1:{port}/".to_string(),
            deadline: CONSOLE_WAIT_TIMEOUT,
            host_header: None,
        },
        restart: RestartPolicy::Bounded {
            max: 3,
            backoff: Duration::from_millis(500),
            reset_after: RESTART_COUNT_RESET,
        },
        process_group: true,
        stop: StopPolicy {
            grace: Duration::from_secs(5),
            escalate: Duration::from_secs(3),
            total: Duration::from_secs(8),
        },
        // The caller chooses the port, pinned or not (`crate::console_port`),
        // and passes it to `start_on_port`. A pin set here would stop the
        // start when another program holds it.
        requested_port: None,
    }
}

#[derive(Clone)]
struct UnifiedEventSink {
    app: AppHandle,
}

impl EventSink for UnifiedEventSink {
    fn emit(&self, event: ProcessLifecycleEvent) {
        if let Err(error) = self.app.emit("process-supervisor", event.clone()) {
            log::warn!("Failed to emit process supervisor event: {error}");
        }
        let label = event.label.clone();
        let lifecycle = event.state.clone();
        let Some(state) = self.app.try_state::<UnifiedRuntimeState>() else {
            return;
        };
        let should_be_ready = if let Ok(mut ready) = state.sidecars_ready.lock() {
            match lifecycle.clone() {
                LifecycleState::Ready => {
                    ready.insert(label.clone());
                }
                LifecycleState::Starting
                | LifecycleState::Exited { .. }
                | LifecycleState::Restarting
                | LifecycleState::GaveUp
                | LifecycleState::Stopped => {
                    ready.remove(&label);
                }
            }
            ready.contains(RI_LABEL) && ready.contains(CONSOLE_LABEL)
        } else {
            false
        };
        if lifecycle == LifecycleState::GaveUp {
            tauri::async_runtime::spawn(report_ended_stack(self.app.clone()));
            return;
        }
        // Bootstrap owns the status through teardown, sign-in and window handoff.
        if startup_is_in_progress(&self.app) {
            return;
        }
        let console_ready = state
            .console_initialized
            .lock()
            .ok()
            .is_some_and(|ready| *ready);
        match lifecycle {
            LifecycleState::Restarting | LifecycleState::Exited { .. } => {
                set_status(&self.app, UnifiedStatus::Restarting)
            }
            LifecycleState::Ready if should_be_ready && console_ready => {
                set_status(&self.app, UnifiedStatus::Ready)
            }
            LifecycleState::Stopped => set_status(&self.app, UnifiedStatus::Stopped),
            _ => {}
        }
    }
}

/// A server ended and will not be started again. Put away what is left of the
/// stack and open the startup window, whose "Try again" starts a new one.
async fn report_ended_stack(app: AppHandle) {
    let gate = app.state::<UnifiedRuntimeState>().stack_start_gate.clone();
    with_stack_start_gate(gate, || async move {
        // Whoever held the gate may already have replaced this stack, or
        // failed and reported it.
        let ended = app
            .state::<UnifiedRuntimeState>()
            .stack
            .lock()
            .ok()
            .and_then(|stack| stack.as_ref().and_then(UnifiedStack::ended));
        let Some(kind) = ended else {
            return;
        };
        if let Some(console) = app.get_webview_window(CONSOLE_WINDOW_LABEL) {
            let _ = console.hide();
        }
        let teardown_app = app.clone();
        let _ = tokio::task::spawn_blocking(move || {
            teardown_managed_on_error(&teardown_app, true, StopReason::BootstrapFailed)
        })
        .await;
        handle_bootstrap_failure(
            &app,
            "Keeping DataConnect running",
            BootstrapFailure::at(kind, "a server stopped and could not be started again".into()),
        );
    })
    .await;
}

struct ManagedStackStart {
    stack: UnifiedStack,
    ngrok: Option<HeldNgrok>,
    ri_origin: String,
    console_url: String,
    install_owner_sign_in_name: Option<String>,
    install_owner_sign_in_unavailable: bool,
}

const STARTUP_IDENTITY_PATH_ENV: &str = "PDPP_DESKTOP_STARTUP_IDENTITY_PATH";

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartupIdentity {
    install_owner_sign_in_name: serde_json::Value,
    #[serde(default)]
    install_owner_sign_in_unavailable: bool,
}

#[derive(Debug, Default, Eq, PartialEq)]
struct InstallOwnerIdentity {
    sign_in_name: Option<String>,
    sign_in_unavailable: bool,
}

fn create_startup_identity_dir(data_dir: &Path) -> Result<tempfile::TempDir, BootstrapFailure> {
    let mut builder = tempfile::Builder::new();
    builder.prefix(".desktop-startup-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    builder
        .tempdir_in(data_dir)
        .map_err(|error| bootstrap_io_failure("Could not create the desktop startup directory", error))
}

fn consume_startup_identity(path: &Path) -> Result<InstallOwnerIdentity, String> {
    let record = match fs::read_to_string(path) {
        Ok(record) => record,
        // Older staged servers do not publish a result. Their existing
        // password-only sign-in still goes through the ordinary owner route.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(InstallOwnerIdentity::default());
        }
        Err(error) => return Err(format!("Could not read desktop startup identity: {error}")),
    };
    let _ = fs::remove_file(path);
    let identity: StartupIdentity = serde_json::from_str(&record)
        .map_err(|_| "Personal Server returned an invalid desktop startup identity".to_string())?;
    let sign_in_name = match identity.install_owner_sign_in_name {
        serde_json::Value::Null => None,
        serde_json::Value::String(name) if !name.is_empty() => Some(name),
        _ => return Err("Personal Server returned an invalid desktop startup identity".to_string()),
    };
    Ok(InstallOwnerIdentity {
        sign_in_name,
        sign_in_unavailable: identity.install_owner_sign_in_unavailable,
    })
}

fn start_managed_stack(
    app: &AppHandle,
    owner_password: &str,
    owner_password_source: OwnerPasswordSource,
    credential_encryption_key: &str,
    database_encryption_key: &str,
    remote_access: &RemoteAccessConfig,
    held_ngrok: Option<HeldNgrok>,
    owner_session_reset: Option<OwnerSessionReset>,
) -> Result<ManagedStackStart, BootstrapFailure> {
    if shutdown_has_been_requested(app) {
        if let Some(mut held) = held_ngrok {
            if let Err(error) = crate::remote_access::RemoteAccessProvider::stop(&mut held.provider) {
                log::error!("Failed to stop held ngrok tunnel during startup cancellation: {error}");
            }
        }
        return Err("Unified sidecar startup cancelled by shutdown".to_string().into());
    }
    let resource_dir = app
        .path()
        .resource_dir()
        .map_err(|error| format!("Failed to resolve DataConnect resource directory: {error}"))?;
    let profile = unified_profile();
    let ri_root = resolve_staged_root(&resource_dir, &profile, "ri").ok_or_else(|| {
        format!(
            "Staged RI root not found under {:?} for profile {profile}",
            resource_dir
        )
    })?;
    let console_root =
        resolve_staged_root(&resource_dir, &profile, "console").ok_or_else(|| {
            format!(
                "Staged console root not found under {:?} for profile {profile}",
                resource_dir
            )
        })?;
    let node_binary = resolve_node_binary(&resource_dir).ok_or_else(|| {
        format!(
            "Bundled pdpp-node not found under resource directory {:?}",
            resource_dir
        )
    })?;
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Failed to resolve DataConnect app-data directory: {error}"))?
        .join(UNIFIED_DB_DIRECTORY);
    let owner_credential_reveal_proof = owner_credential_reveal_proof_key()?;
    let mut ri_env = prepare_ri_start(
        &data_dir,
        owner_password,
        owner_password_source,
        owner_credential_reveal_proof,
        credential_encryption_key,
        database_encryption_key,
        owner_session_reset,
    )?;

    let startup_identity_dir = create_startup_identity_dir(&data_dir)?;
    let startup_identity_path = startup_identity_dir.path().join("identity.json");
    ri_env.insert(
        STARTUP_IDENTITY_PATH_ENV.into(),
        startup_identity_path.as_os_str().to_os_string(),
    );

    // The console's port is chosen here, before the RI starts, because the RI
    // redirects owners to the console and must be told where it listens. It
    // is persisted on disk, not only remembered for this session: see
    // `crate::console_port` for why, and for the order of choices (pin,
    // persisted port, this session's port, fresh).
    let persisted_console_port = crate::console_port::read_persisted_console_port(&data_dir);
    let console_port_plan = crate::console_port::plan_console_port(
        remote_access.console_port,
        persisted_console_port,
        read_preferred_console_port(app),
        |port| loopback_port_range_is_free(port, false),
        || allocate_loopback_port(false, None).ok(),
    );
    let console_port = pick_loopback_port(false, None, console_port_plan.preferred)
        .map_err(|error| format!("Failed to choose the console port: {error}"))?;
    add_console_origin_environment(&mut ri_env, console_port);

    let sink = UnifiedEventSink { app: app.clone() };
    // One observer per supervisor (each owns its own label's lease file).
    // Built here rather than passed in so a lease-directory failure degrades
    // to "no lease for this run" instead of failing the whole stack start:
    // a missing lease costs cleanup on a later boot, while a failed start
    // costs the owner their session.
    let lease_observer = || RunLeaseObserver::new(app);
    // Reuse the RI's previous loopback port across a stack-level restart
    // (the console's own port is persisted on disk instead, see
    // `crate::console_port`) -- see `preferred_port_from_origin`'s doc comment for why the
    // RI now needs this same independent mechanism rather than piggybacking
    // on the held ngrok tunnel's state. The console's env bakes in
    // `PDPP_AS_URL`/`PDPP_RS_URL` pointing at wherever the RI lands, so a
    // moved RI port would break the console's own proxy even though the
    // tunnel's forward target (the console's port) is unaffected by it.
    let preferred_ri_port = ri_port_beside_console(read_preferred_ri_port(app), console_port);
    let ri = Supervisor::new(
        ri_process_spec(app, &node_binary, &ri_root, ri_env, remote_access),
        sink.clone(),
    )
    .with_observer(lease_observer())
    .start_on_port(preferred_ri_port)
    .map_err(|error| {
        let kind = if matches!(&error, SupervisorError::DiskFull)
            || matches!(&error, SupervisorError::Io(io) if io.kind() == std::io::ErrorKind::StorageFull)
        {
            StartupFailureKind::DiskFull
        } else {
            StartupFailureKind::Unknown
        };
        BootstrapFailure::at(kind, format!("Failed to start staged RI: {error}"))
    })?;
    let ri_origin = format!("http://127.0.0.1:{}", ri.port());
    let rs_origin = format!("http://127.0.0.1:{}", ri.port().saturating_add(1));
    let install_owner_identity = match consume_startup_identity(&startup_identity_path) {
        Ok(identity) => identity,
        Err(error) => {
            if let Err(stop_error) = ri.stop() {
                return Err(format!("{error}; failed to stop staged RI: {stop_error}").into());
            }
            return Err(error.into());
        }
    };

    // The console starts BEFORE the tunnel, unlike the RI, because the
    // tunnel must forward to the CONSOLE's port -- see `start_ngrok_provider`'s
    // doc comment for why a tunnel forwarding to the bare RI left a remote
    // visitor stuck on the RI's own JSON discovery index with no way to
    // reach the console UI (confirmed live, 2026-09-20). The console's own
    // env here still carries `remote_access`'s ORIGINAL fields (pre-tunnel-
    // outcome), same as the RI always has: if this run starts a fresh
    // tunnel, the discovered origin is not baked into this boot's console
    // process, but `apply_ngrok_tunnel_outcome` below persists it and the
    // existing remote-access config watcher restarts the whole stack with
    // the real origin applied to both RI and console on the NEXT cycle --
    // exactly the same one-restart-to-settle shape the RI has always used,
    // now shared by the console instead of the console being privileged
    // with same-boot knowledge the RI never had.
    let console = Supervisor::new(
        console_process_spec(
            &node_binary,
            &console_root,
            &ri_origin,
            &rs_origin,
            owner_password,
            owner_password_source,
            owner_credential_reveal_proof,
            &data_dir,
            remote_access,
            console_port_plan.stable,
        ),
        sink.clone(),
    )
    .with_observer(lease_observer())
    .start_on_port(Some(console_port));
    let console = match console {
        Ok(console) => console,
        Err(error) => {
            let ri_stop = ri.stop().err().map(|stop| stop.to_string());
            return Err(match ri_stop {
                Some(stop) => format!(
                    "Failed to start staged console: {error}; failed to stop staged RI: {stop}"
                ),
                None => format!("Failed to start staged console: {error}"),
            }.into());
        }
    };
    if console.port() != console_port {
        // Another process took the port after it was chosen. The RI already
        // redirects owners to `console_port`, so keep going only if the
        // console is really there.
        let stops = [console.stop(), ri.stop()]
            .into_iter()
            .filter_map(|result| result.err().map(|error| error.to_string()))
            .collect::<Vec<_>>();
        return Err(format!(
            "The console port {console_port} was taken before the console started{}",
            if stops.is_empty() {
                String::new()
            } else {
                format!("; failed to stop: {}", stops.join("; "))
            }
        ).into());
    }
    report_console_port_outcome(
        app,
        &data_dir,
        remote_access.console_port,
        persisted_console_port,
        console_port_plan.stable,
        console.port(),
    );
    let console_url = format!("http://127.0.0.1:{}", console.port());

    // A tunnel failure (for example `ERR_NGROK_312`, TLS endpoints on ngrok's
    // free plan) must NOT abort the stack: the owner still needs a working
    // console to see the failure and change providers, and both sidecars are
    // already listening on loopback regardless of whether a public origin
    // exists. So this is a `match`, not a `?` -- the error is captured and
    // carried into the same config the console reads, rather than
    // propagated to `bootstrap_and_open_console`.
    let (ngrok, tunnel_error, applied_fields) =
        match reuse_or_start_ngrok_provider(remote_access, held_ngrok, console.port()) {
            Ok(Some((fields, provider, fingerprint))) => {
                let held = HeldNgrok {
                    provider,
                    forward_port: console.port(),
                    fingerprint,
                    fields: fields.clone(),
                };
                (Some(held), None, Some(fields))
            }
            Ok(None) => (None, None, None),
            Err(error) => {
                log::error!("ngrok tunnel failed to start: {error}");
                (None, Some(error), None)
            }
        };
    if let Some(fields) = applied_fields {
        apply_ngrok_tunnel_outcome(app, &fields, None);
    } else if let Some(error) = tunnel_error.as_deref() {
        apply_ngrok_tunnel_outcome(app, &remote_access.fields, Some(error));
    }

    // Cloudflare's named-tunnel hostname is stable and owner-configured
    // (unlike ngrok's free-tier random hostname), so there is nothing to
    // reuse across a restart the way `reuse_or_start_ngrok_provider` reuses
    // a held tunnel -- `start_cloudflare_tunnel_provider` always starts
    // fresh, forwarding to the CONSOLE's port (same target the ngrok tunnel
    // above forwards to, for the same reason: a tunnel forwarding to the
    // bare RI leaves a remote visitor stuck on the RI's JSON discovery
    // index). A tunnel failure (missing `cloudflared` binary, bad token)
    // must not abort the stack either, for the same reason ngrok's failure
    // doesn't: the owner still needs a working console to see the failure
    // and fix it. If BOTH ngrok and Cloudflare somehow produced a
    // `tunnel_error` (should not happen -- only one provider is selected at
    // a time), the Cloudflare message wins because it is applied second;
    // this is a defensive ordering choice, not a claim that this can
    // currently occur.
    let (cloudflare_tunnel, tunnel_error, applied_fields) =
        match start_cloudflare_tunnel_provider(app, remote_access, console.port()) {
            Ok(Some((fields, provider))) => (Some(provider), None, Some(fields)),
            Ok(None) => (None, None, None),
            Err(error) => {
                log::error!("Cloudflare tunnel failed to start: {error}");
                (None, Some(error), None)
            }
        };
    if let Some(fields) = applied_fields {
        apply_cloudflare_tunnel_outcome(app, &fields, None);
    } else if let Some(error) = tunnel_error.as_deref() {
        apply_cloudflare_tunnel_outcome(app, &remote_access.fields, Some(error));
    }

    Ok(ManagedStackStart {
        stack: UnifiedStack {
            ri,
            console,
            _startup_identity_dir: startup_identity_dir,
            cloudflare_tunnel,
        },
        ngrok,
        ri_origin,
        console_url,
        install_owner_sign_in_name: install_owner_identity.sign_in_name,
        install_owner_sign_in_unavailable: install_owner_identity.sign_in_unavailable,
    })
}

/// Resolve the ngrok options `remote_access` currently selects, or `None` if
/// ngrok is not the selected provider/posture. Split out from starting the
/// tunnel so `reuse_or_start_ngrok_provider` can compute the desired
/// `NgrokFingerprint` before deciding whether a held tunnel is still valid,
/// without starting anything.
fn resolve_ngrok_options(
    remote_access: &RemoteAccessConfig,
) -> Result<Option<crate::remote_access_providers::NgrokOptions>, String> {
    use crate::remote_access::RemoteAccessPosture;
    use crate::remote_access_ngrok::NGROK_PROVIDER_ID;
    use crate::remote_access_providers::{resolve_public_url_provider, PublicUrlProvider};

    if remote_access.provider.as_deref() != Some(NGROK_PROVIDER_ID) {
        return Ok(None);
    }
    if !matches!(remote_access.posture, RemoteAccessPosture::PublicUrl) {
        return Ok(None);
    }
    let PublicUrlProvider::Ngrok(options) = resolve_public_url_provider(
        &remote_access.posture,
        remote_access.provider.as_deref(),
        remote_access.ngrok.as_ref(),
        remote_access.cloudflare_tunnel.as_ref(),
    )?
    else {
        return Ok(None);
    };
    Ok(Some(options))
}

/// Start a brand-new ngrok tunnel forwarding to `forward_port`, when
/// `remote_access` selects the ngrok provider. `Ok(None)` for every other
/// provider -- not an error, just "no tunnel to start".
///
/// `forward_port` is the CONSOLE's loopback port, not the RI's. Confirmed
/// live, 2026-09-20: this tunnel used to forward to the bare RI, whose own
/// root page is a JSON discovery index (`{"links":{"connectors":"/v1/connectors"...}`),
/// not a usable UI -- and that RI page's own "console origin" text pointed
/// right back at the tunnel's own public URL, a dead end with no way to
/// reach the actual console. The console is the correct forward target
/// because it already proxies every API surface the RI/RS expose under its
/// own origin (`apps/console/src/app/v1/[...path]/route.ts` and its
/// siblings for `owner`/`device`/`consent`/`oauth`/`mcp`/etc., all via
/// `reference-proxy.ts`) -- so a remote owner gets a working UI on the bare
/// origin, and any API client hitting `/v1/*` (or any other proxied path)
/// still reaches the RS exactly as before, just one hop further through the
/// console's own proxy route instead of landing on the RI directly.
///
/// The authtoken is read back out of the OS keychain
/// (`KeychainCredentialResolver`), never carried in `remote_access` itself:
/// `owner-remote-access.ts`'s POST handler only ever seals it into
/// `ngrok_authtoken_sealed`, and `apply_pending_ngrok_authtoken` (the config
/// watcher) is the only thing that ever decrypts it, storing the plaintext
/// in the keychain and nothing else. If no credential is stored yet (the
/// owner just submitted one and the watcher hasn't caught up, or submitted
/// none at all), this fails with a clear error instead of starting sidecars
/// nothing outside this device can reach.
fn start_ngrok_provider(
    remote_access: &RemoteAccessConfig,
    forward_port: u16,
) -> Result<
    Option<(
        crate::remote_access::ReachabilityFields,
        crate::remote_access_ngrok::NgrokProvider<crate::remote_access::KeychainCredentialResolver>,
        NgrokFingerprint,
    )>,
    String,
> {
    use crate::remote_access::{
        CancellationToken, CredentialReference, CredentialResolver, KeychainCredentialResolver,
        LoopbackTarget, RemoteAccessContractConfig, RemoteAccessPosture, RemoteAccessProvider,
    };
    use crate::remote_access_ngrok::{NgrokProvider, NGROK_PROVIDER_ID};

    let Some(options) = resolve_ngrok_options(remote_access)? else {
        return Ok(None);
    };
    let fingerprint = NgrokFingerprint::from_options(&options);

    let resolver = KeychainCredentialResolver;
    let credential = resolver
        .resolve(NGROK_PROVIDER_ID)
        .map_err(|error| format!("Could not read the ngrok authtoken from the keychain: {error}"))?
        .ok_or_else(|| {
            "ngrok is configured but no authtoken is stored yet. Submit one from Settings."
                .to_string()
        })?;

    let mut provider = NgrokProvider::with_reserved_domain(
        RemoteAccessContractConfig {
            provider_id: NGROK_PROVIDER_ID.to_string(),
            posture: RemoteAccessPosture::PublicUrl,
            user_supplied_origin: None,
            credential_reference: match &credential {
                CredentialReference::Stored(token) => Some(token.clone()),
                CredentialReference::NotRequired => None,
            },
        },
        resolver,
        options.endpoint_mode.into(),
        options.reserved_domain.clone(),
    )?;

    let handle = provider.start(
        LoopbackTarget {
            host: "127.0.0.1".to_string(),
            port: forward_port,
        },
        credential,
        CancellationToken::new(),
    )?;
    let fields = NgrokProvider::<KeychainCredentialResolver>::reachability_fields(&handle.origin)?;
    log::info!("ngrok tunnel is up at {}", handle.origin);
    Ok(Some((fields, provider, fingerprint)))
}

/// Start a Cloudflare named tunnel forwarding to `forward_port` (the
/// console's port -- see the tunnel-forwards-to-the-console comment in
/// `start_managed_stack`), when `remote_access` selects the Cloudflare
/// tunnel provider. `Ok(None)` for
/// every other provider -- not an error, just "no tunnel to start". Mirrors
/// `start_ngrok_provider` above; the one structural difference is there is
/// no fingerprint/reuse concept here (see `UnifiedStack::cloudflare_tunnel`'s
/// doc comment for why a named tunnel's stable, owner-configured hostname
/// makes that optimization unnecessary).
fn start_cloudflare_tunnel_provider(
    app: &AppHandle,
    remote_access: &RemoteAccessConfig,
    forward_port: u16,
) -> Result<
    Option<(
        crate::remote_access::ReachabilityFields,
        crate::remote_access_cloudflare::CloudflareTunnelProvider<
            crate::remote_access::KeychainCredentialResolver,
        >,
    )>,
    String,
> {
    use crate::remote_access::{
        CancellationToken, CredentialReference, CredentialResolver, KeychainCredentialResolver,
        LoopbackTarget, RemoteAccessContractConfig, RemoteAccessPosture, RemoteAccessProvider,
    };
    use crate::remote_access_cloudflare::{CloudflareTunnelProvider, CLOUDFLARE_TUNNEL_PROVIDER_ID};
    use crate::remote_access_providers::{resolve_public_url_provider, PublicUrlProvider};

    if remote_access.provider.as_deref() != Some(CLOUDFLARE_TUNNEL_PROVIDER_ID) {
        return Ok(None);
    }
    if !matches!(remote_access.posture, RemoteAccessPosture::PublicUrl) {
        return Ok(None);
    }
    let PublicUrlProvider::CloudflareTunnel(options) = resolve_public_url_provider(
        &remote_access.posture,
        remote_access.provider.as_deref(),
        remote_access.ngrok.as_ref(),
        remote_access.cloudflare_tunnel.as_ref(),
    )?
    else {
        return Ok(None);
    };

    let resolver = KeychainCredentialResolver;
    let credential = resolver
        .resolve(CLOUDFLARE_TUNNEL_PROVIDER_ID)
        .map_err(|error| {
            format!("Could not read the Cloudflare tunnel token from the keychain: {error}")
        })?
        .ok_or_else(|| {
            "Cloudflare tunnel is configured but no token is stored yet. Submit one from Settings."
                .to_string()
        })?;

    let mut provider = CloudflareTunnelProvider::new(
        RemoteAccessContractConfig {
            provider_id: CLOUDFLARE_TUNNEL_PROVIDER_ID.to_string(),
            posture: RemoteAccessPosture::PublicUrl,
            user_supplied_origin: None,
            credential_reference: match &credential {
                CredentialReference::Stored(token) => Some(token.clone()),
                CredentialReference::NotRequired => None,
            },
        },
        resolver,
        options.hostname.clone(),
    )?
    .with_lease_hook(CloudflaredLeaseObserver {
        lease: RunLeaseObserver::new(app),
    });
    // Download-on-first-use only actually downloads when no system
    // `cloudflared` is on PATH -- see `ensure_cloudflared_available`'s doc
    // comment. `<app-data>/cloudflared/` mirrors `run_lease_root`'s
    // `<app-data>/run/` shape: a per-install cache, not shared across
    // profiles or machines.
    if let Ok(app_data_dir) = app.path().app_data_dir() {
        provider = provider.with_cache_dir(app_data_dir.join("cloudflared"));
    }

    let handle = provider.start(
        LoopbackTarget {
            host: "127.0.0.1".to_string(),
            port: forward_port,
        },
        credential,
        CancellationToken::new(),
    )?;
    let fields = CloudflareTunnelProvider::<KeychainCredentialResolver>::reachability_fields(
        &options.hostname,
    )?;
    // Registered with the provider is all this start proves. Where the
    // hostname leads is not the adapter's to set (see
    // `PublicUrlProvider::origin_binding`), so it is not claimed here; the
    // origin verification watcher reports it.
    log::info!(
        "cloudflared registered a tunnel connection for {}; whether it reaches this console is not yet verified",
        handle.origin
    );
    Ok(Some((fields, provider)))
}

/// Pure reuse decision, split out from `reuse_or_start_ngrok_provider` so it
/// is unit-testable without a real `NgrokProvider` (which needs a live
/// network session to construct meaningfully). `None` for either side means
/// "no tunnel" -- posture off, provider not ngrok, or nothing held yet.
///
/// Reuse requires ALL of:
/// - `remote_access` still selects ngrok, with the SAME endpoint mode and
///   reserved domain the held tunnel was started with (a different mode or
///   domain changes what the tunnel itself must do, which nothing short of a
///   new tunnel can apply).
/// - The console was brought up on the SAME loopback port the held tunnel
///   already forwards to (see `Supervisor::start_on_port` in
///   `start_managed_stack`) -- otherwise the tunnel would keep forwarding to
///   a port nothing is listening on.
fn should_reuse_ngrok_tunnel(
    held_fingerprint: Option<&NgrokFingerprint>,
    held_forward_port: Option<u16>,
    desired_fingerprint: Option<&NgrokFingerprint>,
    forward_port: u16,
) -> bool {
    match (held_fingerprint, held_forward_port, desired_fingerprint) {
        (Some(held), Some(held_port), Some(desired)) => held == desired && held_port == forward_port,
        _ => false,
    }
}

/// How long to wait for the public origin to answer before concluding
/// nothing is there. Short: the ngrok reuse decision runs this synchronously
/// on the bootstrap path before the console can open, and a live tunnel
/// answers in well under a second -- this only needs to be long enough to
/// not misclassify a slow-but-live edge as dead.
const ORIGIN_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// ngrok shows a one-time browser interstitial ("You are about to visit...")
/// to any request whose `User-Agent` looks like a browser, on the free plan
/// -- by design, not a bug (see the ngrok option copy in `remote-access.ts`
/// for the owner-facing note about this). A request FROM this app to its own
/// public origin (the probe below) is not a real visitor and must never be
/// shown that page: the interstitial would stand between the probe and the
/// console's origin-proof answer. This exact header, sent on any request,
/// makes ngrok's edge skip the interstitial and forward straight through.
/// Every other provider ignores an unknown request header, so the probe
/// sends it unconditionally rather than branching on the provider.
const NGROK_SKIP_BROWSER_WARNING_HEADER: &str = "ngrok-skip-browser-warning";
const NGROK_SKIP_BROWSER_WARNING_VALUE: &str = "true";

/// The console route that answers an origin-proof challenge
/// (`apps/console/src/app/api/origin-proof/route.ts`). Served by the console
/// itself, never proxied to the RI: a public origin that reaches the bare RI
/// port is exactly one of the misroutes this must catch.
const ORIGIN_PROOF_PATH: &str = "/api/origin-proof";

/// The console's environment variable holding this process's origin-proof
/// key. Listed in `CONSOLE_RUNTIME_ENV` (`scripts/ensure-console-stack.js`).
const ORIGIN_PROOF_KEY_ENV: &str = "PDPP_ORIGIN_PROOF_KEY";

/// A random key generated once per app process and given only to the
/// console this process starts. It is not a credential: it grants nothing
/// and guards nothing. It lets the console prove "I am the console this
/// process started" in a way an old console on a stale port, the RI, a
/// different DataConnect, or anything that once saw an answer cannot
/// imitate, because the probe sends a fresh challenge every time and the
/// key itself never leaves loopback.
fn origin_proof_key() -> &'static str {
    static KEY: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    KEY.get_or_init(|| {
        let mut bytes = [0_u8; 32];
        // A failed OS RNG leaves the key all zeros. The proof then still
        // identifies "a DataConnect console" but no longer "this one". That
        // weakens the check; it does not make it claim more than it did.
        if let Err(error) = getrandom::fill(&mut bytes) {
            log::warn!("Could not generate the origin-proof key: {error}");
        }
        hex::encode(bytes)
    })
}

/// A random proof generated once per app process, held by the desktop's own
/// window. Unlike `origin_proof_key`, this is authorization material: the
/// console and the RI accept it as proof that a request comes from that
/// window. The "reveal" in its names is from before the app stopped showing
/// its sign-in secret. If the OS RNG fails,
/// startup must fail closed rather than fall back to a predictable value.
fn owner_credential_reveal_proof_key() -> Result<&'static str, String> {
    static KEY: std::sync::OnceLock<Result<String, String>> = std::sync::OnceLock::new();
    KEY.get_or_init(|| {
        let mut bytes = [0_u8; 32];
        getrandom::fill(&mut bytes)
            .map(|()| hex::encode(bytes))
            .map_err(|error| format!("Could not generate the owner credential reveal proof: {error}"))
    })
    .as_deref()
    .map_err(ToString::to_string)
}

/// HMAC-SHA256 (RFC 2104) over `message`, hex-encoded. Written out over the
/// `sha2` crate already in the tree instead of adding an `hmac` dependency
/// for one call; pinned by the RFC 4231 test vector in this file's tests.
/// The console computes the same value with Node's `createHmac`.
fn hmac_sha256_hex(key: &[u8], message: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    const BLOCK: usize = 64;
    let mut block_key = [0_u8; BLOCK];
    if key.len() > BLOCK {
        block_key[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block_key[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    inner.update(block_key.map(|byte| byte ^ 0x36));
    inner.update(message);
    let mut outer = Sha256::new();
    outer.update(block_key.map(|byte| byte ^ 0x5c));
    outer.update(inner.finalize());
    hex::encode(outer.finalize())
}

/// Ask `origin` to prove it is this process's console, and report what
/// answered.
///
/// Provider-neutral: it is an HTTP round trip through whatever the public
/// origin leads to, the same for every provider. That is the point. Two
/// failures were each invisible to an in-process check:
///
/// - ngrok: the SDK's `Forwarder` gives no reliable in-process signal that
///   the edge-side session has died. Its forwarding task only exits when
///   the local tunnel stream closes (`NgrokTunnel::is_forwarding_finished`),
///   but an edge session that silently drops leaves that task running while
///   every public request gets ngrok's `ERR_NGROK_3200` "endpoint is
///   offline" page (reproduced live, 2026-09-20).
/// - Cloudflare: a dashboard-managed tunnel ignores the `--url` the adapter
///   passes, so `cloudflared` stays connected and healthy while the
///   hostname routes to a console port from before a rebuild, answering
///   with some other service's 404 (reproduced live, 2026-09-22).
///
/// The previous check counted any response without an ngrok error header
/// as "reachable", so it passed the second case. Only a fresh challenge
/// answered with this process's key shows that the origin reaches THIS
/// console.
///
/// Redirects are not followed: the proof route never redirects, so a
/// redirect means something else answered (an access gateway, a login
/// page), and its status says more than wherever it led would.
fn probe_public_origin(origin: &str, key: &str) -> crate::remote_access::OriginProbeOutcome {
    use crate::remote_access::OriginProbeOutcome;
    let challenge = {
        let mut bytes = [0_u8; 16];
        let _ = getrandom::fill(&mut bytes);
        hex::encode(bytes)
    };
    let client = match reqwest::blocking::Client::builder()
        .timeout(ORIGIN_PROBE_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
    {
        Ok(client) => client,
        Err(error) => {
            return OriginProbeOutcome::Unreachable {
                reason: format!("could not build an HTTP client: {error}"),
            }
        }
    };
    let url = format!(
        "{}{ORIGIN_PROOF_PATH}?challenge={challenge}",
        origin.trim_end_matches('/')
    );
    let response = match client
        .get(url)
        .header(NGROK_SKIP_BROWSER_WARNING_HEADER, NGROK_SKIP_BROWSER_WARNING_VALUE)
        .send()
    {
        Ok(response) => response,
        Err(error) => {
            return OriginProbeOutcome::Unreachable {
                reason: error_chain(&error.without_url()),
            }
        }
    };
    let status = response.status().as_u16();
    let body = response.text().unwrap_or_default();
    classify_origin_proof(
        status,
        &body,
        &hmac_sha256_hex(key.as_bytes(), challenge.as_bytes()),
    )
}

/// `reqwest`'s own message is only "error sending request"; the cause the
/// owner can act on (DNS, TLS, refused) is further down the source chain.
fn error_chain(error: &dyn std::error::Error) -> String {
    let mut message = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        message.push_str(": ");
        message.push_str(&cause.to_string());
        source = cause.source();
    }
    message
}

/// The pure half of `probe_public_origin`: did the answer carry the proof?
fn classify_origin_proof(
    status: u16,
    body: &str,
    expected_proof: &str,
) -> crate::remote_access::OriginProbeOutcome {
    use crate::remote_access::OriginProbeOutcome;
    if status == 200 && body.trim() == expected_proof {
        OriginProbeOutcome::ReachesThisConsole
    } else {
        OriginProbeOutcome::ReachesSomethingElse { status }
    }
}

/// Decide whether a held ngrok tunnel from a previous run can be reused for
/// this `start_managed_stack` call (see `should_reuse_ngrok_tunnel`), or
/// start a fresh one via `start_ngrok_provider` -- accepting a new random
/// hostname on ngrok's free plan, which is unavoidable whenever the tunnel
/// itself must actually change (no held tunnel, provider/posture turned off,
/// settings changed, the preferred forward port could not be reused, or the
/// held tunnel no longer reaches this console -- see `probe_public_origin`).
fn reuse_or_start_ngrok_provider(
    remote_access: &RemoteAccessConfig,
    held: Option<HeldNgrok>,
    forward_port: u16,
) -> Result<
    Option<(
        crate::remote_access::ReachabilityFields,
        crate::remote_access_ngrok::NgrokProvider<crate::remote_access::KeychainCredentialResolver>,
        NgrokFingerprint,
    )>,
    String,
> {
    let desired_fingerprint = resolve_ngrok_options(remote_access)?
        .as_ref()
        .map(NgrokFingerprint::from_options);

    let reuse_candidate = should_reuse_ngrok_tunnel(
        held.as_ref().map(|held| &held.fingerprint),
        held.as_ref().map(|held| held.forward_port),
        desired_fingerprint.as_ref(),
        forward_port,
    );

    let reuse = reuse_candidate
        && held.as_ref().is_some_and(|held| {
            held.fields
                .reference_origin
                .as_deref()
                .is_some_and(|origin| {
                    probe_public_origin(origin, origin_proof_key())
                        == crate::remote_access::OriginProbeOutcome::ReachesThisConsole
                })
        });

    if reuse {
        let held = held.expect("reuse is only true when held is Some");
        log::info!(
            "Reusing the existing ngrok tunnel at {:?}; forward port {forward_port} is unchanged and the tunnel answered live",
            held.fields.reference_origin
        );
        return Ok(Some((held.fields, held.provider, held.fingerprint)));
    }

    if let Some(mut held) = held {
        if reuse_candidate {
            log::warn!(
                "Held ngrok tunnel at {:?} is unreachable from the public internet; starting a fresh tunnel instead of reusing it",
                held.fields.reference_origin
            );
        } else {
            log::info!("ngrok settings or the forward port changed; starting a fresh tunnel");
        }
        if let Err(error) = crate::remote_access::RemoteAccessProvider::stop(&mut held.provider) {
            log::error!("Failed to stop the previous ngrok tunnel before replacing it: {error}");
        }
    }
    start_ngrok_provider(remote_access, forward_port)
}

/// Persist the outcome of this run's ngrok start attempt -- either the
/// discovered origin (`tunnel_error: None`) or the failure message
/// (`fields` unchanged, `tunnel_error: Some(..)`) -- so the console can read
/// it from the same `RemoteAccessConfig` it already polls, instead of an
/// error that only ever reached the app log.
///
/// The origin half: the NEXT stack restart needs it to start the RI itself
/// with the correct `PDPP_REFERENCE_ORIGIN` / `PDPP_TRUSTED_HOSTS` --
/// required because the RI (unlike the console, which gets the discovered
/// fields for THIS run directly in `start_managed_stack`) already started
/// with empty fields before the tunnel's origin was known (see
/// `start_managed_stack`'s ordering comment) and enforces its allowed-host
/// contract from env parsed once at its own startup
/// (`reachability-contract.ts`). A FRESH ngrok origin on every restart (the
/// free-tier random-hostname case) will still cause one restart per session
/// start, which is inherent to ngrok's free tier, not something this
/// function can fix -- a reserved domain (paid plan) keeps the origin stable
/// across restarts and settles after exactly one.
///
/// The error half: cleared (`None`) as soon as a start succeeds, and written
/// whenever the failure message changes from the last persisted one --
/// including from `None`, so the first failure in a session always writes.
/// A repeat of the SAME message is still a no-op, same as the origin case,
/// so a config-watcher restart that hits the identical failure again
/// (for example TLS passthrough is still on the free plan) does not loop:
/// it costs exactly one extra restart cycle to settle, not a retry storm --
/// the watcher's `current == last_applied` check in
/// `spawn_remote_access_config_watcher` only sees a difference for the
/// restart that FIRST writes the message, not the one after.
fn apply_ngrok_tunnel_outcome(
    app: &AppHandle,
    fields: &crate::remote_access::ReachabilityFields,
    tunnel_error: Option<&str>,
) {
    apply_public_url_tunnel_outcome(app, "ngrok", fields, tunnel_error);
}

/// Persist the outcome of this run's Cloudflare tunnel start attempt in the
/// shared reachability fields consumed by the console.
fn apply_cloudflare_tunnel_outcome(
    app: &AppHandle,
    fields: &crate::remote_access::ReachabilityFields,
    tunnel_error: Option<&str>,
) {
    apply_public_url_tunnel_outcome(app, "Cloudflare", fields, tunnel_error);
}

fn apply_public_url_tunnel_outcome(
    app: &AppHandle,
    provider: &str,
    fields: &crate::remote_access::ReachabilityFields,
    tunnel_error: Option<&str>,
) {
    let current = match load_remote_access_config(app) {
        Ok(config) => config,
        Err(error) => {
            log::error!("Could not read the remote-access config to persist the {provider} tunnel outcome: {error}");
            return;
        }
    };
    if current.lan_paused() {
        return; // A stale public-route observation cannot change a paused LAN preference.
    }
    let tunnel_error = tunnel_error.map(str::to_string);
    if &current.fields == fields && current.tunnel_error == tunnel_error {
        return;
    }
    let updated = RemoteAccessConfig {
        fields: fields.clone(),
        tunnel_error,
        ..current
    };
    if let Err(error) = save_remote_access_config(app, updated) {
        log::error!("Could not persist the {provider} tunnel outcome: {error}");
    }
}

/// Seconds between re-checks that the public origin is still reachable.
///
/// A tunnel is not a fact established once at startup; it is a claim that
/// decays. ngrok's agent can lose its session, the upstream endpoint can be
/// revoked, and the process can keep running throughout -- which is exactly
/// the case where the app used to keep reporting "up" indefinitely.
const ORIGIN_VERIFY_INTERVAL: Duration = Duration::from_secs(60);

/// How old a reading may be before it stops counting as evidence. Two
/// verification intervals, so one missed probe does not flip the status,
/// but a watcher that has actually stopped does. Written into every record
/// (`OriginVerification::stale_after`) so the console decays a reading by
/// the same rule instead of keeping its own copy of the number.
const ORIGIN_VERIFY_STALE_AFTER: u64 = 150;

/// Record an OBSERVATION of the public origin, with the time it was made.
///
/// Before this, the probe's answer was computed and then discarded, and
/// the record that did exist was never read by the console: the app knew
/// whether the tunnel was live and did not say so anywhere the owner could
/// see.
fn record_origin_verification(
    app: &AppHandle,
    origin: &str,
    outcome: crate::remote_access::OriginProbeOutcome,
    binding: crate::remote_access::OriginBinding,
    agent: Option<crate::remote_access::TunnelAgentHealth>,
) {
    let current = match load_remote_access_config(app) {
        Ok(config) => config,
        Err(error) => {
            log::error!(
                "Could not read the remote-access config to record a reachability check: {error}"
            );
            return;
        }
    };
    if current.lan_paused() {
        return; // A stale public-route observation cannot change a paused LAN preference.
    }
    let checked_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or_default();
    let verification = crate::remote_access::OriginVerification {
        origin: origin.to_string(),
        checked_at,
        stale_after: ORIGIN_VERIFY_STALE_AFTER,
        outcome,
        binding,
        agent,
    };
    if current.origin_verified.as_ref() == Some(&verification) {
        return;
    }
    let updated = RemoteAccessConfig {
        origin_verified: Some(verification),
        ..current
    };
    if let Err(error) = save_remote_access_config(app, updated) {
        log::error!("Could not persist the origin reachability check: {error}");
    }
}

/// Read the selected provider's local agent health, if this process holds
/// one. The first runtime caller of either adapter's `health()`; before
/// this, both were reachable only from tests.
///
/// Observe-only and non-blocking: `try_lock`, so a tick that lands during a
/// stack restart reports `None` (no reading) instead of waiting on, or
/// interfering with, the restart. `health()` takes `&mut self` only to poll
/// a join handle or an exit flag; it never stops or restarts anything.
///
/// The two lookups mirror where each adapter's runtime lives today (see
/// `UnifiedRuntimeState::ngrok` and `UnifiedStack::cloudflare_tunnel`);
/// at most one is ever populated, because only one provider is selected.
fn read_tunnel_agent_health(app: &AppHandle) -> Option<crate::remote_access::TunnelAgentHealth> {
    let state = app.try_state::<UnifiedRuntimeState>()?;
    if let Ok(mut held) = state.ngrok.try_lock() {
        if let Some(held) = held.as_mut() {
            return Some(held.provider.health());
        }
    }
    let mut stack = state.stack.try_lock().ok()?;
    stack
        .as_mut()?
        .cloudflare_tunnel
        .as_mut()
        .map(|tunnel| tunnel.health())
}

/// Re-verify the public origin on an interval, so a tunnel that dies after a
/// successful start stops reporting as healthy, and a route that never
/// reached this console is reported instead of assumed.
///
/// Uses `probe_public_origin`, the same check the ngrok reuse path uses, so
/// there is exactly one definition of what reaching the console means. The
/// binding recorded next to it comes from the provider's own
/// `origin_binding()` answer; nothing here branches on the provider.
///
/// Cancellation: this returns as soon as shutdown has been requested, which
/// makes `Quitting` absorbing for this watcher -- it cannot write a fresh
/// "verified just now" record while the stack it describes is being torn
/// down.
pub(crate) fn spawn_origin_verification_watcher(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(ORIGIN_VERIFY_INTERVAL).await;
            if shutdown_has_been_requested(&app) {
                log::debug!("Origin verification watcher stopping: shutdown requested");
                return;
            }
            let Ok(config) = load_remote_access_config(&app) else {
                continue;
            };
            let Some(origin) = config.fields.reference_origin.clone() else {
                continue;
            };
            if origin.trim().is_empty() {
                continue;
            }
            // Only a Public URL provider has a binding to report; any other
            // posture has nothing public to verify.
            let Ok(provider) = crate::remote_access_providers::resolve_public_url_provider(
                &config.posture,
                config.provider.as_deref(),
                config.ngrok.as_ref(),
                config.cloudflare_tunnel.as_ref(),
            ) else {
                continue;
            };
            let binding = provider.origin_binding();
            let agent = read_tunnel_agent_health(&app);
            let probe_app = app.clone();
            let probed = tauri::async_runtime::spawn_blocking(move || {
                let outcome = probe_public_origin(&origin, origin_proof_key());
                (origin, outcome)
            })
            .await;
            let Ok((origin, outcome)) = probed else {
                continue;
            };
            if outcome != crate::remote_access::OriginProbeOutcome::ReachesThisConsole {
                log::warn!(
                    "Public origin {origin} did not prove it reaches this console ({outcome:?}); \
                     reported as such rather than assumed up"
                );
            }
            record_origin_verification(&probe_app, &origin, outcome, binding, agent);
        }
    });
}

/// Has a shutdown been requested? Used to make `Quitting` absorbing for the
/// background watchers, which otherwise keep running (and can keep acting on
/// the stack) for the whole shutdown budget.
pub(crate) fn shutdown_has_been_requested(app: &AppHandle) -> bool {
    app.try_state::<UnifiedRuntimeState>()
        .and_then(|state| {
            state
                .shutdown
                .lock()
                .ok()
                .map(|shutdown| shutdown.requested || shutdown.complete)
        })
        .unwrap_or(false)
}

// Serialize the decision and publication with the shutdown request. A
// rejected handoff retains ownership and stops its handles outside the lock.
fn settle_managed_start<T, R>(
    shutdown: &Mutex<ShutdownState>,
    started: T,
    publish: impl FnOnce(&mut Option<T>) -> Result<R, String>,
    stop: impl FnOnce(T),
) -> Result<R, String> {
    let mut pending = Some(started);
    let result = (|| {
        let shutdown = shutdown
            .lock()
            .map_err(|_| "Unified shutdown state is poisoned".to_string())?;
        if shutdown.requested || shutdown.complete {
            return Err("Unified sidecar startup cancelled by shutdown".to_string());
        }
        publish(&mut pending)
    })();
    if let Some(rejected) = pending {
        stop(rejected);
    }
    result
}

fn publish_managed_start(
    app: &AppHandle,
    started: ManagedStackStart,
) -> Result<(String, String, InstallOwnerIdentity), String> {
    let state = app.state::<UnifiedRuntimeState>();
    settle_managed_start(
        &state.shutdown,
        started,
        |pending| {
            let mut stack = state.stack.lock()
                .map_err(|_| "Unified runtime state is poisoned".to_string())?;
            let mut ngrok = state.ngrok.lock()
                .map_err(|_| "Unified tunnel state is poisoned".to_string())?;
            if stack.is_some() {
                return Err("Unified sidecars are already running".to_string());
            }
            let started = pending.take().expect("handoff owns its handles");
            *stack = Some(started.stack);
            if let Some(held) = started.ngrok {
                *ngrok = Some(held);
            }
            Ok((
                started.ri_origin,
                started.console_url,
                InstallOwnerIdentity {
                    sign_in_name: started.install_owner_sign_in_name,
                    sign_in_unavailable: started.install_owner_sign_in_unavailable,
                },
            ))
        },
        |mut rejected| {
            if let Err(error) = rejected.stack.stop() {
                log::error!("Failed to stop unpublished unified sidecars: {error}");
            }
            if let Some(mut held) = rejected.ngrok.take() {
                if let Err(error) = crate::remote_access::RemoteAccessProvider::stop(&mut held.provider) {
                    log::error!("Failed to stop unpublished ngrok tunnel: {error}");
                }
            }
        },
    )
}

fn take_stack(app: &AppHandle) -> Result<Option<UnifiedStack>, String> {
    let state = app.state::<UnifiedRuntimeState>();
    state
        .stack
        .lock()
        .map_err(|_| "Unified runtime state is poisoned".to_string())
        .map(|mut stack| stack.take())
}

fn take_held_ngrok<R: tauri::Runtime>(app: &AppHandle<R>) -> Result<Option<HeldNgrok>, String> {
    let state = app.state::<UnifiedRuntimeState>();
    state
        .ngrok
        .lock()
        .map_err(|_| "Unified runtime state is poisoned".to_string())
        .map(|mut held| held.take())
}

/// Stop and drop any held ngrok tunnel. Only called where the tunnel is
/// actually meant to go away: full app shutdown, startup-error cleanup, and
/// a config-change restart whose new settings require a different tunnel
/// (see `reuse_or_start_ngrok_provider`). A config-change restart that keeps
/// the same provider settings must NOT call this -- that is the whole point
/// of holding the tunnel outside `UnifiedStack`.
fn stop_held_ngrok<R: tauri::Runtime>(app: &AppHandle<R>) {
    match take_held_ngrok(app) {
        Ok(Some(mut held)) => {
            if let Err(error) = crate::remote_access::RemoteAccessProvider::stop(&mut held.provider)
            {
                log::error!("Failed to stop the ngrok tunnel: {error}");
            }
        }
        Ok(None) => {}
        Err(error) => log::error!("Could not read the held ngrok tunnel to stop it: {error}"),
    }
}

/// Why a teardown is happening.
///
/// Teardown used to be five near-identical functions, each of which decided
/// for itself what to spare. The thing they actually differed on was one
/// question -- does the ngrok tunnel survive? -- and that question is a
/// property of the REASON, not of the call site. Naming the reason makes the
/// answer a table (`StopReason::stops_tunnel`) that can be read and tested
/// exhaustively, instead of a decision re-made by hand at every caller.
///
/// The tunnel's lifetime is deliberately longer than the sidecars': it is
/// held outside `UnifiedStack` (see `UnifiedRuntimeState::ngrok`) so a
/// restart can reuse it, because a free-plan tunnel gets a NEW random
/// hostname every time it is restarted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StopReason {
    /// The owner changed remote-access settings, so the sidecars must be
    /// rebuilt with new env. The tunnel is unaffected by this and is the
    /// expensive thing to lose, so it survives for
    /// `reuse_or_start_ngrok_provider` to pick back up.
    ConfigChange,
    /// Bootstrap failed at a step DOWNSTREAM of the tunnel (login, console
    /// readiness, cookie, window creation). Confirmed live, 2026-09-19: such
    /// a failure says nothing about whether the tunnel is healthy, and a
    /// tunnel that just proved itself live is exactly the one the liveness
    /// probe is designed to reuse -- so it survives.
    BootstrapFailed,
    /// A vault/database-key attempt failed. Unlike `BootstrapFailed`, any
    /// tunnel here was started fresh during this very attempt and has not
    /// been adopted by anything, so nothing should survive.
    VaultKeyRejected,
    /// The app is quitting. Nothing survives.
    AppQuit,
}

impl StopReason {
    /// The whole former five-function fork, as data: does the held ngrok
    /// tunnel go away for this reason?
    fn stops_tunnel(self) -> bool {
        match self {
            StopReason::ConfigChange | StopReason::BootstrapFailed => false,
            StopReason::VaultKeyRejected | StopReason::AppQuit => true,
        }
    }
}

/// The one teardown path. Stops the RI and console, and stops the held ngrok
/// tunnel only when `reason` says it should.
///
/// Replaces `stop_stack_and_ngrok`, `stop_stack_keep_ngrok`,
/// `cleanup_managed_stack_on_error` and
/// `cleanup_managed_stack_on_error_keep_ngrok`.
fn teardown(app: &AppHandle, reason: StopReason) -> Result<(), String> {
    let stack = take_stack(app)?;
    teardown_stack(app, reason, stack, None)
}

/// `teardown` for a stack the caller already holds, optionally bounded by a
/// deadline.
///
/// The app-quit path takes the stack itself before spawning (it has to wait
/// for a stack that startup may still be constructing) and must finish inside
/// `UNIFIED_SHUTDOWN_BUDGET`, so it cannot call `teardown` directly. It used
/// to inline its own copy of stop-sidecars-then-stop-tunnel, which made app
/// quit a SIXTH teardown implementation that no `StopReason` covered. Sharing
/// this function keeps the tunnel decision in one place for every reason.
///
/// Generic over the Tauri runtime so tests can drive it with
/// `tauri::test::mock_app()`. Without this the only way to check teardown in
/// a unit test is to re-implement it, and a test that re-implements the
/// logic it checks cannot fail when that logic breaks.
fn teardown_stack<R: tauri::Runtime>(
    app: &AppHandle<R>,
    reason: StopReason,
    stack: Option<UnifiedStack>,
    deadline: Option<std::time::Instant>,
) -> Result<(), String> {
    let result = stack.map_or(Ok(()), |mut stack| match deadline {
        Some(deadline) => stack.stop_until(deadline),
        None => stack.stop(),
    });
    crate::commands::release_browser_surface_host_leases(app);
    if reason.stops_tunnel() {
        stop_held_ngrok(app);
    }
    result
}

#[cfg(test)]
pub(crate) fn teardown_config_change_without_stack_for_test<R: tauri::Runtime>(
    app: &AppHandle<R>,
) -> Result<(), String> {
    teardown_stack(app, StopReason::ConfigChange, None, None)
}

/// `teardown` for the startup-error paths, which are no-ops when the stack
/// is not ours to stop (attach mode) and which log rather than propagate.
fn teardown_managed_on_error(app: &AppHandle, managed: bool, reason: StopReason) {
    if managed {
        if let Err(error) = teardown(app, reason) {
            log::error!("Failed to clean up unified sidecars after startup error: {error}");
        }
    }
}

fn mark_shutdown_complete(app: &AppHandle) {
    if let Ok(mut shutdown) = app.state::<UnifiedRuntimeState>().shutdown.lock() {
        shutdown.complete = true;
    } else {
        log::error!("Unified shutdown state was poisoned before completion");
    }
}

enum ShutdownRequest {
    Start,
    Pending,
    Complete,
}

fn startup_is_in_progress(app: &AppHandle) -> bool {
    app.try_state::<UnifiedRuntimeState>()
        .is_some_and(|state| state.stack_start_gate.try_lock().is_err())
}

fn begin_background_shutdown(app: &AppHandle, initial_stack: Option<UnifiedStack>, exit_code: i32) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let deadline = std::time::Instant::now() + UNIFIED_SHUTDOWN_BUDGET;
        let stack = initial_stack.or_else(|| {
            while std::time::Instant::now() < deadline && startup_is_in_progress(&app) {
                if let Ok(Some(stack)) = take_stack(&app) {
                    return Some(stack);
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            take_stack(&app).ok().flatten()
        });

        let result = teardown_stack(&app, StopReason::AppQuit, stack, Some(deadline));
        match result {
            Ok(()) => log::info!("Unified shutdown finished within its budget"),
            Err(error) => log::error!("Unified shutdown finished with errors: {error}"),
        }
        set_status(&app, UnifiedStatus::Stopped);
        mark_shutdown_complete(&app);
        log::info!("Unified app exit is now allowed");
        app.exit(exit_code);
    });
}

/// Hide every visible webview window immediately.
///
/// Tauri's `ExitRequested` handler calls `prevent_exit()` while the sidecar
/// stack winds down in the background (up to `UNIFIED_SHUTDOWN_BUDGET`), so
/// the OS process keeps running for that whole window. Without this, the
/// window(s) stay on screen — visible but unresponsive to close — for the
/// full shutdown budget, which reads as a hang even though nothing is
/// actually stuck. Hiding here is a UI-perception fix only: it does not
/// touch the SIGTERM/SIGKILL escalation or shutdown budget in
/// `process_supervisor.rs`, which still run to completion in the
/// background.
///
/// This is this app's own design choice, not a copy of an industry norm —
/// researched prior art was mixed/negative on "hide immediately, clean up
/// silently" as a general pattern (Docker Desktop shows a visible blocking
/// "Turning off the Docker Engine" screen on quit; VS Code's extension-host
/// shutdown is a documented *visible* hang, not a hide-first design; NN/G's
/// guidance for 8-10s waits is to show a progress indicator, not hide the
/// UI). What does apply here: this app keeps a tray icon after the window
/// disappears, so hiding reads as "gone to tray", the same mental model
/// Electron's `before-quit`/`will-quit` cleanup idiom and Signal Desktop's
/// close-to-tray handler both rely on (hide first, then the process does
/// its own async teardown). See
/// ai/research/desktop-app-packaging/quit-window-hide-vs-progress-indicator-2026.md
/// for the full sourced findings and why this repo departs from the NN/G
/// default recommendation.
fn hide_all_windows(app: &AppHandle) {
    for (label, window) in app.webview_windows() {
        if let Err(error) = window.hide() {
            log::warn!("Failed to hide window '{label}' during shutdown: {error}");
        }
    }
}

pub(crate) fn request_shutdown(app: &AppHandle, exit_code: i32) -> bool {
    let state = app.state::<UnifiedRuntimeState>();
    let request = state
        .shutdown
        .lock()
        .map(|mut shutdown| {
            if shutdown.complete {
                return ShutdownRequest::Complete;
            }
            if shutdown.requested {
                return ShutdownRequest::Pending;
            }
            shutdown.requested = true;
            ShutdownRequest::Start
        })
        .unwrap_or(ShutdownRequest::Pending);
    match request {
        ShutdownRequest::Complete => return false,
        ShutdownRequest::Pending => return true,
        ShutdownRequest::Start => {}
    }

    // Hide immediately so the app disappears from the user's perspective
    // right away, even though the background stop below can still take up
    // to UNIFIED_SHUTDOWN_BUDGET to finish (see hide_all_windows doc comment).
    hide_all_windows(app);

    log::info!("Unified shutdown requested; stopping managed sidecars asynchronously");
    let initial_stack = take_stack(app).ok().flatten();
    if initial_stack.is_none() && !startup_is_in_progress(app) {
        log::info!("No managed unified sidecars are running; allowing app exit");
        mark_shutdown_complete(app);
        return false;
    }

    // Set after the early-return above: that path exits immediately with
    // nothing to wait on, so there is nothing for a "Quitting…" status to
    // usefully describe. Only the real up-to-UNIFIED_SHUTDOWN_BUDGET wait
    // below gets the indicator.
    set_status(app, UnifiedStatus::Quitting);
    begin_background_shutdown(app, initial_stack, exit_code);
    true
}

/// Exit-time diagnostic. Despite its former name (`cleanup`) this tears
/// nothing down -- it only asserts that the asynchronous shutdown started by
/// `request_shutdown` actually finished before the process exited.
pub(crate) fn assert_stack_released_at_exit(app: &AppHandle) {
    let stack_still_registered = app
        .state::<UnifiedRuntimeState>()
        .stack
        .lock()
        .map(|stack| stack.is_some())
        .unwrap_or(true);
    if stack_still_registered {
        log::error!("Unified exit reached before asynchronous sidecar shutdown completed");
    }
}

fn open_log_file(app: &AppHandle) -> Result<(), String> {
    let log_dir = app
        .path()
        .app_log_dir()
        .map_err(|error| format!("Failed to resolve DataConnect log directory: {error}"))?;
    fs::create_dir_all(&log_dir)
        .map_err(|error| format!("Failed to create DataConnect log directory: {error}"))?;
    let log_file = log_dir.join("DataConnect.log");
    if !log_file.exists() {
        fs::File::create(&log_file)
            .map_err(|error| format!("Failed to create DataConnect log file: {error}"))?;
    }
    open::that_detached(log_file).map_err(|error| format!("Failed to open log file: {error}"))
}

#[tauri::command]
pub(crate) fn show_startup_recovery_log(window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != RECOVERY_WINDOW_LABEL {
        return Err("Open the DataConnect recovery window to show the log.".into());
    }
    open_log_file(window.app_handle())
}

/// Resolve the unified SQLite database path -- the same
/// `<app-data-dir>/unified/pdpp.sqlite` path every one of `ri_environment`,
/// `start_managed_stack`, and `load_bootstrap_secrets` needs, pulled into one
/// place so the recovery-key command/watcher (`commands/recovery_key.rs`) can
/// resolve it identically without re-deriving the join by hand.
/// Where run leases live: `<app-data>/run/<label>.json`.
///
/// Resolved from the same `app_data_dir()` every other piece of app state
/// uses, so a lease is per-install and travels with the data it describes.
pub(crate) fn run_lease_root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|error| format!("Failed to resolve DataConnect app-data directory: {error}"))
}

/// Keeps one run lease in step with a supervised child.
///
/// The supervisor restarts children on its own, so this republishes on every
/// spawn (each restart is a new pid) and revokes when the supervisor finally
/// stops. A lease that outlives its process is not dangerous -- the reaper
/// verifies the pid's identity before acting -- but it is noise, and a lease
/// that is missing while the process runs is a real orphan risk.
struct RunLeaseObserver {
    /// `None` when the app-data directory could not be resolved. The
    /// observer then does nothing rather than failing the spawn: a missing
    /// lease costs cleanup on a later boot, a failed start costs the owner
    /// their session.
    app_data_dir: Option<PathBuf>,
    owner_pid: i32,
    owner_started_at_ticks: u64,
}

impl RunLeaseObserver {
    fn new(app: &AppHandle) -> Self {
        let owner_pid = std::process::id() as i32;
        let app_data_dir = run_lease_root(app)
            .inspect_err(|error| {
                log::warn!("Run leases are disabled for this session: {error}");
            })
            .ok();
        Self {
            app_data_dir,
            owner_pid,
            owner_started_at_ticks: crate::run_lease::process_start_ticks(owner_pid).unwrap_or(0),
        }
    }
}

impl crate::commands::process_supervisor::ProcessObserver for RunLeaseObserver {
    fn spawned(&self, label: &str, pid: u32, pgid: Option<i32>, port: u16) {
        let Some(app_data_dir) = self.app_data_dir.as_deref() else {
            return;
        };
        let pid = pid as i32;
        // Read the child's own start time rather than trusting "now": the
        // reaper compares this exact value to decide whether a pid still
        // belongs to us, so it has to come from the same source
        // (/proc/<pid>/stat) the reaper will read later.
        let Some(started_at_ticks) = crate::run_lease::process_start_ticks(pid) else {
            log::warn!(
                "Could not read the start time of '{label}' (pid {pid}); skipping its run lease"
            );
            return;
        };
        let lease = crate::run_lease::RunLease {
            label: label.to_string(),
            pid,
            pgid,
            started_at_ticks,
            owner_pid: self.owner_pid,
            owner_started_at_ticks: self.owner_started_at_ticks,
            boot_id: crate::run_lease::current_boot_id(),
            port: Some(port),
        };
        if let Err(error) = lease.publish(app_data_dir) {
            // A missing lease costs cleanup on a later boot; it does not stop
            // this session working, so it must not fail the spawn.
            log::warn!("Failed to publish the run lease for '{label}': {error}");
        }
    }

    fn reaped(&self, label: &str) {
        let Some(app_data_dir) = self.app_data_dir.as_deref() else {
            return;
        };
        if let Err(error) = crate::run_lease::RunLease::revoke(app_data_dir, label) {
            log::warn!("Failed to revoke the run lease for '{label}': {error}");
        }
    }
}

/// Label for the `cloudflared` child's run lease.
///
/// `cloudflared` is the only Public URL provider that spawns an OS process:
/// ngrok is an embedded Rust SDK whose tunnel dies with this process's own
/// threads, so it has nothing to orphan and needs no lease.
pub(crate) const CLOUDFLARED_LEASE_LABEL: &str = "cloudflared";

/// Adapts the cloudflared provider's start/stop hook onto the same run-lease
/// machinery the supervised sidecars use.
struct CloudflaredLeaseObserver {
    lease: RunLeaseObserver,
}

impl crate::remote_access_cloudflare::CloudflaredLeaseHook for CloudflaredLeaseObserver {
    fn started(&self, pid: u32, pgid: Option<i32>, forwarded_port: u16) {
        use crate::commands::process_supervisor::ProcessObserver;
        // `forwarded_port` is the console's port, not a port cloudflared
        // binds itself; recorded for diagnosis only, and the reaper never
        // kills by port.
        self.lease
            .spawned(CLOUDFLARED_LEASE_LABEL, pid, pgid, forwarded_port);
    }

    fn stopped(&self) {
        use crate::commands::process_supervisor::ProcessObserver;
        self.lease.reaped(CLOUDFLARED_LEASE_LABEL);
    }
}

/// Reap sidecars left behind by app sessions that died without cleaning up.
///
/// Runs once at startup, BEFORE any sidecar is spawned, so a port an orphan
/// was holding is free by the time this session asks for one. Never kills a
/// process belonging to a live session -- see `run_lease::decide`.
pub(crate) fn reap_orphans_from_dead_sessions(app: &AppHandle) {
    let Ok(app_data_dir) = run_lease_root(app) else {
        log::warn!("Could not resolve the app-data directory; skipping orphan reaping");
        return;
    };
    let decisions = crate::run_lease::reap_orphans(&app_data_dir, std::process::id() as i32);
    let reaped = decisions
        .iter()
        .filter(|(_, decision)| matches!(decision, crate::run_lease::ReapDecision::Reaped { .. }))
        .count();
    if reaped > 0 {
        log::info!("Reaped {reaped} orphaned sidecar(s) left by earlier app sessions");
    }
}

pub(crate) fn unified_database_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Failed to resolve DataConnect app-data directory: {error}"))?
        .join(UNIFIED_DB_DIRECTORY)
        .join(UNIFIED_DB_FILE))
}

/// Local secrets/config the sidecars need before they can start: the owner
/// password plus (when managed, not attach mode) the database and
/// credential encryption keys and the remote-access config. Loaded together
/// because every one of them is a synchronous OS keychain (D-Bus
/// secret-service on Linux) or filesystem call -- see
/// owner_credential::load_startup_secrets, which reads the startup keychain
/// item or loads the app-data fallback files.
struct BootstrapSecrets {
    password: String,
    owner_password_source: OwnerPasswordSource,
    remote_access: RemoteAccessConfig,
    credential_encryption_key: Option<String>,
    database_encryption_key: Option<String>,
}

#[derive(Clone, Copy)]
pub(crate) enum OwnerPasswordSource {
    Configured,
    DesktopGenerated,
}

/// The remote-access settings for this start. Settings that cannot be read
/// must not keep the whole app from opening: it then starts with remote access
/// off. The file stays as it is, because the server counts it as on until the
/// owner turns remote access off in Settings.
fn remote_access_config_or_off(
    loaded: Result<RemoteAccessConfig, String>,
    tell_owner: impl FnOnce(),
) -> RemoteAccessConfig {
    loaded.unwrap_or_else(|error| {
        log::error!("Starting with remote access off: {error}");
        tell_owner();
        off_remote_access_config()
    })
}

fn remote_access_config_for_start(app: &AppHandle) -> RemoteAccessConfig {
    // The stack can start many times in one run of the app. Say it once.
    static TOLD: std::sync::Once = std::sync::Once::new();
    remote_access_config_or_off(load_remote_access_config(app), || {
        TOLD.call_once(|| {
            if let Err(error) = app
                .notification()
                .builder()
                .title("Remote access is off")
                .body("DataConnect couldn’t read its remote access settings. If you use remote access, turn it on again in Settings.")
                .show()
            {
                log::warn!("Failed to show the remote access notification: {error}");
            }
        });
    })
}

/// Load `BootstrapSecrets` synchronously. Must run inside spawn_blocking:
/// every call here can block on a D-Bus round trip to the OS keychain
/// (gnome-keyring/kwallet via the `keyring` crate's secret-service backend)
/// or on disk I/O, none of which should run inline on a Tokio worker thread
/// borrowed from the shared async runtime.
///
/// Preserve the failure type so bootstrap can offer the appropriate recovery.
fn load_bootstrap_secrets(
    app: &AppHandle,
    attach_mode: bool,
) -> Result<BootstrapSecrets, DatabaseKeyError> {
    let remote_access = if attach_mode {
        off_remote_access_config()
    } else {
        remote_access_config_for_start(app)
    };
    let credential_path = owner_credential_path(app).map_err(DatabaseKeyError::Other)?;
    let (stored_credential, credential_encryption_key, database_encryption_key) = if attach_mode {
        let owner = load_or_create_owner_credential(&credential_path)
            .map_err(DatabaseKeyError::StartupSecrets)?;
        (owner, None, None)
    } else {
        let database_path = unified_database_path(app).map_err(DatabaseKeyError::Other)?;
        let secrets = load_startup_secrets(&credential_path, &database_path)?;
        (
            secrets.owner,
            Some(secrets.credential_key),
            Some(secrets.database_key),
        )
    };
    let configured_password = configured_owner_password();
    let owner_password_source = if configured_password.is_some() {
        OwnerPasswordSource::Configured
    } else {
        OwnerPasswordSource::DesktopGenerated
    };
    let password = configured_password.unwrap_or(stored_credential);

    Ok(BootstrapSecrets {
        password,
        owner_password_source,
        remote_access,
        credential_encryption_key,
        database_encryption_key,
    })
}

#[derive(Debug)]
pub(crate) enum BootstrapFailure {
    Recovery {
        page: RecoveryPage,
        message: String,
    },
    Other {
        message: String,
        kind: StartupFailureKind,
    },
}

impl From<DatabaseKeyError> for BootstrapFailure {
    fn from(error: DatabaseKeyError) -> Self {
        match error {
            DatabaseKeyError::Missing(message) => Self::Recovery {
                page: RecoveryPage::Vault,
                message,
            },
            DatabaseKeyError::StartupSecrets(message) => Self::Recovery {
                page: RecoveryPage::StartupSecrets,
                message,
            },
            DatabaseKeyError::Other(message) => Self::Other {
                message,
                kind: StartupFailureKind::Server,
            },
        }
    }
}

impl From<String> for BootstrapFailure {
    fn from(message: String) -> Self {
        Self::Other {
            message,
            kind: StartupFailureKind::Unknown,
        }
    }
}

fn bootstrap_io_failure(context: &str, error: std::io::Error) -> BootstrapFailure {
    let kind = if error.kind() == std::io::ErrorKind::StorageFull {
        StartupFailureKind::DiskFull
    } else {
        StartupFailureKind::Unknown
    };
    BootstrapFailure::at(kind, format!("{context}: {error}"))
}

impl BootstrapFailure {
    fn at(kind: StartupFailureKind, message: String) -> Self {
        Self::Other { message, kind }
    }
}

/// What a launch attached to a saved server does, from the session check.
#[derive(Debug, PartialEq, Eq)]
enum AttachedStartup {
    OpenConsole {
        session: String,
    },
    /// Open the attach window to pair again. Never retried on its own.
    /// `forget_session` only when a stored session was read and the server
    /// refused it: a locked keychain must not lose the pairing.
    PairAgain {
        prefill: crate::attach_window::AttachPrefill,
        forget_session: bool,
    },
    /// Keep the pairing; show the error and Disconnect.
    Unreachable {
        prefill: crate::attach_window::AttachPrefill,
        error: String,
    },
    /// Something other than the pinned server answered and nothing was sent.
    /// Keeps the pairing record and the stored session.
    IdentityChanged {
        prefill: crate::attach_window::AttachPrefill,
    },
}

fn attached_startup(
    origin: &str,
    pinned_id: Option<String>,
    launch: crate::attach::AttachedLaunch,
    had_session: bool,
) -> AttachedStartup {
    use crate::attach::AttachedLaunch;
    use crate::attach_window::AttachPrefill;
    let prefill = |notice: String| AttachPrefill {
        input: Some(origin.to_string()),
        notice: Some(notice),
        identity_changed: None,
    };
    match launch {
        AttachedLaunch::OpenConsole { session } => AttachedStartup::OpenConsole { session },
        AttachedLaunch::PairAgain { notice } => AttachedStartup::PairAgain {
            prefill: prefill(notice),
            forget_session: had_session,
        },
        AttachedLaunch::Unreachable { message } => AttachedStartup::Unreachable {
            prefill: prefill(message.clone()),
            error: message,
        },
        AttachedLaunch::IdentityChanged { answering } => AttachedStartup::IdentityChanged {
            prefill: AttachPrefill {
                input: Some(origin.to_string()),
                notice: None,
                identity_changed: Some(crate::attach_window::IdentityChanged {
                    pinned_id,
                    answering_id: answering,
                }),
            },
        },
    }
}

/// The session side of an attached launch, without a window: keep a session
/// the previous process handed over, check the stored session, and delete
/// it when the server ended it.
async fn resolve_attached_startup(
    attachment: &crate::attach::Attachment,
    keychain: &dyn crate::attach::SessionStore,
    memory: &dyn crate::attach::SessionStore,
    handed_off: Option<String>,
) -> AttachedStartup {
    use crate::attach::SessionLookup;
    let origin = attachment.origin.as_str();
    if let Some(session) = handed_off {
        let _ = memory.save(origin, &session);
    }
    let lookup = crate::attach::load_session(keychain, memory, origin);
    let had_session = matches!(lookup, SessionLookup::Found(_));
    let launch =
        crate::attach::decide_attached_launch(origin, attachment.server_key.as_deref(), lookup)
            .await;
    let startup = attached_startup(origin, attachment.server_id(), launch, had_session);
    if let AttachedStartup::PairAgain {
        forget_session: true,
        ..
    } = &startup
    {
        if let Err(error) = crate::attach::forget_session(keychain, memory, origin) {
            log::warn!("Could not delete the ended attach session: {error}");
        }
    }
    startup
}

/// Launch attached to a saved server: no local sidecars and no local owner
/// password. The stored session becomes the console cookie.
async fn open_saved_attachment(
    app: &AppHandle,
    attachment: crate::attach::Attachment,
    should_show: bool,
    preserved_path: Option<String>,
) -> Result<(), BootstrapFailure> {
    let startup = resolve_attached_startup(
        &attachment,
        &crate::attach::KeychainSessionStore,
        crate::attach::process_memory_store(),
        crate::attach::take_handed_off_session(),
    )
    .await;
    let origin = attachment.origin;
    match startup {
        AttachedStartup::OpenConsole { session } => {
            finish_bootstrap(
                app,
                OwnerSignIn::Session(session),
                origin.clone(),
                origin,
                false,
                should_show,
                "",
                preserved_path,
                None,
            )
            .await
        }
        AttachedStartup::PairAgain {
            prefill,
            forget_session,
        } => {
            log::warn!("The pairing with {origin} ended; asking the owner to pair again");
            if forget_session {
                crate::attach_window::forget_console_session_cookie(app, &origin).await;
            }
            set_status(app, UnifiedStatus::NeedsPairing);
            crate::attach_window::open_attach_window(app, prefill);
            close_startup_window(app);
            Ok(())
        }
        AttachedStartup::IdentityChanged { prefill } => {
            log::error!("The server at {origin} did not prove its pinned identity; sent nothing");
            // The console cookie of this server is not trusted either.
            crate::attach_window::forget_console_session_cookie(app, &origin).await;
            set_status(app, UnifiedStatus::NeedsPairing);
            crate::attach_window::open_attach_window(app, prefill);
            close_startup_window(app);
            Ok(())
        }
        AttachedStartup::Unreachable { prefill, error } => {
            crate::attach_window::show_notification(
                app,
                "DataConnect cannot reach the server",
                &error,
            );
            set_status(app, UnifiedStatus::NeedsPairing);
            crate::attach_window::open_attach_window(app, prefill);
            close_startup_window(app);
            Ok(())
        }
    }
}

fn spawn_console_bootstrap(app: AppHandle, should_show: bool, retry: bool) {
    tauri::async_runtime::spawn(async move {
        let boot_app = app.clone();
        bootstrap_and_open_console(&app, retry, |preserved_path| {
            bootstrap_and_open_console_with_stack_guard(boot_app, should_show, preserved_path, None)
        })
        .await;
    });
}

async fn bootstrap_and_open_console<Fut>(
    app: &AppHandle,
    retry: bool,
    bootstrap: impl FnOnce(Option<String>) -> Fut,
)
where
    Fut: std::future::Future<Output = Result<(), BootstrapFailure>>,
{
    let start_gate = app.state::<UnifiedRuntimeState>().stack_start_gate.clone();
    let attempt = || async {
        if shutdown_has_been_requested(app) {
            return;
        }
        if retry
            && (unified_status(app) != UnifiedStatus::Error
                || matches!(startup_failure(app), None | Some(StartupFailureKind::Recovery(_))))
        {
            return;
        }
        if let Err(error) = set_console_initialized(app, false) {
            handle_bootstrap_failure(
                app,
                "Opening DataConnect",
                BootstrapFailure::at(StartupFailureKind::Window, error),
            );
            return;
        }
        let preserved_path = console_path_before_restart(app);
        set_status(app, UnifiedStatus::Starting);
        if let Err(failure) = bootstrap(preserved_path).await {
            handle_bootstrap_failure(app, "Opening DataConnect", failure);
        }
    };
    if retry {
        with_stack_start_gate(start_gate, attempt).await;
    } else if try_with_stack_start_gate(start_gate, attempt).await.is_err() {
        log::debug!("Ignoring duplicate unified stack bootstrap while one is in flight");
    }
}

async fn bootstrap_and_open_console_with_stack_guard(
    app: AppHandle,
    should_show: bool,
    preserved_path: Option<String>,
    owner_session_reset: Option<OwnerSessionReset>,
) -> Result<(), BootstrapFailure> {
    if let Ok(mut failure) = app.state::<UnifiedRuntimeState>().startup_failure.lock() {
        *failure = None;
    }

    if let crate::attach::AttachTarget::Saved(attachment) = crate::attach::current_target() {
        return open_saved_attachment(&app, attachment, should_show, preserved_path).await;
    }

    let attach = attach_mode();
    // Attach mode starts no stack, so it can carry out no restart request.
    let (owner_session_reset, stack_restart_request_id) = if attach {
        (owner_session_reset, None)
    } else {
        owner_session_reset_for_start(&app, owner_session_reset)
    };

    let secrets_app = app.clone();
    let BootstrapSecrets {
        password,
        owner_password_source,
        remote_access,
        credential_encryption_key,
        database_encryption_key,
    } = tokio::task::spawn_blocking(move || load_bootstrap_secrets(&secrets_app, attach))
        .await
        .map_err(|error| BootstrapFailure::Other {
            message: format!("Bootstrap secrets task failed: {error}"),
            kind: StartupFailureKind::Server,
        })?
        .map_err(BootstrapFailure::from)?;

    let (ri_origin, console_url, managed, install_owner_identity) = if attach_mode() {
        let reference_status = attach_reference_server(app.clone()).await?;
        let ri_origin = reference_status
            .origin
            .ok_or_else(|| "Reference server reported ready without an origin".to_string())?;
        (
            ri_origin,
            configured_console_url()?,
            false,
            InstallOwnerIdentity::default(),
        )
    } else {
        let password_for_sidecar = password.clone();
        let credential_encryption_key_for_sidecar =
            credential_encryption_key.clone().ok_or_else(|| {
                "Unified RI credential encryption key was not provisioned".to_string()
            })?;
        let database_encryption_key_for_sidecar = database_encryption_key
            .clone()
            .ok_or_else(|| "Unified RI database encryption key was not provisioned".to_string())?;
        let app_for_sidecars = app.clone();
        let remote_access_for_sidecars = remote_access.clone();
        let held_ngrok = take_held_ngrok(&app)?;
        let (ri_origin, console_url, identity) = tokio::task::spawn_blocking(move || {
            let result = start_managed_stack(
                &app_for_sidecars,
                &password_for_sidecar,
                owner_password_source,
                &credential_encryption_key_for_sidecar,
                &database_encryption_key_for_sidecar,
                &remote_access_for_sidecars,
                held_ngrok,
                owner_session_reset,
            )?;
            publish_managed_start(&app_for_sidecars, result).map_err(BootstrapFailure::from)
        })
        .await
        .map_err(|error| format!("Unified sidecar startup task failed: {error}"))??;
        (ri_origin, console_url, true, identity)
    };

    finish_bootstrap(
        &app,
        owner_sign_in(&password, &install_owner_identity),
        ri_origin,
        console_url,
        managed,
        should_show,
        &remote_access.fields.trusted_hosts,
        preserved_path,
        stack_restart_request_id,
    )
    .await
}

/// How `finish_bootstrap` opens the Console: sign in to the local RI with the
/// owner password, use a saved pairing's session, or require ordinary sign-in.
enum OwnerSignIn<'a> {
    Password {
        password: &'a str,
        sign_in_name: Option<&'a str>,
    },
    Session(String),
    Required,
}

fn owner_sign_in<'a>(password: &'a str, identity: &'a InstallOwnerIdentity) -> OwnerSignIn<'a> {
    if identity.sign_in_unavailable {
        OwnerSignIn::Required
    } else {
        OwnerSignIn::Password {
            password,
            sign_in_name: identity.sign_in_name.as_deref(),
        }
    }
}

fn should_open_recovery_password_window(identity: &InstallOwnerIdentity) -> bool {
    !identity.sign_in_unavailable
}

/// The shared tail of bootstrap once an RI origin and console URL exist,
/// regardless of whether they came from the normal managed-stack/attach path
/// above or from the recovery window's `import_database_encryption_recovery_code`
/// command retrying `start_managed_stack` with a just-verified candidate key.
/// Owner login, console readiness, session cookie, runtime state, and the
/// console window itself all happen here exactly once so the two callers
/// can't drift.
///
/// `trusted_hosts` mirrors `ri_readiness_host_header`'s contract: once a
/// public origin is configured, the reference server's own login route
/// enforces the same trusted-Host allowlist its readiness probe does, so
/// this login call -- also dialed over loopback -- must present a Host the
/// server already trusts. Empty (posture off, or no origin discovered yet)
/// sends whatever the URL's own authority implies, same as before.
///
/// Every failure branch below tears down with `StopReason::BootstrapFailed`,
/// which spares the tunnel: by this point in bootstrap the RI/console
/// sidecars (and any ngrok tunnel) already started, so a failure here --
/// login, console readiness, window creation -- is downstream of the tunnel
/// and says nothing about whether the tunnel itself is healthy. See
/// `StopReason`'s doc comment for the live incident this fixes.
async fn finish_bootstrap(
    app: &AppHandle,
    sign_in: OwnerSignIn<'_>,
    ri_origin: String,
    console_url: String,
    managed: bool,
    should_show: bool,
    trusted_hosts: &str,
    preserved_path: Option<String>,
    stack_restart_request_id: Option<u64>,
) -> Result<(), BootstrapFailure> {
    if let Err(error) = set_console_initialized(app, false) {
        teardown_managed_on_error(app, managed, StopReason::BootstrapFailed);
        return Err(BootstrapFailure::at(StartupFailureKind::Window, error));
    }
    let host_header = ri_readiness_host_header(trusted_hosts);
    let ri_origin_for_state = ri_origin.clone();
    let requires_sign_in = matches!(&sign_in, OwnerSignIn::Required);
    let session_cookie = match sign_in {
        OwnerSignIn::Password {
            password,
            sign_in_name,
        } => match login_reference_server_with_password_and_host(
            ri_origin,
            password,
            host_header.as_deref(),
            Some(DESKTOP_OWNER_SESSION_LABEL),
            sign_in_name,
        )
        .await
        {
            Ok(login) => Some(login.session_cookie),
            Err(error) => {
                teardown_managed_on_error(app, managed, StopReason::BootstrapFailed);
                return Err(BootstrapFailure::at(StartupFailureKind::SignIn, error));
            }
        },
        OwnerSignIn::Session(session) => Some(session),
        OwnerSignIn::Required => None,
    };

    // A slow console is not a broken console. This retries with backoff for
    // the whole `CONSOLE_TOTAL_WAIT_BUDGET` and only reaches teardown once
    // waiting provably cannot help -- the sidecars are gone, or the budget
    // is spent. See `wait_for_console_with_retry`.
    if let Err(error) = wait_for_console_with_retry(
        &console_url,
        || managed_stack_is_registered(app, managed),
        CONSOLE_TOTAL_WAIT_BUDGET,
        CONSOLE_WAIT_TIMEOUT,
    )
    .await
    {
        teardown_managed_on_error(app, managed, StopReason::BootstrapFailed);
        return Err(BootstrapFailure::at(StartupFailureKind::Console, error));
    }

    let console_origin = console_url
        .parse()
        .map_err(|error| format!("Invalid console URL: {error}"));
    let console_origin = match console_origin {
        Ok(origin) => origin,
        Err(error) => {
            teardown_managed_on_error(app, managed, StopReason::BootstrapFailed);
            return Err(BootstrapFailure::at(StartupFailureKind::Console, error));
        }
    };
    let owner_cookie = match session_cookie.as_deref() {
        Some(session) => match owner_session_cookie(&console_origin, session) {
            Ok(cookie) => Some(cookie),
            Err(error) => {
                teardown_managed_on_error(app, managed, StopReason::BootstrapFailed);
                return Err(BootstrapFailure::at(StartupFailureKind::Window, error));
            }
        },
        None => None,
    };
    let reveal_cookie = if managed && !requires_sign_in {
        match owner_credential_reveal_proof_key().and_then(|proof| owner_credential_reveal_cookie(&console_origin, proof)) {
            Ok(cookie) => Some(cookie),
            Err(error) => {
                teardown_managed_on_error(app, managed, StopReason::BootstrapFailed);
                return Err(BootstrapFailure::at(StartupFailureKind::Window, error));
            }
        }
    } else {
        None
    };
    let state_update = (|| -> Result<(), String> {
        let state = app.state::<UnifiedRuntimeState>();
        *state
            .console_origin
            .lock()
            .map_err(|_| "Unified runtime state is poisoned".to_string())? = Some(console_url);
        *state
            .ri_origin
            .lock()
            .map_err(|_| "Unified runtime state is poisoned".to_string())? =
            Some(ri_origin_for_state);
        *state
            .session_cookie
            .lock()
            .map_err(|_| "Unified runtime state is poisoned".to_string())? = session_cookie;
        Ok(())
    })();
    if let Err(error) = state_update {
        teardown_managed_on_error(app, managed, StopReason::BootstrapFailed);
        return Err(BootstrapFailure::from(error));
    }

    let console_origin_for_health_watch = console_origin.to_string();
    // `console_origin` is the bare, freshly-resolved origin this process
    // just started listening on -- see `console_url_preserving_path`'s doc
    // comment for why the navigation target's scheme/host/port must ALWAYS
    // come from here and never from `preserved_path`.
    let navigate_to = if requires_sign_in {
        owner_login_url(&console_origin)
    } else {
        console_url_preserving_path(&console_origin, preserved_path.as_deref())
    };
    let mut cookies = owner_cookie.into_iter().collect::<Vec<_>>();
    if let Some(cookie) = reveal_cookie {
        cookies.push(cookie);
    }
    let authentication = if requires_sign_in {
        ConsoleAuthentication::ordinary_login()
    } else {
        ConsoleAuthentication::with_cookies(cookies)
    };

    if let Err(error) = create_or_update_console_window(app, navigate_to, authentication, should_show).await {
        teardown_managed_on_error(app, managed, StopReason::BootstrapFailed);
        return Err(BootstrapFailure::at(StartupFailureKind::Window, error));
    }
    if let Err(error) = set_console_initialized(app, true) {
        teardown_managed_on_error(app, managed, StopReason::BootstrapFailed);
        return Err(BootstrapFailure::at(StartupFailureKind::Window, error));
    }
    close_startup_window(app);
    spawn_console_deep_health_watch(console_origin_for_health_watch);
    // No failure branch is left: this start carried out the restart request
    // it read. Complete it before Ready, while the restart watcher still
    // waits, so the watcher never runs it a second time.
    if let Err(error) = crate::owner_credential::complete_owner_password_stack_restart_request(
        app,
        stack_restart_request_id,
    ) {
        log::warn!("Could not complete the owner password stack-restart request: {error}");
    }
    set_status(app, UnifiedStatus::Ready);
    close_recovery_window(app);
    Ok(())
}

fn close_startup_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(STARTUP_WINDOW_LABEL) {
        if let Err(error) = window.close() {
            log::warn!("Failed to close startup window: {error}");
        }
    }
}

fn credential_recovery_state_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| {
            path.join(UNIFIED_DB_DIRECTORY)
                .join(CREDENTIAL_RECOVERY_STATE_FILE)
        })
        .map_err(|error| format!("Failed to resolve DataConnect app-data directory: {error}"))
}

/// Record that a v1 kit restored the database without its credential key.
/// Written atomically (temp file, fsync, rename) so the RI never reads a
/// partial marker.
fn mark_recovery_credential_state(app: &AppHandle) -> Result<(), String> {
    write_credential_recovery_state(&credential_recovery_state_path(app)?)
}

fn write_credential_recovery_state(path: &Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| {
            format!("Failed to create credential recovery state directory: {error}")
        })?;
    }
    crate::atomic_write::write_json_atomically(
        path,
        &serde_json::json!({ "version": 1, "cause": CREDENTIAL_KEY_LOST_CAUSE }),
        "Failed to write credential recovery state",
    )
}

fn clear_recovery_credential_state(app: &AppHandle) -> Result<(), String> {
    remove_credential_recovery_state(&credential_recovery_state_path(app)?)
}

fn remove_credential_recovery_state(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!(
            "Failed to clear credential recovery state: {error}"
        )),
    }
}

fn credential_encryption_key_missing_for_sealed_credentials(error: &str) -> bool {
    error == crate::owner_credential::CREDENTIAL_ENCRYPTION_KEY_MISSING_FOR_SEALED_CREDENTIALS
}

/// Settles the lost credential-key marker after a recovery start failed.
/// The RI renames the marker to `.applied` only after the credential rows
/// transition, so a marker still at `path` was never applied and is removed.
/// This is safe: a failed import persists neither the database key nor the
/// fresh credential key, so the next start goes through import again, and
/// import rewrites or clears the marker. A `.applied` marker is not touched.
fn discard_unconsumed_recovery_marker(path: &Path, created: bool) -> Result<(), String> {
    if created {
        remove_credential_recovery_state(path)?;
    }
    Ok(())
}

/// Recovery-window command: verify a candidate recovery code by actually
/// starting the managed stack with it (Rust cannot decrypt/verify a
/// SQLCipher file itself -- only `assertDatabaseKey` in
/// `reference-implementation/server/sqlite-encryption.ts`, on the Node side,
/// can), then either finish bootstrapping normally or leave the recovery
/// window open with a clear rejection.
///
/// Never logs `code` or the decoded candidate key -- only the pass/fail
/// outcome and generic stage names.
#[tauri::command]
pub(crate) async fn import_database_encryption_recovery_code(
    app: AppHandle,
    code: String,
) -> Result<(), String> {
    let start_gate = app.state::<UnifiedRuntimeState>().stack_start_gate.clone();
    try_recovery_start(start_gate, || {
        import_database_encryption_recovery_code_with_stack_guard(app, code)
    })
    .await?
}

async fn import_database_encryption_recovery_code_with_stack_guard(
    app: AppHandle,
    code: String,
) -> Result<(), String> {
    let imported = crate::recovery_code::decode_for_import(&code).map_err(|error| {
        log::info!("Recovery import: rejected at decode stage ({error})");
        "That code is not a valid recovery code. Check for a typo and try again.".to_string()
    })?;
    let candidate_key = imported.database_encryption_key;
    // A v2 kit also carries the credential encryption key. The local key
    // still wins when it loads; the kit's key is used only when the local
    // key cannot be loaded, and is persisted only after the kit's database
    // key opens the vault.
    let kit_credential_key = imported.credential_encryption_key;
    let mut restored_credential_key = None;
    // Set only when this attempt wrote the v1 lost credential-key marker.
    let mut created_v1_recovery_marker = false;

    let secrets_app = app.clone();
    let attach = attach_mode();
    let secrets = tokio::task::spawn_blocking(move || load_bootstrap_secrets(&secrets_app, attach))
        .await
        .map_err(|error| format!("Bootstrap secrets task failed: {error}"))?;
    // The vault recovery form offers code import when only the database key
    // is missing. If the key is still missing, load the other secrets
    // independently. Surface keychain read failures before attempting recovery.
    let (password, remote_access, credential_encryption_key) = match secrets {
        Ok(secrets) => (
            secrets.password,
            secrets.remote_access,
            match secrets.credential_encryption_key {
                Some(key) => {
                    clear_recovery_credential_state(&app)?;
                    key
                }
                None => {
                    restored_credential_key = kit_credential_key.clone();
                    restored_credential_key.clone().ok_or_else(|| {
                        "Credential encryption key was not provisioned; cannot attempt recovery."
                            .to_string()
                    })?
                }
            },
        ),
        Err(DatabaseKeyError::Missing(_)) => {
            // Try the candidate anyway with what we CAN load independently:
            // owner password and remote-access config never depended on the
            // database key, and the credential encryption key is derived
            // the same missing-secret-safe way -- if IT also can't load,
            // that's a different, unrelated failure this command should not
            // paper over.
            let secrets_app = app.clone();
            let owner_password = tokio::task::spawn_blocking(move || {
                owner_credential_path(&secrets_app)
                    .and_then(|path| load_or_create_owner_credential(&path))
            })
            .await
            .map_err(|error| format!("Owner password task failed: {error}"))??;
            let remote_access = if attach_mode() {
                off_remote_access_config()
            } else {
                remote_access_config_for_start(&app)
            };
            let credential_key_app = app.clone();
            let loaded_credential_key = tokio::task::spawn_blocking(move || {
                let credential_encryption_key_path =
                    credential_encryption_key_path(&credential_key_app)?;
                let database_path = unified_database_path(&credential_key_app)?;
                load_or_create_credential_encryption_key(
                    &credential_encryption_key_path,
                    &database_path,
                )
            })
            .await
            .map_err(|error| format!("Credential encryption key task failed: {error}"))?;
            let credential_encryption_key = match loaded_credential_key {
                Ok(existing) => {
                    clear_recovery_credential_state(&app)?;
                    existing
                }
                Err(error)
                    if credential_encryption_key_missing_for_sealed_credentials(&error)
                        && kit_credential_key.is_none() =>
                {
                    // A v1 kit restores only the database key. The sealed
                    // credentials can never be opened again, so start with a
                    // fresh key and tell the RI to reject the old rows before
                    // its scheduler can try them. The marker is written
                    // before startup and the RI consumes it (renames it to
                    // `.applied`) only after the rows transition.
                    let fresh_key =
                        crate::owner_credential::generate_recovered_v1_credential_encryption_key()?;
                    mark_recovery_credential_state(&app)?;
                    created_v1_recovery_marker = true;
                    restored_credential_key = Some(fresh_key.clone());
                    fresh_key
                }
                Err(error) => match &kit_credential_key {
                    Some(key) => {
                        clear_recovery_credential_state(&app)?;
                        restored_credential_key = Some(key.clone());
                        key.clone()
                    }
                    None => return Err(error),
                },
            };
            (
                configured_owner_password().unwrap_or(owner_password),
                remote_access,
                credential_encryption_key,
            )
        }
        Err(DatabaseKeyError::StartupSecrets(message) | DatabaseKeyError::Other(message)) => {
            return Err(message);
        }
    };

    let app_for_attempt = app.clone();
    let password_for_attempt = password.clone();
    let remote_access_for_attempt = remote_access.clone();
    let candidate_key_for_attempt = candidate_key.clone();
    let attempt = tokio::task::spawn_blocking(move || {
        // No held ngrok tunnel to reuse here: this command only runs after
        // the initial bootstrap attempt already failed on a missing database
        // key, and that failure's teardown (`StopReason::VaultKeyRejected`)
        // already tore down anything that was running, including any tunnel.
        // This is a fresh start, not a config-change restart.
        let started = start_managed_stack(
            &app_for_attempt,
            &password_for_attempt,
            if configured_owner_password().is_some() {
                OwnerPasswordSource::Configured
            } else {
                OwnerPasswordSource::DesktopGenerated
            },
            &credential_encryption_key,
            &candidate_key_for_attempt,
            &remote_access_for_attempt,
            None,
            // Whoever held a session before the key was lost must sign in
            // again: the RI revokes owner sessions and bearers before it
            // serves or schedules anything.
            Some(OwnerSessionReset::Recovery),
        )?;
        publish_managed_start(&app_for_attempt, started).map_err(BootstrapFailure::from)
    })
    .await
    .map_err(|error| format!("Recovery attempt task failed: {error}"))?;

    let result = match attempt {
        Ok(origins) => {
            log::info!("Recovery import: candidate code started the managed stack successfully");
            Ok(origins)
        }
        Err(error) => {
            log::info!("Recovery import: candidate code failed to start the managed stack");
            Err(error)
        }
    };

    let (ri_origin, console_url, install_owner_identity) = match result {
        Ok(value) => value,
        Err(error) => {
            // A marker the RI did not consume must not reach a later normal
            // start, which would reject every connector credential.
            if let Ok(path) = credential_recovery_state_path(&app) {
                let _ = discard_unconsumed_recovery_marker(&path, created_v1_recovery_marker);
            }
            // start_managed_stack failing partway through can leave one
            // sidecar up and the other not -- e.g. the RI itself refused to
            // open the vault (assertDatabaseKey threw). stop_stack's
            // take_stack is a safe no-op when nothing was ever stored (the
            // Err branch above never publishes a stack), so this is safe to
            // call unconditionally: it is exactly what every other bootstrap
            // failure path in this file already does.
            teardown_managed_on_error(&app, true, StopReason::VaultKeyRejected);
            if matches!(error, BootstrapFailure::Other { kind: StartupFailureKind::DiskFull, .. }) {
                return Err(startup_window_copy(UnifiedStatus::Error, Some(StartupFailureKind::DiskFull)).message.to_string());
            }
            return Err(
                "That code did not open your vault. Check for a typo and try again.".to_string(),
            );
        }
    };

    // The candidate key actually opened the vault: it is safe to trust and
    // persist now, before finishing the rest of bootstrap (which can itself
    // still fail for unrelated reasons -- login, console readiness -- but
    // the key having worked is independent of those).
    // Save the credential key first: the recovery window reopens only while
    // the database key is missing, so a failed credential-key save after a
    // saved database key would leave no way back to the kit.
    if let Some(credential_key) = restored_credential_key.as_deref() {
        if let Err(error) =
            crate::owner_credential::save_credential_encryption_key(&app, credential_key)
        {
            log::error!("Recovery import: verified credential key could not be persisted: {error}");
            teardown_managed_on_error(&app, true, StopReason::VaultKeyRejected);
            return Err(format!(
                "The code worked, but the key could not be saved for future launches: {error}"
            ));
        }
    }
    if let Err(error) = crate::owner_credential::save_database_encryption_key(&app, &candidate_key)
    {
        log::error!("Recovery import: verified key could not be persisted to the OS keychain: {error}");
        teardown_managed_on_error(&app, true, StopReason::VaultKeyRejected);
        return Err(format!(
            "The code worked, but the key could not be saved for future launches: {error}"
        ));
    }
    // The owner may not know the password this install holds, and the RI
    // has just revoked their sessions: queue "Choose a password" before the
    // recovered console opens.
    if should_open_recovery_password_window(&install_owner_identity) {
        if let Err(error) = crate::owner_credential::request_owner_password_window_for_recovery(&app) {
            teardown_managed_on_error(&app, true, StopReason::VaultKeyRejected);
            return Err(error);
        }
    }

    finish_bootstrap(
        &app,
        owner_sign_in(&password, &install_owner_identity),
        ri_origin,
        console_url,
        true,
        true,
        &remote_access.fields.trusted_hosts,
        // Recovery always lands the owner at root: there is no "page they
        // were on" to return to -- the recovery window is a distinct
        // surface from the console, and the console had never successfully
        // opened yet in this session.
        None,
        // This start revokes for recovery but does not read the
        // stack-restart request; a later start still carries that out.
        None,
    )
    .await
    .map_err(|failure| match failure {
        BootstrapFailure::Recovery { message, .. } | BootstrapFailure::Other { message, .. } => {
            message
        }
    })
}

/// The console window's current path, query and fragment. Capture them before
/// stopping the server, while the window can still report the original page.
/// Never fails the caller: a missing window, an unreadable URL, or a path
/// that fails `ConsolePathAndQuery::parse`'s validation all fall back to
/// `None` (root) rather than blocking or erroring the restart -- per
/// `console_url_preserving_path`'s doc comment, reopening at root is a
/// papercut, failing to reopen at all is a brick.
fn console_path_before_restart(app: &AppHandle) -> Option<String> {
    let window = app.get_webview_window(CONSOLE_WINDOW_LABEL)?;
    let url = window
        .url()
        .inspect_err(|error| {
            log::warn!("console_path_before_restart: could not read the console window's URL, falling back to root: {error}");
        })
        .ok()?;
    let mut path_and_query = url.path().to_string();
    if let Some(query) = url.query() {
        path_and_query.push('?');
        path_and_query.push_str(query);
    }
    if let Some(fragment) = url.fragment() {
        path_and_query.push('#');
        path_and_query.push_str(fragment);
    }
    match ConsolePathAndQuery::parse(&path_and_query) {
        Some(_) => Some(path_and_query),
        None => {
            // `Url::path()` on a URL this process itself just navigated to
            // should never fail this validation -- if it somehow does
            // (a future `tauri::Url` behavior change, a scheme this
            // function was not written against), fail closed rather than
            // propagate a shape `console_url_preserving_path` was not
            // proven safe for.
            log::warn!(
                "{}", console_restart_path_warning(&url, &path_and_query,
                    "console_path_before_restart: console URL path failed validation")
            );
            None
        }
    }
}

/// True while a start or restart of the managed stack is running.
pub(crate) fn stack_bootstrap_in_flight(app: &AppHandle) -> bool {
    app.try_state::<UnifiedRuntimeState>()
        .and_then(|state| {
            state
                .status
                .lock()
                .ok()
                .map(|status| matches!(*status, UnifiedStatus::Starting | UnifiedStatus::Restarting))
        })
        .unwrap_or(false)
}

/// Restart the managed stack after a config or owner-password change. With
/// an `owner_session_reset` the RI revokes every owner session and bearer
/// before it serves (the #280 recovery mechanism, see `prepare_ri_start`);
/// the desktop then signs its own webview in again with the new password.
pub(crate) async fn restart_after_remote_access_config(
    app: AppHandle,
    owner_session_reset: Option<OwnerSessionReset>,
    notice: RestartNotice,
) -> Result<(), String> {
    if !remote_access_configuration_supported() {
        return Err("Remote access requires the managed desktop stack".into());
    }
    let start_gate = app.state::<UnifiedRuntimeState>().stack_start_gate.clone();
    with_stack_start_gate(start_gate, || async move {
        if shutdown_has_been_requested(&app) {
            return Err("DataConnect is shutting down".into());
        }
        restart_managed_stack_with_stack_guard(&app, notice, |preserved_path, should_show| {
            replace_managed_stack(app.clone(), should_show, preserved_path, owner_session_reset)
        })
        .await
    })
    .await
}

/// What the visible console window says while the managed stack restarts.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum RestartNotice {
    /// The owner chose their first password.
    SignInOn,
    /// The owner replaced the password, or recovered with a new one.
    SignInChanged,
    /// Any other change that the servers read only at start.
    Settings,
    /// An automatic repeat of a `Settings` restart that failed. The first
    /// failure already opened a window. If that window is still on screen, the
    /// console replaces it; if not, a repeat opens none, so it never takes the
    /// screen from someone who closed it.
    Retry,
}

impl RestartNotice {
    fn message(self) -> &'static str {
        match self {
            Self::SignInOn => "Turning on sign-in. A few seconds.",
            Self::SignInChanged => "Updating sign-in. A few seconds.",
            Self::Settings | Self::Retry => "Applying your change. A few seconds.",
        }
    }

    /// A restart after a change comes from someone at the settings, so its
    /// window must reappear, whatever the start-minimized preference says (that
    /// governs only the first launch). Nobody asked for an automatic repeat.
    fn opens_window(self) -> bool {
        self != Self::Retry
    }
}

const RESTART_COVER_ID: &str = "dataconnect-restart-cover";

/// A full-window cover for the page already on screen. The console server is
/// about to stop, so the page cannot draw this itself; the window and its
/// document stay, and the first navigation after the restart replaces both.
/// `message` is one of the fixed `RestartNotice` strings.
fn restart_cover_script(message: &str) -> String {
    let message = serde_json::to_string(message).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        r##"(function () {{
  var id = "{RESTART_COVER_ID}";
  var text = {message};
  var cover = document.getElementById(id);
  if (!cover) {{
    var style = document.createElement("style");
    style.textContent = "#" + id + "{{position:fixed;inset:0;z-index:2147483647;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;background:#fcfcfc;color:#1a1a1a;font:600 18px/1.4 system-ui,sans-serif;text-align:center;padding:24px}}"
      + "#" + id + " i{{width:24px;height:24px;border:3px solid #cfcfcf;border-top-color:#1a1a1a;border-radius:50%;animation:" + id + "-spin 1s linear infinite}}"
      + "@keyframes " + id + "-spin{{to{{transform:rotate(360deg)}}}}"
      + "@media (prefers-color-scheme:dark){{#" + id + "{{background:#141414;color:#f2f2f2}}#" + id + " i{{border-color:#444;border-top-color:#f2f2f2}}}}"
      + "@media (prefers-reduced-motion:reduce){{#" + id + " i{{animation:none}}}}";
    document.head.appendChild(style);
    cover = document.createElement("div");
    cover.id = id;
    cover.setAttribute("role", "status");
    cover.appendChild(document.createElement("i"));
    cover.appendChild(document.createElement("p"));
    document.body.appendChild(cover);
  }}
  cover.querySelector("p").textContent = text;
}})();"##
    )
}

/// Cover the console window if it is on screen. False when there is no
/// console window, it is hidden (in the tray), or the page refused the script:
/// the caller then falls back to the small restart window.
fn cover_visible_console<R: Runtime>(app: &AppHandle<R>, notice: RestartNotice) -> bool {
    let Some(window) = app.get_webview_window(CONSOLE_WINDOW_LABEL) else {
        return false;
    };
    window.is_visible().unwrap_or(false)
        && window.eval(restart_cover_script(notice.message())).is_ok()
}

async fn restart_managed_stack_with_stack_guard<Fut>(
    app: &AppHandle,
    notice: RestartNotice,
    restart: impl FnOnce(Option<String>, bool) -> Fut,
) -> Result<(), String>
where
    Fut: std::future::Future<Output = Result<(), BootstrapFailure>>,
{
    // The watcher looked before it waited for the start gate. "Try again" may
    // have held that gate, and started the stack with these same settings.
    if notice == RestartNotice::Retry && unified_status(app) == UnifiedStatus::Ready {
        return Ok(());
    }
    let preserved_path = console_path_before_restart(app);
    // A start that works closes the error window. Someone who still has it on
    // screen gets the console in its place, not an empty screen.
    let should_show = notice.opens_window()
        || [STARTUP_WINDOW_LABEL, RECOVERY_WINDOW_LABEL].iter().any(|label| {
            app.get_webview_window(label)
                .is_some_and(|window| window.is_visible().unwrap_or(false))
        });
    set_status(app, UnifiedStatus::Restarting);
    // A visible console stays on screen under a cover, so the app does not
    // vanish while the servers restart. Without one, the small restart window
    // opens and any hidden console stays hidden.
    let covered = cover_visible_console(app, notice);
    let startup_opened = !covered
        && notice.opens_window()
        && open_startup_window(app)
            .inspect_err(|error| log::warn!("Failed to open the restart window: {error}"))
            .is_ok();
    if let (true, Some(window)) = (startup_opened, app.get_webview_window(CONSOLE_WINDOW_LABEL)) {
        // Wait for the UI thread to hide the window before stopping the server.
        let (hidden, wait_for_hide) = tokio::sync::oneshot::channel();
        if let Err(error) = app.run_on_main_thread(move || {
            if let Err(error) = window.hide() {
                log::warn!("Failed to hide the console during restart: {error}");
            }
            let _ = hidden.send(());
        }) {
            log::warn!("Failed to dispatch the console hide during restart: {error}");
        }
        let _ = wait_for_hide.await;
    }
    restart(preserved_path, should_show).await.map_err(|failure| {
        let message = match &failure {
            BootstrapFailure::Recovery { message, .. }
            | BootstrapFailure::Other { message, .. } => message.clone(),
        };
        if covered {
            // The cover has nothing left to wait for. Hand the screen to the
            // error window, as a restart without a cover does.
            if let Some(console) = app.get_webview_window(CONSOLE_WINDOW_LABEL) {
                let _ = console.hide();
            }
        }
        let failed = record_bootstrap_failure(app, "Restarting DataConnect", failure);
        if let (Some(kind), true) = (failed, notice.opens_window()) {
            show_startup_failure(app, kind);
        }
        message
    })
}

async fn replace_managed_stack(
    app: AppHandle,
    should_show: bool,
    preserved_path: Option<String>,
    owner_session_reset: Option<OwnerSessionReset>,
) -> Result<(), BootstrapFailure> {
    tokio::task::spawn_blocking({
        let app = app.clone();
        move || teardown(&app, StopReason::ConfigChange)
    })
    .await
    .map_err(|error| format!("Managed stack shutdown task failed: {error}"))??;
    bootstrap_and_open_console_with_stack_guard(app, should_show, preserved_path, owner_session_reset)
        .await
}

const REMOTE_ACCESS_CONFIG_POLL_INTERVAL: Duration = Duration::from_secs(3);
const AUTOSTART_STATE_POLL_INTERVAL: Duration = Duration::from_secs(3);

/// Watch the remote-access config file for changes made from OUTSIDE this
/// process and restart the managed stack when one lands.
///
/// The console can no longer call `configure_remote_access` /
/// `set_remote_access_config` for the `user_supplied_origin` provider --
/// Tauri never injects `invoke()` into the console's `http://127.0.0.1:{port}`
/// window (see `local/HOST-BRIDGE-DESIGN-0918.md`). It now writes the SAME
/// file directly over HTTP (`server/routes/owner-remote-access.ts`, via
/// `remote_access_config_path`, which both processes now agree on). Nothing
/// else notifies this process that the file changed, and the four PDPP_*
/// reachability fields are only read once at RI/console process startup, so
/// applying a change still means restarting those sidecars -- this task is
/// what makes that restart automatic instead of requiring the owner to
/// manually quit and reopen DataConnect.
///
/// Polls rather than uses a filesystem-notify crate: this repo has no
/// existing file-watch dependency, the codebase's own idiom for this shape of
/// wait is already a short interval poll (`CONSOLE_POLL_INTERVAL`, ~15 lines
/// above `bootstrap_and_open_console`), and a settings change is a rare,
/// human-paced event where a few seconds of latency is unobservable.
///
/// Spawned exactly once from `setup()`, before the first
/// `bootstrap_and_open_console` call. `observed` seeds from the config
/// file's state at that moment -- the same read `bootstrap_and_open_console`
/// is about to make to launch the stack for the first time -- so the first
/// poll tick never fires spuriously. A restart this task itself triggers
/// updates `observed` before handing control to
/// `restart_after_remote_access_config`, so that restart's own (unchanged)
/// config read never re-triggers a loop; every subsequent Tauri-side restart
/// (from `set_remote_access_config` / `configure_remote_access`, or a later
/// external change) is likewise absorbed into `observed` as it happens,
/// since this is the only task that ever advances it.
/// Decrypt a pending `ngrok_authtoken_sealed` (written by `owner-remote-access.ts`'s
/// POST handler, see `RemoteAccessConfig::ngrok_authtoken_sealed`'s doc comment
/// in `remote_access.rs`) into the OS keychain, then blank the sealed field
/// back to `None` on disk only after durable storage succeeds. On failure,
/// leave the sealed token on disk and return an error so the watcher retries
/// on its next poll without advancing its baseline or restarting the stack.
///
/// Must run BEFORE `restart_after_remote_access_config`: the restart's own
/// `start_managed_stack` reads the ngrok authtoken back out of the keychain
/// (`sealed_credential` only ever writes there, never returns the plaintext
/// to a caller that might restart the tunnel with it directly) to start the
/// tunnel, so the keychain write must already be durable by the time that
/// runs.
///
/// Synchronous like `load_bootstrap_secrets` above, for the same reason: it
/// calls `load_or_create_credential_encryption_key`, which can block on a
/// D-Bus round trip to the OS keychain. Its caller in
/// `spawn_remote_access_config_watcher` must run it inside
/// `tokio::task::spawn_blocking`, never inline on the watcher's async task.
fn apply_pending_ngrok_authtoken(
    app: &AppHandle,
    config: RemoteAccessConfig,
) -> Result<RemoteAccessConfig, String> {
    apply_pending_credential_handoff(
        config,
        |config| &mut config.ngrok_authtoken_sealed,
        |sealed| {
            let key_path = credential_encryption_key_path(app)?;
            let database_path = app
                .path()
                .app_data_dir()
                .map_err(|error| format!("Failed to resolve DataConnect app-data directory: {error}"))?
                .join(UNIFIED_DB_DIRECTORY)
                .join(UNIFIED_DB_FILE);
            let credential_encryption_key =
                load_or_create_credential_encryption_key(&key_path, &database_path)?;
            let token = crate::sealed_credential::open_sealed_credential(
                sealed,
                &credential_encryption_key,
            )
            .map_err(|error| format!("Failed to decrypt the pending ngrok authtoken: {error}"))?;
            crate::owner_credential::store_provider_credential_reference(
                crate::remote_access_ngrok::NGROK_PROVIDER_ID,
                &token,
            )
        },
        || load_remote_access_config(app),
        |config| save_remote_access_config(app, config),
    )
}

/// Decrypt a pending `cloudflare_tunnel_token_sealed` into the OS keychain,
/// then blank the sealed field back to `None` on disk. Mirrors
/// `apply_pending_ngrok_authtoken` exactly -- see that function's doc
/// comment for the full handoff sequence and why it must run before
/// `restart_after_remote_access_config`.
fn apply_pending_cloudflare_tunnel_token(
    app: &AppHandle,
    config: RemoteAccessConfig,
) -> Result<RemoteAccessConfig, String> {
    apply_pending_credential_handoff(
        config,
        |config| &mut config.cloudflare_tunnel_token_sealed,
        |sealed| {
            let key_path = credential_encryption_key_path(app)?;
            let database_path = app
                .path()
                .app_data_dir()
                .map_err(|error| format!("Failed to resolve DataConnect app-data directory: {error}"))?
                .join(UNIFIED_DB_DIRECTORY)
                .join(UNIFIED_DB_FILE);
            let credential_encryption_key =
                load_or_create_credential_encryption_key(&key_path, &database_path)?;
            let token = crate::sealed_credential::open_sealed_credential(
                sealed,
                &credential_encryption_key,
            )
            .map_err(|error| {
                format!("Failed to decrypt the pending Cloudflare tunnel token: {error}")
            })?;
            crate::owner_credential::store_provider_credential_reference(
                crate::remote_access_cloudflare::CLOUDFLARE_TUNNEL_PROVIDER_ID,
                &token,
            )
        },
        || load_remote_access_config(app),
        |config| save_remote_access_config(app, config),
    )
}

/// Store before changing the persisted handoff; a failed store remains retryable.
fn apply_pending_credential_handoff(
    mut config: RemoteAccessConfig,
    pending_field: fn(&mut RemoteAccessConfig) -> &mut Option<String>,
    store: impl FnOnce(&str) -> Result<(), String>,
    reload: impl FnOnce() -> Result<RemoteAccessConfig, String>,
    save: impl FnOnce(RemoteAccessConfig) -> Result<RemoteAccessConfig, String>,
) -> Result<RemoteAccessConfig, String> {
    let Some(consumed) = pending_field(&mut config).clone() else {
        return Ok(config);
    };
    store(&consumed)?;
    // The keychain can block while the owner writes from another process.
    // Reload only after it succeeds, and change only the handoff we consumed.
    let mut current = reload()?;
    if current.lan_paused() {
        return Ok(current); // An effective snapshot is not a credential handoff or a write.
    }
    let pending = pending_field(&mut current);
    if pending.as_deref() == Some(consumed.as_str()) {
        *pending = None;
    }
    // Two processes share this file without a file lock: an owner write in
    // the remaining reload-to-atomic-rename window can still race. Do not put
    // keychain work or any other blocking external call between reload/save.
    save(current)
}

#[cfg(test)]
mod pending_credential_handoff_tests {
    use super::*;

    type PendingField = fn(&mut RemoteAccessConfig) -> &mut Option<String>;

    fn pending_fields() -> [PendingField; 2] {
        [
            |config| &mut config.ngrok_authtoken_sealed,
            |config| &mut config.cloudflare_tunnel_token_sealed,
        ]
    }

    struct Fixture(PathBuf);

    impl Fixture {
        fn new(config: &RemoteAccessConfig) -> Self {
            static NEXT: std::sync::atomic::AtomicUsize =
                std::sync::atomic::AtomicUsize::new(0);
            let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let root = std::env::temp_dir().join(format!(
                "dataconnect-handoff-{}-{id}", std::process::id()
            ));
            fs::create_dir(&root).unwrap();
            let fixture = Self(root);
            fixture.save(config.clone()).unwrap();
            fixture
        }

        fn path(&self) -> PathBuf {
            self.0.join("remote-access.json")
        }

        fn load(&self) -> Result<RemoteAccessConfig, String> {
            let content = fs::read_to_string(self.path()).map_err(|e| e.to_string())?;
            let config = serde_json::from_str(&content).map_err(|e| e.to_string())?;
            crate::remote_access::validate_remote_access_config(config)
        }

        fn save(&self, config: RemoteAccessConfig) -> Result<RemoteAccessConfig, String> {
            let config = crate::remote_access::validate_remote_access_config(config)?;
            crate::atomic_write::write_json_atomically(
                &self.path(), &config, "handoff fixture write",
            )?;
            Ok(config)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn initial_config() -> RemoteAccessConfig {
        let mut config = off_remote_access_config();
        config.posture = crate::remote_access::RemoteAccessPosture::PublicUrl;
        config.provider = Some("user_supplied_origin".to_owned());
        config.fields.reference_origin = Some("https://old.example.test".to_owned());
        config.fields.trusted_hosts = "old.example.test".to_owned();
        config.console_port = Some(4321);
        // Synthetic ciphertext only; store is always injected, never real keychain.
        config.ngrok_authtoken_sealed = Some("ngrok-sealed-fixture".to_owned());
        config.cloudflare_tunnel_token_sealed = Some("cloudflare-sealed-fixture".to_owned());
        config
    }

    #[test]
    fn credential_reload_does_not_persist_a_paused_lan_snapshot() {
        for field in pending_fields() {
            let initial = initial_config();
            let paused = RemoteAccessConfig {
                posture: crate::remote_access::RemoteAccessPosture::MyDevicesOnly,
                console_port: Some(4321),
                ..off_remote_access_config()
            };
            let current = apply_pending_credential_handoff(
                initial,
                field,
                |_| Ok(()),
                || Ok(paused.clone()),
                |_| panic!("a paused LAN snapshot must not be written"),
            ).unwrap();
            assert_eq!(current, paused);
        }
    }

    #[test]
    fn handoff_preserves_concurrent_remote_access_off() {
        for field in pending_fields() {
            let initial = initial_config();
            let fixture = Fixture::new(&initial);
            let expected = off_remote_access_config();
            let result = apply_pending_credential_handoff(
                initial, field,
                |_| fixture.save(expected.clone()).map(|_| ()),
                || fixture.load(), |config| fixture.save(config),
            ).unwrap();
            assert_eq!(fixture.load().unwrap(), expected);
            assert_eq!(result, expected, "watcher must receive the current off config");
        }
    }

    #[test]
    fn handoff_preserves_concurrent_newer_token_and_origin() {
        for field in pending_fields() {
            let initial = initial_config();
            let fixture = Fixture::new(&initial);
            let mut expected = initial.clone();
            *field(&mut expected) = Some("newer-sealed-fixture".to_owned());
            expected.fields.reference_origin = Some("https://new.example.test".to_owned());
            expected.fields.trusted_hosts = "new.example.test".to_owned();
            expected.console_port = Some(5432);
            let result = apply_pending_credential_handoff(
                initial, field,
                |_| fixture.save(expected.clone()).map(|_| ()),
                || fixture.load(), |config| fixture.save(config),
            ).unwrap();
            assert_eq!(fixture.load().unwrap(), expected);
            assert_eq!(result, expected, "watcher must receive the fresh config");
        }
    }

    #[test]
    fn handoff_clears_only_consumed_field_without_concurrent_change() {
        for field in pending_fields() {
            let initial = initial_config();
            let fixture = Fixture::new(&initial);
            let mut expected = initial.clone();
            let consumed = field(&mut expected).take().unwrap();
            let result = apply_pending_credential_handoff(
                initial, field, |sealed| {
                    assert_eq!(sealed, consumed);
                    Ok(())
                },
                || fixture.load(), |config| fixture.save(config),
            ).unwrap();
            assert_eq!(fixture.load().unwrap(), expected);
            assert_eq!(result, expected);
        }
    }

    #[test]
    fn failed_store_retains_each_handoff_until_successful_retry() {
        for field in pending_fields() {
            let initial = initial_config();
            let fixture = Fixture::new(&initial);
            let original_bytes = fs::read(fixture.path()).unwrap();
            for failure in ["decryption unavailable", "keychain locked"] {
                let result = apply_pending_credential_handoff(
                    initial.clone(), field, |_| Err(failure.to_owned()),
                    || panic!("failed store must not reload"),
                    |_| panic!("failed store must not save"),
                );
                assert_eq!(result, Err(failure.to_owned()));
                assert_eq!(fs::read(fixture.path()).unwrap(), original_bytes);
                assert_eq!(fixture.load().unwrap(), initial);
            }
            let mut expected = initial.clone();
            *field(&mut expected) = None;
            let result = apply_pending_credential_handoff(
                initial, field, |_| Ok(()),
                || fixture.load(), |config| fixture.save(config),
            ).unwrap();
            assert_eq!(fixture.load().unwrap(), expected);
            assert_eq!(result, expected);
        }
    }
}

/// The view of `RemoteAccessConfig` that actually decides whether
/// `spawn_remote_access_config_watcher` should restart the stack.
///
/// `origin_verified` (`OriginVerification`, written by
/// `record_origin_verification` on every `ORIGIN_VERIFY_INTERVAL` tick --
/// currently 60s) carries a `checked_at` TIMESTAMP the app itself rewrites
/// on every reachability check, whether or not reachability actually
/// changed. Comparing the whole struct with `==` (the derived `PartialEq`,
/// which includes this field) meant the watcher's own downstream OBSERVER
/// (`spawn_origin_verification_watcher`) rewriting a timestamp looked
/// identical to an owner editing the file -- the watcher restarted the
/// entire managed stack roughly every 60 seconds, forever, for as long as
/// remote access was on. Confirmed live 2026-09-22: this is why remote
/// access was left OFF on the owner's machine. Same defect FAMILY as #208 (a
/// health check tearing down what it observes) and the pre-#218
/// `wait_for_console` (a timeout tearing down what it observes) -- here the
/// observer and the actor are two different watchers sharing one file, and
/// the actor's blunt whole-struct equality check could not tell "the app's
/// own other watcher just recorded an observation" from "the owner changed
/// something that needs a real restart."
///
/// `apply_ngrok_tunnel_outcome` (above) already solved this correctly for
/// its own writes back to this same file -- it compares only `fields` and
/// `tunnel_error` before writing, specifically so a config-watcher restart
/// settles instead of looping. This function generalizes that same
/// discipline to the READ side: strip every field this app itself
/// populates as an OBSERVATION (currently just `origin_verified`) before
/// comparing, so only a change an owner actually made -- or a real ngrok/
/// Cloudflare outcome landing -- looks like a change worth restarting for.
fn restart_relevant_view(config: &RemoteAccessConfig) -> RemoteAccessConfig {
    RemoteAccessConfig {
        origin_verified: None,
        ..config.clone()
    }
}

fn remote_access_restart_needed(
    current: &RemoteAccessConfig,
    last_observed: &RemoteAccessConfig,
) -> bool {
    restart_relevant_view(current) != restart_relevant_view(last_observed)
}

const FAILED_RESTART_FIRST_WAIT: Duration = Duration::from_secs(30);
const FAILED_RESTART_MAX_WAIT: Duration = Duration::from_secs(600);

/// The configuration the watcher last acted on.
#[derive(Debug, Eq, PartialEq)]
enum ObservedConfig {
    Applied(RemoteAccessConfig),
    /// The restart for `config` failed. The startup window offers "Try
    /// again"; the watcher also tries on its own, for a computer nobody is
    /// sitting at, after a wait that doubles up to `FAILED_RESTART_MAX_WAIT`.
    Failed {
        config: RemoteAccessConfig,
        failed_at: std::time::Instant,
        wait: Duration,
    },
}

async fn apply_remote_access_observation<RestartFuture>(
    current: RemoteAccessConfig,
    observed: &mut ObservedConfig,
    now: std::time::Instant,
    stack_is_ready: bool,
    restart: impl FnOnce(RestartNotice) -> RestartFuture,
) -> Result<(), String>
where
    RestartFuture: std::future::Future<Output = Result<(), String>>,
{
    let (notice, next_wait) = match observed {
        ObservedConfig::Failed { config, failed_at, wait }
            if !remote_access_restart_needed(&current, config) =>
        {
            if stack_is_ready {
                // "Try again" started it in the meantime.
                *observed = ObservedConfig::Applied(current);
                return Ok(());
            }
            if now.saturating_duration_since(*failed_at) < *wait {
                return Ok(());
            }
            (RestartNotice::Retry, (*wait * 2).min(FAILED_RESTART_MAX_WAIT))
        }
        ObservedConfig::Applied(config) if !remote_access_restart_needed(&current, config) => {
            *observed = ObservedConfig::Applied(current);
            return Ok(());
        }
        _ => (RestartNotice::Settings, FAILED_RESTART_FIRST_WAIT),
    };
    let started = std::time::Instant::now();
    let result = restart(notice).await;
    *observed = match result {
        Ok(()) => ObservedConfig::Applied(current),
        Err(_) => ObservedConfig::Failed {
            config: current,
            failed_at: now + started.elapsed(),
            wait: next_wait,
        },
    };
    result
}

pub(crate) fn spawn_remote_access_config_watcher(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut observed = ObservedConfig::Applied(load_remote_access_config(&app).unwrap_or_else(|error| {
            log::warn!("Remote-access config watcher could not seed its baseline: {error}");
            off_remote_access_config()
        }));
        loop {
            tokio::time::sleep(REMOTE_ACCESS_CONFIG_POLL_INTERVAL).await;
            // `Quitting` is absorbing: without this the watcher can see a
            // config change and call `restart_after_remote_access_config`
            // -- rebuilding the very stack shutdown is tearing down -- for
            // the whole shutdown budget.
            if shutdown_has_been_requested(&app) {
                log::debug!("Remote-access config watcher stopping: shutdown requested");
                return;
            }
            if !remote_access_configuration_supported() {
                continue;
            }
            let current = match load_remote_access_config(&app) {
                Ok(config) => config,
                Err(error) => {
                    log::warn!(
                        "Remote-access config watcher could not read the config file: {error}"
                    );
                    continue;
                }
            };
            let current = if current.ngrok_authtoken_sealed.is_some() {
                let blocking_app = app.clone();
                match tokio::task::spawn_blocking(move || {
                    apply_pending_ngrok_authtoken(&blocking_app, current)
                })
                .await
                {
                    Ok(Ok(config)) => config,
                    Ok(Err(error)) => {
                        log::error!("Pending ngrok authtoken handoff failed; retained for retry: {error}");
                        continue;
                    }
                    Err(error) => {
                        log::error!("Pending ngrok authtoken task failed; retained for retry: {error}");
                        continue;
                    }
                }
            } else {
                current
            };
            let current = if current.cloudflare_tunnel_token_sealed.is_some() {
                let blocking_app = app.clone();
                match tokio::task::spawn_blocking(move || {
                    apply_pending_cloudflare_tunnel_token(&blocking_app, current)
                })
                .await
                {
                    Ok(Ok(config)) => config,
                    Ok(Err(error)) => {
                        log::error!("Pending Cloudflare tunnel token handoff failed; retained for retry: {error}");
                        continue;
                    }
                    Err(error) => {
                        log::error!("Pending Cloudflare tunnel token task failed; retained for retry: {error}");
                        continue;
                    }
                }
            } else {
                current
            };
            let restart = |notice| {
                log::info!("Remote-access settings changed; restarting the managed stack");
                restart_after_remote_access_config(app.clone(), None, notice)
            };
            if let Err(error) = apply_remote_access_observation(
                current,
                &mut observed,
                std::time::Instant::now(),
                unified_status(&app) == UnifiedStatus::Ready,
                restart,
            ).await {
                log::error!(
                    "Automatic restart after a remote-access config change failed: {error}"
                );
            }
        }
    });
}

/// Answer autostart commands written by the reference server
/// (`server/routes/owner-autostart.ts` via `server/autostart-store.ts`) and
/// apply them with `tauri_plugin_autostart`, the only process that can
/// perform this OS-level action (see `commands/desktop_settings.rs` for the
/// file protocol and why the server cannot do this itself).
///
/// Modeled directly on `spawn_remote_access_config_watcher` above: same poll
/// shape, same rationale for polling over a file-watch crate.
/// `desktop_settings::tick_autostart_protocol` holds the decision logic this
/// loop drives.
pub(crate) fn spawn_autostart_watcher(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            if let Err(error) = tick_autostart_watcher(&app) {
                log::warn!("Autostart watcher tick failed: {error}");
            }
            tokio::time::sleep(AUTOSTART_STATE_POLL_INTERVAL).await;
            if shutdown_has_been_requested(&app) {
                log::debug!("Autostart watcher stopping: shutdown requested");
                return;
            }
        }
    });
}

fn tick_autostart_watcher(app: &AppHandle) -> Result<(), String> {
    use crate::commands::desktop_settings::{autostart_protocol_root, tick_autostart_protocol};
    use tauri_plugin_autostart::ManagerExt;

    let root = autostart_protocol_root(app)?;
    let manager = app.autolaunch();
    tick_autostart_protocol(
        &root,
        chrono::Utc::now(),
        || {
            crate::commands::desktop_settings::missing_autostart_state_is_disabled(
                manager.is_enabled(),
            )
                .map_err(|error| format!("Failed to read autostart state: {error}"))
        },
        || {
            manager
                .enable()
                .map_err(|error| format!("Failed to enable autostart: {error}"))
        },
        || {
            manager
                .disable()
                .map_err(|error| format!("Failed to disable autostart: {error}"))
        },
    )
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum RecoveryPage {
    Vault,
    StartupSecrets,
}

/// Open the standalone recovery window, or focus it if it's
/// already open (a repeat bootstrap failure, e.g. after a rejected code,
/// must not stack duplicate windows).
///
/// `WebviewUrl::App` (NOT `WebviewUrl::External`, unlike the console window)
/// so `invoke()` actually works here -- Tauri only injects its IPC bridge
/// into app-origin (`tauri://localhost`) webviews, never into externally
/// loaded http(s) origins like the console's. `withGlobalTauri` is already
/// `true` app-wide in tauri.conf.json (an app-level build setting, not
/// per-window), so `window.__TAURI__.core.invoke` is available on this page
/// with no npm `@tauri-apps/api` import. That flag does not regress the
/// console window's invoke()-lessness: Tauri never injects the global into
/// `WebviewUrl::External` webviews regardless of `withGlobalTauri`, so the
/// console keeps behaving exactly as `local/HOST-BRIDGE-DESIGN-0918.md`
/// (Task 1) requires.
///
/// `recovery.html` resolves against `frontendDist` (`../dist`), the same
/// asset root every other `WebviewUrl::App` reference in this codebase
/// resolves against -- see `WebviewBuilder::prepare_webview` in the `tauri`
/// crate, which joins the `WebviewUrl::App` path onto `get_app_url()`. It is
/// a plain static file placed in `public/recovery.html` (Vite's
/// copy-verbatim-to-dist-root convention -- no bundler, no build step), not
/// a bundled *resource* (`tauri.conf.json`'s `bundle.resources`), because
/// `WebviewUrl::App` paths are frontend-asset-root-relative, not
/// resource-root-relative.
fn open_recovery_window(app: &AppHandle, page: RecoveryPage) {
    let (path, title) = match page {
        RecoveryPage::Vault => ("recovery.html", "DataConnect — Unlock your data"),
        RecoveryPage::StartupSecrets => (
            "recovery.html?startup-secrets",
            "DataConnect — Could not start",
        ),
    };
    if let Some(window) = app.get_webview_window(RECOVERY_WINDOW_LABEL) {
        if let Ok(mut url) = window.url() {
            let query = path.split_once('?').map(|(_, query)| query);
            if url.path() == "/recovery.html" && url.query() != query {
                url.set_query(query);
                if let Err(error) = window.navigate(url) {
                    log::error!("Failed to update the DataConnect recovery window: {error}");
                }
            }
        }
        let _ = window.set_title(title);
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    let result = WebviewWindowBuilder::new(
        app,
        RECOVERY_WINDOW_LABEL,
        WebviewUrl::App(path.into()),
    )
    .title(title)
    .inner_size(560.0, 420.0)
    .min_inner_size(480.0, 360.0)
    .center()
    .resizable(true)
    .build();
    match result {
        Ok(window) => {
            let _ = window.show();
            let _ = window.set_focus();
        }
        Err(error) => log::error!("Failed to open the DataConnect recovery window: {error}"),
    }
}

/// Close the recovery window after a successful import, or after any other
/// path that resolves the missing-key state. A no-op if it was never opened.
fn close_recovery_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(RECOVERY_WINDOW_LABEL) {
        let _ = window.close();
    }
}

/// `wait_for_console` gates bootstrap: while it returns `Err`, `finish_bootstrap`
/// tears down the whole managed stack (console + reference implementation)
/// and retries from scratch (see `finish_bootstrap`'s caller). That makes it
/// the one check in this file where a false negative is not merely
/// unhelpful -- it is destructive. A prior version of this function required
/// EVERY route in `CONSOLE_HEALTH_CHECK_PATHS` (including `/connect`, an
/// owner-session-gated route -- see its server component's `refFetch` ->
/// `verifyDashboardSession` call) to pass a deep asset-reference check
/// before counting the console as up. Confirmed live: this made a
/// perfectly healthy console -- serving `/settings` with 0 JS errors, 0
/// 5xx -- report unhealthy forever, because the health check's bare
/// `reqwest::Client` carries no owner session cookie and `/connect` never
/// answers that check the way an authenticated browser tab would. The
/// stack tore down, restarted, and repeated the same failure in a loop:
/// the exact "console reports unhealthy" incident this whole chain of
/// fixes exists to catch, except the health check itself was now the
/// cause, not the cure.
///
/// So `wait_for_console` only proves LIVENESS: does the console's HTTP
/// port answer at all, with a status that isn't a server error. That is
/// the one fact bootstrap actually needs before it is safe to open the
/// window and hand control to the owner -- and it is also the one fact
/// that stays true regardless of which route happens to need a session
/// this bare client doesn't carry. The deeper stale-build check (does the
/// page's own referenced asset actually resolve, across more than one
/// route) still exists -- see `spawn_console_deep_health_watch` below --
/// but it runs AFTER the window is already open and NEVER tears anything
/// down on failure, only logs. A health check must be able to say "I
/// don't know" without being able to say "so I killed it."
async fn wait_for_console(url: &str) -> Result<(), String> {
    wait_for_console_round(url, CONSOLE_WAIT_TIMEOUT).await
}

/// One readiness round with an explicit budget, so tests can exercise the
/// retry behaviour without waiting out the production round length.
async fn wait_for_console_round(url: &str, round_timeout: Duration) -> Result<(), String> {
    let client = reqwest::Client::new();
    let deadline = tokio::time::Instant::now() + round_timeout;
    let mut last_error = "no attempt completed".to_string();
    while tokio::time::Instant::now() < deadline {
        match client.get(url).send().await {
            Ok(response) if response_proves_the_server_is_alive(response.status()) => return Ok(()),
            Ok(response) => last_error = format!("page responded {}", response.status()),
            Err(error) => last_error = format!("page request failed: {error}"),
        }
        tokio::time::sleep(CONSOLE_POLL_INTERVAL).await;
    }
    Err(format!(
        "Console at {url} did not answer within {round_timeout:?}: {last_error}"
    ))
}

/// Is a managed sidecar stack still registered with the app?
///
/// Used as the "waiting longer could still help" signal while the console
/// starts. The stack is taken out of `UnifiedRuntimeState` by every
/// teardown path, so its absence means the supervisor is no longer running
/// these sidecars and no amount of further polling will produce a console.
/// In attach mode there is no managed stack to lose, so this reports true
/// and the total budget alone bounds the wait.
fn managed_stack_is_registered(app: &AppHandle, managed: bool) -> bool {
    if !managed {
        return true;
    }
    app.try_state::<UnifiedRuntimeState>()
        .and_then(|state| state.stack.lock().ok().map(|stack| stack.is_some()))
        .unwrap_or(false)
}

/// Wait for the console to answer, retrying with backoff, and only give up
/// when the console PROCESS is gone or the total budget is spent.
///
/// The principle this enforces, earned the hard way: **an observation
/// mechanism must never be able to destroy the thing it observes.** #216
/// neutralised the deep multi-route check, which could report a working
/// console unhealthy and tear the stack down. This closes the same PATTERN
/// one level up: `wait_for_console`'s own fixed 45s bare-liveness timeout
/// still fed an unconditional, non-retrying `teardown_managed_on_error`.
/// A console that is merely SLOW would be killed for being slow, and the
/// kill makes the retry strictly worse, not better -- the next attempt
/// starts from nothing.
///
/// So a round that times out is now a REPORT ("not answering yet"), not a
/// verdict. Rounds repeat with exponential backoff until either the
/// console answers, the total budget is spent, or `console_is_running`
/// says the process itself has exited -- the one condition where waiting
/// longer genuinely cannot help, and the only one that should end in
/// teardown.
async fn wait_for_console_with_retry<IsRunning>(
    url: &str,
    console_is_running: IsRunning,
    total_budget: Duration,
    round_timeout: Duration,
) -> Result<(), String>
where
    IsRunning: Fn() -> bool,
{
    let started = tokio::time::Instant::now();
    let mut backoff = CONSOLE_RETRY_INITIAL_BACKOFF;
    let mut round = 1u32;
    let mut last_error;

    loop {
        match wait_for_console_round(url, round_timeout).await {
            Ok(()) => return Ok(()),
            Err(error) => last_error = error,
        }

        // The process is gone: more waiting cannot help, and the supervisor
        // has already surfaced the real reason.
        if !console_is_running() {
            return Err(format!(
                "Console process exited before it answered: {last_error}"
            ));
        }

        let elapsed = started.elapsed();
        if elapsed >= total_budget {
            return Err(format!(
                "Console at {url} did not answer within {total_budget:?} across {round} \
                 attempts: {last_error}"
            ));
        }

        log::warn!(
            "Console has not answered after {elapsed:?} (attempt {round}); it is still \
             running, so retrying in {backoff:?} rather than stopping it: {last_error}"
        );
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(CONSOLE_RETRY_MAX_BACKOFF);
        round += 1;
    }
}

/// Routes the best-effort deep health watch checks after the console window
/// is already open. `/connect` is included deliberately, in spite of it
/// being the exact route whose owner-session gate caused the fatal-teardown
/// incident this file's history records -- the fix for that incident is
/// "never fatal", not "stop checking the route that matters", and
/// `verify_console_serves_a_real_route` now treats a 401/403 (or a
/// redirect, which an authenticated retry will naturally follow once a
/// session exists) as proof of life rather than a failure. See
/// `response_proves_the_server_is_alive`.
const CONSOLE_HEALTH_CHECK_PATHS: [&str; 2] = ["", "connect-an-app"];
const CONSOLE_DEEP_HEALTH_CHECK_INTERVAL: Duration = Duration::from_secs(30);

/// Runs after the console window is already open and the owner already has
/// control. Polls `CONSOLE_HEALTH_CHECK_PATHS` on a slow interval for as
/// long as the app runs and logs a warning on failure -- this is
/// observability, not a gate. Nothing in this function is allowed to call
/// `teardown_managed_on_error` or any other stack-affecting action; that is
/// the entire point of separating it from `wait_for_console`. See
/// `wait_for_console`'s doc comment for the incident this split exists to
/// prevent from recurring.
pub(crate) fn spawn_console_deep_health_watch(url: String) {
    tauri::async_runtime::spawn(async move {
        let client = reqwest::Client::new();
        loop {
            tokio::time::sleep(CONSOLE_DEEP_HEALTH_CHECK_INTERVAL).await;
            if let Err(error) = verify_console_health_check_routes(&client, &url).await {
                log::warn!(
                    "Console deep health check failed (not fatal, no action taken): {error}"
                );
            }
        }
    });
}

/// One attempt across every route in `CONSOLE_HEALTH_CHECK_PATHS`. All must
/// pass for the console to count as healthy -- see `wait_for_console`'s doc
/// comment for why checking only one route is not enough, and why this
/// function's own failures are logged, never fatal.
async fn verify_console_health_check_routes(client: &reqwest::Client, base_url: &str) -> Result<(), String> {
    let trimmed_base = base_url.trim_end_matches('/');
    for path in CONSOLE_HEALTH_CHECK_PATHS {
        let route_url = format!("{trimmed_base}/{path}");
        verify_console_serves_a_real_route(client, &route_url)
            .await
            .map_err(|error| format!("route {route_url}: {error}"))?;
    }
    Ok(())
}

/// One attempt: fetch `url`, extract a static asset it references, fetch
/// that asset too. Both requests must succeed for the console to count as
/// genuinely serving a real route -- see `wait_for_console`'s doc comment
/// for why a bare shell-HTML 200 is not enough.
/// A route this process itself gates behind the owner session
/// (`verifyDashboardSession` / `refFetch` in the console's own TypeScript --
/// see `/connect`'s server component, which calls `listCimdClientDocuments`)
/// answers a health-check request that carries no session cookie with a 401
/// or 403, or Next's `redirect()` to `/owner/login`. Both are proof the
/// server is alive and serving real application logic, not the stale-build
/// symptom this check exists to catch (a stale build answers 200 from
/// memory with broken asset references, not an auth challenge) -- treating
/// either as unhealthy previously killed a perfectly working stack every
/// time the health check reached an authenticated route without a session.
/// See `wait_for_console`'s doc comment for the incident this caused.
fn response_proves_the_server_is_alive(status: reqwest::StatusCode) -> bool {
    status.is_success()
        || status.is_redirection()
        || status == reqwest::StatusCode::UNAUTHORIZED
        || status == reqwest::StatusCode::FORBIDDEN
}

async fn verify_console_serves_a_real_route(client: &reqwest::Client, url: &str) -> Result<(), String> {
    let page = client
        .get(url)
        .send()
        .await
        .map_err(|error| format!("page request failed: {error}"))?;
    let status = page.status();
    if !response_proves_the_server_is_alive(status) {
        return Err(format!("page responded {status}"));
    }
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        // An auth challenge has no page to extract an asset from (and no
        // reason to have one) -- the challenge itself is the proof of life.
        return Ok(());
    }
    let page_url = page.url().clone();
    // A redirect actually happened if the final URL differs from the one
    // requested (`reqwest::Client::new()` follows redirects by default and
    // updates `.url()` to the final landing page -- see its docs). Confirmed
    // live against this repo's own RS: an unauthenticated `/connect`
    // redirects to `/owner/login`, a plain server-rendered HTML page with NO
    // Next.js build (no `/_next/` reference at all -- it is not part of the
    // console's Next app; see `owner-login-ui.ts`). That is legitimate,
    // proven-alive routing logic, the opposite of the stale-build symptom
    // this check exists to catch (which answers 200 on the SAME url with a
    // broken asset reference, never redirects anywhere). Only a same-URL
    // response with no asset to check is treated as suspicious.
    let followed_a_redirect = page_url.as_str() != url;
    let body = page
        .text()
        .await
        .map_err(|error| format!("failed to read page body: {error}"))?;

    let Some(asset_path) = extract_first_static_asset_url(&body) else {
        if followed_a_redirect {
            return Ok(());
        }
        return Err("page HTML referenced no static asset to verify".to_string());
    };
    let asset_url = page_url
        .join(&asset_path)
        .map_err(|error| format!("could not resolve asset URL {asset_path:?}: {error}"))?;

    let asset = client
        .get(asset_url.clone())
        .send()
        .await
        .map_err(|error| format!("asset request to {asset_url} failed: {error}"))?;
    if !asset.status().is_success() {
        return Err(format!(
            "page HTML referenced {asset_url}, which responded {} -- the running build's HTML and its own assets disagree, the exact stale-build symptom this check exists to catch",
            asset.status()
        ));
    }
    Ok(())
}

/// Pull the first `/_next/static/...` (or any `/_next/...`) asset path out
/// of a Next.js page's `src="..."` / `href="..."` attributes. Kept as a
/// pure string function, separate from the network calls in
/// `verify_console_serves_a_real_route`, so the extraction logic itself can
/// be unit-tested against real captured HTML without a running server.
fn extract_first_static_asset_url(html: &str) -> Option<String> {
    const NEEDLE: &str = "/_next/";
    let mut search_from = 0usize;
    while let Some(relative_start) = html[search_from..].find(NEEDLE) {
        let start = search_from + relative_start;
        // The needle must be the start of a quoted attribute value
        // (src="..." or href="...") -- reject a bare text mention so this
        // can't be fooled by, say, a copyright comment containing the
        // string "/_next/".
        let quote_ok = start > 0
            && matches!(html.as_bytes()[start - 1], b'"' | b'\'');
        if quote_ok {
            let quote = html.as_bytes()[start - 1];
            if let Some(end_offset) = html[start..].find(quote as char) {
                return Some(html[start..start + end_offset].to_string());
            }
        }
        search_from = start + NEEDLE.len();
    }
    None
}

fn owner_session_cookie(url: &tauri::Url, value: &str) -> Result<Cookie<'static>, String> {
    let host = url
        .host_str()
        .ok_or_else(|| "Console URL has no cookie host".to_string())?
        .to_string();
    Ok(Cookie::build((OWNER_SESSION_COOKIE, value.to_string()))
        .domain(host)
        .path("/")
        .http_only(true)
        .secure(url.scheme() == "https")
        .build())
}

fn owner_credential_reveal_cookie(url: &tauri::Url, value: &str) -> Result<Cookie<'static>, String> {
    let host = url
        .host_str()
        .ok_or_else(|| "Console URL has no cookie host".to_string())?
        .to_string();
    // wry turns a missing domain into "" and WebKitGTK then never sends the
    // cookie, so the domain is required here, as for the session cookie.
    Ok(
        Cookie::build((OWNER_CREDENTIAL_REVEAL_COOKIE, value.to_string()))
            .domain(host)
            .path("/")
            .http_only(true)
            .build(),
    )
}

/// Opens an external link clicked inside the console window in the owner's
/// real system browser, instead of navigating the console window itself
/// away from the console entirely.
///
/// This is `on_navigation`, which fires on every navigation attempt inside
/// the webview -- including a plain `<a>` click with no `target="_blank"`
/// needed, unlike `on_new_window` (which only fires for `window.open()`,
/// confirmed NOT to fire for anchor activation on WebKitGTK by an actual
/// click in a real build: a plain `target="_blank"` anchor did nothing,
/// twice, across two design rounds). `on_navigation` has no such gap: it is
/// the same hook Tauri's own docs recommend for navigation allowlisting,
/// and it requires no trusted user-gesture context the way `window.open()`
/// does (WebKit blocks `window.open` from synthetic/untrusted event
/// contexts, which independently made that path hard to verify without a
/// real human click).
///
/// Returning `false` cancels the navigation; the console window itself
/// never navigates away. Returning `true` lets it proceed normally --
/// required for the console's OWN pages (moving between `/settings`,
/// `/connect`, etc., and the one-time initial `window.navigate(url)` call
/// in `create_or_update_console_window` below, which this same handler also
/// sees). `is_console_origin` below is what tells the two cases apart: same
/// scheme+host+port as the console's own origin is allowed through
/// unconditionally; anything else is treated as an external link.
///
/// Three prior fixes (#186's capability grant, #200's `"__TAURI__" in
/// window` check, #209's `pdpp_desktop_bridge` marker cookie) all died the
/// same way: a JS-side check deciding whether to attempt the native path,
/// which either evaluated false unconditionally (#186, #200) or measurably
/// never received the signal it was waiting for (#209 -- the cookie never
/// landed in the real webview's cookie store before the page ran). This
/// handler has no such check to fail: it is attached to the window object
/// itself in Rust at construction time, independent of anything the page's
/// own JS can observe or get wrong.
///
/// `https:` only for anything treated as external -- this is the one place
/// a URL from the console can reach `open::that_detached` at all, so the
/// allowlist lives entirely here now. Rejects `file:`, `javascript:`,
/// `data:`, and deliberately excludes `http:` too (which would let a
/// compromised page target loopback services via the OS opener) -- the
/// same rationale the now-deleted HTTP-bridge design's `open_external_url.
/// rs::validate_external_url` used, just enforced once here instead of
/// twice across a process boundary that no longer exists.
fn is_console_origin(url: &tauri::Url, console_origin: &tauri::Url) -> bool {
    url.scheme() == console_origin.scheme()
        && url.host_str() == console_origin.host_str()
        && url.port_or_known_default() == console_origin.port_or_known_default()
}

fn current_console_origin<R: Runtime>(app: &AppHandle<R>) -> Option<tauri::Url> {
    let state = app.try_state::<UnifiedRuntimeState>()?;
    let origin = state.console_origin.lock().ok()?;
    origin.as_deref()?.parse().ok()
}

/// Set to `1` to make `decide_console_navigation` log what it WOULD open
/// instead of actually calling `open::that_detached` -- for verification
/// runs (this file's own unit tests, a standalone repro binary, or a
/// scripted click against a real build) that need to prove the decision
/// fires correctly without launching the OS's real system browser. `open::
/// that_detached` shells out to `xdg-open` on Linux, which talks to
/// whatever desktop session is actually running, NOT the `DISPLAY` the
/// calling process was launched with -- wrapping a verification run in an
/// isolated Xvfb display does not contain this, confirmed the hard way: an
/// earlier verification run under this exact wrapper still opened a tab in
/// the owner's real, already-running browser, because `xdg-open`'s
/// single-instance handoff reaches the owner's live session regardless of
/// which display launched the calling process. Unset (the production
/// default) leaves behavior unchanged.
const OPEN_EXTERNAL_DRY_RUN_ENV_VAR: &str = "PDPP_OPEN_EXTERNAL_DRY_RUN";

fn open_external_dry_run_is_enabled() -> bool {
    std::env::var(OPEN_EXTERNAL_DRY_RUN_ENV_VAR).as_deref() == Ok("1")
}

/// Logs every navigation decision at `info`, unconditionally -- no debug
/// build needed -- so a real click against a packaged app is independently
/// checkable from the ordinary app log, not just from this file's own unit
/// tests. Three outcomes, one line each: `allowed-internal` (navigation
/// matches the console's own origin, proceeds normally),
/// `opened-externally` (denied in-app, handed to `open::that_detached`),
/// `refused` (denied, non-`https:` scheme, nothing opened). This is the
/// single place all three are decided, so this is also the single place
/// that needs to log them. While attached to a remote server a fourth,
/// `declined`, logs an owner's "Cancel" on the confirm dialog.
fn decide_console_navigation(url: &tauri::Url, console_origin: &tauri::Url) -> bool {
    decide_console_navigation_with(
        url,
        console_origin,
        matches!(
            crate::attach::current_target(),
            crate::attach::AttachTarget::Saved(_)
        ),
        ask_before_opening_externally,
        open_external_url,
        || {
            if let Some(app) = NAVIGATION_DIALOG_APP.get() {
                crate::attach_window::request_relaunch(app, None);
            } else {
                log::warn!("on_navigation: no app handle for restart; not restarting");
            }
        },
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NavigationPolicy {
    AllowInternal,
    RestartDesktop,
    QuitDesktop,
    /// Save the extension for the Claude desktop app and open it.
    AddToClaude,
    RefuseDesktopActionAttached,
    OpenExternally,
    /// Attached to a remote server: the page comes from that server, and
    /// the webview gives no signal that the owner clicked, so the owner
    /// confirms before the system browser opens anything.
    ConfirmThenOpen,
    Refuse,
}

fn console_navigation_policy(
    url: &tauri::Url,
    console_origin: &tauri::Url,
    attached: bool,
) -> NavigationPolicy {
    if is_console_origin(url, console_origin)
        && url.path() == "/__desktop/quit"
        && url.query().is_none()
        && url.fragment().is_none()
    {
        if attached {
            NavigationPolicy::RefuseDesktopActionAttached
        } else {
            NavigationPolicy::QuitDesktop
        }
    } else if is_console_origin(url, console_origin)
        && url.path() == crate::claude_extension::REQUEST_PATH
        && url.query().is_none()
        && url.fragment().is_none()
    {
        if attached {
            NavigationPolicy::RefuseDesktopActionAttached
        } else {
            NavigationPolicy::AddToClaude
        }
    } else if is_desktop_restart_url(url, console_origin) {
        if attached {
            NavigationPolicy::RefuseDesktopActionAttached
        } else {
            NavigationPolicy::RestartDesktop
        }
    } else if is_console_origin(url, console_origin) {
        NavigationPolicy::AllowInternal
    } else if url.scheme() != "https" {
        NavigationPolicy::Refuse
    } else if attached {
        NavigationPolicy::ConfirmThenOpen
    } else {
        NavigationPolicy::OpenExternally
    }
}

fn is_desktop_restart_url(url: &tauri::Url, console_origin: &tauri::Url) -> bool {
    is_console_origin(url, console_origin)
        && url.path() == "/__desktop/restart"
        && url.query().is_none()
        && url.fragment().is_none()
}

/// `decide_console_navigation` with the confirm dialog, opener and restart
/// injected. `confirm` gets the target origin and a reply callback; it must
/// not block, because navigation handlers run on the UI thread.
fn decide_console_navigation_with(
    url: &tauri::Url,
    console_origin: &tauri::Url,
    attached: bool,
    confirm: impl FnOnce(String, Box<dyn FnOnce(bool) + Send>),
    open: impl FnOnce(&tauri::Url) + Send + 'static,
    restart: impl FnOnce(),
) -> bool {
    match console_navigation_policy(url, console_origin, attached) {
        NavigationPolicy::AllowInternal => {
            log::info!("{}", console_navigation_notice(url, "allowed-internal"));
            return true;
        }
        NavigationPolicy::QuitDesktop => {
            if let Some(app) = NAVIGATION_DIALOG_APP.get() {
                app.exit(0);
            } else {
                log::warn!("on_navigation: no app handle for quit; not quitting");
            }
        }
        NavigationPolicy::AddToClaude => {
            log::info!("{}", console_navigation_notice(url, "add-to-claude"));
            if let Some(app) = NAVIGATION_DIALOG_APP.get() {
                crate::claude_extension::save_and_open(app.clone(), console_origin.clone());
            } else {
                log::warn!("on_navigation: no app handle; not adding to Claude");
            }
        }
        NavigationPolicy::RestartDesktop => {
            log::info!("{}", console_navigation_notice(url, "restart-requested"));
            restart();
        }
        NavigationPolicy::RefuseDesktopActionAttached => {
            log::warn!(
                "{}",
                console_navigation_notice(url, "refused (attached server)")
            );
        }
        NavigationPolicy::OpenExternally => open(url),
        NavigationPolicy::ConfirmThenOpen => {
            let target = url.clone();
            confirm(
                url.origin().ascii_serialization(),
                Box::new(move |accepted| {
                    if accepted {
                        open(&target);
                    } else {
                        log::info!("{}", console_navigation_notice(&target, "declined"));
                    }
                }),
            );
        }
        NavigationPolicy::Refuse => {
            log::warn!(
                "{}",
                console_navigation_notice(url, "refused (non-https scheme)")
            );
        }
    }
    false
}

/// Hand an `https:` URL to the system browser, or only log it when
/// `PDPP_OPEN_EXTERNAL_DRY_RUN=1`.
fn open_external_url(url: &tauri::Url) {
    if open_external_dry_run_is_enabled() {
        log::info!(
            "{}",
            console_navigation_notice(url, "opened-externally (dry run)")
        );
        return;
    }
    match open::that_detached(url.as_str()) {
        Ok(()) => log::info!("{}", console_navigation_notice(url, "opened-externally")),
        // Opener errors may echo the raw URL argument.
        Err(_) => log::error!(
            "{}",
            console_navigation_notice(url, "opened-externally failed to open")
        ),
    }
}

/// The app handle the navigation confirm dialog needs. Set once in `setup`.
static NAVIGATION_DIALOG_APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

/// The confirm text. `decide_console_navigation_with` passes the origin
/// only: a path or query can carry tokens, and the owner decides on the
/// site, not the page.
fn external_open_question(origin: &str) -> String {
    format!("The attached server's page wants to open {origin} in your browser.")
}

fn ask_before_opening_externally(origin: String, reply: Box<dyn FnOnce(bool) + Send>) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let Some(app) = NAVIGATION_DIALOG_APP.get() else {
        log::warn!("on_navigation: no app handle for the confirm dialog; not opening");
        reply(false);
        return;
    };
    app.dialog()
        .message(external_open_question(&origin))
        .title("Open in your browser?")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Open".to_string(),
            "Cancel".to_string(),
        ))
        .show(reply);
}

/// Never format the raw URL (or an opener error) into a navigation log.
fn console_navigation_notice(url: &tauri::Url, decision: &str) -> String {
    format!(
        "on_navigation: url={}{} decision={decision}",
        log_url_origin(url),
        url.path()
    )
}

#[cfg(test)]
mod restart_log_redaction_tests {
    use super::*;

    fn assert_warning_redacted(raw: &str) {
        let url = tauri::Url::parse(
            "https://USER_SENTINEL:PASSWORD_SENTINEL@example.test:8443//callback?code=SYNTHETIC_QUERY_SECRET#SYNTHETIC_FRAGMENT_SECRET"
        ).unwrap();
        for context in [
            "console_path_before_restart: console URL path failed validation",
            "console_url_preserving_path: rejected path for restart redirect",
        ] {
            let warning = console_restart_path_warning(&url, raw, context);
            for secret in [
                "SYNTHETIC_QUERY_SECRET",
                "SYNTHETIC_FRAGMENT_SECRET",
                "USER_SENTINEL",
                "PASSWORD_SENTINEL",
            ] {
                assert!(!warning.contains(secret), "warning leaked {secret}");
            }
            assert_eq!(
                warning,
                format!("{context}: url=https://example.test//callback, falling back to root")
            );
        }
    }

    #[test]
    fn restart_warnings_omit_query_secrets() {
        assert_warning_redacted("//callback?code=SYNTHETIC_QUERY_SECRET#SYNTHETIC_FRAGMENT_SECRET");
    }

    #[test]
    fn restart_warnings_omit_fragment_without_query() {
        assert_warning_redacted("//callback#SYNTHETIC_FRAGMENT_SECRET");
    }

    #[test]
    fn rejected_absolute_input_omits_userinfo() {
        assert_warning_redacted("https://USER_SENTINEL:PASSWORD_SENTINEL@example.test//callback?code=SYNTHETIC_QUERY_SECRET#SYNTHETIC_FRAGMENT_SECRET");
    }
}

/// Shared pure formatting boundary for restart validation warnings.
fn console_restart_path_warning(
    url: &tauri::Url,
    raw: &str,
    context: &str,
) -> String {
    // The rejected input need not be a valid path. Split both delimiters
    // before rendering it; never resolve it against the console origin.
    // log_url_origin shares navigation logging's userinfo-free policy.
    // An invalid absolute-URL input must not expose its authority either.
    let parsed = tauri::Url::parse(raw).ok();
    let path = parsed.as_ref().map(|url| url.path()).unwrap_or_else(|| {
        raw.split(['?', '#']).next().unwrap_or_default()
    });
    format!(
        "{context}: url={}{path}, falling back to root",
        log_url_origin(url)
    )
}

#[cfg(test)]
mod navigation_log_redaction_tests {
    use super::*;

    #[test]
    fn all_navigation_notices_omit_credentials() {
        for scheme in ["https", "http"] {
            let url = tauri::Url::parse(&format!(
                "{scheme}://USER_SENTINEL:PASSWORD_SENTINEL@example.test/consent?code=QUERY_SENTINEL#FRAGMENT_SENTINEL"
            )).unwrap();
            for decision in [
                "allowed-internal",
                "opened-externally (dry run)",
                "opened-externally",
                "opened-externally failed to open",
                "refused (non-https scheme)",
            ] {
                let notice = console_navigation_notice(&url, decision);
                assert_eq!(
                    notice,
                    format!("on_navigation: url={scheme}://example.test/consent decision={decision}")
                );
                for secret in ["USER_SENTINEL", "PASSWORD_SENTINEL", "QUERY_SENTINEL", "FRAGMENT_SENTINEL"] {
                    assert!(!notice.contains(secret));
                }
            }
        }
    }
}

/// A path+query string safe to append to a FRESH console origin this
/// process just built (never to a URL parsed from anywhere else). Rejects
/// anything that is not exactly one leading `/` followed by no further `/`
/// at the start (which would make it protocol-relative, e.g. `//evil.example`
/// resolving off-host per the browser's own URL-resolution rules -- the
/// same class of bug as the `is_local_url` CVE documented in
/// `local/HOST-BRIDGE-DESIGN-0918.md`) and rejects any backslash (some
/// browser/webview URL parsers normalize `\` to `/`, which can smuggle a
/// second slash past a naive `starts_with("//")` check).
///
/// Deliberately a NEWTYPE, not a bare `String`: the only way to get one is
/// through `parse`, which enforces the invariant once, so nothing downstream
/// can accidentally construct or receive an unvalidated path here — the
/// compiler, not code review, is what stops a future caller from skipping
/// validation.
struct ConsolePathAndQuery(String);

impl ConsolePathAndQuery {
    fn parse(raw: &str) -> Option<Self> {
        if !raw.starts_with('/') || raw.starts_with("//") || raw.contains('\\') {
            return None;
        }
        Some(Self(raw.to_string()))
    }
}

/// Rebuilds a console URL to navigate to after a restart: the origin ALWAYS
/// comes from `console_origin` (the freshly resolved `http://127.0.0.1:{new
/// port}` this process just started listening on, never from anything
/// carried over) — only the path+query may survive from `previous_path`.
/// This is the one place scheme/host/port could leak from an untrusted
/// source into the URL this app navigates its own authenticated webview to,
/// so it is structured so that cannot happen even if a caller passes a
/// malicious `previous_path`: `ConsolePathAndQuery::parse` is the only
/// entry point for the path half, and it fails closed to `console_origin`
/// unchanged (no path) rather than erroring, matching "reopening at root is
/// a papercut, refusing to reopen is a brick."
fn console_url_preserving_path(
    console_origin: &tauri::Url,
    previous_path: Option<&str>,
) -> tauri::Url {
    let Some(raw) = previous_path else {
        return console_origin.clone();
    };
    let Some(path_and_query) = ConsolePathAndQuery::parse(raw) else {
        log::warn!(
            "{}", console_restart_path_warning(console_origin, raw,
                "console_url_preserving_path: rejected path for restart redirect")
        );
        return console_origin.clone();
    };
    let mut url = console_origin.clone();
    // A fragment (for example `#remote-access`) is carried too, so a restart
    // returns to the same place on the page. Like the query, it is split off
    // first: `set_path` would percent-encode a literal `#` into the path.
    let (path_and_query, fragment) = match path_and_query.0.split_once('#') {
        Some((before, fragment)) => (before, Some(fragment)),
        None => (path_and_query.0.as_str(), None),
    };
    // `set_path` alone would percent-encode a literal `?` in the query
    // string into the path segment; splitting query off first keeps it in
    // `Url`'s own query slot, which is what `Url`'s output rendering and
    // every consumer of this URL (the webview, `is_console_origin`) expects.
    match path_and_query.split_once('?') {
        Some((path, query)) => {
            url.set_path(path);
            url.set_query(Some(query));
        }
        None => {
            url.set_path(path_and_query);
            url.set_query(None);
        }
    }
    url.set_fragment(fragment);
    url
}

fn owner_login_url(console_origin: &tauri::Url) -> tauri::Url {
    let mut url = console_origin.clone();
    url.set_path("/owner/login");
    url.set_query(Some("return_to=/"));
    url.set_fragment(None);
    url
}

struct ConsoleAuthentication {
    cookies: Vec<Cookie<'static>>,
    clear_cookie_names: &'static [&'static str],
}

impl ConsoleAuthentication {
    fn with_cookies(cookies: Vec<Cookie<'static>>) -> Self {
        Self {
            cookies,
            clear_cookie_names: &[],
        }
    }

    fn ordinary_login() -> Self {
        Self {
            cookies: Vec::new(),
            clear_cookie_names: &[OWNER_SESSION_COOKIE, OWNER_CREDENTIAL_REVEAL_COOKIE],
        }
    }
}

async fn navigate_console_window(
    window: &tauri::WebviewWindow,
    url: tauri::Url,
    authentication: ConsoleAuthentication,
) -> Result<(), String> {
    let webview = window.as_ref();
    for name in authentication.clear_cookie_names {
        crate::webview_cookies::delete_cookies_named(webview, &url, name)
            .await
            .map_err(|error| format!("Could not clear the console's existing sign-in cookies: {error}"))?;
    }
    #[cfg(not(target_os = "linux"))]
    if !authentication.clear_cookie_names.is_empty() {
        let cookies = webview
            .cookies_for_url(url.clone())
            .map_err(|_| "Could not verify the console's existing sign-in cookies were cleared".to_string())?;
        if cookies
            .iter()
            .any(|cookie| authentication.clear_cookie_names.contains(&cookie.name()))
        {
            return Err("Could not clear the console's existing sign-in cookies".to_string());
        }
    }
    if authentication.cookies.is_empty() {
        window
            .navigate(url)
            .map_err(|_| "Failed to navigate the console window".to_string())
    } else {
        crate::webview_cookies::set_cookies_then_navigate(
            window.as_ref(),
            authentication.cookies,
            url,
        )
        .await
    }
}

async fn create_or_update_console_window(
    app: &AppHandle,
    url: tauri::Url,
    authentication: ConsoleAuthentication,
    should_show: bool,
) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(CONSOLE_WINDOW_LABEL) {
        navigate_console_window(&window, url, authentication).await?;
        if should_show {
            window
                .show()
                .map_err(|error| format!("Failed to show console: {error}"))?;
            window
                .set_focus()
                .map_err(|error| format!("Failed to focus console: {error}"))?;
        }
        return Ok(());
    }

    let blank_url: tauri::Url = "about:blank"
        .parse()
        .map_err(|error| format!("Failed to create blank console URL: {error}"))?;
    let initial_origin = url.clone();
    let navigation_app = app.clone();
    // A managed restart can pick a new port and reuse this window.
    let navigation_origin = move || {
        current_console_origin(&navigation_app).unwrap_or_else(|| initial_origin.clone())
    };
    let window =
        WebviewWindowBuilder::new(app, CONSOLE_WINDOW_LABEL, WebviewUrl::External(blank_url))
            .title(crate::profile::decorate("DataConnect"))
            .initialization_script("window.__PDPP_DESKTOP_WEBVIEW__ = true;")
            .visible(false)
            // Sizing grounded in measured prior art, not a round number —
            // see ai/research/desktop-app-packaging/vscode-electron-window-state-sizing-precedent-2026.md.
            .inner_size(1280.0, 800.0)
            // The minimum is set after restoring the size, for the actual monitor.
            // Clamp to the monitor's work area when opening on a small display.
            .prevent_overflow()
            .center()
            // See `decide_console_navigation`'s doc comment for why this
            // exists and why it lives here (set once, on the builder, at
            // the console window's own construction) rather than as
            // anything the page's JS decides.
            .on_navigation(move |url| decide_console_navigation(url, &navigation_origin()))
            .build()
            .map_err(|error| format!("Failed to create console window: {error}"))?;

    if let Err(error) = navigate_console_window(&window, url, authentication).await {
        // A retry must build a fresh window with the current console origin and handlers.
        window.destroy().map_err(|destroy_error| {
            format!("{error}; failed to destroy unfinished console window: {destroy_error}")
        })?;
        return Err(error);
    }

    // tauri-plugin-window-state restores a saved SIZE in physical pixels with
    // no monitor/work-area check (only saved POSITION is validated against
    // available_monitors() before being applied) — see
    // ai/research/desktop-app-packaging/tauri-2-window-sizing-is-logical-pixels-but-window-state-restore-size-skips-monitor-clamping-2026.md.
    // Its restore runs synchronously during build(), before we set the actual
    // monitor-dependent minimum. Remember the monitor before writing bounds:
    // the writes themselves can produce move/resize events.
    let last_monitor = Mutex::new(None);
    clamp_to_current_monitor(&window, &last_monitor, None);
    let window_for_close = window.clone();
    window.on_window_event(move |event| {
        match event {
            WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                clamp_to_current_monitor(&window_for_close, &last_monitor, None);
            }
            WindowEvent::ScaleFactorChanged { scale_factor, .. } => {
                clamp_to_current_monitor(&window_for_close, &last_monitor, Some(*scale_factor));
            }
            _ => {}
        }
        if let WindowEvent::CloseRequested { api, .. } = event {
            // Cached, in-memory read only -- this handler runs on the
            // GTK/tao window-event thread, which also owns titlebar
            // hit-testing/redraw, so it must never block on disk I/O. See
            // ai/research/desktop-app-packaging/tauri-linux-unresponsive-titlebar-is-a-tao-wayland-csd-overlay-bug-not-a-blocked-main-thread-2026.md
            // (hypothesis H3) for why the previous `fs::read_to_string`
            // call here was a defect regardless of whether it was the root
            // cause of any specific reported freeze.
            if crate::commands::cached_close_to_tray_preference() {
                api.prevent_close();
                let _ = window_for_close.hide();
                // Off the window-event thread onto a blocking-friendly
                // worker: this does a state-file read/write plus a
                // notification-daemon round trip, both of which are
                // exactly the kind of blocking work this handler must not
                // do inline (see the comment above), and exactly the kind
                // of work that must not run on a plain (non-blocking)
                // async task either.
                let window_for_notice = window_for_close.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    notify_close_to_tray_once(&window_for_notice);
                });
            }
            // else: let the close proceed. With no other windows open this
            // drops to zero webview windows, which fires RunEvent::ExitRequested
            // with no exit code. lib.rs keeps unified mode resident in the
            // tray for that case, as it was while a hidden legacy window
            // existed; the tray's Quit is what reaches request_shutdown.
        }
    });
    if should_show {
        window
            .show()
            .map_err(|error| format!("Failed to show console: {error}"))?;
        window
            .set_focus()
            .map_err(|error| format!("Failed to focus console: {error}"))?;
    }
    Ok(())
}

/// Show a one-time "DataConnect keeps running in the tray" toast the first
/// time the window is closed-to-tray (never again after that), so a user's
/// first "did it actually close?" moment gets an answer instead of just a
/// window disappearing. Steady-state visibility is already covered by the
/// tray icon's own status label (`UnifiedStatus` in the tray menu) -- this
/// covers only the one-time first-use gap identified in
/// ai/research/desktop-app-packaging/orphaned-sidecar-processes-need-kernel-level-lifecycle-ownership-not-just-a-catchable-signal-handler-2026.md
/// section 5, item 5.
///
/// Best-effort: any failure (state-file I/O, notification permission, no
/// notification daemon running) is logged and swallowed, never surfaced to
/// the user or allowed to affect the close-to-tray behavior itself, which
/// has already completed (`prevent_close` + `hide`) by the time this runs.
fn notify_close_to_tray_once(window: &tauri::WebviewWindow) {
    let app = window.app_handle();
    match crate::commands::desktop_settings::mark_close_to_tray_notice_shown_if_first_time(app) {
        Ok(true) => {
            if let Err(error) = app
                .notification()
                .builder()
                .title("DataConnect")
                .body(if cfg!(target_os = "macos") {
                    "DataConnect keeps running. Click its icon in the Dock or the menu bar to open it again. To stop it, choose Quit from the menu bar icon."
                } else {
                    "DataConnect keeps running in the tray. Reopen it anytime from the tray icon, or quit from there."
                })
                .show()
            {
                log::warn!("Failed to show close-to-tray notice: {error}");
            }
        }
        Ok(false) => {
            // Already shown in a previous session -- steady-state, not an
            // error.
        }
        Err(error) => {
            log::warn!("Failed to read/write close-to-tray notice state: {error}");
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
struct ConsoleMonitor {
    work_size: tauri::PhysicalSize<u32>,
    work_position: tauri::PhysicalPosition<i32>,
    scale: f64,
    normal_window: bool,
}

/// The sidebar's preferred minimum is logical (800 × 600). A smaller
/// work area or a fitting size chosen on a smaller screen takes precedence.
fn console_minimum_inner_size(
    chosen: tauri::PhysicalSize<u32>,
    frame: tauri::PhysicalSize<u32>,
    work_size: tauri::PhysicalSize<u32>,
    scale: f64,
) -> tauri::PhysicalSize<u32> {
    let available_width = work_size.width.saturating_sub(frame.width).max(1);
    let available_height = work_size.height.saturating_sub(frame.height).max(1);
    tauri::PhysicalSize::new(
        ((800.0 * scale).ceil() as u32)
            .max(1)
            .min(available_width)
            .min(chosen.width.max(1)),
        ((600.0 * scale).ceil() as u32)
            .max(1)
            .min(available_height)
            .min(chosen.height.max(1)),
    )
}

/// Refresh on monitor/scale changes, not every drag or resize on the same
/// monitor. Leave maximized/fullscreen placement to the OS.
fn clamp_to_current_monitor(
    window: &tauri::WebviewWindow,
    last: &Mutex<Option<ConsoleMonitor>>,
    scale_override: Option<f64>,
) {
    let Ok(Some(monitor)) = window.current_monitor() else {
        return;
    };
    let work = monitor.work_area();
    let area = if work.size.width > 0 && work.size.height > 0 {
        (work.size, work.position)
    } else {
        (*monitor.size(), *monitor.position())
    };
    let current = ConsoleMonitor {
        work_size: area.0,
        work_position: area.1,
        scale: scale_override
            .unwrap_or_else(|| window.scale_factor().unwrap_or(monitor.scale_factor())),
        normal_window: !window.is_maximized().unwrap_or(false)
            && !window.is_fullscreen().unwrap_or(false)
            && !window.is_minimized().unwrap_or(false),
    };
    {
        let Ok(remembered) = last.lock() else {
            return;
        };
        if *remembered == Some(current) {
            return;
        }
    }
    let Ok(size) = window.outer_size() else {
        return;
    };
    let Ok(inner) = window.inner_size() else {
        return;
    };
    let Ok(position) = window.outer_position() else {
        return;
    };
    {
        let Ok(mut remembered) = last.lock() else {
            return;
        };
        *remembered = Some(current);
    }
    let frame = tauri::PhysicalSize::new(
        size.width.saturating_sub(inner.width),
        size.height.saturating_sub(inner.height),
    );
    let minimum = console_minimum_inner_size(inner, frame, current.work_size, current.scale);
    let _ = window.set_min_size(Some(minimum));

    if !current.normal_window {
        return;
    }
    let Some((clamped_size, clamped_position)) =
        clamp_bounds_to_monitor(size, position, current.work_size, current.work_position)
    else {
        return;
    };
    log::info!(
        "Clamping console window to current monitor ({}x{} at {},{}): size {}x{}, position {},{}",
        current.work_size.width,
        current.work_size.height,
        current.work_position.x,
        current.work_position.y,
        clamped_size.width,
        clamped_size.height,
        clamped_position.x,
        clamped_position.y
    );
    // set_size takes the client area; the clamping geometry uses the outer frame.
    if clamped_size != size {
        let _ = window.set_size(tauri::PhysicalSize::new(
            clamped_size.width.saturating_sub(frame.width).max(1),
            clamped_size.height.saturating_sub(frame.height).max(1),
        ));
    }
    if clamped_position != position {
        let _ = window.set_position(clamped_position);
    }
}

/// Pure geometry: shrink `size` to fit within `monitor_size` and clamp
/// `position` so the (possibly-shrunk) window's bounds stay within
/// `monitor_position`..`monitor_position + monitor_size`. Returns `None` if
/// the input already fits (no-op), so callers can skip the write-back.
///
/// Isolated from `Window`/`Monitor` so the clamping math itself is
/// unit-testable without a live windowing system.
fn clamp_bounds_to_monitor(
    mut size: tauri::PhysicalSize<u32>,
    mut position: tauri::PhysicalPosition<i32>,
    monitor_size: tauri::PhysicalSize<u32>,
    monitor_position: tauri::PhysicalPosition<i32>,
) -> Option<(tauri::PhysicalSize<u32>, tauri::PhysicalPosition<i32>)> {
    let mut changed = false;
    if size.width > monitor_size.width || size.height > monitor_size.height {
        size.width = size.width.min(monitor_size.width);
        size.height = size.height.min(monitor_size.height);
        changed = true;
    }
    let max_x = (monitor_position.x + monitor_size.width as i32 - size.width as i32)
        .max(monitor_position.x);
    let max_y = (monitor_position.y + monitor_size.height as i32 - size.height as i32)
        .max(monitor_position.y);
    if position.x < monitor_position.x || position.x > max_x {
        position.x = position.x.clamp(monitor_position.x, max_x);
        changed = true;
    }
    if position.y < monitor_position.y || position.y > max_y {
        position.y = position.y.clamp(monitor_position.y, max_y);
        changed = true;
    }

    changed.then_some((size, position))
}

fn set_status(app: &AppHandle, status: UnifiedStatus) {
    if let Ok(state) = app.state::<UnifiedRuntimeState>().status.lock() {
        let mut state = state;
        *state = status;
    }
    if let Some(window) = app.get_webview_window(STARTUP_WINDOW_LABEL) {
        let _ = window.emit("startup-status", startup_window_copy_with_note(app, status));
    }
    let Some(tray) = app.tray_by_id(&tray_icon_id()) else {
        return;
    };
    match build_tray_menu(app, status) {
        Ok(menu) => {
            if let Err(error) = tray.set_menu(Some(menu)) {
                log::error!("Failed to update tray status: {error}");
            }
        }
        Err(error) => log::error!("Failed to build tray status menu: {error}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io;
    use std::net::TcpListener;
    use std::path::Path;
    use std::sync::{Arc, Condvar, Mutex};
    use std::thread;
    use std::time::Instant;
    use tempfile::{tempdir, NamedTempFile};

    #[test]
    fn desktop_startup_identity_consumes_the_selected_name_and_preserves_single_owner() {
        let app_data = tempfile::tempdir().expect("scratch app data");
        let dir = create_startup_identity_dir(app_data.path()).expect("private startup directory");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dir.path()).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700);
        }
        let path = dir.path().join("identity.json");
        assert_eq!(
            consume_startup_identity(&path).unwrap(),
            InstallOwnerIdentity::default()
        );

        fs::write(&path, r#"{"installOwnerSignInName":null}"#).unwrap();
        assert_eq!(
            consume_startup_identity(&path).unwrap(),
            InstallOwnerIdentity::default()
        );
        assert!(!path.exists());

        fs::write(
            &path,
            r#"{"installOwnerSignInName":null,"installOwnerSignInUnavailable":true}"#,
        )
        .unwrap();
        let unavailable = consume_startup_identity(&path).unwrap();
        assert_eq!(unavailable.sign_in_name, None);
        assert!(unavailable.sign_in_unavailable);
        assert!(matches!(owner_sign_in("pw", &unavailable), OwnerSignIn::Required));
        assert!(!path.exists());

        fs::write(&path, r#"{"installOwnerSignInName":"install-admin"}"#).unwrap();
        assert_eq!(
            consume_startup_identity(&path).unwrap().sign_in_name.as_deref(),
            Some("install-admin")
        );
        assert!(!path.exists());
    }

    #[test]
    fn desktop_startup_identity_rejects_malformed_output_without_retrying_it() {
        let dir = tempfile::tempdir().expect("private startup directory");
        let path = dir.path().join("identity.json");
        fs::write(&path, r#"{"installOwnerSignInName":false}"#).unwrap();
        assert!(consume_startup_identity(&path).is_err());
        assert!(!path.exists());

        fs::write(&path, r#"{"installOwnerSignInUnavailable":true}"#).unwrap();
        assert!(consume_startup_identity(&path).is_err());
        assert!(!path.exists());
    }

    #[test]
    fn inactive_install_identity_uses_plain_login_and_does_not_open_recovery_password_window() {
        let identity = InstallOwnerIdentity {
            sign_in_name: None,
            sign_in_unavailable: true,
        };
        assert!(matches!(owner_sign_in("unused", &identity), OwnerSignIn::Required));
        assert!(!should_open_recovery_password_window(&identity));

        let active = InstallOwnerIdentity::default();
        assert!(matches!(owner_sign_in("password", &active), OwnerSignIn::Password { .. }));
        assert!(should_open_recovery_password_window(&active));
    }

    #[test]
    fn ordinary_owner_login_stays_same_origin_and_returns_to_console_home() {
        let origin: tauri::Url = "http://127.0.0.1:4311/settings?old=1#fragment"
            .parse()
            .expect("console URL");
        let login = owner_login_url(&origin);
        assert_eq!(login.origin(), origin.origin());
        assert_eq!(login.path(), "/owner/login");
        assert_eq!(login.query(), Some("return_to=/"));
        assert_eq!(login.fragment(), None);
    }

    #[test]
    fn ordinary_login_deletes_both_auth_cookies_in_order_before_navigation() {
        let authentication = ConsoleAuthentication::ordinary_login();
        assert!(authentication.cookies.is_empty(), "ordinary login gets no native cookies");
        assert_eq!(
            authentication.clear_cookie_names,
            [OWNER_SESSION_COOKIE, OWNER_CREDENTIAL_REVEAL_COOKIE]
        );

        let source = include_str!("unified.rs");
        let start = source
            .find("async fn navigate_console_window(")
            .expect("navigation helper exists");
        let end = source[start..]
            .find("\nasync fn create_or_update_console_window(")
            .map(|offset| start + offset)
            .expect("navigation helper ends");
        let navigation = &source[start..end];
        let delete = navigation
            .find("delete_cookies_named(")
            .expect("named cookie deletion happens");
        assert!(navigation[delete..].contains(".await"), "wait for cookie deletion");
        let verify = navigation.find("cookies_for_url(").unwrap_or(usize::MAX);
        let navigate = navigation
            .find("window\n            .navigate(url)")
            .expect("navigate after cookie preparation");
        assert!(delete < navigate, "delete cookies before navigation");
        assert!(verify < navigate, "verify deletion before navigation on non-Linux");

        let window_creation_end = source[end..]
            .find("\n/// Show a one-time ")
            .map(|offset| end + offset)
            .expect("window helper ends");
        let window_creation = &source[end..window_creation_end];
        assert_eq!(
            window_creation.matches("navigate_console_window(").count(),
            2,
            "new and reused windows share the cleanup path"
        );
    }

    #[cfg(target_os = "linux")]
    fn run_startup_window_test<Fut>(test: impl FnOnce(AppHandle) -> Fut)
    where
        Fut: std::future::Future<Output = ()> + Send + 'static,
    {
        use std::borrow::Cow;
        use tauri::utils::assets::{AssetKey, AssetsIter, CspHash};

        struct StartupAsset;

        impl tauri::Assets<tauri::Wry> for StartupAsset {
            fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
                (key.as_ref() == "/startup.html").then(|| {
                    // The mock context omits the generated global API bundle.
                    // Use the real IPC transport for the page's initial status.
                    Cow::Owned(include_str!("../../public/startup.html").replacen(
                        "<head>",
                        r#"<head><script>
                            window.__TAURI__ = {
                                core: { invoke: command => window.__TAURI_INTERNALS__.invoke(command) },
                                event: { listen() {} },
                            };
                        </script>"#,
                        1,
                    ).into_bytes())
                })
            }

            fn iter(&self) -> Box<AssetsIter<'_>> {
                Box::new(std::iter::empty())
            }

            fn csp_hashes(&self, _: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
                Box::new(std::iter::empty())
            }
        }

        let context = tauri::test::mock_context(StartupAsset);
        let app = tauri::Builder::<tauri::Wry>::default()
            .any_thread()
            .manage(UnifiedRuntimeState::default())
            .invoke_handler(tauri::generate_handler![startup_window_status])
            .build(context)
            .expect("build startup window fixture");
        let handle = app.handle().clone();
        let test_task = tauri::async_runtime::spawn(test(handle.clone()));
        let exit_task = tauri::async_runtime::spawn(async move {
            let result = test_task.await;
            handle.exit(0);
            result
        });
        app.run_return(|_, event| {
            if let tauri::RunEvent::ExitRequested {
                code: None, api, ..
            } = event
            {
                api.prevent_exit();
            }
        });
        tauri::async_runtime::block_on(exit_task)
            .expect("exit startup window fixture")
            .expect("run startup window fixture");
    }

    #[cfg(target_os = "linux")]
    async fn wait_for_fixture_window(mut ready: impl FnMut() -> bool) {
        tokio::time::timeout(Duration::from_secs(5), async {
            while !ready() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("fixture window did not reach the expected state");
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "needs an isolated X display and session bus"]
    fn a_failed_restart_reopens_a_closed_startup_window() {
        run_startup_window_test(|app| async move {
            let server = FakeHttpServer::start(vec![("/settings", ("200 OK", "Settings"))]);
            let url = server.url("/settings").parse().unwrap();
            create_or_update_console_window(
                &app,
                url,
                ConsoleAuthentication::with_cookies(Vec::new()),
                true,
            )
                .await
                .unwrap();
            let console = app.get_webview_window(CONSOLE_WINDOW_LABEL).unwrap();
            wait_for_fixture_window(|| console.url().is_ok_and(|url| url.path() == "/settings"))
                .await;

            // A console hidden in the tray is restarted behind the small window.
            console.hide().unwrap();
            wait_for_fixture_window(|| !console.is_visible().unwrap()).await;
            let result = restart_managed_stack_with_stack_guard(&app, RestartNotice::Settings, |path, _| {
                let app = app.clone();
                async move {
                    assert_eq!(path.as_deref(), Some("/settings"));
                    assert!(
                        !console.is_visible().unwrap(),
                        "hide the console before teardown"
                    );
                    app.get_webview_window(STARTUP_WINDOW_LABEL)
                        .unwrap()
                        .close()
                        .unwrap();
                    wait_for_fixture_window(|| {
                        app.get_webview_window(STARTUP_WINDOW_LABEL).is_none()
                    })
                    .await;
                    Err(BootstrapFailure::at(
                        StartupFailureKind::Server,
                        "fixture failure".into(),
                    ))
                }
            })
            .await;
            assert_eq!(result, Err("fixture failure".into()));

            let startup = app
                .get_webview_window(STARTUP_WINDOW_LABEL)
                .expect("reopen the error window");
            assert!(startup.is_visible().unwrap());
            use webkit2gtk::WebViewExt;
            // Read the real startup page after its status IPC has resolved.
            let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
            loop {
                    let (send, receive) = tokio::sync::oneshot::channel();
                    startup.with_webview(move |webview| {
                        webview.inner().evaluate_javascript(
                            r#"
                                if (document.querySelector('#message')?.textContent !==
                                        "DataConnect couldn't start its server. Try again or show the log."
                                    || document.querySelector('#actions')?.hidden !== false
                                    || document.querySelector('#retry')?.textContent !== 'Try again') {
                                    throw new Error(JSON.stringify({
                                        page: location.href,
                                        message: document.querySelector('#message')?.textContent,
                                        actionsHidden: document.querySelector('#actions')?.hidden,
                                        hasBridge: !!window.__TAURI__,
                                    }));
                                }
                                true;
                            "#,
                            None, None, None::<&gtk::gio::Cancellable>,
                            move |result| { let _ = send.send(result.map(|_| ())); },
                        );
                    }).unwrap();
                    match tokio::time::timeout_at(deadline, receive).await
                        .expect("evaluate startup page").unwrap()
                    {
                        Ok(()) => break,
                        Err(error) if tokio::time::Instant::now() >= deadline - Duration::from_millis(20) => {
                            panic!("a visible error and Try again on the startup page: {error}");
                        }
                        Err(_) => tokio::time::sleep(Duration::from_millis(20)).await,
                    }
            }
        });
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "needs an isolated X display and session bus"]
    fn a_server_that_cannot_be_restarted_opens_the_window_with_try_again() {
        run_startup_window_test(|app| async move {
            let directory = tempdir().unwrap();
            let state = app.state::<UnifiedRuntimeState>();
            set_status(&app, UnifiedStatus::Ready);

            // As at a real start: the stack is registered under the gate.
            let gate = state.stack_start_gate.clone().lock_owned().await;
            let sink = UnifiedEventSink { app: app.clone() };
            let login_log = directory.path().join("login.log");
            let crash_marker = directory.path().join("crash.marker");
            let stack = tokio::task::spawn_blocking(move || {
                let ri_script = fake_ri_script(&login_log, Some(&crash_marker), None, None);
                let console_script = fake_console_script();
                fake_stack(
                    ri_script.path(),
                    console_script.path(),
                    sink,
                    RestartPolicy::Never,
                    BTreeMap::new(),
                )
                .0
            })
            .await
            .unwrap();
            *state.stack.lock().unwrap() = Some(stack);
            drop(gate);

            tokio::time::timeout(Duration::from_secs(30), async {
                while app.get_webview_window(STARTUP_WINDOW_LABEL).is_none() {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .expect("the window must open by itself");
            assert!(state.stack.lock().unwrap().is_none(), "a new start needs an empty place");
            // What `startup_retry` requires, and the page shows its button for.
            assert_eq!(unified_status(&app), UnifiedStatus::Error);
            assert_eq!(startup_failure(&app), Some(StartupFailureKind::Server));
            assert!(startup_window_copy(UnifiedStatus::Error, startup_failure(&app)).failed);
        });
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "needs an isolated X display and session bus"]
    fn a_failed_tray_action_leaves_the_status_alone() {
        run_startup_window_test(|app| async move {
            set_status(&app, UnifiedStatus::Ready);
            // No console address is known, so there is nothing to open.
            assert!(browser_console_url(&app).is_err());
            handle_tray_menu_event(&app, tauri::menu::MenuEvent { id: "open-browser".into() });
            assert_eq!(unified_status(&app), UnifiedStatus::Ready);
        });
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "needs an isolated X display and session bus"]
    fn an_automatic_repeat_replaces_the_open_error_window_with_the_console() {
        run_startup_window_test(|app| async move {
            let server = FakeHttpServer::start(vec![("/", ("200 OK", "Home"))]);
            let result = restart_managed_stack_with_stack_guard(&app, RestartNotice::Settings, |_, _| async {
                Err(BootstrapFailure::at(
                    StartupFailureKind::Server,
                    "fixture failure".into(),
                ))
            })
            .await;
            assert!(result.is_err());
            wait_for_fixture_window(|| {
                app.get_webview_window(STARTUP_WINDOW_LABEL)
                    .is_some_and(|window| window.is_visible().unwrap())
            })
            .await;

            let result = restart_managed_stack_with_stack_guard(&app, RestartNotice::Retry, |path, should_show| {
                let app = app.clone();
                let origin = server.url("/");
                async move {
                    finish_bootstrap(
                        &app,
                        OwnerSignIn::Session("test".into()),
                        origin.clone(),
                        origin,
                        false,
                        should_show,
                        "",
                        path,
                        None,
                    )
                    .await
                }
            })
            .await;
            assert_eq!(result, Ok(()));
            wait_for_fixture_window(|| app.get_webview_window(STARTUP_WINDOW_LABEL).is_none()).await;
            let console = app.get_webview_window(CONSOLE_WINDOW_LABEL).unwrap();
            assert!(console.is_visible().unwrap(), "the error window closed and left nothing");
        });
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "needs an isolated X display and session bus"]
    fn an_automatic_repeat_opens_no_window_and_leaves_a_ready_stack_alone() {
        run_startup_window_test(|app| async move {
            set_status(&app, UnifiedStatus::Error);
            let server = FakeHttpServer::start(vec![("/", ("200 OK", "Home"))]);
            let result = restart_managed_stack_with_stack_guard(&app, RestartNotice::Retry, |path, should_show| {
                let app = app.clone();
                let origin = server.url("/");
                async move {
                    assert!(app.get_webview_window(STARTUP_WINDOW_LABEL).is_none());
                    finish_bootstrap(
                        &app,
                        OwnerSignIn::Session("test".into()),
                        origin.clone(),
                        origin,
                        false,
                        should_show,
                        "",
                        path,
                        None,
                    )
                    .await
                }
            })
            .await;
            assert_eq!(result, Ok(()));
            assert_eq!(unified_status(&app), UnifiedStatus::Ready);
            let console = app.get_webview_window(CONSOLE_WINDOW_LABEL).unwrap();
            assert!(!console.is_visible().unwrap(), "nobody asked for this window");

            // "Try again" started the stack while the repeat waited for the gate.
            let result = restart_managed_stack_with_stack_guard(&app, RestartNotice::Retry, |_, _| async {
                Err(BootstrapFailure::from("restarted a stack that is ready".to_string()))
            })
            .await;
            assert_eq!(result, Ok(()));
            assert_eq!(unified_status(&app), UnifiedStatus::Ready);
        });
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "needs an isolated X display and session bus"]
    fn retry_after_restart_failure_restores_the_existing_console() {
        run_startup_window_test(|app| async move {
            let server = FakeHttpServer::start(vec![
                ("/", ("200 OK", "Home")),
                ("/settings", ("200 OK", "Settings")),
            ]);
            let url = server.url("/settings").parse().unwrap();
            create_or_update_console_window(
                &app,
                url,
                ConsoleAuthentication::with_cookies(Vec::new()),
                true,
            )
                .await
                .unwrap();
            let console = app.get_webview_window(CONSOLE_WINDOW_LABEL).unwrap();
            wait_for_fixture_window(|| console.url().is_ok_and(|url| url.path() == "/settings"))
                .await;

            console.hide().unwrap();
            wait_for_fixture_window(|| !console.is_visible().unwrap()).await;
            let result = restart_managed_stack_with_stack_guard(&app, RestartNotice::Settings, |_, _| async {
                Err(BootstrapFailure::at(
                    StartupFailureKind::Server,
                    "fixture failure".into(),
                ))
            })
            .await;
            assert!(result.is_err());
            app.get_webview_window(STARTUP_WINDOW_LABEL).unwrap().close().unwrap();
            wait_for_fixture_window(|| app.get_webview_window(STARTUP_WINDOW_LABEL).is_none()).await;
            focus_or_bootstrap(app.clone());
            wait_for_fixture_window(|| {
                app.get_webview_window(STARTUP_WINDOW_LABEL)
                    .is_some_and(|window| window.is_visible().unwrap())
            }).await;
            let startup = app.get_webview_window(STARTUP_WINDOW_LABEL).unwrap();
            startup.hide().unwrap();
            wait_for_fixture_window(|| !startup.is_visible().unwrap()).await;
            focus_or_bootstrap(app.clone());
            wait_for_fixture_window(|| startup.is_visible().unwrap()).await;
            assert!(startup_window_status(app.clone()).failed);
            assert!(!console.is_visible().unwrap());

            bootstrap_and_open_console(&app, true, |path| {
                let app = app.clone();
                let origin = server.url("/");
                async move {
                    assert_eq!(path.as_deref(), Some("/settings"));
                    finish_bootstrap(
                        &app,
                        OwnerSignIn::Session("test".into()),
                        origin.clone(),
                        origin,
                        false,
                        true,
                        "",
                        path,
                        None,
                    )
                    .await
                }
            })
            .await;
            wait_for_fixture_window(|| app.get_webview_window(STARTUP_WINDOW_LABEL).is_none())
                .await;
            assert!(
                console.is_visible().unwrap(),
                "show the same console window"
            );
            assert_eq!(console.url().unwrap().path(), "/settings");
            assert_eq!(unified_status(&app), UnifiedStatus::Ready);
        });
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "needs an isolated X display and session bus"]
    fn a_failed_first_console_navigation_allows_a_clean_retry() {
        let app = tauri::Builder::<tauri::Wry>::default()
            .any_thread()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("build isolated webview fixture");
        let (destroyed, destruction) = tokio::sync::oneshot::channel();
        let handle = app.handle().clone();
        let fixture = TcpListener::bind("127.0.0.1:0").expect("bind loopback fixture");
        let url: tauri::Url = format!("http://{}/", fixture.local_addr().unwrap())
            .parse()
            .unwrap();
        let task = tauri::async_runtime::spawn(async move {
            // WebKitGTK's native cookie builder rejects a cookie without a domain.
            let authentication = ConsoleAuthentication::with_cookies(vec![Cookie::new("test_session", "invalid")]);
            let first = create_or_update_console_window(&handle, url.clone(), authentication, false).await;
            let destroyed = tokio::time::timeout(Duration::from_secs(3), destruction).await;
            let had_console = handle.get_webview_window(CONSOLE_WINDOW_LABEL).is_some();
            let retry = create_or_update_console_window(&handle, url, ConsoleAuthentication::with_cookies(Vec::new()), false).await;
            let has_console = handle.get_webview_window(CONSOLE_WINDOW_LABEL).is_some();
            handle.exit(0);
            (first, destroyed, had_console, retry, has_console)
        });
        let mut destroyed = Some(destroyed);
        app.run_return(move |_, event| match event {
            tauri::RunEvent::WindowEvent {
                label,
                event: WindowEvent::Destroyed,
                ..
            } if label == CONSOLE_WINDOW_LABEL => {
                if let Some(sender) = destroyed.take() {
                    let _ = sender.send(());
                }
            }
            tauri::RunEvent::ExitRequested { code: None, api, .. } => api.prevent_exit(),
            _ => {}
        });
        let (first, destroyed, had_console, retry, has_console) =
            tauri::async_runtime::block_on(task).expect("run console window fixture");
        assert_eq!(
            first.expect_err("initial navigation must fail"),
            "Failed to construct authentication cookie"
        );
        assert!(matches!(destroyed, Ok(Ok(()))), "failed console stayed open");
        assert!(!had_console, "retry should start without a console");
        assert_eq!(retry, Ok(()));
        assert!(has_console, "retry should register a fresh console");
    }

    #[test]
    fn startup_window_copy_for_starting() {
        assert_eq!(
            startup_window_copy(UnifiedStatus::Starting, None).message,
            "Starting DataConnect on this computer"
        );
    }

    #[test]
    fn starting_says_why_it_is_long_only_while_the_server_prepares_records() {
        let dir = std::env::temp_dir().join(format!("pdpp-startup-note-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let database = dir.join("pdpp.sqlite");
        let sentence = "Preparing your records. This happens once and can take a minute.";
        let note = dir.join("pdpp.sqlite.preparing-records");
        let starting = || startup_window_copy(UnifiedStatus::Starting, None);
        assert_eq!(with_preparing_note(starting(), UnifiedStatus::Starting, Some(&database)).detail, None);
        fs::write(&note, format!("{sentence}\n")).unwrap();
        let copy = with_preparing_note(starting(), UnifiedStatus::Starting, Some(&database));
        assert_eq!(copy.message, "Starting DataConnect on this computer");
        assert_eq!(copy.detail.as_deref(), Some(sentence));
        assert!(!copy.failed, "a long start is shown as starting, never as a failure");
        // Not shown in any other state, and never without a database path.
        let ready = startup_window_copy(UnifiedStatus::Ready, None);
        assert_eq!(with_preparing_note(ready, UnifiedStatus::Ready, Some(&database)).detail, None);
        assert_eq!(with_preparing_note(starting(), UnifiedStatus::Starting, None).detail, None);
        fs::remove_file(&note).unwrap();
        fs::remove_dir(&dir).unwrap();
    }

    #[test]
    fn restart_notices_say_what_is_happening_and_for_how_long() {
        assert_eq!(
            RestartNotice::SignInOn.message(),
            "Turning on sign-in. A few seconds."
        );
        assert_eq!(
            RestartNotice::SignInChanged.message(),
            "Updating sign-in. A few seconds."
        );
        assert_eq!(
            RestartNotice::Settings.message(),
            "Applying your change. A few seconds."
        );
    }

    #[test]
    fn the_restart_cover_carries_the_notice_and_is_reused() {
        let script = restart_cover_script(RestartNotice::SignInOn.message());
        assert!(script.contains(r#"var text = "Turning on sign-in. A few seconds.";"#));
        assert!(script.contains(RESTART_COVER_ID));
        // A second restart reuses the cover and only changes its words.
        assert!(script.contains("document.getElementById(id)"));
        assert!(script.contains("position:fixed;inset:0"));
    }

    #[test]
    fn a_console_that_is_not_on_screen_is_not_covered() {
        let app = tauri::test::mock_app();
        app.manage(UnifiedRuntimeState::default());
        assert!(!cover_visible_console(app.handle(), RestartNotice::SignInOn));
    }

    #[test]
    fn startup_window_copy_for_restarting() {
        let copy = startup_window_copy(UnifiedStatus::Restarting, None);
        assert_eq!(copy.message, "DataConnect is restarting on this computer.");
        assert!(!copy.failed);
    }

    #[test]
    fn untyped_bootstrap_errors_display_generic_copy() {
        let failure = BootstrapFailure::from("Could not sign in or start the server".to_string());
        let BootstrapFailure::Other { kind, .. } = failure else {
            panic!("untyped errors must use the startup window");
        };
        assert_eq!(kind, StartupFailureKind::Unknown);
        assert_eq!(
            startup_window_copy(UnifiedStatus::Error, Some(kind)).message,
            "DataConnect couldn't start. Try again or show the log."
        );
    }

    #[test]
    fn startup_window_copy_for_ready() {
        assert_eq!(startup_window_copy(UnifiedStatus::Ready, None).message, "DataConnect is ready");
    }

    #[test]
    fn startup_window_copy_for_needs_recovery() {
        assert_eq!(
            startup_window_copy(UnifiedStatus::NeedsRecovery, None).message,
            "DataConnect needs your recovery code to open this computer's vault"
        );
    }

    #[test]
    fn startup_window_copy_for_server_failure() {
        let copy = startup_window_copy(UnifiedStatus::Error, Some(StartupFailureKind::Server));
        assert!(copy.failed);
        assert!(copy.message.contains("server"));
    }

    #[test]
    fn startup_window_copy_for_sign_in_failure() {
        let copy = startup_window_copy(UnifiedStatus::Error, Some(StartupFailureKind::SignIn));
        assert!(copy.failed);
        assert!(copy.message.contains("sign in"));
    }

    #[test]
    fn startup_window_copy_for_console_failure() {
        let copy = startup_window_copy(UnifiedStatus::Error, Some(StartupFailureKind::Console));
        assert!(copy.failed);
        assert!(copy.message.contains("window"));
    }

    #[test]
    fn startup_window_copy_for_window_failure() {
        let copy = startup_window_copy(UnifiedStatus::Error, Some(StartupFailureKind::Window));
        assert!(copy.failed);
        assert!(copy.message.contains("window"));
    }

    #[test]
    fn startup_keychain_failure_routes_to_the_recovery_window() {
        let failure = BootstrapFailure::from(DatabaseKeyError::StartupSecrets(
            "keychain read denied".into(),
        ));
        assert!(matches!(
            failure,
            BootstrapFailure::Recovery {
                page: RecoveryPage::StartupSecrets,
                ..
            }
        ));
    }

    #[test]
    fn quit_during_managed_launch_stops_late_handles_without_publication() {
        use std::sync::Barrier;

        let shutdown = Arc::new(Mutex::new(ShutdownState::default()));
        let stopped = Arc::new(Mutex::new(Vec::new()));
        let shared_stack = Arc::new(Mutex::new(None));
        let reached_handoff = Arc::new(Barrier::new(2));
        let continue_handoff = Arc::new(Barrier::new(2));
        let worker = {
            let (shutdown, stopped, shared_stack, reached_handoff, continue_handoff) = (
                shutdown.clone(), stopped.clone(), shared_stack.clone(),
                reached_handoff.clone(), continue_handoff.clone(),
            );
            thread::spawn(move || {
                let fake = "fake-sidecar";
                reached_handoff.wait();
                continue_handoff.wait();
                settle_managed_start(
                    &shutdown,
                    fake,
                    |pending| {
                        *shared_stack.lock().unwrap() = pending.take();
                        Ok(())
                    },
                    |rejected| stopped.lock().unwrap().push(rejected),
                )
            })
        };
        reached_handoff.wait();
        shutdown.lock().unwrap().requested = true;
        continue_handoff.wait();
        assert!(worker.join().unwrap().is_err());
        assert_eq!(*shared_stack.lock().unwrap(), None);
        assert_eq!(*stopped.lock().unwrap(), vec!["fake-sidecar"]);
    }

    #[test]
    fn only_a_profile_build_without_a_server_opens_the_attach_window_at_launch() {
        use crate::attach::AttachTarget;
        assert!(opens_attach_window_at_launch(Some("p"), &AttachTarget::Local));
        assert!(!opens_attach_window_at_launch(None, &AttachTarget::Local));
        assert!(!opens_attach_window_at_launch(Some("p"), &AttachTarget::Environment));
    }

    #[test]
    fn unhandled_deep_link_notice_omits_the_grant_secret() {
        let url: tauri::Url = "example://connect?sessionId=s-1&secret=hunter2&scopes=a"
            .parse()
            .expect("url");
        let notice = unhandled_deep_link_notice(&url);
        assert!(notice.contains("example://connect"), "{notice}");
        assert!(!notice.contains("hunter2") && !notice.contains("s-1"), "{notice}");
    }

    const CLAIM_SECRET: &str = "pcs_AbCdEf0123456789_-AbCdEf0123456789_-AbCd";

    fn claim_link(raw: &str) -> Option<ProviderClaimLink> {
        ProviderClaimLink::parse(&raw.parse::<tauri::Url>().expect("url"))
    }

    #[test]
    fn a_provider_claim_link_carries_the_connector_and_the_secret() {
        let link = claim_link(&format!(
            "dataconnect://provider-auth/claim?connector=github&secret={CLAIM_SECRET}"
        ))
        .expect("a valid link");
        assert_eq!(link.connector, "github");
        assert_eq!(link.secret, CLAIM_SECRET);
    }

    #[test]
    fn a_provider_claim_link_of_any_other_shape_is_refused() {
        let ok = format!("connector=github&secret={CLAIM_SECRET}");
        for raw in [
            format!("other://provider-auth/claim?{ok}"),
            format!("dataconnect://grant/claim?{ok}"),
            format!("dataconnect://provider-auth/other?{ok}"),
            format!("dataconnect://provider-auth/claim?{ok}#frag"),
            format!("dataconnect://provider-auth/claim?{ok}&extra=1"),
            format!("dataconnect://provider-auth/claim?{ok}&connector=gmail"),
            format!("dataconnect://provider-auth/claim?secret={CLAIM_SECRET}"),
            "dataconnect://provider-auth/claim?connector=github".to_string(),
            format!("dataconnect://provider-auth/claim?connector=a%2Fb&secret={CLAIM_SECRET}"),
            format!("dataconnect://provider-auth/claim?connector=&secret={CLAIM_SECRET}"),
            format!("dataconnect://provider-auth/claim?connector={}&secret={CLAIM_SECRET}", "a".repeat(129)),
            "dataconnect://provider-auth/claim?connector=github&secret=pcs_short".to_string(),
            "dataconnect://provider-auth/claim?connector=github&secret=abcdefghijklmnopqrstuvwxyz".to_string(),
            format!("dataconnect://provider-auth/claim?connector=github&secret={CLAIM_SECRET}%2F"),
        ] {
            assert!(claim_link(&raw).is_none(), "{raw}");
        }
    }

    #[test]
    fn the_claim_goes_to_the_console_in_the_fragment_and_never_the_query() {
        let link = claim_link(&format!(
            "dataconnect://provider-auth/claim?connector=github&secret={CLAIM_SECRET}"
        ))
        .expect("a valid link");
        let origin: tauri::Url = "http://127.0.0.1:3000/connect?old=1#old".parse().expect("origin");
        let url = link.console_url(&origin);
        assert_eq!(url.origin(), origin.origin());
        assert_eq!(url.path(), "/connect/provider-auth/github");
        assert_eq!(url.query(), None);
        assert_eq!(url.fragment(), Some(format!("claim={CLAIM_SECRET}").as_str()));
    }

    const FAKE_READINESS_DEADLINE: Duration = Duration::from_secs(3);
    const FAKE_RESTART_BACKOFF: Duration = Duration::from_millis(25);
    const FAKE_STOP_TOTAL: Duration = Duration::from_secs(2);

    #[derive(Clone, Default)]
    struct RecordingSink(Arc<(Mutex<Vec<ProcessLifecycleEvent>>, Condvar)>);

    impl EventSink for RecordingSink {
        fn emit(&self, event: ProcessLifecycleEvent) {
            let (events, changed) = &*self.0;
            events.lock().expect("lifecycle events lock").push(event);
            changed.notify_all();
        }
    }

    fn wait_for_fake_ri_restart(
        events: &Arc<(Mutex<Vec<ProcessLifecycleEvent>>, Condvar)>,
        idle_window: Duration,
    ) -> Result<Vec<ProcessLifecycleEvent>, String> {
        let (events_lock, changed) = &**events;
        let mut events = events_lock
            .lock()
            .map_err(|_| "lifecycle events lock poisoned".to_string())?;
        let mut last_ri_event_count = events
            .iter()
            .filter(|event| event.label == RI_LABEL)
            .count();
        let mut last_progress_at = Instant::now();

        loop {
            let ready_count = events
                .iter()
                .filter(|event| {
                    event.label == RI_LABEL && matches!(event.state, LifecycleState::Ready)
                })
                .count();
            let restarted = events.iter().any(|event| {
                event.label == RI_LABEL && matches!(event.state, LifecycleState::Restarting)
            });
            if ready_count >= 2 && restarted {
                return Ok(events.clone());
            }

            let idle_remaining = idle_window.saturating_sub(last_progress_at.elapsed());
            if idle_remaining.is_zero() {
                return Err(format!(
                    "no RI lifecycle progress for {idle_window:?}; observed {last_ri_event_count} RI events"
                ));
            }
            events = changed
                .wait_timeout(events, idle_remaining)
                .map_err(|_| "lifecycle events lock poisoned while waiting".to_string())?
                .0;

            let current_ri_event_count = events
                .iter()
                .filter(|event| event.label == RI_LABEL)
                .count();
            if current_ri_event_count > last_ri_event_count {
                last_ri_event_count = current_ri_event_count;
                last_progress_at = Instant::now();
            }
        }
    }

    fn node_program() -> PathBuf {
        std::env::split_paths(&std::env::var_os("PATH").expect("test PATH"))
            .map(|directory| directory.join("node"))
            .find(|candidate| candidate.is_file())
            .unwrap_or_else(|| PathBuf::from("node"))
    }

    fn write_script(source: String) -> NamedTempFile {
        let script = NamedTempFile::new().expect("fake launcher file");
        fs::write(script.path(), source).expect("fake launcher source");
        script
    }

    // Captured verbatim from this repo's own `apps/console/.next/server/
    // app/_global-error.html` (a real Next.js standalone-mode server-
    // rendered response), so this test exercises the real HTML shape, not
    // a hand-simplified fixture that might not match what Next actually
    // emits.
    const REAL_NEXT_HTML_FRAGMENT: &str = r#"<!DOCTYPE html><html id="__next_error__"><head><meta charSet="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/><link rel="preload" as="script" fetchPriority="low" href="/_next/static/chunks/webpack-1965db51f108a349.js"/><script src="/_next/static/chunks/87c73c54-fe9448718f10265c.js" async=""></script></head><body></body></html>"#;

    #[test]
    fn extract_first_static_asset_url_finds_the_preload_link_in_real_next_html() {
        assert_eq!(
            extract_first_static_asset_url(REAL_NEXT_HTML_FRAGMENT),
            Some("/_next/static/chunks/webpack-1965db51f108a349.js".to_string())
        );
    }

    #[test]
    fn extract_first_static_asset_url_prefers_the_first_reference_in_document_order() {
        let html = r#"<html><head><script src="/_next/static/chunks/a.js"></script><script src="/_next/static/chunks/b.js"></script></head></html>"#;
        assert_eq!(
            extract_first_static_asset_url(html),
            Some("/_next/static/chunks/a.js".to_string())
        );
    }

    #[test]
    fn extract_first_static_asset_url_ignores_an_unquoted_mention() {
        // A copyright string or comment containing the literal text must
        // not be mistaken for a real asset reference -- only a quoted
        // attribute value counts.
        let html = "<!-- built from /_next/internal-tooling --><html></html>";
        assert_eq!(extract_first_static_asset_url(html), None);
    }

    #[test]
    fn extract_first_static_asset_url_returns_none_for_a_page_with_no_next_assets() {
        assert_eq!(
            extract_first_static_asset_url("<html><body>plain</body></html>"),
            None
        );
    }

    #[test]
    fn extract_first_static_asset_url_handles_single_quoted_attributes() {
        let html = r#"<script src='/_next/static/chunks/single-quoted.js'></script>"#;
        assert_eq!(
            extract_first_static_asset_url(html),
            Some("/_next/static/chunks/single-quoted.js".to_string())
        );
    }

    /// A minimal single-connection-at-a-time raw-TCP HTTP server for testing
    /// `verify_console_serves_a_real_route` against real network I/O without
    /// pulling in a full Node fixture (the `node_script` pattern
    /// `process_supervisor.rs` uses for its `Readiness::HttpGet` tests) --
    /// this only needs to serve two fixed, scripted responses, so a raw
    /// listener is simpler than shelling out. Serves requests on a
    /// background thread until `shutdown` is called; each response is
    /// looked up by exact request path from `routes`.
    struct FakeHttpServer {
        addr: std::net::SocketAddr,
        shutdown: Arc<std::sync::atomic::AtomicBool>,
        handle: Option<thread::JoinHandle<()>>,
    }

    impl FakeHttpServer {
        /// Answers 503 until `ready` flips to true, then 200.
        ///
        /// Models a console that is still starting: the port is bound (so
        /// the connection succeeds) but the app is not serving yet, which
        /// is exactly the state a cold boot sits in for a while.
        fn start_gated(ready: Arc<std::sync::atomic::AtomicBool>) -> Self {
            let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind fake http server");
            listener
                .set_nonblocking(true)
                .expect("nonblocking listener");
            let addr = listener.local_addr().expect("listener addr");
            let shutdown = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let shutdown_for_thread = Arc::clone(&shutdown);
            let handle = thread::spawn(move || {
                use std::io::{Read, Write};
                while !shutdown_for_thread.load(std::sync::atomic::Ordering::Acquire) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            stream.set_read_timeout(Some(Duration::from_secs(2))).ok();
                            let mut buf = [0u8; 4096];
                            let _ = stream.read(&mut buf).unwrap_or(0);
                            let serving = ready.load(std::sync::atomic::Ordering::SeqCst);
                            let status = if serving {
                                "200 OK"
                            } else {
                                "503 Service Unavailable"
                            };
                            let body = if serving { "<html>up</html>" } else { "" };
                            let response = format!(
                                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                body.len()
                            );
                            let _ = stream.write_all(response.as_bytes());
                        }
                        Err(ref error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(10));
                        }
                        Err(_) => break,
                    }
                }
            });
            Self {
                addr,
                shutdown,
                handle: Some(handle),
            }
        }

        /// `routes` maps a request path (e.g. `"/"`) to `(status_line,
        /// body)`, e.g. `("200 OK", "<html>...")`.
        fn start(routes: Vec<(&'static str, (&'static str, &'static str))>) -> Self {
            let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind fake http server");
            listener.set_nonblocking(true).expect("nonblocking listener");
            let addr = listener.local_addr().expect("listener addr");
            let shutdown = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let shutdown_for_thread = Arc::clone(&shutdown);
            let handle = thread::spawn(move || {
                use std::io::{Read, Write};
                while !shutdown_for_thread.load(std::sync::atomic::Ordering::Acquire) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            stream
                                .set_read_timeout(Some(Duration::from_secs(2)))
                                .ok();
                            let mut buf = [0u8; 4096];
                            let read = stream.read(&mut buf).unwrap_or(0);
                            let request = String::from_utf8_lossy(&buf[..read]);
                            let path = request
                                .lines()
                                .next()
                                .and_then(|line| line.split_whitespace().nth(1))
                                .unwrap_or("/");
                            let (status, body) = routes
                                .iter()
                                .find(|(route_path, _)| *route_path == path)
                                .map(|(_, response)| *response)
                                .unwrap_or(("404 Not Found", ""));
                            // A body prefixed "REDIRECT_TO:<path>" encodes a
                            // real `Location` header instead of a response
                            // body -- lets a test exercise an actual
                            // followed redirect (reqwest::Client::new()
                            // follows redirects by default) without adding
                            // a whole separate response-header API to this
                            // minimal fake server.
                            let location_header = body
                                .strip_prefix("REDIRECT_TO:")
                                .map(|target| format!("Location: {target}\r\n"))
                                .unwrap_or_default();
                            let response_body = if location_header.is_empty() { body } else { "" };
                            let response = format!(
                                "HTTP/1.1 {status}\r\n{location_header}Content-Length: {}\r\nConnection: close\r\n\r\n{response_body}",
                                response_body.len()
                            );
                            let _ = stream.write_all(response.as_bytes());
                        }
                        Err(ref error) if error.kind() == io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(10));
                        }
                        Err(_) => break,
                    }
                }
            });
            Self {
                addr,
                shutdown,
                handle: Some(handle),
            }
        }

        fn url(&self, path: &str) -> String {
            format!("http://{}{path}", self.addr)
        }
    }

    impl Drop for FakeHttpServer {
        fn drop(&mut self) {
            self.shutdown.store(true, std::sync::atomic::Ordering::Release);
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    #[tokio::test]
    async fn verify_console_serves_a_real_route_passes_when_the_page_and_its_own_asset_both_resolve() {
        let server = FakeHttpServer::start(vec![
            (
                "/",
                (
                    "200 OK",
                    r#"<html><head><script src="/_next/static/chunks/app.js"></script></head></html>"#,
                ),
            ),
            ("/_next/static/chunks/app.js", ("200 OK", "console.log(1)")),
        ]);
        let client = reqwest::Client::new();
        let result = verify_console_serves_a_real_route(&client, &server.url("/")).await;
        assert!(result.is_ok(), "expected success, got {result:?}");
    }

    #[tokio::test]
    async fn verify_console_serves_a_real_route_fails_the_exact_stale_build_shape_html_200_asset_404() {
        // This is the actual incident: the shell HTML answers 200 from a
        // build the process still has in memory, but the asset that same
        // HTML references 404s because the on-disk directory moved under
        // it. A bare status-code check on `/` alone would call this
        // healthy; this function must not.
        let server = FakeHttpServer::start(vec![(
            "/",
            (
                "200 OK",
                r#"<html><head><script src="/_next/static/chunks/stale-chunk.js"></script></head></html>"#,
            ),
        )]);
        let client = reqwest::Client::new();
        let result = verify_console_serves_a_real_route(&client, &server.url("/")).await;
        assert!(result.is_err(), "expected the stale-build shape to be rejected");
        let message = result.unwrap_err();
        assert!(
            message.contains("stale-chunk.js"),
            "error should name the asset that failed, got: {message}"
        );
        assert!(
            message.contains("404"),
            "error should surface the asset's real status, got: {message}"
        );
    }

    #[tokio::test]
    async fn verify_console_serves_a_real_route_fails_honestly_when_the_page_has_no_asset_to_check() {
        // A page whose HTML never references a /_next/ asset at all --
        // this function must refuse to call that a pass rather than
        // silently skipping the check it exists to perform.
        let server = FakeHttpServer::start(vec![("/", ("200 OK", "<html><body>empty</body></html>"))]);
        let client = reqwest::Client::new();
        let result = verify_console_serves_a_real_route(&client, &server.url("/")).await;
        assert!(result.is_err());
        assert!(result.unwrap_err().contains("no static asset"));
    }

    #[tokio::test]
    async fn verify_console_health_check_routes_passes_when_every_checked_route_is_healthy() {
        let server = FakeHttpServer::start(vec![
            (
                "/",
                (
                    "200 OK",
                    r#"<html><head><script src="/_next/static/chunks/root.js"></script></head></html>"#,
                ),
            ),
            ("/_next/static/chunks/root.js", ("200 OK", "console.log('root')")),
            (
                "/connect-an-app",
                (
                    "200 OK",
                    r#"<html><head><script src="/_next/static/chunks/connect.js"></script></head></html>"#,
                ),
            ),
            ("/_next/static/chunks/connect.js", ("200 OK", "console.log('connect')")),
        ]);
        let client = reqwest::Client::new();
        let result = verify_console_health_check_routes(&client, &server.url("")).await;
        assert!(result.is_ok(), "expected success, got {result:?}");
    }

    #[tokio::test]
    async fn verify_console_health_check_routes_catches_a_route_specific_failure_the_root_alone_would_miss() {
        // Each App Router route has its OWN client-reference manifest, loaded
        // from disk lazily on that route's first request in the process's
        // lifetime (see this module's `CONSOLE_HEALTH_CHECK_PATHS` doc
        // comment) -- so a healthy `/` proves nothing about `/connect`
        // specifically. This is the actual incident's shape one level up:
        // the root looks completely fine, but the route a user actually
        // needs (the one named in the real `InvariantError`) is broken.
        // Checking only `/` would report this console healthy; it must not.
        let server = FakeHttpServer::start(vec![
            (
                "/",
                (
                    "200 OK",
                    r#"<html><head><script src="/_next/static/chunks/root.js"></script></head></html>"#,
                ),
            ),
            ("/_next/static/chunks/root.js", ("200 OK", "console.log('root')")),
            (
                "/connect-an-app",
                (
                    "200 OK",
                    r#"<html><head><script src="/_next/static/chunks/connect-stale.js"></script></head></html>"#,
                ),
            ),
            // Deliberately no route registered for connect-stale.js -- the
            // FakeHttpServer's default 404 fallback stands in for the exact
            // incident shape (HTML 200, its own referenced asset 404).
        ]);
        let client = reqwest::Client::new();
        let result = verify_console_health_check_routes(&client, &server.url("")).await;
        assert!(
            result.is_err(),
            "a broken /connect must fail the combined check even though / is healthy"
        );
        let message = result.unwrap_err();
        assert!(
            message.contains("/connect-an-app"),
            "error should name which route failed, got: {message}"
        );
        assert!(
            message.contains("connect-stale.js"),
            "error should still name the specific asset that failed, got: {message}"
        );
    }

    #[tokio::test]
    async fn verify_console_serves_a_real_route_treats_401_as_proof_of_life() {
        // The actual incident this test guards against: /connect is gated
        // behind the owner session (verifyDashboardSession -> refFetch in
        // the console's own TypeScript), and the health check's bare
        // reqwest::Client carries no session cookie. Rejecting a 401 as
        // "unhealthy" made a perfectly working console fail its own health
        // check forever, tearing down the whole stack in a loop -- see
        // wait_for_console's doc comment for the full incident.
        let server = FakeHttpServer::start(vec![("/connect-an-app", ("401 Unauthorized", "unauthorized"))]);
        let client = reqwest::Client::new();
        let result = verify_console_serves_a_real_route(&client, &server.url("/connect-an-app")).await;
        assert!(result.is_ok(), "a 401 must count as proof the server is alive, got {result:?}");
    }

    #[tokio::test]
    async fn verify_console_serves_a_real_route_treats_403_as_proof_of_life() {
        let server = FakeHttpServer::start(vec![("/connect-an-app", ("403 Forbidden", "forbidden"))]);
        let client = reqwest::Client::new();
        let result = verify_console_serves_a_real_route(&client, &server.url("/connect-an-app")).await;
        assert!(result.is_ok(), "a 403 must count as proof the server is alive, got {result:?}");
    }

    #[test]
    fn response_proves_the_server_is_alive_covers_success_redirect_and_auth_challenge_but_not_server_error() {
        assert!(response_proves_the_server_is_alive(reqwest::StatusCode::OK));
        assert!(response_proves_the_server_is_alive(reqwest::StatusCode::FOUND));
        assert!(response_proves_the_server_is_alive(reqwest::StatusCode::TEMPORARY_REDIRECT));
        assert!(response_proves_the_server_is_alive(reqwest::StatusCode::UNAUTHORIZED));
        assert!(response_proves_the_server_is_alive(reqwest::StatusCode::FORBIDDEN));
        assert!(!response_proves_the_server_is_alive(reqwest::StatusCode::NOT_FOUND));
        assert!(!response_proves_the_server_is_alive(
            reqwest::StatusCode::INTERNAL_SERVER_ERROR
        ));
        assert!(!response_proves_the_server_is_alive(
            reqwest::StatusCode::SERVICE_UNAVAILABLE
        ));
    }

    /// The retry wrapper itself must never be able to stop the stack.
    ///
    /// The same structural rule #216 established for the deep health
    /// watch, applied one level up to the readiness wait. Teardown is the
    /// CALLER's decision, made only after this function has exhausted
    /// every non-destructive option; this function may report and retry,
    /// never destroy.
    #[test]
    fn the_console_wait_cannot_tear_down_what_it_observes() {
        let source = include_str!("unified.rs");
        let start = source
            .find("async fn wait_for_console_with_retry")
            .expect("the retry wrapper must exist");
        let end = source[start..]
            .find("\n/// Routes the best-effort deep health watch")
            .map(|offset| start + offset)
            .unwrap_or(source.len());
        let body = &source[start..end];
        for forbidden in [
            "teardown(",
            "teardown_managed_on_error",
            "app.exit",
            "set_status",
            "request_shutdown",
        ] {
            assert!(
                !body.contains(forbidden),
                "the console readiness wait must never reach {forbidden}: a check that \
                 can stop what it is checking turns slowness into an outage"
            );
        }
    }

    /// A console that is merely SLOW must not be killed for being slow.
    ///
    /// This is the residual the reviewer caught after #216: the deep check
    /// could no longer tear the stack down, but `wait_for_console`'s own
    /// fixed 45s bare-liveness timeout still fed an unconditional,
    /// non-retrying teardown. A cold first boot that needs longer than one
    /// round would therefore be destroyed on a perfectly healthy machine,
    /// and destroying it makes the next attempt start from nothing.
    ///
    /// Here the console answers nothing for the first round and then comes
    /// up. With retry it must succeed; the round timeout is a report, not
    /// a verdict.
    #[tokio::test]
    async fn a_slow_but_healthy_console_survives_and_is_not_torn_down() {
        let ready = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let server = FakeHttpServer::start_gated(ready.clone());
        // Flip to serving only after the first round has already timed out.
        let flip = ready.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(600)).await;
            flip.store(true, std::sync::atomic::Ordering::SeqCst);
        });

        let result = wait_for_console_with_retry(
            &server.url("/"),
            || true, // the console process is alive the whole time
            Duration::from_secs(20),
            Duration::from_millis(300),
        )
        .await;
        assert!(
            result.is_ok(),
            "a slow console that comes up must be waited for, not torn down: {result:?}"
        );
    }

    /// The one case where waiting provably cannot help: the console process
    /// is gone. Then, and only then, may this give up (and its caller tear
    /// down).
    #[tokio::test]
    async fn a_dead_console_process_stops_the_wait_instead_of_burning_the_budget() {
        let started = tokio::time::Instant::now();
        let result = wait_for_console_with_retry(
            "http://127.0.0.1:1/",
            || false, // the supervisor no longer has these sidecars
            Duration::from_secs(600),
            Duration::from_millis(300),
        )
        .await;
        let error = result.expect_err("a dead console must not report ready");
        assert!(
            error.contains("exited before it answered"),
            "the error should name the real reason, got: {error}"
        );
        assert!(
            started.elapsed() < Duration::from_secs(120),
            "a dead console must fail fast rather than waiting out the full budget"
        );
    }

    #[tokio::test]
    async fn wait_for_console_succeeds_on_bare_liveness_even_when_the_page_would_fail_the_deep_asset_check() {
        // The core of the fix: wait_for_console (the function that GATES
        // bootstrap and can trigger a full-stack teardown on failure) must
        // succeed on liveness alone, even against a page that would fail
        // the deep multi-route asset-reference check (no /_next/ asset to
        // verify here at all). Before this fix, wait_for_console called the
        // deep check directly and would have retried this for the full
        // CONSOLE_WAIT_TIMEOUT and then torn the stack down -- exactly the
        // reported incident. Bootstrap does not need the deep check to
        // proceed; it only needs to know the console answered.
        let server = FakeHttpServer::start(vec![("/", ("200 OK", "<html><body>no next assets here</body></html>"))]);
        let result = wait_for_console(&server.url("/")).await;
        assert!(
            result.is_ok(),
            "wait_for_console must succeed on bare liveness, not require the deep asset check to pass: {result:?}"
        );
    }

    #[tokio::test]
    async fn wait_for_console_succeeds_against_an_owner_session_gated_401_response() {
        // Direct regression test for the reported incident: a route gated
        // behind an owner session (like the real /connect) answering 401 to
        // a session-less health-check request must not be treated as a
        // reason to keep retrying until timeout and tear the stack down.
        let server = FakeHttpServer::start(vec![("/", ("401 Unauthorized", "unauthorized"))]);
        let result = wait_for_console(&server.url("/")).await;
        assert!(result.is_ok(), "wait_for_console must accept a 401 as liveness: {result:?}");
    }

    #[tokio::test]
    async fn wait_for_console_still_fails_on_a_genuine_server_error() {
        // The liveness-only relaxation must not become "anything counts" --
        // a real 500 (the server itself is broken, not just gating a route)
        // must still fail so bootstrap does not open a window onto a
        // console that cannot serve anything at all.
        let server = FakeHttpServer::start(vec![("/", ("500 Internal Server Error", "broken"))]);
        let result = tokio::time::timeout(Duration::from_secs(1), wait_for_console(&server.url("/"))).await;
        // wait_for_console retries for CONSOLE_WAIT_TIMEOUT (45s) before
        // giving up, so bound this test's own wait rather than actually
        // waiting out the full timeout; a real 500 must never resolve Ok
        // within the bounded window, which is enough to prove it is not
        // being treated as healthy.
        assert!(
            result.is_err() || matches!(result, Ok(Err(_))),
            "a persistent 500 must never be treated as console liveness"
        );
    }

    #[tokio::test]
    async fn verify_console_serves_a_real_route_treats_a_redirect_to_a_non_next_login_page_as_healthy() {
        // The ACTUAL root cause, confirmed live against a real running
        // reference server + console: an unauthenticated GET /connect
        // returns a genuine 307 to /owner/login, a plain server-rendered
        // HTML page (owner-login-ui.ts) that is NOT part of the console's
        // Next.js app at all -- no /_next/ reference anywhere in it. The
        // prior version of this check already accepted the redirect status
        // itself, then failed on "no static asset to verify" once it
        // followed the redirect and read the login page's body. That is
        // legitimate proven-alive routing logic (a real page, at a real
        // URL, doing real auth-gating), not the stale-build symptom this
        // check exists to catch -- which always answers on the SAME url
        // with a broken asset reference, never redirects.
        let server = FakeHttpServer::start(vec![
            ("/connect-an-app", ("307 Temporary Redirect", "REDIRECT_TO:/owner/login")),
            (
                "/owner/login",
                (
                    "200 OK",
                    "<!DOCTYPE html><html><head><title>Owner sign-in</title></head><body>no next assets here, this is a plain server-rendered page</body></html>",
                ),
            ),
        ]);
        let client = reqwest::Client::new();
        let result = verify_console_serves_a_real_route(&client, &server.url("/connect-an-app")).await;
        assert!(
            result.is_ok(),
            "a redirect landing on a real, asset-free login page must count as healthy: {result:?}"
        );
    }

    #[tokio::test]
    async fn verify_console_serves_a_real_route_still_fails_a_same_url_asset_free_response() {
        // The redirect tolerance above must not swallow the real stale-build
        // symptom: a response at the SAME url with no asset to check is
        // still suspicious and must still fail.
        let server = FakeHttpServer::start(vec![("/", ("200 OK", "<html><body>empty</body></html>"))]);
        let client = reqwest::Client::new();
        let result = verify_console_serves_a_real_route(&client, &server.url("/")).await;
        assert!(
            result.is_err(),
            "a same-url response with no asset to verify must still fail, not be waved through"
        );
    }

    #[tokio::test]
    async fn wait_for_console_succeeds_against_the_real_unauthenticated_connect_redirect_shape() {
        // End-to-end version of the fix at the level that actually gates
        // bootstrap: wait_for_console itself must succeed against the exact
        // response shape /connect gives an unauthenticated request (a bare
        // 307, no body needed -- wait_for_console does not follow redirects
        // or read bodies at all, unlike the deep check).
        let server = FakeHttpServer::start(vec![
            ("/", ("307 Temporary Redirect", "REDIRECT_TO:/owner/login")),
            ("/owner/login", ("200 OK", "<html><body>sign in</body></html>")),
        ]);
        let result = wait_for_console(&server.url("/")).await;
        assert!(result.is_ok(), "wait_for_console must accept the real /connect redirect shape: {result:?}");
    }

    fn fake_ri_script(
        login_log: &Path,
        crash_marker: Option<&Path>,
        child_done: Option<&Path>,
        child_pid: Option<&Path>,
    ) -> NamedTempFile {
        let login_log = serde_json::to_string(&login_log.to_string_lossy()).unwrap();
        let mut source = format!(
            r#"const fs = require('node:fs');
const http = require('node:http');
const loginLog = {login_log};
"#,
        );
        if let Some(marker) = crash_marker {
            source.push_str(&format!(
                "const crashMarker = {};\nif (!fs.existsSync(crashMarker)) {{ fs.writeFileSync(crashMarker, 'first'); setTimeout(() => process.exit(17), 100); }}\n",
                serde_json::to_string(&marker.to_string_lossy()).unwrap()
            ));
        }
        if let (Some(done), Some(pid)) = (child_done, child_pid) {
            source.push_str(&format!(
                r#"const {{ spawn }} = require('node:child_process');
const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {{ require('node:fs').writeFileSync(process.env.DONE, 'terminated'); process.exit(0); }}); setInterval(() => {{}}, 1000);"], {{ env: {{ DONE: {} }}, stdio: 'ignore' }});
fs.writeFileSync({}, String(child.pid));
"#,
                serde_json::to_string(&done.to_string_lossy()).unwrap(),
                serde_json::to_string(&pid.to_string_lossy()).unwrap()
            ));
        }
        source.push_str(
            r#"
const asServer = http.createServer((request, response) => {
  if (request.url === '/owner/login' && request.method === 'POST') {
    fs.appendFileSync(loginLog, 'login\n');
    response.writeHead(302, { 'set-cookie': 'pdpp_owner_session=fake-session; Path=/' });
  } else {
    response.writeHead(200);
  }
  response.end('ok');
});
const rsServer = http.createServer((_request, response) => {
  response.writeHead(200);
  response.end('healthy');
});
asServer.listen(Number(process.env.AS_PORT), '127.0.0.1');
rsServer.listen(Number(process.env.RS_PORT), '127.0.0.1');
"#,
        );
        write_script(source)
    }

    fn fake_console_script() -> NamedTempFile {
        write_script(
            r#"const http = require('node:http');
const server = http.createServer((_request, response) => {
  response.writeHead(200);
  response.end('console');
});
server.listen(Number(process.env.PORT), '127.0.0.1');
"#
            .to_string(),
        )
    }

    fn fake_spec(
        label: &str,
        script: &Path,
        env: BTreeMap<OsString, OsString>,
        readiness: Readiness,
        restart: RestartPolicy,
    ) -> ProcessSpec {
        ProcessSpec {
            label: label.to_string(),
            program: node_program(),
            args: vec![script.as_os_str().to_os_string()],
            cwd: None,
            env: EnvironmentSpec::cleared(env),
            readiness,
            restart,
            process_group: true,
            stop: StopPolicy {
                grace: Duration::from_millis(300),
                escalate: Duration::from_secs(1),
                total: FAKE_STOP_TOTAL,
            },
            requested_port: None,
        }
    }

    fn fake_stack(
        ri_script: &Path,
        console_script: &Path,
        sink: impl EventSink + Clone + 'static,
        ri_restart: RestartPolicy,
        ri_extra_env: BTreeMap<OsString, OsString>,
    ) -> (UnifiedStack, u16, u16) {
        let mut ri_env = BTreeMap::from([
            (OsString::from("AS_PORT"), OsString::from("{port}")),
            (OsString::from("RS_PORT"), OsString::from("{port+1}")),
        ]);
        ri_env.extend(ri_extra_env);
        let ri = Supervisor::new(
            fake_spec(
                RI_LABEL,
                ri_script,
                ri_env,
                Readiness::HttpGet {
                    url_from_port: format!("http://127.0.0.1:{{port+1}}{RI_HEALTH_PATH}"),
                    deadline: FAKE_READINESS_DEADLINE,
                    host_header: None,
                },
                ri_restart,
            ),
            sink.clone(),
        )
        .start()
        .expect("fake RI should become ready");
        let ri_port = ri.port();
        let console = Supervisor::new(
            fake_spec(
                CONSOLE_LABEL,
                console_script,
                BTreeMap::from([(OsString::from("PORT"), OsString::from("{port}"))]),
                Readiness::HttpGet {
                    url_from_port: "http://127.0.0.1:{port}/".to_string(),
                    deadline: FAKE_READINESS_DEADLINE,
                    host_header: None,
                },
                RestartPolicy::Bounded {
                    max: 1,
                    backoff: Duration::from_millis(25),
                    reset_after: RESTART_COUNT_RESET,
                },
            ),
            sink,
        )
        .start()
        .expect("fake console should become ready");
        let console_port = console.port();
        (
            UnifiedStack {
                ri,
                console,
                _startup_identity_dir: tempfile::tempdir().expect("fake startup directory"),
                cloudflare_tunnel: None,
            },
            ri_port,
            console_port,
        )
    }

    #[test]
    fn ri_readiness_host_header_trusts_the_configured_ngrok_host() {
        assert_eq!(
            ri_readiness_host_header("vault.ngrok-free.app"),
            Some("vault.ngrok-free.app".to_string())
        );
    }

    #[test]
    fn ri_readiness_host_header_is_none_when_no_public_origin_is_configured() {
        assert_eq!(ri_readiness_host_header(""), None);
        assert_eq!(ri_readiness_host_header("   "), None);
    }

    fn ngrok_fingerprint() -> NgrokFingerprint {
        NgrokFingerprint {
            endpoint_mode:
                crate::remote_access_providers::NgrokEndpointModeConfig::HttpsEdgeTermination,
            reserved_domain: None,
        }
    }

    fn ngrok_fingerprint_with_dev_domain(domain: &str) -> NgrokFingerprint {
        NgrokFingerprint {
            endpoint_mode:
                crate::remote_access_providers::NgrokEndpointModeConfig::HttpsEdgeTermination,
            reserved_domain: Some(domain.to_string()),
        }
    }

    /// The tunnel-survival rule, stated once, exhaustively, as data.
    ///
    /// This replaces a static source-text check that counted
    /// `cleanup_managed_stack_on_error_keep_ngrok(` occurrences inside
    /// `finish_bootstrap`'s body. That check could only ever assert which
    /// FUNCTION NAME was spelled at a call site; it could not assert what
    /// the call did. Now that the fork is a value rather than a function,
    /// the rule itself is directly testable, and the match below is
    /// exhaustive -- adding a `StopReason` without deciding its tunnel
    /// semantics fails to compile rather than silently defaulting.
    #[test]
    fn stop_reasons_decide_tunnel_survival_exhaustively() {
        for reason in [
            StopReason::ConfigChange,
            StopReason::BootstrapFailed,
            StopReason::VaultKeyRejected,
            StopReason::AppQuit,
        ] {
            let expected = match reason {
                // A config-change restart must reuse the tunnel: on a free
                // plan a fresh tunnel means a fresh random hostname, which
                // invalidates the origin the owner just adopted.
                StopReason::ConfigChange => false,
                // Confirmed live, 2026-09-19: a failure downstream of the
                // tunnel (login, console readiness, cookie, window) says
                // nothing about tunnel health, and the tunnel just proved
                // itself live.
                StopReason::BootstrapFailed => false,
                // Any tunnel here was started fresh inside this failed
                // attempt and adopted by nothing.
                StopReason::VaultKeyRejected => true,
                StopReason::AppQuit => true,
            };
            assert_eq!(
                reason.stops_tunnel(),
                expected,
                "{reason:?} has the wrong tunnel-survival semantics"
            );
        }
    }

    /// Guards the specific regression the deleted source-text test was
    /// written for: every `finish_bootstrap` failure branch must tear down
    /// with a reason whose tunnel survives.
    #[test]
    fn finish_bootstrap_failures_preserve_the_tunnel() {
        assert!(
            !StopReason::BootstrapFailed.stops_tunnel(),
            "finish_bootstrap's failure branches must never stop the held tunnel"
        );
    }

    /// Call-site coverage for the rule asserted semantically above.
    ///
    /// `stop_reasons_decide_tunnel_survival_exhaustively` proves
    /// `BootstrapFailed` spares the tunnel; this proves every failure branch
    /// in `finish_bootstrap` actually passes that reason. A runtime test
    /// cannot cover this here: `tauri::test::mock_app()` returns a
    /// mock-runtime handle incompatible with this file's real-runtime
    /// `AppHandle`, so the call sites stay source-checked while the
    /// semantics are checked directly.
    #[test]
    fn finish_bootstrap_tears_down_with_a_tunnel_preserving_reason() {
        let source = include_str!("unified.rs");
        let start = source
            .find("async fn finish_bootstrap(")
            .expect("finish_bootstrap must exist");
        let body_end = source[start..]
            .find("\n/// Recovery-window command")
            .map(|offset| start + offset)
            .unwrap_or(source.len());
        let body = &source[start..body_end];

        let preserving = body
            .matches("teardown_managed_on_error(app, managed, StopReason::BootstrapFailed)")
            .count();
        assert!(
            preserving >= 6,
            "expected every finish_bootstrap failure branch (6 as of this fix) to tear \
             down with StopReason::BootstrapFailed; found {preserving}"
        );
        for stopping in ["StopReason::AppQuit", "StopReason::VaultKeyRejected"] {
            assert!(
                !body.contains(stopping),
                "finish_bootstrap must never tear down with {stopping}: it would stop a \
                 tunnel that just proved itself live"
            );
        }
    }

    /// Source-level guard for the whole point of this fix: the deep,
    /// multi-route health watch that runs after the console window is
    /// already open must NEVER be able to affect the running stack. A
    /// runtime test of the spawned task's actual behavior would need the
    /// same real-`AppHandle` machinery `finish_bootstrap`'s failure
    /// branches already document as untestable here (see the test above),
    /// so this checks the one thing that matters structurally: nothing in
    /// `spawn_console_deep_health_watch`'s body can reach
    /// `teardown_managed_on_error`, `app.exit`, `set_status`, or any other
    /// stack-affecting call -- only `log::warn!`.
    #[test]
    fn console_deep_health_watch_can_only_log_never_act() {
        let source = include_str!("unified.rs");
        let start = source
            .find("pub(crate) fn spawn_console_deep_health_watch(")
            .expect("spawn_console_deep_health_watch must exist");
        let body_end = source[start..]
            .find("\n/// One attempt across every route")
            .map(|offset| start + offset)
            .unwrap_or(source.len());
        let body = &source[start..body_end];

        for forbidden in [
            "teardown_managed_on_error",
            "app.exit",
            "set_status(",
            "StopReason::",
        ] {
            assert!(
                !body.contains(forbidden),
                "spawn_console_deep_health_watch must never reach {forbidden:?} -- a \
                 background health observation must not be able to affect a running \
                 stack, which is the entire reason this function is separate from \
                 wait_for_console. Found it in the function body."
            );
        }
        assert!(
            body.contains("log::warn!"),
            "a failed deep health check must still be visible somewhere, just not fatal"
        );
    }

    #[test]
    fn the_ri_is_told_the_console_origin_the_window_loads() {
        let mut env = BTreeMap::new();
        add_console_origin_environment(&mut env, 7664);
        assert_eq!(
            env.get(std::ffi::OsStr::new(CONSOLE_PUBLIC_URL_ENV)),
            Some(&OsString::from("http://127.0.0.1:7664"))
        );
    }

    /// The console's port is chosen before the RI starts, and the RI's
    /// environment carries it. A runtime test would need a real `AppHandle`
    /// (see `console_deep_health_watch_can_only_log_never_act`), so this pins
    /// the order in the source.
    #[test]
    fn the_console_port_is_chosen_before_the_ri_starts() {
        let source = include_str!("unified.rs");
        let body = source
            .split_once("fn start_managed_stack(")
            .expect("start_managed_stack must exist")
            .1;
        let position = |needle: &str| {
            body.find(needle)
                .unwrap_or_else(|| panic!("start_managed_stack must call {needle}"))
        };
        let pick = position("pick_loopback_port(");
        let origin = position("add_console_origin_environment(");
        let ri_start = position("ri_process_spec(");
        assert!(pick < origin, "the port is chosen before the RI environment names it");
        assert!(origin < ri_start, "the RI environment names the console before the RI starts");
    }

    #[test]
    fn the_ngrok_tunnel_forwards_to_the_console_port_not_the_bare_ri() {
        // Confirmed live, 2026-09-20: the tunnel used to forward to
        // `ri.port()`, so a remote visitor following the public URL landed
        // on the RI's own JSON discovery index (`{"links":{"connectors":
        // "/v1/connectors"...}`), not a usable UI -- and that page's own
        // "console origin" text pointed right back at the same public URL,
        // a dead end. `start_managed_stack` must call
        // `reuse_or_start_ngrok_provider` with `console.port()`, matching
        // `start_ngrok_provider`'s doc comment on why the console -- which
        // already proxies every RI/RS API surface under its own origin -- is
        // the correct forward target. Asserted on source text:
        // `start_managed_stack` resolves real staged RI/console binaries and
        // starts real `Supervisor` processes plus a live ngrok session, none
        // of which this file's tests otherwise fake -- unlike `fake_stack`,
        // which only substitutes fake RI/console launcher scripts for the
        // sidecar-lifecycle tests further below, with no ngrok involved.
        let source = include_str!("unified.rs");
        let start = source
            .find("fn start_managed_stack(")
            .expect("start_managed_stack must exist");
        let body_end = source[start..]
            .find("\n/// Resolve the ngrok options")
            .map(|offset| start + offset)
            .unwrap_or(source.len());
        let body = &source[start..body_end];

        assert!(
            body.contains("reuse_or_start_ngrok_provider(remote_access, held_ngrok, console.port())"),
            "start_managed_stack must start/reuse the ngrok tunnel targeting the console's port"
        );
        assert!(
            !body.contains("reuse_or_start_ngrok_provider(remote_access, held_ngrok, ri.port())"),
            "the ngrok tunnel must never forward to the bare RI's port again"
        );
    }

    #[test]
    fn a_free_plan_owner_with_a_configured_dev_domain_gets_a_stable_hostname_across_restarts() {
        // The end-to-end property the brief requires a test for: a
        // free-plan owner who pasted their dev domain into settings
        // (`NgrokOptions::reserved_domain`, which flows into this
        // fingerprint via `NgrokFingerprint::from_options`) keeps the exact
        // same hostname across a config-change restart, because the
        // fingerprint the reuse decision is keyed on includes the domain --
        // two restarts naming the SAME domain are the SAME fingerprint, so
        // `should_reuse_ngrok_tunnel` says reuse, and even if reuse is
        // rejected for an unrelated reason (RI port moved), a fresh tunnel
        // still requests this literal domain (`start_ngrok_provider` reads
        // `options.reserved_domain` on every call), not a random one.
        let dev_domain = "moderately-worthy-tetra.ngrok-free.app";
        let first_boot = ngrok_fingerprint_with_dev_domain(dev_domain);
        let restart = ngrok_fingerprint_with_dev_domain(dev_domain);

        assert!(should_reuse_ngrok_tunnel(
            Some(&first_boot),
            Some(4310),
            Some(&restart),
            4310,
        ));

        // The stability claim survives even when the RI's port changes
        // (forcing a fresh tunnel, not a reuse): the two fingerprints still
        // name the same domain, so whatever starts the fresh tunnel is
        // still asking ngrok for the owner's one stable hostname, not a
        // random one -- reuse is an optimization, the domain is the
        // property that must not regress.
        assert_eq!(first_boot.reserved_domain, restart.reserved_domain);
        assert_eq!(first_boot.reserved_domain.as_deref(), Some(dev_domain));
    }

    #[test]
    fn a_dev_domain_change_is_a_different_fingerprint_and_forces_a_fresh_tunnel() {
        // If the owner replaces the domain they've configured (typo fix,
        // switching to a paid custom domain), that is a genuine settings
        // change and must NOT be silently ignored by treating it as
        // reusable -- ngrok cannot repoint an existing tunnel to a
        // different domain, so this has to mint a fresh one.
        let old_domain = ngrok_fingerprint_with_dev_domain("old-domain.ngrok-free.app");
        let new_domain = ngrok_fingerprint_with_dev_domain("new-domain.ngrok-free.app");
        assert!(!should_reuse_ngrok_tunnel(
            Some(&old_domain),
            Some(4310),
            Some(&new_domain),
            4310,
        ));
    }

    #[test]
    fn should_reuse_ngrok_tunnel_when_settings_and_forward_port_are_unchanged() {
        // The shape a config-change restart (`restart_after_remote_access_config`)
        // hits every time on a FREE ngrok plan: same provider settings, and
        // the console came back up on the same port (via
        // `Supervisor::start_on_port` preferring the held tunnel's port).
        // This is the case that must NOT create a new tunnel, or the
        // owner's just-adopted origin goes stale before the console even
        // loads it.
        let fingerprint = ngrok_fingerprint();
        assert!(should_reuse_ngrok_tunnel(
            Some(&fingerprint),
            Some(4310),
            Some(&fingerprint),
            4310,
        ));
    }

    #[test]
    fn should_not_reuse_ngrok_tunnel_when_the_forward_port_changed() {
        // The console's preferred port could not be reused (something else
        // bound it in the gap) -- the held tunnel is forwarding to a port
        // nothing is listening on anymore, so it cannot be kept.
        let fingerprint = ngrok_fingerprint();
        assert!(!should_reuse_ngrok_tunnel(
            Some(&fingerprint),
            Some(4310),
            Some(&fingerprint),
            4311,
        ));
    }

    #[test]
    fn should_not_reuse_ngrok_tunnel_when_provider_settings_changed() {
        let held = ngrok_fingerprint();
        let desired = NgrokFingerprint {
            endpoint_mode:
                crate::remote_access_providers::NgrokEndpointModeConfig::TlsPassthrough,
            reserved_domain: None,
        };
        assert!(!should_reuse_ngrok_tunnel(
            Some(&held),
            Some(4310),
            Some(&desired),
            4310,
        ));
    }

    #[test]
    fn should_not_reuse_ngrok_tunnel_when_nothing_is_held() {
        let fingerprint = ngrok_fingerprint();
        assert!(!should_reuse_ngrok_tunnel(None, None, Some(&fingerprint), 4310));
    }

    #[test]
    fn should_not_reuse_ngrok_tunnel_when_remote_access_no_longer_wants_ngrok() {
        // Turning remote access off (or switching away from ngrok) must
        // start a fresh tunnel the next time ngrok is selected again, not
        // resurrect the old one -- see the "off then on starts fresh" test
        // requirement.
        let fingerprint = ngrok_fingerprint();
        assert!(!should_reuse_ngrok_tunnel(
            Some(&fingerprint),
            Some(4310),
            None,
            4310,
        ));
    }

    /// Binds a loopback listener that answers exactly one HTTP request with
    /// `response_head` and no body, then stops. Enough to control response
    /// headers precisely without pulling in a real HTTP server dependency.
    fn respond_once_with(response_head: &'static str) -> String {
        let (url, _) = respond_once_with_and_capture_request(response_head);
        url
    }

    /// Same as `respond_once_with`, but also returns the raw request bytes
    /// the probe sent, so a test can assert on the REQUEST headers this
    /// process sends (e.g. `ngrok-skip-browser-warning`), not just how it
    /// interprets the response.
    fn respond_once_with_and_capture_request(
        response_head: &'static str,
    ) -> (String, std::sync::mpsc::Receiver<Vec<u8>>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind test listener");
        let port = listener.local_addr().expect("listener addr").port();
        let (sender, receiver) = std::sync::mpsc::channel();
        thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                use std::io::{Read, Write};
                let mut buffer = [0_u8; 1024];
                let read = stream.read(&mut buffer).unwrap_or(0);
                let _ = sender.send(buffer[..read].to_vec());
                let _ = stream.write_all(response_head.as_bytes());
            }
        });
        (format!("http://127.0.0.1:{port}/"), receiver)
    }

    /// An observer must never be able to destroy what it observes.
    ///
    /// #208 proved this is not theoretical: a health check that could reach
    /// `teardown_managed_on_error` reported a WORKING console as unhealthy
    /// (its startup page is server-rendered and has no `/_next/` asset) and
    /// took the whole stack down in a loop. #216 fixes that case and makes
    /// the rule structural for the console's deep check.
    ///
    /// The origin-verification watcher here is the same shape -- a periodic
    /// health probe -- so it carries the same guarantee, enforced the same
    /// way: nothing in its body may reach a call that stops the stack,
    /// exits the app, or changes user-visible status. The worst a failed
    /// probe may do is record what it observed and log. A source-level
    /// check because a runtime test of the spawned task needs a real
    /// `AppHandle`, which this file's other tests already document as
    /// unavailable here.
    #[test]
    fn the_origin_watcher_cannot_tear_down_what_it_observes() {
        let source = include_str!("unified.rs");
        // The watcher plus everything it calls that lives in this file: the
        // recorder and the agent-health reader (one contiguous block ending
        // at the shutdown guard), and the probe (its own block).
        let regions = [
            (
                "fn record_origin_verification(",
                "\n/// Has a shutdown been requested?",
            ),
            (
                "const ORIGIN_PROBE_TIMEOUT",
                "\n/// Decide whether a held ngrok tunnel",
            ),
        ];
        for (from, to) in regions {
            let start = source
                .find(from)
                .unwrap_or_else(|| panic!("{from} must exist"));
            let end = source[start..]
                .find(to)
                .map(|offset| start + offset)
                .unwrap_or_else(|| panic!("{to} must follow {from}"));
            let body = &source[start..end];
            assert!(
                from != "fn record_origin_verification("
                    || body.contains("pub(crate) fn spawn_origin_verification_watcher"),
                "the scanned region must include the watcher itself"
            );

            for forbidden in [
                "teardown(",
                "teardown_managed_on_error",
                "app.exit",
                "set_status",
                "request_shutdown",
                "stop_held_ngrok",
                "stop_owned",
                "stop_stack",
                "RemoteAccessProvider::stop",
                ".start(",
            ] {
                assert!(
                    !body.contains(forbidden),
                    "the origin verification watcher must never reach {forbidden}: a health \
                     check that can stop the stack turns a false negative into an outage \
                     (see #208)"
                );
            }
        }
    }

    /// Shutdown is absorbing for the background watchers.
    ///
    /// Each watcher is an infinite `loop` with a discarded `JoinHandle`, so
    /// before this they kept running for the whole shutdown budget. The
    /// remote-access one is the dangerous case: it can call
    /// `restart_after_remote_access_config` and rebuild the very stack
    /// shutdown is tearing down. This asserts the guard every watcher now
    /// consults, rather than the loops themselves (which need a real
    /// `AppHandle`).
    fn watcher_declaration_body<'a>(source: &'a str, watcher_name: &str) -> &'a str {
        let declaration = format!("pub(crate) fn {watcher_name}(");
        let matches = rust_declaration_starts(source, &declaration);
        let [start] = matches.as_slice() else {
            if matches.is_empty() {
                panic!("{watcher_name} must have an exact pub(crate) fn declaration");
            }
            panic!("{watcher_name} must have exactly one pub(crate) fn declaration");
        };
        let body_open = find_code_byte(source, *start + declaration.len(), b'{')
            .unwrap_or_else(|| panic!("{watcher_name} declaration must have a function body"));
        let body_close = matching_body_close(source, body_open).unwrap_or_else(|| {
            panic!("{watcher_name} declaration must have a balanced function body")
        });
        &source[body_open + 1..body_close]
    }

    fn rust_declaration_starts(source: &str, declaration: &str) -> Vec<usize> {
        let mut starts = Vec::new();
        let mut index = 0;
        let mut brace_depth: usize = 0;
        while index < source.len() {
            if brace_depth == 0
                && starts_line_declaration(source, index)
                && source[index..].starts_with(declaration)
            {
                starts.push(index);
                index += declaration.len();
                continue;
            }
            match source.as_bytes()[index] {
                b'{' => brace_depth += 1,
                b'}' => brace_depth = brace_depth.saturating_sub(1),
                _ => {}
            }
            index = next_code_index(source, index);
        }
        starts
    }

    fn starts_line_declaration(source: &str, index: usize) -> bool {
        let line_start = source[..index]
            .rfind('\n')
            .map(|offset| offset + 1)
            .unwrap_or(0);
        source[line_start..index].trim().is_empty()
    }

    fn contains_code(source: &str, token: &str) -> bool {
        let mut index = 0;
        while index < source.len() {
            if source[index..].starts_with(token) {
                return true;
            }
            index = next_code_index(source, index);
        }
        false
    }

    fn find_code_byte(source: &str, mut index: usize, target: u8) -> Option<usize> {
        while index < source.len() {
            if source.as_bytes()[index] == target {
                return Some(index);
            }
            index = next_code_index(source, index);
        }
        None
    }

    fn matching_body_close(source: &str, body_open: usize) -> Option<usize> {
        let mut depth = 1;
        let mut index = body_open + 1;
        while index < source.len() {
            match source.as_bytes()[index] {
                b'{' => depth += 1,
                b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        return Some(index);
                    }
                }
                _ => {}
            }
            index = next_code_index(source, index);
        }
        None
    }

    fn next_code_index(source: &str, index: usize) -> usize {
        if source[index..].starts_with("//") {
            return source[index..]
                .find('\n')
                .map(|offset| index + offset + 1)
                .unwrap_or(source.len());
        }
        if source[index..].starts_with("/*") {
            return block_comment_end(source, index + 2);
        }
        if let Some(end) = raw_string_end(source, index) {
            return end;
        }
        if let Some(end) = char_literal_end(source, index) {
            return end;
        }
        if source.as_bytes()[index] == b'"' {
            return string_end(source, index + 1);
        }
        index + source[index..].chars().next().unwrap().len_utf8()
    }

    fn char_literal_end(source: &str, index: usize) -> Option<usize> {
        let bytes = source.as_bytes();
        let quote = if bytes.get(index) == Some(&b'b') && bytes.get(index + 1) == Some(&b'\'') {
            index + 1
        } else if bytes.get(index) == Some(&b'\'') {
            index
        } else {
            return None;
        };
        let mut cursor = quote + 1;
        if bytes.get(cursor) == Some(&b'\\') {
            cursor += 2;
        } else {
            cursor += source.get(cursor..)?.chars().next()?.len_utf8();
        }
        (bytes.get(cursor) == Some(&b'\'')).then_some(cursor + 1)
    }

    fn block_comment_end(source: &str, mut index: usize) -> usize {
        let mut depth = 1;
        while index < source.len() {
            if source[index..].starts_with("/*") {
                depth += 1;
                index += 2;
            } else if source[index..].starts_with("*/") {
                depth -= 1;
                index += 2;
                if depth == 0 {
                    return index;
                }
            } else {
                index += source[index..].chars().next().unwrap().len_utf8();
            }
        }
        source.len()
    }

    fn string_end(source: &str, mut index: usize) -> usize {
        let mut escaped = false;
        while index < source.len() {
            let byte = source.as_bytes()[index];
            index += 1;
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                return index;
            }
        }
        source.len()
    }

    fn raw_string_end(source: &str, index: usize) -> Option<usize> {
        let bytes = source.as_bytes();
        if bytes[index] != b'r' {
            return None;
        }
        let mut hashes = 0;
        let mut cursor = index + 1;
        while cursor < source.len() && bytes[cursor] == b'#' {
            hashes += 1;
            cursor += 1;
        }
        if cursor >= source.len() || bytes[cursor] != b'"' {
            return None;
        }
        cursor += 1;
        while cursor < source.len() {
            if bytes[cursor] == b'"' {
                let suffix_end = cursor + 1 + hashes;
                if suffix_end <= source.len()
                    && source[cursor + 1..suffix_end]
                        .bytes()
                        .all(|byte| byte == b'#')
                {
                    return Some(suffix_end);
                }
            }
            cursor += source[cursor..].chars().next().unwrap().len_utf8();
        }
        Some(source.len())
    }

    #[test]
    fn watchers_stop_once_shutdown_is_requested() {
        let source = include_str!("unified.rs");
        for watcher in [
            "spawn_remote_access_config_watcher",
            "spawn_autostart_watcher",
            "spawn_origin_verification_watcher",
        ] {
            let body = watcher_declaration_body(source, watcher);
            assert!(
                contains_code(body, "shutdown_has_been_requested"),
                "{watcher} must stop once shutdown is requested, or it can act \
                 on the stack while it is being torn down"
            );
        }
    }

    #[test]
    fn cloudflare_start_outcome_uses_cloudflare_outcome_handling() {
        let source = include_str!("unified.rs");
        let body = source
            .split_once("fn start_managed_stack(")
            .expect("managed stack start")
            .1
            .split_once("fn resolve_ngrok_options(")
            .expect("next function after managed stack start")
            .0;
        let cloudflare_outcome = body
            .split_once("match start_cloudflare_tunnel_provider")
            .expect("Cloudflare provider start")
            .1
            .split_once("Ok(ManagedStackStart")
            .expect("managed stack return")
            .0;

        assert!(
            contains_code(cloudflare_outcome, "apply_cloudflare_tunnel_outcome"),
            "Cloudflare success and failure outcomes must use Cloudflare handling, not the ngrok handler"
        );
        assert!(
            !contains_code(cloudflare_outcome, "apply_ngrok_tunnel_outcome"),
            "a Cloudflare result must not be recorded through ngrok outcome handling"
        );
    }

    /// The owner-password window, OS re-auth and stack-restart requests are
    /// files that only these watchers act on. v0.7.59 defined them but never
    /// started them, so the console's requests were never served.
    #[test]
    fn setup_starts_the_owner_request_watchers() {
        let source = include_str!("unified.rs");
        let setup = source
            .split_once("pub(crate) fn setup(")
            .expect("setup")
            .1
            .split_once("\n}\n")
            .expect("end of setup")
            .0;
        for watcher in [
            "spawn_owner_password_window_watcher",
            "spawn_owner_os_reauth_watcher",
            "spawn_owner_password_stack_restart_watcher",
        ] {
            assert!(
                contains_code(setup, &format!("crate::owner_credential::{watcher}(")),
                "setup must start {watcher}"
            );
        }
    }

    /// The event exists only on macOS, where these tests do not run.
    #[test]
    fn the_mac_dock_icon_brings_a_hidden_window_back() {
        let source = include_str!("lib.rs");
        let start = source
            .find("tauri::RunEvent::Reopen {")
            .expect("the app must answer a Dock click");
        assert!(source[..start].trim_end().ends_with(r#"#[cfg(target_os = "macos")]"#));
        let body_open = start + source[start..].find("=> {").unwrap() + 3;
        let body = &source[body_open..matching_body_close(source, body_open).unwrap()];
        assert!(contains_code(body, "unified::focus_or_bootstrap(app.clone())"));
    }

    #[test]
    fn watcher_declaration_scan_requires_a_real_declaration() {
        let source = r##"
            fn mentions_spawn_remote_access_config_watcher() {}
            // pub(crate) fn spawn_remote_access_config_watcher() { fake_line_comment(); }
            const NOTE: &str = "pub(crate) fn spawn_remote_access_config_watcher() { fake_string(); }";
            const RAW: &str = r#"pub(crate) fn spawn_remote_access_config_watcher() { fake_raw_string(); }"#;
            /* pub(crate) fn spawn_remote_access_config_watcher() { fake_block_comment(); } */
            pub(crate) fn spawn_remote_access_config_watcher_for_test() {}
            pub(crate) fn spawn_remote_access_config_watcher() {
                shutdown_has_been_requested();
            }
        "##;

        let body = watcher_declaration_body(source, "spawn_remote_access_config_watcher");

        assert!(body.contains("shutdown_has_been_requested"));
        assert!(!body.contains("fake_line_comment"));
        assert!(!body.contains("fake_string"));
        assert!(!body.contains("fake_raw_string"));
        assert!(!body.contains("fake_block_comment"));
    }

    #[test]
    #[should_panic(expected = "must have an exact pub(crate) fn declaration")]
    fn watcher_declaration_scan_rejects_missing_targets() {
        let source = r##"
            // pub(crate) fn spawn_open_external_url_watcher() {}
            const NOTE: &str = "pub(crate) fn spawn_open_external_url_watcher() {}";
            const RAW: &str = r#"pub(crate) fn spawn_open_external_url_watcher() {}"#;
            /* pub(crate) fn spawn_open_external_url_watcher() {} */
        "##;

        let _body = watcher_declaration_body(source, "spawn_open_external_url_watcher");
    }

    #[test]
    #[should_panic(expected = "must have an exact pub(crate) fn declaration")]
    fn watcher_declaration_scan_rejects_nested_fake_targets() {
        let source = r#"
            fn unrelated_helper() {
                pub(crate) fn spawn_open_external_url_watcher() {
                    shutdown_has_been_requested();
                }
            }
        "#;

        let _body = watcher_declaration_body(source, "spawn_open_external_url_watcher");
    }

    #[test]
    #[should_panic(expected = "must have exactly one pub(crate) fn declaration")]
    fn watcher_declaration_scan_rejects_ambiguous_targets() {
        let source = r#"
            pub(crate) fn spawn_autostart_watcher() {}
            pub(crate) fn spawn_autostart_watcher() {}
        "#;

        let _body = watcher_declaration_body(source, "spawn_autostart_watcher");
    }

    #[test]
    fn watcher_declaration_scan_returns_only_the_balanced_body() {
        let source = r#"
            pub(crate) fn spawn_origin_verification_watcher() {
                if shutdown_has_been_requested() {
                    inside_target();
                }
                let _note = "} pub(crate) fn spawn_origin_verification_watcher() { fake_string(); }";
                // }
                /* } */
            }

            pub(crate) fn later_function() {
                outside_target();
            }
        "#;

        let body = watcher_declaration_body(source, "spawn_origin_verification_watcher");

        assert!(body.contains("inside_target"));
        assert!(!body.contains("outside_target"));
    }

    #[test]
    fn watcher_declaration_scan_ignores_braces_in_character_literals() {
        let source = r#"
            const OPEN: char = '{';
            const CLOSE: char = '}';
            pub(crate) fn spawn_origin_verification_watcher() {
                shutdown_has_been_requested();
            }
        "#;

        let body = watcher_declaration_body(source, "spawn_origin_verification_watcher");
        assert!(contains_code(body, "shutdown_has_been_requested"));
    }

    #[test]
    fn watcher_guard_marker_in_comments_and_strings_is_not_code() {
        let source = r#"
            // shutdown_has_been_requested()
            let note = "shutdown_has_been_requested()";
        "#;
        assert!(!contains_code(source, "shutdown_has_been_requested"));
    }

    #[test]
    fn a_saved_home_network_choice_never_listens_beyond_this_computer() {
        let saved: RemoteAccessConfig = serde_json::from_value(serde_json::json!({
            "posture": "my_devices_only",
            "fields": {
                "PDPP_REFERENCE_ORIGIN": "http://192.168.20.4:4321",
                "PDPP_TRUSTED_HOSTS": "192.168.20.4",
                "PDPP_TRUSTED_PROXIES": "",
                "PDPP_BIND_HOST": "192.168.20.4",
            },
            "console_port": 4321,
            "my_devices_only": { "lan_host": "192.168.20.4" },
        }))
        .unwrap();
        let config = crate::remote_access::resolve_stored_remote_access_config(saved).unwrap();

        let mut ri_env = BTreeMap::new();
        set_ri_remote_access_environment(&mut ri_env, &config);
        let console = console_process_spec(
            Path::new("/tmp/pdpp-node"),
            Path::new("/tmp/console"),
            "http://127.0.0.1:1",
            "http://127.0.0.1:2",
            "fixture-password",
            OwnerPasswordSource::DesktopGenerated,
            "fixture-reveal-proof",
            Path::new("/tmp/unified"),
            &config,
            4321,
        );

        // The console's readiness check asks 127.0.0.1, so any other address
        // is also a start that can never finish.
        assert_eq!(console.env.vars.get(OsStr::new("HOSTNAME")), Some(&"127.0.0.1".into()));
        assert_eq!(console.env.vars.get(OsStr::new("PDPP_BIND_HOST")), Some(&"127.0.0.1".into()));
        assert_eq!(ri_env.get(OsStr::new("PDPP_BIND_HOST")), Some(&"127.0.0.1".into()));
        assert_eq!(ri_env.get(OsStr::new(LAN_PAUSE_REASON_ENV)), Some(&"retired".into()));
    }

    #[test]
    fn settings_that_cannot_be_read_start_with_remote_access_off_and_say_so() {
        let mut told = false;
        let config = remote_access_config_or_off(Err("Failed to parse".into()), || told = true);
        assert_eq!(config, off_remote_access_config());
        assert!(told);

        let saved = RemoteAccessConfig {
            console_port: Some(4321),
            ..off_remote_access_config()
        };
        let config = remote_access_config_or_off(Ok(saved.clone()), || panic!("nothing is wrong"));
        assert_eq!(config, saved);
    }

    #[tokio::test]
    async fn a_failed_settings_restart_is_tried_again_after_growing_waits() {
        let mut observed = ObservedConfig::Applied(off_remote_access_config());
        let changed = RemoteAccessConfig {
            console_port: Some(4321),
            ..off_remote_access_config()
        };
        let start = std::time::Instant::now();
        let mut attempts = Vec::new();
        // One hour of three-second ticks.
        for tick in 0..1200 {
            let now = start + REMOTE_ACCESS_CONFIG_POLL_INTERVAL * tick;
            let _ = apply_remote_access_observation(changed.clone(), &mut observed, now, false, |notice| {
                attempts.push(((now - start).as_secs(), notice));
                std::future::ready(Err("still failing".to_string()))
            })
            .await;
        }
        assert_eq!(attempts[0], (0, RestartNotice::Settings));
        assert!(attempts.len() > 2, "a passing cause must not leave DataConnect down: {attempts:?}");
        assert!(attempts.len() < 12, "{} restarts in an hour", attempts.len());
        assert!(
            attempts[1..].iter().all(|(_, notice)| *notice == RestartNotice::Retry),
            "a repeat must not open the window again: {attempts:?}"
        );

        // "Try again" worked in the meantime: the running stack is left alone.
        apply_remote_access_observation(changed.clone(), &mut observed, start, true, |_| {
            std::future::ready(Err("must not restart a stack that is ready".to_string()))
        })
        .await
        .unwrap();
        assert_eq!(observed, ObservedConfig::Applied(changed));
    }

    #[tokio::test]
    async fn a_new_setting_after_a_failed_restart_is_applied_at_once() {
        let now = std::time::Instant::now();
        let mut observed = ObservedConfig::Applied(off_remote_access_config());
        let with_port = |port| RemoteAccessConfig {
            console_port: Some(port),
            ..off_remote_access_config()
        };
        let _ = apply_remote_access_observation(with_port(4321), &mut observed, now, false, |_| {
            std::future::ready(Err("port trouble".to_string()))
        })
        .await;
        let mut restarted = false;
        apply_remote_access_observation(with_port(4322), &mut observed, now, false, |notice| {
            restarted = notice == RestartNotice::Settings;
            std::future::ready(Ok(()))
        })
        .await
        .unwrap();
        assert!(restarted);
        assert_eq!(observed, ObservedConfig::Applied(with_port(4322)));
    }

    /// A reading that proved the origin reaches this console, taken at
    /// `checked_at`.
    fn verification_at(origin: &str, checked_at: u64) -> crate::remote_access::OriginVerification {
        crate::remote_access::OriginVerification {
            origin: origin.to_string(),
            checked_at,
            stale_after: ORIGIN_VERIFY_STALE_AFTER,
            outcome: crate::remote_access::OriginProbeOutcome::ReachesThisConsole,
            binding: crate::remote_access::OriginBinding::AppSupplied,
            agent: None,
        }
    }

    /// The exact incident: `spawn_remote_access_config_watcher` must not
    /// restart the stack just because `spawn_origin_verification_watcher`
    /// recorded a fresh reachability observation. Reproduces the actual
    /// live bug -- two configs identical except for `origin_verified`'s
    /// `checked_at` timestamp, which advances every ~60s in production --
    /// and confirms this fails against the derived whole-struct `==` (the
    /// bug that shipped) while passing through `restart_relevant_view`
    /// (the fix). Confirmed to fail if `restart_relevant_view` is reverted
    /// to `config.clone()` (i.e. stops stripping `origin_verified`).
    #[test]
    fn an_origin_verification_write_does_not_look_like_a_restart_worthy_change() {
        let base = crate::remote_access::off_remote_access_config();
        let earlier = RemoteAccessConfig {
            origin_verified: Some(verification_at("https://example.ngrok-free.app", 1_000)),
            ..base.clone()
        };
        let later = RemoteAccessConfig {
            // One ORIGIN_VERIFY_INTERVAL tick later.
            origin_verified: Some(verification_at("https://example.ngrok-free.app", 1_060)),
            ..base
        };

        assert_ne!(
            earlier, later,
            "the two configs must actually differ (by checked_at only), or this test is not \
             exercising the bug"
        );
        assert_eq!(
            restart_relevant_view(&earlier),
            restart_relevant_view(&later),
            "an origin-verification timestamp advancing must not look like a restart-worthy \
             change -- this is the exact mechanism that kept restarting the stack every ~60s \
             and left remote access off on a real machine"
        );
    }

    /// N restarts cannot chain: simulates one real, owner-initiated change
    /// followed by several consecutive origin-verification writes (the way
    /// `spawn_origin_verification_watcher` writes one every
    /// `ORIGIN_VERIFY_INTERVAL` in production) and asserts none of the
    /// follow-up writes register as restart-worthy against the baseline
    /// set by the one real change. The prior test proves a single pair of
    /// configs compares equal; this proves the loop actually settles
    /// instead of merely not firing once.
    #[test]
    fn repeated_origin_verification_writes_after_a_real_change_never_chain_into_more_restarts() {
        let mut last_applied = crate::remote_access::off_remote_access_config();
        let mut current = last_applied.clone();
        current.posture = crate::remote_access::RemoteAccessPosture::PublicUrl;
        current.provider = Some("cloudflare_tunnel".to_string());
        current.fields.reference_origin = Some("https://vault.example.com".to_string());

        assert_ne!(
            restart_relevant_view(&current),
            restart_relevant_view(&last_applied),
            "the one real, owner-initiated change must still be seen as restart-worthy"
        );
        last_applied = current.clone();

        for tick in 0..5u64 {
            let mut observed = last_applied.clone();
            observed.origin_verified = Some(verification_at(
                "https://vault.example.com",
                1_000 + tick * 60,
            ));
            assert_eq!(
                restart_relevant_view(&observed),
                restart_relevant_view(&last_applied),
                "tick {tick}: an origin-verification write alone must never be read as a \
                 config change worth restarting for, no matter how many ticks accumulate"
            );
        }
    }

    /// A record in the shape the console reads: `kind`-tagged outcome and
    /// binding, snake_case agent health, and the staleness window. Pinned
    /// because the console parses this JSON by hand
    /// (`parseOriginVerification` in the console's `remote-access.ts`).
    #[test]
    fn an_origin_verification_serializes_in_the_shape_the_console_reads() {
        let verification = crate::remote_access::OriginVerification {
            origin: "https://vault.example.com".to_string(),
            checked_at: 1_000,
            stale_after: ORIGIN_VERIFY_STALE_AFTER,
            outcome: crate::remote_access::OriginProbeOutcome::ReachesSomethingElse { status: 404 },
            binding: crate::remote_access::OriginBinding::OwnerMaintained {
                where_to_set: "the dashboard".to_string(),
                action_url: Some("https://dash.example.com/tunnels".to_string()),
            },
            agent: Some(crate::remote_access::TunnelAgentHealth::Running),
        };
        assert_eq!(
            serde_json::to_value(&verification).expect("serialize"),
            serde_json::json!({
                "origin": "https://vault.example.com",
                "checked_at": 1_000,
                "stale_after": 150,
                "outcome": { "kind": "reaches_something_else", "status": 404 },
                "binding": {
                    "kind": "owner_maintained",
                    "where_to_set": "the dashboard",
                    "action_url": "https://dash.example.com/tunnels",
                },
                "agent": "running",
            })
        );
    }

    /// A binding stored before `action_url` existed reads as "no link", so
    /// the observation already on disk keeps its guidance.
    #[test]
    fn an_owner_maintained_binding_without_an_action_url_still_parses() {
        let binding: crate::remote_access::OriginBinding = serde_json::from_value(
            serde_json::json!({ "kind": "owner_maintained", "where_to_set": "the dashboard" }),
        )
        .expect("a binding from the previous build must parse");
        assert_eq!(
            binding,
            crate::remote_access::OriginBinding::OwnerMaintained {
                where_to_set: "the dashboard".to_string(),
                action_url: None,
            }
        );
    }

    /// A record written by an older build must not stop the config from
    /// loading. The pre-change shape (`reachable: bool`, no `outcome`) is on
    /// disk on every machine that ran the previous build; failing to parse
    /// it would hide the owner's real settings behind an observation that
    /// is re-taken within a minute anyway.
    #[test]
    fn an_origin_verification_in_an_older_shape_is_discarded_not_fatal() {
        let stored = serde_json::json!({
            "posture": "public_url",
            "provider": "cloudflare_tunnel",
            "fields": {
                "PDPP_REFERENCE_ORIGIN": "https://vault.example.com",
                "PDPP_TRUSTED_HOSTS": "vault.example.com",
                "PDPP_TRUSTED_PROXIES": "",
                "PDPP_BIND_HOST": "127.0.0.1",
            },
            "cloudflare_tunnel": { "hostname": "vault.example.com" },
            "origin_verified": {
                "origin": "https://vault.example.com",
                "checked_at": 1_000,
                "reachable": true,
            },
        });
        let config: RemoteAccessConfig =
            serde_json::from_value(stored).expect("an old observation must not fail the load");
        assert_eq!(config.origin_verified, None);
        assert_eq!(
            config.fields.reference_origin.as_deref(),
            Some("https://vault.example.com")
        );
    }

    /// RFC 4231, test case 2. The console computes the same function with
    /// Node's `createHmac`; if this is wrong, no console can ever prove
    /// itself and every origin reads as misrouted.
    #[test]
    fn hmac_sha256_matches_the_rfc_4231_test_vector() {
        assert_eq!(
            hmac_sha256_hex(b"Jefe", b"what do ya want for nothing?"),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        // RFC 4231 test case 6: a key longer than the block size is hashed
        // first.
        assert_eq!(
            hmac_sha256_hex(
                &[0xaa; 131],
                b"Test Using Larger Than Block-Size Key - Hash Key First"
            ),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
    }

    /// The same triple is pinned in the console route's test
    /// (`apps/console/src/app/api/origin-proof/route.test.ts`), so the two
    /// implementations cannot drift apart without one suite failing.
    #[test]
    fn the_console_and_the_supervisor_agree_on_the_proof() {
        assert_eq!(
            hmac_sha256_hex(b"this-process-key", b"00112233445566778899aabbccddeeff"),
            "63cdbd95f7ede15df13f1fc676b443da4e43951477d5fa2da44bfd9f3949fe55"
        );
    }

    /// A fake console: answers one request to the origin-proof route with
    /// the HMAC of the request's challenge under `key`, like
    /// `apps/console/src/app/api/origin-proof/route.ts` does.
    fn serve_origin_proof_once(key: &'static str) -> (String, std::sync::mpsc::Receiver<Vec<u8>>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind test listener");
        let port = listener.local_addr().expect("listener addr").port();
        let (sender, receiver) = std::sync::mpsc::channel();
        thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                use std::io::{Read, Write};
                let mut buffer = [0_u8; 2048];
                let read = stream.read(&mut buffer).unwrap_or(0);
                let request = String::from_utf8_lossy(&buffer[..read]).to_string();
                let _ = sender.send(buffer[..read].to_vec());
                let challenge = request
                    .split_whitespace()
                    .nth(1)
                    .and_then(|target| target.split("challenge=").nth(1))
                    .unwrap_or_default()
                    .to_string();
                let proof = hmac_sha256_hex(key.as_bytes(), challenge.as_bytes());
                let _ = stream.write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\n\r\n{proof}",
                        proof.len()
                    )
                    .as_bytes(),
                );
            }
        });
        (format!("http://127.0.0.1:{port}"), receiver)
    }

    #[test]
    fn the_origin_reaches_this_console_only_when_it_answers_with_this_key() {
        let (origin, request_received) = serve_origin_proof_once("this-process-key");
        assert_eq!(
            probe_public_origin(&origin, "this-process-key"),
            crate::remote_access::OriginProbeOutcome::ReachesThisConsole
        );
        let request = request_received
            .recv_timeout(Duration::from_secs(1))
            .expect("the probe request must have been sent");
        let request = String::from_utf8_lossy(&request).to_lowercase();
        assert!(
            request.starts_with("get /api/origin-proof?challenge="),
            "the probe must ask the console's own proof route; request was:\n{request}"
        );
        // Confirmed live, 2026-09-20: ngrok's free plan shows a one-time
        // browser interstitial to browser-looking requests, which would
        // stand between this probe and the console's answer.
        assert!(
            request.contains("ngrok-skip-browser-warning"),
            "expected the probe to send ngrok-skip-browser-warning; request was:\n{request}"
        );
    }

    /// Another DataConnect console (a second install, or this app's console
    /// from a different process) answers the route, but with a different
    /// key. It is not THIS console.
    #[test]
    fn a_different_consoles_answer_is_not_proof() {
        let (origin, _) = serve_origin_proof_once("another-process-key");
        assert_eq!(
            probe_public_origin(&origin, "this-process-key"),
            crate::remote_access::OriginProbeOutcome::ReachesSomethingElse { status: 200 }
        );
    }

    /// The 2026-09-22 incident: a dashboard-managed Cloudflare route still
    /// pointing at a port from before a rebuild, where some other service
    /// now answers with a JSON 404. The old check counted this as reachable
    /// because it carried no ngrok error header.
    #[test]
    fn a_stale_route_answering_with_another_services_404_is_reported_as_misrouted() {
        let origin = respond_once_with(
            "HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: 21\r\n\r\n{\"error\":\"not_found\"}",
        );
        assert_eq!(
            probe_public_origin(origin.trim_end_matches('/'), "this-process-key"),
            crate::remote_access::OriginProbeOutcome::ReachesSomethingElse { status: 404 }
        );
    }

    /// Something that answers every path with 200 (the RI's JSON index, a
    /// parked-domain page, a provider interstitial) is still not proof.
    #[test]
    fn an_ordinary_200_page_is_not_proof() {
        let origin = respond_once_with("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
        assert_eq!(
            probe_public_origin(&origin, "this-process-key"),
            crate::remote_access::OriginProbeOutcome::ReachesSomethingElse { status: 200 }
        );
    }

    #[test]
    fn a_redirect_is_reported_not_followed() {
        let origin = respond_once_with(
            "HTTP/1.1 302 Found\r\nLocation: https://login.example.com/\r\nContent-Length: 0\r\n\r\n",
        );
        assert_eq!(
            probe_public_origin(&origin, "this-process-key"),
            crate::remote_access::OriginProbeOutcome::ReachesSomethingElse { status: 302 }
        );
    }

    #[test]
    fn an_origin_nothing_answers_is_unreachable_with_a_reason() {
        let outcome = probe_public_origin("http://127.0.0.1:1", "this-process-key");
        let crate::remote_access::OriginProbeOutcome::Unreachable { reason } = outcome else {
            panic!("expected Unreachable, got {outcome:?}");
        };
        assert!(!reason.trim().is_empty());
    }

    #[test]
    fn the_console_receives_this_processs_origin_proof_key() {
        let spec = console_process_spec(
            Path::new("/tmp/pdpp-node"),
            Path::new("/tmp/console"),
            "http://127.0.0.1:1",
            "http://127.0.0.1:2",
            "owner-password",
            OwnerPasswordSource::DesktopGenerated,
            "reveal-proof",
            Path::new("/tmp/unified"),
            &crate::remote_access::off_remote_access_config(),
            crate::console_port::DEFAULT_CONSOLE_PORT,
        );
        let debug = format!("{:?}", spec.env);
        assert!(
            debug.contains(ORIGIN_PROOF_KEY_ENV),
            "the console must be started with {ORIGIN_PROOF_KEY_ENV}; env was {debug}"
        );
        assert!(
            debug.contains(OWNER_CREDENTIAL_REVEAL_PROOF_ENV),
            "the console must receive the dedicated owner reveal proof; env was {debug}"
        );
        assert_eq!(origin_proof_key().len(), 64);
        assert_eq!(
            origin_proof_key(),
            origin_proof_key(),
            "one key per process"
        );
    }

    /// The console decides what "Owner password" shows, and where it writes
    /// the request files the desktop watchers read, from these variables.
    /// In v0.7.59 only the RI got them, so the console fell back to the RI's
    /// "env" answer and showed "uses PDPP_OWNER_PASSWORD" on the desktop.
    #[test]
    fn console_and_ri_receive_the_same_managed_desktop_flags() {
        assert!(
            remote_access_configuration_supported(),
            "this test needs the managed-stack posture (no attach or legacy env vars)"
        );
        let data_dir = Path::new("/tmp/unified");
        let environments = |source| {
            let ri = ri_environment(
                data_dir,
                "owner-password-test",
                source,
                "reveal-proof-test",
                "credential-key-test",
                "database-key-test",
                false,
            );
            let console = console_process_spec(
                Path::new("/tmp/pdpp-node"),
                Path::new("/tmp/console"),
                "http://127.0.0.1:1",
                "http://127.0.0.1:2",
                "owner-password-test",
                source,
                "reveal-proof-test",
                data_dir,
                &crate::remote_access::off_remote_access_config(),
                crate::console_port::DEFAULT_CONSOLE_PORT,
            )
            .env
            .vars;
            (ri, console)
        };
        let key = |name: &'static str| std::ffi::OsStr::new(name);

        let (ri, console) = environments(OwnerPasswordSource::DesktopGenerated);
        assert_eq!(
            console.get(key("PDPP_DESKTOP_RESTART_VIA_NAVIGATION")),
            Some(&OsString::from("1"))
        );
        for name in [MANAGED_DESKTOP_HOST_ENV, DESKTOP_LAUNCH_ID_ENV, OWNER_PASSWORD_SOURCE_ENV, "PDPP_DATA_DIR"] {
            assert_eq!(console.get(key(name)), ri.get(key(name)), "{name}");
        }
        assert_eq!(console.get(key(MANAGED_DESKTOP_HOST_ENV)), Some(&OsString::from("1")));
        let launch_id = console.get(key(DESKTOP_LAUNCH_ID_ENV)).expect("desktop launch ID");
        assert_eq!(launch_id.to_string_lossy().len(), 32);
        assert_eq!(launch_id, ri.get(key(DESKTOP_LAUNCH_ID_ENV)).expect("RI launch ID"));
        assert_eq!(
            console.get(key(OWNER_PASSWORD_SOURCE_ENV)),
            Some(&OsString::from(OWNER_PASSWORD_SOURCE_DESKTOP_GENERATED))
        );
        assert_eq!(console.get(key("PDPP_DATA_DIR")), Some(&OsString::from("/tmp/unified")));

        let (ri, console) = environments(OwnerPasswordSource::Configured);
        assert_eq!(
            console.get(key("PDPP_DESKTOP_RESTART_VIA_NAVIGATION")),
            Some(&OsString::from("1"))
        );
        for name in [MANAGED_DESKTOP_HOST_ENV, DESKTOP_LAUNCH_ID_ENV, OWNER_PASSWORD_SOURCE_ENV, "PDPP_DATA_DIR"] {
            assert_eq!(console.get(key(name)), ri.get(key(name)), "{name}");
        }
        assert_eq!(console.get(key(OWNER_PASSWORD_SOURCE_ENV)), None);
    }

    #[test]
    fn the_console_receives_the_active_tunnel_provider_when_configured() {
        let mut remote_access = crate::remote_access::off_remote_access_config();
        remote_access.provider = Some(crate::remote_access_cloudflare::CLOUDFLARE_TUNNEL_PROVIDER_ID.to_string());
        let spec = console_process_spec(
            Path::new("/tmp/pdpp-node"),
            Path::new("/tmp/console"),
            "http://127.0.0.1:1",
            "http://127.0.0.1:2",
            "owner-password",
            OwnerPasswordSource::DesktopGenerated,
            "reveal-proof-test",
            Path::new("/tmp/unified"),
            &remote_access,
            crate::console_port::DEFAULT_CONSOLE_PORT,
        );
        assert_eq!(
            spec.env.vars.get(std::ffi::OsStr::new("PDPP_ACTIVE_TUNNEL_PROVIDER")),
            Some(&OsString::from(
                crate::remote_access_cloudflare::CLOUDFLARE_TUNNEL_PROVIDER_ID
            ))
        );
    }

    #[test]
    fn ri_environment_passes_secrets_only_to_the_ri_allowlist_without_debug_values() {
        let owner_password = "owner-password-test";
        let credential_key = "credential-key-test";
        let database_key = "database-key-test";
        let reveal_proof = "reveal-proof-test";
        let environment = ri_environment(
            Path::new("/tmp/unified"),
            owner_password,
            OwnerPasswordSource::DesktopGenerated,
            reveal_proof,
            credential_key,
            database_key,
            false,
        );

        assert_eq!(
            environment.get(std::ffi::OsStr::new(CREDENTIAL_ENCRYPTION_KEY_ENV)),
            Some(&OsString::from(credential_key))
        );
        assert_eq!(
            environment.get(std::ffi::OsStr::new(DATABASE_ENCRYPTION_KEY_ENV)),
            Some(&OsString::from(database_key))
        );
        let debug = format!("{:?}", EnvironmentSpec::cleared(environment));
        assert!(!debug.contains(owner_password));
        assert!(!debug.contains(reveal_proof));
        assert!(!debug.contains(credential_key));
        assert!(!debug.contains(database_key));
    }

    #[test]
    fn ri_environment_carries_the_desktop_path() {
        let environment = ri_environment(
            Path::new("/tmp/unified"),
            "owner-password-test",
            OwnerPasswordSource::DesktopGenerated,
            "reveal-proof-test",
            "credential-key-test",
            "database-key-test",
            false,
        );

        assert_eq!(
            environment.get(std::ffi::OsStr::new("PATH")),
            std::env::var_os("PATH").as_ref()
        );
    }

    #[test]
    fn only_the_recovery_startup_asks_the_ri_to_revoke_owner_sessions() {
        let environment = |revoke| {
            ri_environment(
                Path::new("/tmp/unified"),
                "owner-password-test",
                OwnerPasswordSource::DesktopGenerated,
                "reveal-proof-test",
                "credential-key-test",
                "database-key-test",
                revoke,
            )
        };
        let key = std::ffi::OsStr::new(RECOVERY_REVOKE_OWNER_SESSIONS_ENV);
        assert_eq!(environment(true).get(key), Some(&OsString::from("1")));
        assert_eq!(environment(false).get(key), None);
    }

    #[test]
    fn the_credential_recovery_marker_matches_the_ri_reader() {
        // `readCredentialRecoveryStateMarker` in
        // reference-implementation/server/index.ts accepts only this shape.
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join(CREDENTIAL_RECOVERY_STATE_FILE);
        write_credential_recovery_state(&path).expect("write marker");
        let written: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).expect("read marker"))
                .expect("marker is JSON");
        assert_eq!(
            written,
            serde_json::json!({ "version": 1, "cause": "legacy_v1_kit_missing_credential_key" })
        );
    }

    struct DiscardingSink;

    impl EventSink for DiscardingSink {
        fn emit(&self, _event: ProcessLifecycleEvent) {}
    }

    /// Runs `source` as a fake RI through the real supervisor, the way
    /// `start_managed_stack` starts the RI, and returns the start error.
    fn start_fake_ri(data_dir: &Path, source: &str) -> String {
        let script = data_dir.join("fake-ri.js");
        fs::write(&script, source).expect("write fake RI");
        let node = std::env::split_paths(&std::env::var_os("PATH").expect("test PATH"))
            .map(|directory| directory.join(if cfg!(windows) { "node.exe" } else { "node" }))
            .find(|candidate| candidate.is_file())
            .expect("node executable in test PATH");
        let mut env = BTreeMap::new();
        env.insert(OsString::from("PORT"), OsString::from("{port}"));
        env.insert(OsString::from("PDPP_DATA_DIR"), data_dir.as_os_str().to_os_string());
        let spec = ProcessSpec {
            label: "reference-implementation".to_string(),
            program: node,
            args: vec![script.into_os_string()],
            cwd: None,
            env: EnvironmentSpec::cleared(env),
            readiness: Readiness::StdoutMarker {
                marker: "READY".to_string(),
                deadline: Duration::from_secs(5),
            },
            restart: RestartPolicy::Bounded {
                max: 2,
                backoff: Duration::from_millis(20),
                reset_after: RESTART_COUNT_RESET,
            },
            process_group: true,
            stop: StopPolicy {
                grace: Duration::from_millis(300),
                escalate: Duration::from_secs(1),
                total: Duration::from_secs(2),
            },
            requested_port: None,
        };
        match Supervisor::new(spec, DiscardingSink).start() {
            Ok(handle) => {
                let _ = handle.stop();
                panic!("the fake RI must fail to start");
            }
            Err(error) => error.to_string(),
        }
    }

    #[test]
    fn a_rejected_recovery_key_leaves_no_credential_marker() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join(CREDENTIAL_RECOVERY_STATE_FILE);
        write_credential_recovery_state(&path).expect("write marker");

        // Exits the way `assertDatabaseKey` does when SQLCipher refuses the
        // key: before the RI reads the marker.
        let error = start_fake_ri(
            dir.path(),
            "throw new Error('Could not open the encrypted SQLite vault at ' + process.env.PDPP_DATA_DIR + '/pdpp.sqlite. The key is wrong.');",
        );
        discard_unconsumed_recovery_marker(&path, true).expect("settle marker");

        assert!(!path.exists(), "stale marker after refused start: {error}");
    }

    #[test]
    fn a_startup_failure_after_the_marker_was_applied_keeps_it() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join(CREDENTIAL_RECOVERY_STATE_FILE);
        let applied = dir.path().join(format!("{CREDENTIAL_RECOVERY_STATE_FILE}.applied"));
        write_credential_recovery_state(&path).expect("write marker");

        // The RI opened the vault, transitioned the rows and consumed the
        // marker, then failed before readiness.
        let error = start_fake_ri(
            dir.path(),
            "const fs = require('fs'); const p = process.env.PDPP_DATA_DIR + '/credential-recovery-state.json'; if (fs.existsSync(p)) fs.renameSync(p, p + '.applied'); process.exit(1);",
        );
        discard_unconsumed_recovery_marker(&path, true).expect("settle marker");

        assert!(applied.exists(), "applied marker removed: {error}");
        assert!(!path.exists());
    }

    fn node_on_test_path() -> PathBuf {
        std::env::split_paths(&std::env::var_os("PATH").expect("test PATH"))
            .map(|directory| directory.join(if cfg!(windows) { "node.exe" } else { "node" }))
            .find(|candidate| candidate.is_file())
            .expect("node executable in test PATH")
    }

    /// Starts `args` under `node` through the real supervisor, with
    /// `environment` as its whole environment, the way `start_managed_stack`
    /// starts the RI, and waits for the RI to print `READY`.
    fn start_ri_with(
        environment: BTreeMap<OsString, OsString>,
        cwd: Option<PathBuf>,
        args: Vec<OsString>,
        deadline: Duration,
    ) -> Result<crate::commands::process_supervisor::SupervisorHandle, String> {
        let spec = ProcessSpec {
            label: "reference-implementation".to_string(),
            program: node_on_test_path(),
            args,
            cwd,
            env: EnvironmentSpec::cleared(environment),
            readiness: Readiness::StdoutMarker {
                marker: "READY".to_string(),
                deadline,
            },
            restart: RestartPolicy::Never,
            process_group: true,
            stop: StopPolicy {
                grace: Duration::from_millis(300),
                escalate: Duration::from_secs(1),
                total: Duration::from_secs(2),
            },
            requested_port: None,
        };
        Supervisor::new(spec, DiscardingSink)
            .start()
            .map_err(|error| error.to_string())
    }

    /// The desktop half of a start: the v1 import writes the credential
    /// marker (`mark_recovery_credential_state` calls
    /// `write_credential_recovery_state`), then `start_managed_stack` calls
    /// `prepare_ri_start` for the RI environment.
    fn desktop_start_environment(
        data_dir: &Path,
        credential_key: &str,
        database_key: &str,
        recovery: bool,
    ) -> BTreeMap<OsString, OsString> {
        if recovery {
            write_credential_recovery_state(&data_dir.join(CREDENTIAL_RECOVERY_STATE_FILE))
                .expect("write v1 marker");
        }
        prepare_ri_start(
            data_dir,
            "owner-password-test-0927",
            OwnerPasswordSource::DesktopGenerated,
            "reveal-proof-test",
            credential_key,
            database_key,
            recovery.then_some(OwnerSessionReset::Recovery),
        )
        .expect("prepare RI start")
    }

    /// What the RI sees at startup, read the way
    /// reference-implementation/server/index.ts reads it
    /// (`readCredentialRecoveryStateMarker`, `applyRecoveryOwnerSessionReset`).
    const RECORDING_FAKE_RI: &str = r#"
const fs = require('fs');
const path = require('path');
const dir = process.env.PDPP_DATA_DIR;
const readJson = (name) => {
  const p = path.join(dir, name);
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
};
const marker = readJson('credential-recovery-state.json');
const markerAccepted = marker !== null && typeof marker === 'object' && !Array.isArray(marker)
  && marker.version === 1 && marker.cause === 'legacy_v1_kit_missing_credential_key';
const reset = readJson('owner-session-recovery-reset.json');
fs.writeFileSync(path.join(dir, 'seen.json'), JSON.stringify({
  revokeEnv: process.env.PDPP_RECOVERY_REVOKE_OWNER_SESSIONS ?? null,
  marker, markerAccepted, reset,
}));
console.log('READY');
setInterval(() => {}, 1000);
"#;

    #[test]
    fn only_a_desktop_recovery_start_gives_the_ri_its_recovery_inputs() {
        let seen = |recovery: bool| {
            let dir = tempfile::tempdir().expect("tempdir");
            let data_dir = dir.path().join("unified");
            let environment = desktop_start_environment(&data_dir, "cred", "db", recovery);
            let script = dir.path().join("fake-ri.js");
            fs::write(&script, RECORDING_FAKE_RI).expect("write fake RI");
            let handle = start_ri_with(
                environment,
                None,
                vec![script.into_os_string()],
                Duration::from_secs(10),
            )
            .expect("fake RI starts");
            let _ = handle.stop();
            serde_json::from_str::<serde_json::Value>(
                &fs::read_to_string(data_dir.join("seen.json")).expect("fake RI report"),
            )
            .expect("report is JSON")
        };

        let recovery = seen(true);
        assert_eq!(recovery["revokeEnv"], "1", "{recovery}");
        assert_eq!(recovery["markerAccepted"], true, "{recovery}");
        assert!(recovery["reset"].is_object(), "no reset file: {recovery}");

        let normal = seen(false);
        assert_eq!(normal["revokeEnv"], serde_json::Value::Null, "{normal}");
        assert_eq!(normal["marker"], serde_json::Value::Null, "{normal}");
        assert_eq!(normal["reset"], serde_json::Value::Null, "{normal}");
    }

    /// The reference implementation's source directory, or why its Node
    /// dependencies (tsx and the SQLCipher binding) cannot load here.
    fn runnable_reference_implementation() -> Result<PathBuf, String> {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .ok_or("src-tauri has no parent directory")?
            .join("reference-implementation");
        let probe = std::process::Command::new(node_on_test_path())
            .args([
                "--import",
                "tsx",
                "-e",
                "new (require('better-sqlite3-multiple-ciphers'))(':memory:').close()",
            ])
            .current_dir(&root)
            .output()
            .map_err(|error| format!("cannot run node: {error}"))?;
        if probe.status.success() {
            Ok(root)
        } else {
            let stderr = String::from_utf8_lossy(&probe.stderr);
            // Node's stderr also echoes minified tsx source; keep the error.
            let error = stderr.lines().find(|line| line.starts_with("Error"));
            Err(error.unwrap_or(stderr.trim()).to_owned())
        }
    }

    /// Resolves the real RI for a test, or explains why it cannot. Under CI
    /// (`CI=true`) a missing prerequisite fails the test: a skipped test's
    /// stderr is captured, so a skip would look like a pass. Locally it
    /// prints the same message and returns `None` so the test can skip.
    fn reference_implementation_or_skip() -> Option<PathBuf> {
        let reason = match runnable_reference_implementation() {
            Ok(root) => return Some(root),
            Err(reason) => reason,
        };
        let message = format!(
            "real-RI prerequisite missing: tsx or the SQLCipher binding \
             (better-sqlite3-multiple-ciphers) cannot load in reference-implementation/. \
             Provide them with the \"Install connector tooling\" (`pnpm install --frozen-lockfile --ignore-scripts`) \
             and \"Build workspace packages\" steps of \
             .github/workflows/rust-unit-tests.yml.\nnode said: {reason}"
        );
        if std::env::var("CI").as_deref() == Ok("true") {
            panic!("{message}");
        }
        eprintln!("SKIPPED: {message}");
        None
    }

    #[tokio::test]
    async fn a_desktop_restart_signs_in_the_named_install_admin_in_the_real_ri() {
        let Some(ri_root) = reference_implementation_or_skip() else {
            return;
        };
        let driver = ri_root.join("test/fixtures/desktop-recovery-ri-driver.ts");
        let dir = tempfile::tempdir().expect("managed scratch directory");
        let data_dir = dir.path().join("unified");
        let identity_path = dir.path().join("identity.json");
        let seed_path = dir.path().join("seed.json");
        let ready_path = dir.path().join("ready.json");
        let mut environment = desktop_start_environment(&data_dir, "cred", "db-key", false);
        environment.insert(
            STARTUP_IDENTITY_PATH_ENV.into(),
            identity_path.as_os_str().to_os_string(),
        );

        let seed = std::process::Command::new(node_on_test_path())
            .args(["--import", "tsx"])
            .arg(&driver)
            .arg("people-seed")
            .arg(&seed_path)
            .current_dir(&ri_root)
            .env_clear()
            .envs(&environment)
            .env("AS_PORT", "0")
            .env("RS_PORT", "0")
            .output()
            .expect("enroll a second synthetic admin");
        assert!(seed.status.success(), "managed enroll fixture failed");
        assert!(identity_path.exists());
        assert_eq!(
            consume_startup_identity(&identity_path).unwrap(),
            InstallOwnerIdentity::default()
        );

        let ri = start_ri_with(
            environment,
            Some(ri_root),
            vec![
                "--import".into(),
                "tsx".into(),
                driver.into_os_string(),
                "people-ready".into(),
                ready_path.clone().into_os_string(),
            ],
            Duration::from_secs(120),
        )
        .expect("restart the real managed Personal Server");

        let result = async {
            let ready: serde_json::Value = serde_json::from_str(
                &fs::read_to_string(&ready_path).map_err(|error| error.to_string())?,
            )
            .map_err(|error| error.to_string())?;
            let port = ready["asPort"]
                .as_u64()
                .ok_or_else(|| "restart fixture did not report its AS port".to_string())?;
            let origin = format!("http://127.0.0.1:{port}");
            let identity = consume_startup_identity(&identity_path)?;

            let unnamed = login_reference_server_with_password_and_host(
                origin.clone(),
                "owner-password-test-0927",
                None,
                Some(DESKTOP_OWNER_SESSION_LABEL),
                None,
            )
            .await;
            let named = login_reference_server_with_password_and_host(
                origin,
                "owner-password-test-0927",
                None,
                Some(DESKTOP_OWNER_SESSION_LABEL),
                identity.sign_in_name.as_deref(),
            )
            .await;
            Ok::<_, String>((identity, unnamed, named))
        }
        .await;
        ri.stop().expect("stop the real managed Personal Server");

        let (identity, unnamed, named) = result.expect("read the managed restart result");
        assert_eq!(identity.sign_in_name.as_deref(), Some("river-admin"));
        assert_eq!(
            unnamed.err().as_deref(),
            Some("Owner login rejected by reference server: HTTP 401 Unauthorized")
        );
        assert!(named.is_ok(), "native named login did not issue a session");
    }

    #[test]
    fn a_desktop_recovery_start_revokes_owner_sessions_and_bearers_in_the_real_ri() {
        let Some(ri_root) = reference_implementation_or_skip() else {
            return;
        };
        let driver = ri_root.join("test/fixtures/desktop-recovery-ri-driver.ts");
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("unified");
        fs::create_dir_all(&data_dir).expect("data dir");
        let database_key = "database-key-test-0927";
        let seed_path = dir.path().join("seed.json");
        let result_path = dir.path().join("result.json");

        // Before the key was lost: a normal desktop start, then the owner
        // signs in and mints a bearer on the encrypted database.
        let seed = std::process::Command::new(node_on_test_path())
            .arg("--import")
            .arg("tsx")
            .arg(&driver)
            .arg("seed")
            .arg(&seed_path)
            .current_dir(&ri_root)
            .env_clear()
            .envs(desktop_start_environment(&data_dir, "cred-before", database_key, false))
            .env("AS_PORT", "0")
            .env("RS_PORT", "0")
            .output()
            .expect("run seed driver");
        assert!(
            seed.status.success(),
            "seed failed: {}",
            String::from_utf8_lossy(&seed.stderr)
        );
        let seeded: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&seed_path).expect("seed")).expect("json");
        assert_eq!(seeded["sessionStatus"], 204, "session works before recovery");
        assert_eq!(seeded["bearerStatus"], 200, "bearer works before recovery");
        let header = fs::read(data_dir.join("pdpp.sqlite")).expect("database");
        assert!(
            !header.starts_with(b"SQLite format 3\0"),
            "the database must be encrypted"
        );

        // A v1 recovery start: the same database key, a fresh credential key.
        let fresh_credential_key =
            crate::owner_credential::generate_recovered_v1_credential_encryption_key()
                .expect("fresh key");
        let environment =
            desktop_start_environment(&data_dir, &fresh_credential_key, database_key, true);
        let handle = start_ri_with(
            environment,
            Some(ri_root.clone()),
            vec![
                OsString::from("--import"),
                OsString::from("tsx"),
                driver.into_os_string(),
                OsString::from("recover"),
                result_path.clone().into_os_string(),
                seed_path.into_os_string(),
            ],
            Duration::from_secs(120),
        )
        .expect("real RI starts for recovery");
        let _ = handle.stop();

        let result: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&result_path).expect("result"))
                .expect("json");
        assert_eq!(result["oldSessionStatus"], 401, "{result}");
        assert_eq!(result["oldBearerStatus"], 401, "{result}");
        assert_eq!(result["freshSessionStatus"], 204, "{result}");
        assert!(data_dir
            .join(format!("{RECOVERY_OWNER_SESSION_RESET_FILE}.applied"))
            .exists());
        assert!(data_dir
            .join(format!("{CREDENTIAL_RECOVERY_STATE_FILE}.applied"))
            .exists());
        assert!(!data_dir.join(CREDENTIAL_RECOVERY_STATE_FILE).exists());
        // CI greps for this line to prove the test ran rather than skipped.
        println!("REAL-RI RECOVERY TEST RAN");
    }

    /// Runs one mode of the real-RI driver to completion under the RI
    /// environment a normal desktop start builds, and returns its output.
    fn run_ri_driver(
        ri_root: &Path,
        data_dir: &Path,
        owner_password: &str,
        mode: &str,
        extra_args: &[&str],
    ) -> serde_json::Value {
        let output = data_dir
            .parent()
            .expect("data dir parent")
            .join(format!("driver-{mode}.json"));
        let environment = prepare_ri_start(
            data_dir,
            owner_password,
            OwnerPasswordSource::DesktopGenerated,
            "reveal-proof-test",
            "credential-key-test",
            "database-key-test-0928",
            None,
        )
        .expect("prepare RI start");
        let run = std::process::Command::new(node_on_test_path())
            .arg("--import")
            .arg("tsx")
            .arg(ri_root.join("test/fixtures/desktop-recovery-ri-driver.ts"))
            .arg(mode)
            .arg(&output)
            .args(extra_args)
            .current_dir(ri_root)
            .env_clear()
            .envs(environment)
            .env("AS_PORT", "0")
            .env("RS_PORT", "0")
            .output()
            .expect("run RI driver");
        assert!(
            run.status.success(),
            "{mode} failed: {}",
            String::from_utf8_lossy(&run.stderr)
        );
        serde_json::from_str(&fs::read_to_string(&output).expect("driver output"))
            .expect("driver output is JSON")
    }

    /// A desktop owner sets their first password in the native window, then
    /// turns remote access on. In v0.7.59 the window's save failed with
    /// "command not found", so no owner-set marker was written and the RI
    /// kept refusing the turn-on with `owner_password_required`.
    #[test]
    fn a_password_set_in_the_desktop_window_unlocks_remote_access_in_the_real_ri() {
        let Some(ri_root) = reference_implementation_or_skip() else {
            return;
        };
        let root = tempfile::tempdir().expect("tempdir");
        let app = crate::mock_app_with_data_dir(root.path());
        let data_dir = app
            .path()
            .app_data_dir()
            .expect("app data dir")
            .join(UNIFIED_DB_DIRECTORY);
        assert!(data_dir.starts_with(root.path()), "{data_dir:?}");
        fs::create_dir_all(&data_dir).expect("data dir");

        let generated = "generated-owner-password-0928";
        let before = run_ri_driver(&ri_root, &data_dir, generated, "turn-on-remote-access", &[]);
        assert_eq!(before["status"], 200, "{before}");
        assert_eq!(before["code"], "owner_password_required", "{before}");

        // The console's "set a password first" step, then the native window.
        run_ri_driver(&ri_root, &data_dir, generated, "request-password-window", &["initial_setup"]);
        let window = tauri::WebviewWindowBuilder::new(&app, "owner-password", Default::default())
            .build()
            .expect("build the owner-password window");
        let chosen = "owner-chosen-password-0928";
        crate::invoke_from(
            &window,
            "set_desktop_owner_password",
            serde_json::json!({ "password": chosen }),
        )
        .expect("the window saves the password");
        // First-time setup restarts now, so the server reads the new password
        // at once, and signs out everything signed in before it, as a change does.
        let restart: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(data_dir.join("owner-password-stack-restart-request.json"))
                .expect("restart request"),
        )
        .expect("restart request is JSON");
        assert_eq!(restart["notBeforeUnixMs"], serde_json::Value::Null, "{restart}");
        assert_eq!(restart["revokeSessions"], true, "{restart}");

        // The next start reads the saved password, as `load_bootstrap_secrets`
        // does (under cargo test the keychain is refused, so the app-data file).
        let saved = crate::owner_credential::load_or_create_owner_credential(
            &crate::owner_credential::owner_credential_path(app.handle()).expect("credential path"),
        )
        .expect("saved password");
        assert_eq!(saved, chosen);
        let after = run_ri_driver(&ri_root, &data_dir, &saved, "turn-on-remote-access", &[]);
        assert_eq!(after["status"], 200, "{after}");
        assert_eq!(after["code"], serde_json::Value::Null, "{after}");
        println!("REAL-RI REMOTE-ACCESS GATE TEST RAN");
    }

    /// The RI logs why it revoked owner sessions from the reset file's
    /// reason. A password change must not be logged as a recovery.
    #[test]
    fn the_owner_session_reset_file_names_its_reason() {
        for (reset, reason) in [
            (OwnerSessionReset::Recovery, "recovery"),
            (OwnerSessionReset::PasswordChange, "password_change"),
        ] {
            let root = tempfile::tempdir().expect("tempdir");
            let environment = prepare_ri_start(
                root.path(),
                "owner-password-test",
                OwnerPasswordSource::DesktopGenerated,
                "reveal-proof-test",
                "credential-key-test",
                "database-key-test",
                Some(reset),
            )
            .expect("prepare RI start");
            let written: serde_json::Value = serde_json::from_str(
                &fs::read_to_string(root.path().join(RECOVERY_OWNER_SESSION_RESET_FILE))
                    .expect("reset file"),
            )
            .expect("reset file is JSON");
            assert_eq!(written, serde_json::json!({ "version": 1, "reason": reason }));
            assert_eq!(
                environment.get(&OsString::from(RECOVERY_REVOKE_OWNER_SESSIONS_ENV)),
                Some(&OsString::from("1"))
            );
        }
    }

    /// The owner changes the desktop password in the native window. The
    /// restart that applies it must sign out every other browser and CLI
    /// token: owner sessions live in the database and are not bound to the
    /// password, so before this only a recovery start revoked them and a
    /// phone signed in with the old password stayed signed in.
    #[test]
    fn a_desktop_password_change_revokes_owner_sessions_and_bearers_in_the_real_ri() {
        let Some(ri_root) = reference_implementation_or_skip() else {
            return;
        };
        let root = tempfile::tempdir().expect("tempdir");
        let app = crate::mock_app_with_data_dir(root.path());
        let data_dir = app
            .path()
            .app_data_dir()
            .expect("app data dir")
            .join(UNIFIED_DB_DIRECTORY);
        assert!(data_dir.starts_with(root.path()), "{data_dir:?}");
        fs::create_dir_all(&data_dir).expect("data dir");

        let old_password = "old-owner-password-0928";
        let seeded = run_ri_driver(&ri_root, &data_dir, old_password, "seed", &[]);
        assert_eq!(seeded["sessionStatus"], 204, "{seeded}");
        assert_eq!(seeded["bearerStatus"], 200, "{seeded}");

        // Settings asks for the window after OS re-auth; the grant stands in
        // for the confirmed re-auth.
        let grant_id = "grant-test-0928";
        let request = run_ri_driver(
            &ri_root,
            &data_dir,
            old_password,
            "request-password-window",
            &["change", grant_id],
        );
        let request_id = request["requestId"].as_u64().expect("request id");
        crate::owner_credential::grant_owner_password_change_for_test(request_id, grant_id);
        let window = tauri::WebviewWindowBuilder::new(&app, "owner-password", Default::default())
            .build()
            .expect("build the owner-password window");
        let new_password = "new-owner-password-0928";
        crate::invoke_from(
            &window,
            "set_desktop_owner_password",
            serde_json::json!({ "password": new_password }),
        )
        .expect("the window saves the password");

        // The restart the stack-restart watcher runs for that request.
        let restart: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(data_dir.join("owner-password-stack-restart-request.json"))
                .expect("restart request"),
        )
        .expect("restart request is JSON");
        assert_eq!(restart["revokeSessions"], true, "{restart}");
        assert_eq!(restart["revokeReason"], "password_change", "{restart}");
        let saved = crate::owner_credential::load_or_create_owner_credential(
            &crate::owner_credential::owner_credential_path(app.handle()).expect("credential path"),
        )
        .expect("saved password");
        assert_eq!(saved, new_password);
        let result_path = root.path().join("change-result.json");
        let environment = prepare_ri_start(
            &data_dir,
            &saved,
            OwnerPasswordSource::DesktopGenerated,
            "reveal-proof-test",
            "credential-key-test",
            "database-key-test-0928",
            Some(OwnerSessionReset::PasswordChange),
        )
        .expect("prepare RI start");
        let handle = start_ri_with(
            environment,
            Some(ri_root.clone()),
            vec![
                OsString::from("--import"),
                OsString::from("tsx"),
                ri_root
                    .join("test/fixtures/desktop-recovery-ri-driver.ts")
                    .into_os_string(),
                OsString::from("recover"),
                result_path.clone().into_os_string(),
                data_dir
                    .parent()
                    .expect("app data dir")
                    .join("driver-seed.json")
                    .into_os_string(),
            ],
            Duration::from_secs(120),
        )
        .expect("real RI starts with the new password");
        let _ = handle.stop();

        let result: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&result_path).expect("result"))
                .expect("json");
        assert_eq!(result["oldSessionStatus"], 401, "{result}");
        assert_eq!(result["oldBearerStatus"], 401, "{result}");
        assert_eq!(result["freshSessionStatus"], 204, "{result}");
        assert_eq!(
            restart["notBeforeUnixMs"],
            serde_json::Value::Null,
            "a change restarts now: {restart}"
        );
        println!("REAL-RI PASSWORD CHANGE TEST RAN");
    }

    /// The owner changes the desktop password, and the first start after it
    /// fails. The revocation must survive that failure: the next start that
    /// succeeds signs out the old session and bearer. Before this, the
    /// failed start (or the watcher giving up) completed the request, and the
    /// next start ran with no reset, so the old session and bearer stayed
    /// valid under the new password.
    #[test]
    fn a_password_change_whose_first_start_fails_is_revoked_by_the_next_start_in_the_real_ri() {
        let Some(ri_root) = reference_implementation_or_skip() else {
            return;
        };
        let root = tempfile::tempdir().expect("tempdir");
        let app = crate::mock_app_with_data_dir(root.path());
        let data_dir = app
            .path()
            .app_data_dir()
            .expect("app data dir")
            .join(UNIFIED_DB_DIRECTORY);
        assert!(data_dir.starts_with(root.path()), "{data_dir:?}");
        fs::create_dir_all(&data_dir).expect("data dir");
        let driver = ri_root.join("test/fixtures/desktop-recovery-ri-driver.ts");
        let seed_path = data_dir
            .parent()
            .expect("app data dir")
            .join("driver-seed.json");

        let old_password = "old-owner-password-0928";
        let seeded = run_ri_driver(&ri_root, &data_dir, old_password, "seed", &[]);
        assert_eq!(seeded["sessionStatus"], 204, "{seeded}");
        assert_eq!(seeded["bearerStatus"], 200, "{seeded}");

        let grant_id = "grant-test-0928-failed-start";
        let request = run_ri_driver(
            &ri_root,
            &data_dir,
            old_password,
            "request-password-window",
            &["change", grant_id],
        );
        let request_id = request["requestId"].as_u64().expect("request id");
        crate::owner_credential::grant_owner_password_change_for_test(request_id, grant_id);
        let window = tauri::WebviewWindowBuilder::new(&app, "owner-password", Default::default())
            .build()
            .expect("build the owner-password window");
        let new_password = "new-owner-password-0928";
        crate::invoke_from(
            &window,
            "set_desktop_owner_password",
            serde_json::json!({ "password": new_password }),
        )
        .expect("the window saves the password");
        let saved = crate::owner_credential::load_or_create_owner_credential(
            &crate::owner_credential::owner_credential_path(app.handle()).expect("credential path"),
        )
        .expect("saved password");
        assert_eq!(saved, new_password);

        let start_args = |result_path: &Path| {
            vec![
                OsString::from("--import"),
                OsString::from("tsx"),
                driver.clone().into_os_string(),
                OsString::from("recover"),
                result_path.to_path_buf().into_os_string(),
                seed_path.clone().into_os_string(),
            ]
        };

        // The first start carries the revocation and fails before the RI
        // serves: a wrong database key stands in for any such failure.
        let (reset, carried) = owner_session_reset_for_start(app.handle(), None);
        assert_eq!(reset, Some(OwnerSessionReset::PasswordChange));
        let failing = prepare_ri_start(
            &data_dir,
            &saved,
            OwnerPasswordSource::DesktopGenerated,
            "reveal-proof-test",
            "credential-key-test",
            "wrong-database-key-0928",
            reset,
        )
        .expect("prepare the failing start");
        let failed_result = root.path().join("failed-start.json");
        let failed = start_ri_with(
            failing,
            Some(ri_root.clone()),
            start_args(&failed_result),
            Duration::from_secs(60),
        );
        assert!(failed.is_err(), "the start with a wrong key must fail");
        assert!(!failed_result.exists(), "the failed start must not serve");

        // The next start, from "Open DataConnect" or the next launch, passes
        // no reset of its own. The pending request supplies it.
        let (reset, next_carried) = owner_session_reset_for_start(app.handle(), None);
        assert_eq!(reset, Some(OwnerSessionReset::PasswordChange));
        assert_eq!(next_carried, carried);
        let environment = prepare_ri_start(
            &data_dir,
            &saved,
            OwnerPasswordSource::DesktopGenerated,
            "reveal-proof-test",
            "credential-key-test",
            "database-key-test-0928",
            reset,
        )
        .expect("prepare the next start");
        let result_path = root.path().join("next-start.json");
        let handle = start_ri_with(
            environment,
            Some(ri_root.clone()),
            start_args(&result_path),
            Duration::from_secs(120),
        )
        .expect("real RI starts with the new password");
        let _ = handle.stop();
        let result: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&result_path).expect("result")).expect("json");
        assert_eq!(result["oldSessionStatus"], 401, "{result}");
        assert_eq!(result["oldBearerStatus"], 401, "{result}");
        assert_eq!(result["freshSessionStatus"], 204, "{result}");

        // That start reached Ready and completes the request: a later start
        // does not revoke again.
        crate::owner_credential::complete_owner_password_stack_restart_request(
            app.handle(),
            next_carried,
        )
        .expect("complete");
        assert_eq!(
            owner_session_reset_for_start(app.handle(), None),
            (None, None)
        );
        println!("REAL-RI FAILED-START REVOCATION TEST RAN");
    }

    /// The tests of `owner_session_reset_for_start` stand in for the
    /// bootstrap, which needs the real runtime. This pins the bootstrap to
    /// it: each start reads the pending request before the stack starts, and
    /// completes it after the last failure branch, before Ready.
    #[test]
    fn every_bootstrap_carries_out_the_pending_stack_restart_request() {
        let source = include_str!("unified.rs");
        let section = |from: &str, to: &str| {
            let start = source.find(from).expect(from);
            let end = start + source[start..].find(to).expect(to);
            &source[start..end]
        };
        let bootstrap = section(
            "fn spawn_console_bootstrap(",
            "async fn finish_bootstrap(",
        );
        let read = bootstrap
            .find("owner_session_reset_for_start(&app, owner_session_reset)")
            .expect("the bootstrap reads the pending request");
        let start = bootstrap
            .find("start_managed_stack(")
            .expect("the bootstrap starts the stack");
        assert!(read < start, "the request is read before the stack starts");
        let password = bootstrap
            .find("load_bootstrap_secrets(")
            .expect("the bootstrap reads the password");
        assert!(read < password, "the request is read before the password");
        assert!(bootstrap.contains("stack_restart_request_id,\n    )\n    .await"));

        let finish = section(
            "async fn finish_bootstrap(",
            "\n/// Recovery-window command",
        );
        let last_failure = finish
            .rfind("teardown_managed_on_error(")
            .expect("finish_bootstrap has failure branches");
        let complete = finish
            .find("complete_owner_password_stack_restart_request(")
            .expect("finish_bootstrap completes the request");
        let ready = finish
            .find("set_status(app, UnifiedStatus::Ready)")
            .expect("finish_bootstrap sets Ready");
        assert!(last_failure < complete && complete < ready);
    }

    #[tokio::test]
    async fn config_restart_waits_for_cloudflare_bootstrap_to_store_before_teardown() {
        let gate = Arc::new(tokio::sync::Mutex::new(()));
        let lifecycle = Arc::new(Mutex::new((Vec::<&'static str>::new(), None::<usize>)));
        let (cloudflare_applied_tx, cloudflare_applied_rx) = tokio::sync::oneshot::channel();
        let (continue_bootstrap_tx, continue_bootstrap_rx) = tokio::sync::oneshot::channel();

        let bootstrap = {
            let gate = gate.clone();
            let lifecycle = lifecycle.clone();
            tokio::spawn(async move {
                try_with_stack_start_gate(gate, || async move {
                    lifecycle.lock().unwrap().0.push("start:1");
                    lifecycle.lock().unwrap().0.push("cloudflare-applied");
                    cloudflare_applied_tx.send(()).unwrap();
                    continue_bootstrap_rx.await.unwrap();
                    let mut state = lifecycle.lock().unwrap();
                    state.1 = Some(1);
                    state.0.push("store:1");
                    state.0.push("finish-bootstrap");
                })
                .await
                .unwrap();
            })
        };

        cloudflare_applied_rx.await.unwrap();
        let (restart_entered_tx, restart_entered_rx) = tokio::sync::oneshot::channel();
        let restart = {
            let lifecycle = lifecycle.clone();
            tokio::spawn(with_stack_start_gate(gate, || async move {
                let _ = restart_entered_tx.send(());
                let mut state = lifecycle.lock().unwrap();
                let stored = state.1.take();
                match stored {
                    Some(stack) => state.0.push(if stack == 1 {
                        "teardown:1"
                    } else {
                        "teardown:unknown"
                    }),
                    None => state.0.push("teardown:empty"),
                }
                state.0.push("start:2");
                state.1 = Some(2);
                state.0.push("store:2");
                state.0.push("finish-bootstrap");
            }))
        };
        let restart_entered_while_bootstrap_paused =
            tokio::time::timeout(Duration::from_millis(10), restart_entered_rx)
                .await
                .is_ok();

        continue_bootstrap_tx.send(()).unwrap();
        bootstrap.await.unwrap();
        restart.await.unwrap();
        assert!(
            !restart_entered_while_bootstrap_paused,
            "restart must wait for bootstrap to store and finish; lifecycle: {:?}",
            lifecycle.lock().unwrap().0
        );
        assert_eq!(
            lifecycle.lock().unwrap().0,
            [
                "start:1",
                "cloudflare-applied",
                "store:1",
                "finish-bootstrap",
                "teardown:1",
                "start:2",
                "store:2",
                "finish-bootstrap"
            ]
        );
    }

    #[tokio::test]
    async fn remote_access_restart_tears_down_the_stored_stack_once_and_replaces_it_once() {
        let gate = Arc::new(tokio::sync::Mutex::new(()));
        let lifecycle = Arc::new(Mutex::new((Vec::<&'static str>::new(), None::<usize>)));
        try_with_stack_start_gate(gate.clone(), || {
            let lifecycle = lifecycle.clone();
            async move {
                lifecycle.lock().unwrap().0.push("start:1");
                lifecycle.lock().unwrap().1 = Some(1);
                lifecycle.lock().unwrap().0.push("store:1");
                lifecycle.lock().unwrap().0.push("finish-bootstrap");
            }
        })
        .await
        .unwrap();

        with_stack_start_gate(gate, || {
            let lifecycle = lifecycle.clone();
            async move {
                let mut state = lifecycle.lock().unwrap();
                assert_eq!(state.1.take(), Some(1));
                state.0.push("teardown:1");
                state.0.push("start:2");
                state.1 = Some(2);
                state.0.push("store:2");
                state.0.push("finish-bootstrap");
            }
        })
        .await;
        let state = lifecycle.lock().unwrap();
        assert_eq!(state.1, Some(2));
        assert_eq!(
            state
                .0
                .iter()
                .filter(|event| **event == "teardown:1")
                .count(),
            1
        );
        assert_eq!(
            state
                .0
                .iter()
                .filter(|event| event.starts_with("start:"))
                .count(),
            2
        );
    }

    #[tokio::test]
    async fn recovery_reports_busy_then_stores_one_stack_after_gate_release() {
        let gate = Arc::new(tokio::sync::Mutex::new(()));
        let start_guard = gate.clone().lock_owned().await;
        let stores = Arc::new(Mutex::new(0));
        let busy = try_recovery_start(gate.clone(), || async {
            *stores.lock().unwrap() += 1;
        })
        .await;
        assert_eq!(
            busy.unwrap_err(),
            "A DataConnect stack start or restart is already in progress"
        );
        assert_eq!(*stores.lock().unwrap(), 0);

        drop(start_guard);
        try_with_stack_start_gate(gate, || {
            let stores = stores.clone();
            async move { *stores.lock().unwrap() += 1 }
        })
        .await
        .unwrap();
        assert_eq!(*stores.lock().unwrap(), 1);
    }

    #[test]
    fn a_pinned_console_port_cannot_stop_the_console_from_starting() {
        let mut remote_access = off_remote_access_config();
        remote_access.console_port = Some(4310);

        // A pin in the spec stops the start when another program holds the
        // port, and Settings, where the pin is changed, is on the console.
        let console_spec = console_process_spec(
            &node_program(),
            Path::new("/tmp/console-root"),
            "http://127.0.0.1:7662",
            "http://127.0.0.1:7663",
            "owner-password-test",
            OwnerPasswordSource::DesktopGenerated,
            "reveal-proof-test",
            Path::new("/tmp/unified"),
            &remote_access,
            4310,
        );
        assert_eq!(console_spec.requested_port, None);
        assert_eq!(
            console_spec.env.vars.get(OsStr::new(crate::console_port::STABLE_PORT_ENV)),
            Some(&"4310".into()),
            "Settings still names the pinned port"
        );

        let unpinned_console_spec = console_process_spec(
            &node_program(),
            Path::new("/tmp/console-root"),
            "http://127.0.0.1:7662",
            "http://127.0.0.1:7663",
            "owner-password-test",
            OwnerPasswordSource::DesktopGenerated,
            "reveal-proof-test",
            Path::new("/tmp/unified"),
            &off_remote_access_config(),
            crate::console_port::DEFAULT_CONSOLE_PORT,
        );
        assert_eq!(unpinned_console_spec.requested_port, None);
    }

    #[test]
    fn the_console_is_told_the_port_the_owner_relies_on() {
        // Settings compares this with PORT to report a console that could
        // not keep its stable port; without it that case would be silent.
        let spec = console_process_spec(
            &node_program(),
            Path::new("/tmp/console-root"),
            "http://127.0.0.1:7662",
            "http://127.0.0.1:7663",
            "owner-password-test",
            OwnerPasswordSource::DesktopGenerated,
            "reveal-proof-test",
            Path::new("/tmp/unified"),
            &off_remote_access_config(),
            38739,
        );
        assert_eq!(
            spec.env
                .vars
                .get(std::ffi::OsStr::new(crate::console_port::STABLE_PORT_ENV)),
            Some(&OsString::from("38739")),
            "the console must receive its stable port"
        );
    }

    #[test]
    fn staged_roots_resolve_the_profile_scoped_dev_layout() {
        let directory = tempdir().expect("staged root temp directory");
        let root = directory
            .path()
            .join("debug")
            .join("reference-stack")
            .join("ri");
        fs::create_dir_all(&root).expect("staged root directory");
        fs::write(root.join("launch.mjs"), "// fake launcher").expect("staged launcher");

        assert_eq!(
            resolve_staged_root(directory.path(), "debug", "ri"),
            Some(root)
        );
        assert!(is_valid_profile("release"));
        assert!(!is_valid_profile("../release"));
    }

    #[test]
    fn staged_roots_resolve_the_bare_release_bundle_layout() {
        // This is the layout every shipped build actually uses: Tauri's
        // resources declaration (tauri.conf.json) stages
        // target/release/reference-stack/{ri,console} directly under the
        // resource root with no profile prefix on Windows/Linux (NSIS and
        // AppImage do not flatten resource directories), and macOS's post-
        // build copy step (scripts/build-prod.js::copyReferenceStacksIntoApp,
        // and the equivalent release workflow step) restores it to the same
        // bare `reference-stack/<sidecar>` shape inside Contents/Resources
        // after Tauri's .app bundler flattens it. Only the profile-scoped
        // dev layout above had coverage before this test.
        let directory = tempdir().expect("staged root temp directory");
        let root = directory.path().join("reference-stack").join("console");
        fs::create_dir_all(&root).expect("staged root directory");
        fs::write(root.join("launch.mjs"), "// fake launcher").expect("staged launcher");

        assert_eq!(
            resolve_staged_root(directory.path(), "release", "console"),
            Some(root)
        );
    }

    #[test]
    fn node_sidecar_resolves_beside_the_macos_app_executable() {
        let directory = tempdir().expect("app bundle temp directory");
        let resources = directory.path().join("Contents").join("Resources");
        let executable_dir = directory.path().join("Contents").join("MacOS");
        let node_binary = executable_dir.join("pdpp-node");
        fs::create_dir_all(&resources).expect("app resources directory");
        fs::create_dir_all(&executable_dir).expect("app executable directory");
        fs::write(&node_binary, "node runtime").expect("bundled Node.js executable");

        assert_eq!(
            resolve_node_binary_from(&resources, Some(&executable_dir)),
            Some(node_binary)
        );
    }

    #[test]
    fn node_sidecar_prefers_the_background_helper_bundle() {
        let directory = tempdir().expect("app bundle temp directory");
        let resources = directory.path().join("Contents/Resources");
        let executable_dir = directory.path().join("Contents/MacOS");
        let helper =
            executable_dir.join("../Helpers/DataConnect Helper.app/Contents/MacOS/DataConnect");
        fs::create_dir_all(helper.parent().unwrap()).unwrap();
        fs::create_dir_all(&executable_dir).unwrap();
        fs::write(&helper, "background node").unwrap();
        fs::write(executable_dir.join("pdpp-node"), "foreground node").unwrap();
        assert_eq!(
            resolve_node_binary_from(&resources, Some(&executable_dir)),
            Some(helper)
        );
    }

    #[test]
    fn quitting_status_disables_quit_and_open_console_tray_items() {
        let app = tauri::test::mock_app();

        let quitting_menu =
            build_tray_menu(&app, UnifiedStatus::Quitting).expect("quitting menu should build");
        let quit_item = quitting_menu
            .get("quit")
            .and_then(|item| item.as_menuitem().cloned())
            .expect("quit item should exist");
        let open_console_item = quitting_menu
            .get("open-console")
            .and_then(|item| item.as_menuitem().cloned())
            .expect("open-console item should exist");
        assert!(
            !quit_item.is_enabled().expect("quit enabled state"),
            "Quit must be disabled while a shutdown is already in flight, \
             since request_shutdown is idempotent but a second click should \
             not look like it did anything"
        );
        assert!(
            !open_console_item
                .is_enabled()
                .expect("open-console enabled state"),
            "Open DataConnect must be disabled while quitting: the window \
             is already hidden and sidecars are winding down, so reopening \
             it makes no sense mid-shutdown"
        );

        let ready_menu =
            build_tray_menu(&app, UnifiedStatus::Ready).expect("ready menu should build");
        let quit_item = ready_menu
            .get("quit")
            .and_then(|item| item.as_menuitem().cloned())
            .expect("quit item should exist");
        assert!(
            quit_item.is_enabled().expect("quit enabled state"),
            "Quit must stay enabled outside of an in-flight shutdown"
        );
    }

    #[test]
    fn quitting_status_label_reads_as_a_visible_progress_indicator() {
        assert_eq!(UnifiedStatus::Quitting.label(), "Status: Quitting…");
    }

    #[test]
    fn tray_menu_actions_dispatch_to_the_expected_action() {
        assert_eq!(
            tray_action_for_menu_id("open-console"),
            TrayAction::OpenConsole
        );
        assert_eq!(
            tray_action_for_menu_id("open-browser"),
            TrayAction::OpenBrowser
        );
        assert_eq!(tray_action_for_menu_id("show-logs"), TrayAction::ShowLogs);
        assert_eq!(tray_action_for_menu_id("quit"), TrayAction::Quit);
        assert_eq!(tray_action_for_menu_id("status"), TrayAction::Unknown);
    }

    #[test]
    fn browser_open_uses_the_bootstrapped_console_origin() {
        assert_eq!(
            browser_url_from_runtime_origin(Some("http://127.0.0.1:43127")),
            Ok("http://127.0.0.1:43127".to_string())
        );
        assert_eq!(
            browser_url_from_runtime_origin(None),
            Err("Console is not ready".to_string())
        );
    }

    #[test]
    fn a_config_change_restart_requests_the_consoles_previous_port() {
        // Confirmed live, 2026-09-19: a dev-domain owner's config-change
        // restart (adopting the discovered origin) silently moved the
        // console from port 43667 to 44863. Any open tab/bookmark broke with
        // "refused to connect". `start_managed_stack` now asks
        // `Supervisor::start_on_port` to reuse this parsed port -- the same
        // helper the RI's own port stability now also depends on (see
        // `read_preferred_ri_port`).
        assert_eq!(
            preferred_port_from_origin(Some("http://127.0.0.1:43667")),
            Some(43667)
        );
    }

    #[test]
    fn no_previous_origin_falls_back_to_a_fresh_port_allocation() {
        // First launch, or a stored origin that does not parse: `None` lets
        // `start_on_port` behave exactly like `start()` always did. Shared
        // by both the console's and the RI's port-stability readers.
        assert_eq!(preferred_port_from_origin(None), None);
        assert_eq!(preferred_port_from_origin(Some("not a url")), None);
    }

    #[test]
    fn the_ri_never_takes_the_port_saved_for_the_console() {
        assert_eq!(ri_port_beside_console(Some(43667), 3000), Some(43667));
        assert_eq!(ri_port_beside_console(Some(43667), 43666), Some(43667));
        assert_eq!(ri_port_beside_console(Some(43667), 43667), None);
        assert_eq!(ri_port_beside_console(Some(43667), 43668), None);
        assert_eq!(ri_port_beside_console(None, 43667), None);
    }

    #[test]
    fn console_minimum_follows_the_smaller_work_area_and_its_scale() {
        let chosen = tauri::PhysicalSize::new(1600, 1000);
        let frame = tauri::PhysicalSize::new(16, 40);
        assert_eq!(
            console_minimum_inner_size(chosen, frame, tauri::PhysicalSize::new(1920, 1040), 1.0),
            tauri::PhysicalSize::new(800, 600)
        );
        assert_eq!(
            console_minimum_inner_size(chosen, frame, tauri::PhysicalSize::new(1024, 600), 1.5),
            tauri::PhysicalSize::new(1008, 560)
        );
        assert_eq!(
            console_minimum_inner_size(chosen, frame, tauri::PhysicalSize::new(1920, 1040), 1.5),
            tauri::PhysicalSize::new(1200, 900)
        );
    }

    #[test]
    fn console_minimum_does_not_enlarge_a_size_chosen_on_a_smaller_monitor() {
        let chosen = tauri::PhysicalSize::new(640, 450);
        assert_eq!(
            console_minimum_inner_size(
                chosen,
                tauri::PhysicalSize::new(16, 40),
                tauri::PhysicalSize::new(1920, 1040),
                1.0,
            ),
            chosen
        );
    }

    #[test]
    fn clamp_to_monitor_is_a_noop_when_the_window_already_fits() {
        let size = tauri::PhysicalSize::new(1280, 800);
        let position = tauri::PhysicalPosition::new(100, 100);
        let monitor_size = tauri::PhysicalSize::new(1920, 1080);
        let monitor_position = tauri::PhysicalPosition::new(0, 0);

        assert_eq!(
            clamp_bounds_to_monitor(size, position, monitor_size, monitor_position),
            None
        );
    }

    #[test]
    fn clamp_to_monitor_shrinks_a_size_saved_on_a_larger_now_absent_monitor() {
        // Simulates: size persisted while a 1920x1080 external monitor was
        // connected, restored verbatim after it's unplugged and the window
        // lands on a smaller 1280x720 laptop panel.
        let size = tauri::PhysicalSize::new(1920, 1080);
        let position = tauri::PhysicalPosition::new(0, 0);
        let monitor_size = tauri::PhysicalSize::new(1280, 720);
        let monitor_position = tauri::PhysicalPosition::new(0, 0);

        let (clamped_size, clamped_position) =
            clamp_bounds_to_monitor(size, position, monitor_size, monitor_position)
                .expect("oversized window should be clamped");
        assert_eq!(clamped_size, tauri::PhysicalSize::new(1280, 720));
        assert_eq!(clamped_position, tauri::PhysicalPosition::new(0, 0));
    }

    #[test]
    fn clamp_to_monitor_pulls_an_off_screen_position_back_into_the_work_area() {
        // Simulates: position persisted on a monitor to the right of the
        // primary display, restored after that monitor is unplugged so the
        // saved x-coordinate now falls off the remaining screen entirely.
        let size = tauri::PhysicalSize::new(1280, 800);
        let position = tauri::PhysicalPosition::new(2400, 200);
        let monitor_size = tauri::PhysicalSize::new(1920, 1080);
        let monitor_position = tauri::PhysicalPosition::new(0, 0);

        let (clamped_size, clamped_position) =
            clamp_bounds_to_monitor(size, position, monitor_size, monitor_position)
                .expect("off-screen position should be clamped");
        assert_eq!(clamped_size, size);
        assert_eq!(clamped_position.x, 1920 - 1280);
        assert_eq!(clamped_position.y, 200);
    }

    #[test]
    fn clamp_to_monitor_respects_a_non_origin_monitor_offset() {
        // A secondary monitor positioned to the right of the primary one
        // (e.g. primary is 1920 wide, secondary starts at x=1920) must not
        // be clamped back toward x=0 — that would move the window onto a
        // different monitor than the one it's actually on.
        let size = tauri::PhysicalSize::new(1280, 800);
        let position = tauri::PhysicalPosition::new(1920, 50);
        let monitor_size = tauri::PhysicalSize::new(1280, 1024);
        let monitor_position = tauri::PhysicalPosition::new(1920, 0);

        assert_eq!(
            clamp_bounds_to_monitor(size, position, monitor_size, monitor_position),
            None
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn fake_sidecars_start_before_owner_login_is_attempted() {
        let directory = tempdir().expect("fake stack temp directory");
        let login_log = directory.path().join("login.log");
        let ri_script = fake_ri_script(&login_log, None, None, None);
        let console_script = fake_console_script();
        let events = RecordingSink::default();
        let (mut stack, ri_port, console_port) = fake_stack(
            ri_script.path(),
            console_script.path(),
            events,
            RestartPolicy::Never,
            BTreeMap::new(),
        );

        assert!(TcpListener::bind(("127.0.0.1", ri_port)).is_err());
        assert!(TcpListener::bind(("127.0.0.1", ri_port + 1)).is_err());
        assert!(TcpListener::bind(("127.0.0.1", console_port)).is_err());
        assert!(!login_log.exists());

        let login = login_reference_server_with_password(
            format!("http://127.0.0.1:{ri_port}"),
            "test-owner-password",
        )
        .await
        .expect("owner login should run after both readiness gates");
        assert_eq!(login.session_cookie, "fake-session");
        assert_eq!(fs::read_to_string(&login_log).unwrap(), "login\n");
        stack.stop().expect("fake stack should stop");
    }

    #[cfg(unix)]
    #[test]
    fn quit_stops_the_fake_sidecar_process_group() {
        let directory = tempdir().expect("fake stack temp directory");
        let login_log = directory.path().join("login.log");
        let child_done = directory.path().join("child.done");
        let child_pid = directory.path().join("child.pid");
        let ri_script = fake_ri_script(&login_log, None, Some(&child_done), Some(&child_pid));
        let console_script = fake_console_script();
        let (mut stack, _, _) = fake_stack(
            ri_script.path(),
            console_script.path(),
            RecordingSink::default(),
            RestartPolicy::Never,
            BTreeMap::new(),
        );

        stack.stop().expect("fake stack should stop");
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline && !child_done.exists() {
            thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(fs::read_to_string(&child_done).unwrap(), "terminated");
        let child_pid = fs::read_to_string(&child_pid)
            .unwrap()
            .parse::<libc::pid_t>()
            .unwrap();
        assert_eq!(unsafe { libc::kill(child_pid, 0) }, -1);
        assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
    }

    /// Real-process check that `teardown_stack` stops sidecars on both the
    /// deadline arm (app quit) and the plain arm.
    ///
    /// `teardown_stack` is the single function app quit, config-change
    /// restart and every bootstrap-failure branch now funnel through, so it
    /// must kill a real process group -- not merely compile. It is called
    /// here directly rather than re-implemented, so the signature and the
    /// deadline plumbing are exercised for real.
    ///
    /// Known oracle limit, measured by sabotage rather than assumed: because
    /// the stack is passed BY VALUE and `SupervisorHandle::drop` calls
    /// `stop()`, the sidecars die even if this function's body is emptied --
    /// so this test cannot by itself detect a broken teardown body. The
    /// behavior that actually differs between the reasons is the TUNNEL
    /// decision, and that is guarded by
    /// `stop_reasons_decide_tunnel_survival_exhaustively` (verified to fail
    /// when the rule is inverted) and
    /// `finish_bootstrap_tears_down_with_a_tunnel_preserving_reason`
    /// (verified to fail when a call site passes the wrong reason).
    #[test]
    fn teardown_stack_stops_real_sidecars_on_both_deadline_arms() {
        for deadline in [None, Some(Instant::now() + Duration::from_secs(5))] {
            let directory = tempdir().expect("fake stack temp directory");
            let login_log = directory.path().join("login.log");
            let child_done = directory.path().join("child.done");
            let child_pid_path = directory.path().join("child.pid");
            let ri_script =
                fake_ri_script(&login_log, None, Some(&child_done), Some(&child_pid_path));
            let console_script = fake_console_script();
            let (stack, _, _) = fake_stack(
                ri_script.path(),
                console_script.path(),
                RecordingSink::default(),
                RestartPolicy::Never,
                BTreeMap::new(),
            );

            // Calls the real `teardown_stack`, not a copy of it: a test that
            // re-implements the logic it is checking cannot fail when that
            // logic breaks.
            let app = tauri::test::mock_app();
            app.manage(UnifiedRuntimeState::default());
            teardown_stack(
                &app.handle().clone(),
                StopReason::AppQuit,
                Some(stack),
                deadline,
            )
            .expect("teardown should stop the fake stack");

            let wait_until = Instant::now() + Duration::from_secs(2);
            while Instant::now() < wait_until && !child_done.exists() {
                thread::sleep(Duration::from_millis(20));
            }
            let child_pid = fs::read_to_string(&child_pid_path)
                .expect("fake RI should record its grandchild pid")
                .parse::<libc::pid_t>()
                .expect("grandchild pid");
            assert_eq!(
                unsafe { libc::kill(child_pid, 0) },
                -1,
                "teardown must leave no surviving grandchild (deadline: {})",
                deadline.is_some()
            );
            assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
        }
    }

    #[test]
    fn fake_ri_crash_restarts_within_the_bounded_policy() {
        let directory = tempdir().expect("fake stack temp directory");
        let login_log = directory.path().join("login.log");
        let crash_marker = directory.path().join("crash.marker");
        let ri_script = fake_ri_script(&login_log, Some(&crash_marker), None, None);
        let console_script = fake_console_script();
        let events = RecordingSink::default();
        let observed = Arc::clone(&events.0);
        let restart_max = 1;
        let restart_backoff = FAKE_RESTART_BACKOFF;
        let (mut stack, _, _) = fake_stack(
            ri_script.path(),
            console_script.path(),
            events,
            RestartPolicy::Bounded {
                max: restart_max,
                backoff: restart_backoff,
                reset_after: RESTART_COUNT_RESET,
            },
            BTreeMap::new(),
        );

        // An idle period covers the fake supervisor's full readiness, stop,
        // restart-backoff, and poll budgets for each configured attempt. Every
        // new RI event restarts that bounded window, so healthy progress under
        // CI load does not race a wall-clock deadline.
        let idle_window = (FAKE_READINESS_DEADLINE
            + restart_backoff
            + FAKE_STOP_TOTAL
            + crate::commands::process_supervisor::READINESS_POLL_INTERVAL)
            * restart_max.saturating_add(1);
        let observed_events = wait_for_fake_ri_restart(&observed, idle_window);
        stack.stop().expect("fake stack should stop");
        let events = observed_events.expect("RI restart lifecycle events should arrive");
        assert!(events.iter().any(|event| {
            event.label == RI_LABEL && matches!(event.state, LifecycleState::Restarting)
        }));
        assert!(
            events
                .iter()
                .filter(|event| {
                    event.label == RI_LABEL && matches!(event.state, LifecycleState::Ready)
                })
                .count()
                >= 2
        );
    }

    /// Proves the actual mechanism the fix relies on: on a `current_thread`
    /// runtime (one worker thread, same shape of starvation risk the real
    /// watcher's task faces on a shared multi-threaded runtime), a blocking
    /// call made INLINE on an async task starves every other task on that
    /// runtime -- e.g. a concurrent `tokio::time::interval` -- for the full
    /// duration of the blocking call. The same blocking call wrapped in
    /// `tokio::task::spawn_blocking` (what `spawn_remote_access_config_watcher`
    /// now does) runs on Tokio's separate blocking-thread pool and does NOT
    /// starve the interval.
    ///
    /// Cannot force the real OS keychain call inside
    /// `load_or_create_credential_encryption_key` to be slow (no injection
    /// seam at that call site, and this environment's D-Bus secret-service
    /// call fails fast rather than hanging), so this stands a real
    /// `std::thread::sleep` in for "a blocking OS call in flight" -- the
    /// exact class of operation `apply_pending_ngrok_authtoken` and
    /// `apply_pending_cloudflare_tunnel_token` perform. This isolates the
    /// causal claim (spawn_blocking keeps the runtime responsive; inline
    /// does not) from the specific blocking call site.
    ///
    /// Does not call `apply_pending_ngrok_authtoken` /
    /// `apply_pending_cloudflare_tunnel_token` directly: both take
    /// `&AppHandle<Wry>` (the concrete default runtime), and
    /// `tauri::test::mock_app()` only ever produces `AppHandle<MockRuntime>`
    /// -- there is no seam to drive the real functions with a real
    /// `AppHandle<Wry>` outside a running desktop app. Generalizing them to
    /// `AppHandle<R: Runtime>` (as `teardown_stack` already is, for the same
    /// reason) would make that possible, but is out of scope for this
    /// minimal fix.
    #[tokio::test(flavor = "current_thread")]
    async fn spawn_blocking_keeps_the_runtime_responsive_while_inline_blocking_does_not() {
        const SIMULATED_KEYCHAIN_LATENCY: Duration = Duration::from_millis(200);
        const INTERVAL_TICK: Duration = Duration::from_millis(20);
        // A tick delayed by less than this is "the runtime stayed
        // responsive"; delayed by roughly SIMULATED_KEYCHAIN_LATENCY or more
        // is "the blocking call starved it". Comfortably between the two.
        const STARVATION_BOUND: Duration = Duration::from_millis(80);

        // Runs `work` concurrently (via `tokio::join!`, not sequential
        // `.await`s -- sequential awaits would measure `work`'s own duration
        // regardless of starvation, not whether the ticker made progress
        // WHILE `work` ran) with a periodic ticker on the same
        // current_thread runtime, and returns how long after start the
        // ticker's second tick landed. The first tick fires immediately on
        // creation and proves nothing; the second is the one starvation
        // would delay.
        async fn second_tick_delay_during<F, Fut>(work: F) -> Duration
        where
            F: FnOnce() -> Fut,
            Fut: std::future::Future<Output = ()>,
        {
            let started = Instant::now();
            let second_tick_at = Arc::new(Mutex::new(None));
            let recorder = Arc::clone(&second_tick_at);
            let ticker = async move {
                let mut interval = tokio::time::interval(INTERVAL_TICK);
                interval.tick().await; // first tick fires immediately
                interval.tick().await; // this is the one that can be starved
                *recorder.lock().expect("second tick lock") = Some(started.elapsed());
            };

            tokio::join!(ticker, work());

            let recorded = *second_tick_at.lock().expect("second tick lock");
            recorded.expect("ticker must have recorded its second tick")
        }

        // Old (buggy) shape: the blocking call runs inline on the async
        // task, occupying the runtime's only worker thread. The interval
        // ticker is a separate task on the SAME current_thread runtime
        // (joined concurrently, not sequenced after), so it cannot make
        // progress until the blocking call returns -- pushing its second
        // tick out to roughly SIMULATED_KEYCHAIN_LATENCY.
        let delay_while_inline = second_tick_delay_during(|| async {
            std::thread::sleep(SIMULATED_KEYCHAIN_LATENCY);
        })
        .await;
        assert!(
            delay_while_inline >= SIMULATED_KEYCHAIN_LATENCY,
            "an inline blocking call must starve every other task on a \
             current_thread runtime for its full duration -- this is the \
             defect this PR fixes, reproduced directly; second tick landed \
             at {delay_while_inline:?}, expected >= {SIMULATED_KEYCHAIN_LATENCY:?}"
        );

        // Fixed shape: the same blocking call wrapped in spawn_blocking.
        // Tokio's blocking-thread pool runs it off the runtime's worker
        // thread, so the interval ticker keeps ticking on schedule.
        let delay_while_spawn_blocking = second_tick_delay_during(|| async {
            tokio::task::spawn_blocking(|| {
                std::thread::sleep(SIMULATED_KEYCHAIN_LATENCY);
            })
            .await
            .expect("blocking task should not panic");
        })
        .await;
        assert!(
            delay_while_spawn_blocking < STARVATION_BOUND,
            "spawn_blocking must let the runtime keep serving other tasks \
             (e.g. the config-watcher's own poll loop, or any other timer \
             sharing the runtime) while the blocking call is in flight; \
             second tick landed at {delay_while_spawn_blocking:?}, expected \
             < {STARVATION_BOUND:?}"
        );
    }

    #[test]
    fn owner_session_cookie_is_http_only() {
        // Carries a real credential, so it must stay unreadable by page JS.
        let url: tauri::Url = "http://127.0.0.1:4310/".parse().expect("test url");
        let cookie = owner_session_cookie(&url, "session-value").expect("session cookie");
        assert_eq!(cookie.http_only(), Some(true));
    }

    /// Like the server's own cookie (`owner-session.ts`), the session cookie
    /// is Secure on an https origin, so it is never sent over plain http.
    #[test]
    fn owner_session_cookie_is_secure_on_https_only() {
        let https: tauri::Url = "https://dc.example.com/".parse().expect("test url");
        let cookie = owner_session_cookie(&https, "session-value").expect("session cookie");
        assert_eq!(cookie.secure(), Some(true));
        let http: tauri::Url = "http://127.0.0.1:4310/".parse().expect("test url");
        let cookie = owner_session_cookie(&http, "session-value").expect("session cookie");
        assert_ne!(cookie.secure(), Some(true));
    }

    /// The console webview must send both cookies the desktop sets on it.
    /// wry turns a cookie with no domain into a WebKitGTK cookie with domain
    /// "", which WebKitGTK stores and never sends; the reveal cookie had no
    /// domain until this test was written. This builds a real WebKitGTK
    /// webview, sets the two cookies through wry, and records the Cookie header
    /// at a local HTTP server.
    ///
    /// It needs a display, so it is ignored by default. Run it on its own
    /// display and session bus, never the desktop's:
    ///
    /// ```text
    /// xvfb-run -a dbus-run-session -- cargo test --lib -- --ignored --exact \
    ///     unified::tests::the_console_webview_sends_the_session_and_reveal_cookies --nocapture
    /// ```
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "needs a display: run under xvfb-run and dbus-run-session"]
    fn the_console_webview_sends_the_session_and_reveal_cookies() {
        use gtk::prelude::*;
        use std::io::{BufRead, BufReader, Write};
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        use std::time::Instant;
        use wry::WebViewBuilderExtUnix;

        // Diagnostic only: observe synchronous stalls without changing the GTK pump.
        const PHASES: &[&str] = &[
            "START",
            "GTK_BEGIN",
            "GTK_END",
            "WINDOW_BEGIN",
            "WINDOW_END",
            "BUILD_BEGIN",
            "BUILD_END",
            "SHOW_BEGIN",
            "SHOW_END",
            "COOKIE_0_BEGIN",
            "COOKIE_0_END",
            "COOKIE_1_BEGIN",
            "COOKIE_1_END",
            "NAVIGATE_BEGIN",
            "NAVIGATE_END",
            "WAIT_ENTER",
            "DRAIN_BEGIN",
            "ITER_BEGIN",
            "ITER_END",
            "DRAIN_END",
            "ASSERT_BEGIN",
            "ASSERT_END",
            "DROP_WEBVIEW_BEGIN",
            "DROP_WEBVIEW_END",
            "DROP_WINDOW_BEGIN",
            "DROP_WINDOW_END",
            "TEST_EXIT",
        ];
        fn log_phase(start: Instant, name: &str) {
            let mut out = std::io::stderr().lock();
            let _ = writeln!(
                out,
                "WEBKITGTK PHASE {} elapsed_ms={}",
                name,
                start.elapsed().as_millis()
            );
            let _ = out.flush();
        }
        struct Watchdog {
            stop: std::sync::mpsc::Sender<()>,
            thread: Option<std::thread::JoinHandle<()>>,
        }
        impl Drop for Watchdog {
            fn drop(&mut self) {
                let _ = self.stop.send(());
                if let Some(thread) = self.thread.take() {
                    let _ = thread.join();
                }
            }
        }
        let started = Instant::now();
        let phase = Arc::new(AtomicUsize::new(0));
        let iterations = Arc::new(AtomicUsize::new(0));
        let (stop, stopped) = std::sync::mpsc::channel();
        let watched_phase = phase.clone();
        let watched_iterations = iterations.clone();
        let watchdog = Watchdog {
            stop,
            thread: Some(std::thread::spawn(move || {
                while matches!(
                    stopped.recv_timeout(Duration::from_secs(1)),
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                ) {
                    let mut out = std::io::stderr().lock();
                    let _ = writeln!(
                        out,
                        "WEBKITGTK PROGRESS elapsed_ms={} phase={} completed_iterations={}",
                        started.elapsed().as_millis(),
                        PHASES[watched_phase.load(Ordering::SeqCst)],
                        watched_iterations.load(Ordering::SeqCst)
                    );
                    let _ = out.flush();
                }
            })),
        };
        let mark = |id: usize| {
            phase.store(id, Ordering::SeqCst);
            log_phase(started, PHASES[id]);
        };
        mark(0);
        eprintln!(
            "WEBKITGTK PID pid={} thread={:?}",
            std::process::id(),
            std::thread::current().name()
        );

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("local addr").port();
        let (seen, requests) = std::sync::mpsc::channel::<String>();
        std::thread::spawn(move || {
            let mut logged = [false; 3];
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                if !logged[0] {
                    log_phase(started, "SERVER_ACCEPT");
                    logged[0] = true;
                }
                let mut reader = BufReader::new(stream.try_clone().expect("clone stream"));
                let mut request_line = String::new();
                let _ = reader.read_line(&mut request_line);
                let mut cookie = String::new();
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 {
                        break;
                    }
                    let line = line.trim_end();
                    if line.is_empty() {
                        break;
                    }
                    if let Some((name, value)) = line.split_once(':') {
                        if name.eq_ignore_ascii_case("cookie") {
                            cookie = value.trim().to_string();
                        }
                    }
                }
                if !logged[1] {
                    log_phase(started, "SERVER_REQUEST_COMPLETE");
                    logged[1] = true;
                }
                if request_line.starts_with("GET /settings ") {
                    if !logged[2] {
                        log_phase(started, "SERVER_SETTINGS_HEADER_OBSERVED");
                        logged[2] = true;
                    }
                    let _ = seen.send(cookie);
                }
                let body = "<html><body>console</body></html>";
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });

        mark(1);
        gtk::init().expect("GTK needs a display: run under xvfb-run");
        mark(2);
        mark(3);
        let window = gtk::Window::new(gtk::WindowType::Toplevel);
        mark(4);
        mark(5);
        let webview = wry::WebViewBuilder::new()
            .with_url("about:blank")
            .build_gtk(&window)
            .expect("build the webview");
        mark(6);
        mark(7);
        window.show_all();
        mark(8);
        let url: tauri::Url = format!("http://127.0.0.1:{port}/").parse().expect("url");
        for (index, cookie) in [
            owner_session_cookie(&url, "session-value").expect("session cookie"),
            owner_credential_reveal_cookie(&url, "reveal-value").expect("reveal cookie"),
        ]
        .into_iter()
        .enumerate()
        {
            mark(9 + index * 2);
            webview.set_cookie(&cookie).expect("set cookie");
            mark(10 + index * 2);
        }
        mark(13);
        webview
            .load_url(&format!("http://127.0.0.1:{port}/settings"))
            .expect("load the console");
        mark(14);

        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        mark(15);
        let mut first_drain = true;
        let cookie = loop {
            phase.store(16, Ordering::SeqCst);
            if first_drain {
                log_phase(started, "DRAIN_BEGIN");
            }
            // Bounded so a busy event queue cannot keep the deadline from firing.
            for _ in 0..64 {
                if !gtk::events_pending() {
                    break;
                }
                phase.store(17, Ordering::SeqCst);
                gtk::main_iteration_do(false);
                iterations.fetch_add(1, Ordering::SeqCst);
                phase.store(18, Ordering::SeqCst);
            }
            phase.store(19, Ordering::SeqCst);
            if first_drain {
                log_phase(started, "DRAIN_END");
                first_drain = false;
            }
            if let Ok(cookie) = requests.try_recv() {
                break cookie;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "the webview never requested /settings"
            );
            std::thread::sleep(Duration::from_millis(20));
        };
        mark(20);
        let pairs: Vec<&str> = cookie.split("; ").collect();
        assert!(
            pairs.contains(&"pdpp_owner_session=session-value"),
            "{cookie}"
        );
        assert!(
            pairs.contains(&format!("{OWNER_CREDENTIAL_REVEAL_COOKIE}=reveal-value").as_str()),
            "the reveal cookie was not sent: {cookie:?}"
        );
        mark(21);
        mark(22);
        drop(webview);
        mark(23);
        mark(24);
        drop(window);
        mark(25);
        drop(watchdog);
        mark(26);
        println!("WEBKITGTK COOKIE TEST RAN");
        std::io::stdout().flush().expect("flush RAN marker");
    }

    #[test]
    fn owner_credential_reveal_cookie_sets_the_console_host_and_is_http_only() {
        let url: tauri::Url = "http://127.0.0.1:4310/".parse().expect("test url");
        let cookie = owner_credential_reveal_cookie(&url, "reveal-proof").expect("reveal cookie");
        assert_eq!(cookie.name(), OWNER_CREDENTIAL_REVEAL_COOKIE);
        assert_eq!(cookie.value(), "reveal-proof");
        assert_eq!(cookie.domain(), Some("127.0.0.1"));
        let session = owner_session_cookie(&url, "session").expect("session cookie");
        assert_eq!(cookie.domain(), session.domain());
        assert_eq!(cookie.path(), Some("/"));
        assert_eq!(cookie.http_only(), Some(true));
    }

    /// Source-level guard for the whole point of this fix: nothing in the
    /// console window's construction may gate `decide_console_navigation`
    /// behind a client-observable signal. Three prior fixes (#186, #200,
    /// #209) all failed by adding exactly that kind of check; this pins
    /// that the replacement handler is wired directly into the builder,
    /// unconditionally.
    #[test]
    fn console_window_wires_on_navigation_unconditionally() {
        let source = include_str!("unified.rs");
        let start = source
            .find("async fn create_or_update_console_window(")
            .expect("create_or_update_console_window must exist");
        let body = &source[start..];
        assert!(
            body.contains(
                ".on_navigation(move |url| decide_console_navigation(url, &navigation_origin()))"
            ),
            "create_or_update_console_window must attach on_navigation unconditionally on \
             the WebviewWindowBuilder -- no cookie, no runtime detection, nothing that can \
             fail closed the way #209's marker cookie did"
        );
    }

    #[test]
    fn is_console_origin_matches_scheme_host_and_port_only() {
        let console: tauri::Url = "http://127.0.0.1:4310/".parse().expect("console url");
        assert!(is_console_origin(
            &"http://127.0.0.1:4310/settings".parse().expect("same-origin url"),
            &console
        ));
        assert!(!is_console_origin(
            &"http://127.0.0.1:9999/".parse().expect("different port"),
            &console
        ));
        assert!(!is_console_origin(
            &"https://127.0.0.1:4310/".parse().expect("different scheme"),
            &console
        ));
        assert!(!is_console_origin(
            &"http://pdpp.dev:4310/".parse().expect("different host"),
            &console
        ));
    }

    #[test]
    fn console_navigation_uses_the_restarted_console_origin() {
        let app = tauri::test::mock_app();
        app.manage(UnifiedRuntimeState::default());
        let previous_page = "http://127.0.0.1:4310/settings".parse().unwrap();
        let new_page = "http://127.0.0.1:4311/settings".parse().unwrap();
        let state = app.state::<UnifiedRuntimeState>();
        *state.console_origin.lock().unwrap() = Some("http://127.0.0.1:4311".into());

        let origin = current_console_origin(app.handle()).unwrap();
        assert_eq!(
            console_navigation_policy(&new_page, &origin, false),
            NavigationPolicy::AllowInternal,
        );
        assert_eq!(
            console_navigation_policy(&previous_page, &origin, false),
            NavigationPolicy::Refuse,
        );
    }

    /// A restart from a real, non-root Settings visit returns to that exact
    /// path -- the whole point of `console_url_preserving_path`.
    #[test]
    fn console_url_preserving_path_restores_a_real_path() {
        let new_origin: tauri::Url = "http://127.0.0.1:9999/".parse().expect("new origin");
        let result = console_url_preserving_path(&new_origin, Some("/settings"));
        assert_eq!(result.scheme(), "http");
        assert_eq!(result.host_str(), Some("127.0.0.1"));
        assert_eq!(result.port(), Some(9999));
        assert_eq!(result.path(), "/settings");
    }

    /// A fragment survives a restart too, so the password flow returns to
    /// `/settings#remote-access` and not to the top of the page. It stays out
    /// of the path segment.
    #[test]
    fn console_url_preserving_path_keeps_the_fragment() {
        let new_origin: tauri::Url = "http://127.0.0.1:9999/".parse().expect("new origin");
        let result = console_url_preserving_path(&new_origin, Some("/settings#remote-access"));
        assert_eq!(result.host_str(), Some("127.0.0.1"));
        assert_eq!(result.path(), "/settings");
        assert_eq!(result.fragment(), Some("remote-access"));
        let with_query = console_url_preserving_path(&new_origin, Some("/settings?a=1#remote-access"));
        assert_eq!(with_query.path(), "/settings");
        assert_eq!(with_query.query(), Some("a=1"));
        assert_eq!(with_query.fragment(), Some("remote-access"));
    }

    /// Query strings survive too, and are kept out of the path segment
    /// (`Url::set_path` would otherwise percent-encode a literal `?`).
    #[test]
    fn console_url_preserving_path_keeps_path_and_query_separate() {
        let new_origin: tauri::Url = "http://127.0.0.1:9999/".parse().expect("new origin");
        let result = console_url_preserving_path(&new_origin, Some("/sources?tab=all"));
        assert_eq!(result.path(), "/sources");
        assert_eq!(result.query(), Some("tab=all"));
    }

    /// No previous path (first launch, recovery import) leaves the origin
    /// exactly as given -- no `/` appended, no change at all.
    #[test]
    fn console_url_preserving_path_with_no_previous_path_is_the_origin_unchanged() {
        let new_origin: tauri::Url = "http://127.0.0.1:9999/".parse().expect("new origin");
        assert_eq!(console_url_preserving_path(&new_origin, None), new_origin);
    }

    /// The security property this function exists to guarantee: ONLY
    /// path+query may come from `previous_path`; the origin always comes
    /// from `console_origin` (the fresh port this process just bound), and
    /// a hostile `previous_path` can degrade the result to root but can
    /// NEVER change the scheme, host, or port. Same class of bug as the
    /// `is_local_url` CVE (GHSA-7gmj-67g7-phm9,
    /// `local/HOST-BRIDGE-DESIGN-0918.md`): a path is not allowed to become
    /// an origin.
    #[test]
    fn console_url_preserving_path_fails_closed_on_a_hostile_previous_path() {
        let new_origin: tauri::Url = "http://127.0.0.1:9999/".parse().expect("new origin");
        for hostile in [
            "//evil.example",
            "//evil.example/settings",
            "/x\\y",
            "\\\\evil.example",
            "https://evil.example/settings",
            "",
        ] {
            let result = console_url_preserving_path(&new_origin, Some(hostile));
            assert_eq!(
                result.scheme(),
                "http",
                "scheme must stay loopback http for hostile input {hostile:?}"
            );
            assert_eq!(
                result.host_str(),
                Some("127.0.0.1"),
                "host must stay loopback for hostile input {hostile:?}"
            );
            assert_eq!(
                result.port(),
                Some(9999),
                "port must stay the NEW console port for hostile input {hostile:?}"
            );
            assert_eq!(
                result.path(),
                "/",
                "a rejected path must fall back to root, not partially apply, for {hostile:?}"
            );
        }
    }

    /// A well-formed path is still rejected as hostile if it happens to
    /// embed a backslash anywhere (not just as a smuggled leading slash) --
    /// `ConsolePathAndQuery::parse` rejects the whole string, not just the
    /// prefix, per its own doc comment about parser-normalization tricks.
    #[test]
    fn console_path_and_query_rejects_any_embedded_backslash() {
        assert!(ConsolePathAndQuery::parse("/settings\\..\\etc").is_none());
    }

    /// The specific input `starts_with("//")` exists to catch: a
    /// protocol-relative path resolves against a DIFFERENT HOST when a
    /// browser/webview applies it to a base URL (`//evil.example/settings`
    /// against `http://127.0.0.1:9999/` resolves to
    /// `http://evil.example/settings`, not `http://127.0.0.1:9999//evil.example/settings`).
    /// Asserted directly on `parse` (not only end-to-end through
    /// `console_url_preserving_path`) so a future refactor that deletes the
    /// `starts_with("//")` clause fails a test that names exactly what it
    /// protects against, not just a generic "falls back to root" check that
    /// could pass for the wrong reason.
    #[test]
    fn console_path_and_query_rejects_protocol_relative_paths() {
        assert!(ConsolePathAndQuery::parse("//evil.example/settings").is_none());
        assert!(ConsolePathAndQuery::parse("//evil.example").is_none());
    }

    /// An absolute URL with no leading `/` at all (a scheme, then a host)
    /// is rejected by the SAME `!raw.starts_with('/')` clause that rejects
    /// a bare hostname -- `parse` never inspects the string for a scheme
    /// separately, so this and the plain-hostname case are one rule, not
    /// two independently-maintained ones.
    #[test]
    fn console_path_and_query_rejects_an_absolute_url() {
        assert!(ConsolePathAndQuery::parse("http://evil.example/settings").is_none());
    }

    #[test]
    fn console_path_and_query_accepts_a_normal_single_segment_path() {
        assert!(ConsolePathAndQuery::parse("/settings").is_some());
        assert!(ConsolePathAndQuery::parse("/sources/add?x=1").is_some());
        assert!(ConsolePathAndQuery::parse("/").is_some());
    }

    /// End-to-end: a hostile `previous_path` fed through the full
    /// `console_url_preserving_path` call (not just `ConsolePathAndQuery::parse`
    /// in isolation) must still produce a URL whose ORIGIN is the loopback
    /// console -- asserting the origin, not merely that `parse` returned
    /// `None`, is what would catch a regression where a future edit
    /// bypasses `parse` entirely (e.g. a caller that falls back to
    /// `format!("{console_origin}{previous_path}")` on some other branch).
    #[test]
    fn console_url_preserving_path_keeps_a_protocol_relative_previous_path_on_the_loopback_origin()
    {
        let console_origin: tauri::Url = "http://127.0.0.1:9999/".parse().expect("console url");
        let result =
            console_url_preserving_path(&console_origin, Some("//evil.example/settings"));
        assert_eq!(result.scheme(), "http");
        assert_eq!(result.host_str(), Some("127.0.0.1"));
        assert_eq!(result.port(), Some(9999));
        assert_ne!(result.host_str(), Some("evil.example"));
        assert_eq!(result.path(), "/");
    }

    #[test]
    fn decide_console_navigation_allows_the_consoles_own_origin() {
        let console: tauri::Url = "http://127.0.0.1:4310/".parse().expect("console url");
        for path in ["/", "/settings", "/connect-an-app"] {
            let url: tauri::Url = format!("http://127.0.0.1:4310{path}")
                .parse()
                .expect("console-origin url");
            assert!(
                decide_console_navigation(&url, &console),
                "navigation within the console's own origin ({path}) must be allowed, \
                 or the owner could never move around the console at all"
            );
        }
    }

    #[test]
    fn decide_console_navigation_denies_non_https_external_urls() {
        // Every scheme here is denied WITHOUT ever reaching
        // open::that_detached -- that call only happens for `https:`, gated
        // above this loop -- so none of these need the dry-run env var.
        // `https:` itself is covered separately, below, with the dry-run
        // gate set, so this process never shells out to the real OS opener
        // during a test run.
        let console: tauri::Url = "http://127.0.0.1:4310/".parse().expect("console url");
        for scheme_url in [
            "http://127.0.0.1:1/",
            "file:///etc/passwd",
            "javascript:alert(1)",
        ] {
            let url: tauri::Url = scheme_url.parse().expect("test url");
            assert!(
                !decide_console_navigation(&url, &console),
                "decide_console_navigation must always deny in-app navigation \
                 (return false) for external url {scheme_url:?}"
            );
        }
    }

    #[test]
    fn decide_console_navigation_denies_https_external_url_without_opening_a_real_browser() {
        // The only test in this file that exercises the https: branch of
        // decide_console_navigation, which is the one branch that can call
        // open::that_detached -- a real OS-level side effect this process
        // must never trigger during a test run (confirmed the hard way: an
        // earlier verification run DID pop a tab in a real desktop session
        // despite running under an isolated display, because xdg-open's
        // single-instance handoff ignores the calling process's DISPLAY).
        // Sets PDPP_OPEN_EXTERNAL_DRY_RUN=1 for the duration of this one
        // assertion and restores the prior value afterward. No other test in
        // this file reads that variable, so this is not a real race even
        // though env vars are process-global under parallel test execution.
        let previous = std::env::var(OPEN_EXTERNAL_DRY_RUN_ENV_VAR).ok();
        std::env::set_var(OPEN_EXTERNAL_DRY_RUN_ENV_VAR, "1");
        let console: tauri::Url = "http://127.0.0.1:4310/".parse().expect("console url");
        let url: tauri::Url = "https://pdpp.dev/".parse().expect("external url");
        let allowed = decide_console_navigation(&url, &console);
        match previous {
            Some(value) => std::env::set_var(OPEN_EXTERNAL_DRY_RUN_ENV_VAR, value),
            None => std::env::remove_var(OPEN_EXTERNAL_DRY_RUN_ENV_VAR),
        }
        assert!(
            !allowed,
            "decide_console_navigation must still deny in-app navigation for an \
             https: external url even in dry-run mode"
        );
    }

    /// Runs one navigation through the injectable decision and records
    /// whether it asked, what the question named, and whether it opened.
    fn navigate(url: &str, attached: bool, answer: bool) -> (bool, Option<String>, Vec<String>) {
        use std::sync::{Arc, Mutex};
        let console: tauri::Url = "http://127.0.0.1:4310/".parse().expect("console url");
        let url: tauri::Url = url.parse().expect("test url");
        let asked = Arc::new(Mutex::new(None));
        let opened = Arc::new(Mutex::new(Vec::new()));
        let asked_in = Arc::clone(&asked);
        let opened_in = Arc::clone(&opened);
        let allowed = decide_console_navigation_with(
            &url,
            &console,
            attached,
            move |origin, reply| {
                *asked_in.lock().unwrap() = Some(origin);
                reply(answer);
            },
            move |url: &tauri::Url| opened_in.lock().unwrap().push(url.to_string()),
            || {},
        );
        let asked = asked.lock().unwrap().clone();
        let opened = opened.lock().unwrap().clone();
        (allowed, asked, opened)
    }

    #[test]
    fn quit_navigation_is_only_allowed_for_the_local_console() {
        let console: tauri::Url = "http://127.0.0.1:4310/".parse().unwrap();
        let quit: tauri::Url = "http://127.0.0.1:4310/__desktop/quit".parse().unwrap();
        assert_eq!(
            console_navigation_policy(&quit, &console, false),
            NavigationPolicy::QuitDesktop
        );
        assert_eq!(
            console_navigation_policy(&quit, &console, true),
            NavigationPolicy::RefuseDesktopActionAttached
        );
        let other: tauri::Url = "http://127.0.0.1:4311/__desktop/quit".parse().unwrap();
        assert_eq!(console_navigation_policy(&other, &console, false), NavigationPolicy::Refuse);
    }

    #[test]
    fn adding_to_claude_is_only_for_the_local_console() {
        let console: tauri::Url = "http://127.0.0.1:4310/".parse().unwrap();
        let add: tauri::Url = "http://127.0.0.1:4310/__desktop/add-to-claude".parse().unwrap();
        assert_eq!(
            console_navigation_policy(&add, &console, false),
            NavigationPolicy::AddToClaude
        );
        // The file would point Claude at this computer, which has no DataConnect of its own while attached.
        assert_eq!(
            console_navigation_policy(&add, &console, true),
            NavigationPolicy::RefuseDesktopActionAttached
        );
        for other in [
            "http://127.0.0.1:4311/__desktop/add-to-claude",
            "http://attacker.example/__desktop/add-to-claude",
        ] {
            assert_eq!(
                console_navigation_policy(&other.parse().unwrap(), &console, false),
                NavigationPolicy::Refuse
            );
        }
    }

    #[test]
    fn reserved_console_url_requests_one_restart_and_cancels_navigation() {
        use std::cell::Cell;
        let console: tauri::Url = "http://127.0.0.1:4310/".parse().expect("console url");
        let url: tauri::Url = "http://127.0.0.1:4310/__desktop/restart"
            .parse()
            .expect("restart url");
        let restarts = Cell::new(0);
        let allowed = decide_console_navigation_with(
            &url,
            &console,
            false,
            |_, _| panic!("restart must not ask"),
            |_| panic!("restart must not open externally"),
            || restarts.set(restarts.get() + 1),
        );
        assert!(!allowed, "the reserved navigation must be cancelled");
        assert_eq!(restarts.get(), 1);
    }

    #[test]
    fn reserved_console_url_does_not_restart_another_origin_or_attached_server() {
        use std::cell::Cell;
        let console: tauri::Url = "http://127.0.0.1:4310/".parse().expect("console url");
        for (raw, attached) in [
            ("http://127.0.0.1:4311/__desktop/restart", false),
            ("http://127.0.0.1:4310/__desktop/restart", true),
        ] {
            let url: tauri::Url = raw.parse().expect("restart url");
            let restarts = Cell::new(0);
            let allowed = decide_console_navigation_with(
                &url,
                &console,
                attached,
                |_, _| panic!("restart must not ask"),
                |_| panic!("loopback navigation must not open externally"),
                || restarts.set(restarts.get() + 1),
            );
            assert!(!allowed, "reserved URL must be cancelled: {raw}");
            assert_eq!(restarts.get(), 0, "reserved URL must not restart: {raw}");
        }
    }

    #[test]
    fn local_console_opens_https_links_without_asking() {
        let (allowed, asked, opened) = navigate("https://pdpp.dev/docs?x=1", false, false);
        assert!(!allowed);
        assert_eq!(asked, None);
        assert_eq!(opened, vec!["https://pdpp.dev/docs?x=1".to_string()]);
    }

    #[test]
    fn attached_console_opens_https_links_only_after_the_owner_confirms() {
        let (allowed, asked, opened) = navigate("https://pdpp.dev/docs?token=SECRET", true, true);
        assert!(!allowed);
        assert_eq!(asked.as_deref(), Some("https://pdpp.dev"));
        assert_eq!(opened, vec!["https://pdpp.dev/docs?token=SECRET".to_string()]);
    }

    #[test]
    fn attached_console_opens_nothing_when_the_owner_declines() {
        let (allowed, asked, opened) = navigate("https://pdpp.dev/docs", true, false);
        assert!(!allowed);
        assert_eq!(asked.as_deref(), Some("https://pdpp.dev"));
        assert!(opened.is_empty());
    }

    #[test]
    fn non_https_navigation_is_refused_without_asking_local_or_attached() {
        for attached in [false, true] {
            for url in ["http://127.0.0.1:1/", "file:///etc/passwd", "javascript:alert(1)"] {
                let (allowed, asked, opened) = navigate(url, attached, true);
                assert!(!allowed, "{url} attached={attached}");
                assert_eq!(asked, None, "{url} attached={attached}");
                assert!(opened.is_empty(), "{url} attached={attached}");
            }
        }
    }

    #[test]
    fn same_origin_navigation_is_allowed_without_asking_local_or_attached() {
        for attached in [false, true] {
            let (allowed, asked, opened) =
                navigate("http://127.0.0.1:4310/settings", attached, false);
            assert!(allowed, "attached={attached}");
            assert_eq!(asked, None);
            assert!(opened.is_empty());
        }
    }

    #[test]
    fn external_open_question_names_only_the_origin() {
        let (_, asked, _) = navigate(
            "https://user:pw@pdpp.dev:8443/a/b?token=SECRET#frag",
            true,
            false,
        );
        let question = external_open_question(&asked.expect("asked"));
        assert!(question.contains("https://pdpp.dev:8443"), "{question}");
        for leaked in ["SECRET", "frag", "/a/b", "user", "pw@"] {
            assert!(
                !question.contains(leaked),
                "question leaked {leaked}: {question}"
            );
        }
    }

    fn menu_text(menu: &Menu<tauri::test::MockRuntime>, id: &str) -> Option<(String, bool)> {
        let item = menu.get(id)?.as_menuitem().cloned()?;
        Some((
            item.text().expect("item text"),
            item.is_enabled().expect("enabled state"),
        ))
    }

    #[test]
    fn the_tray_names_this_computer_and_offers_attach_when_local() {
        let app = tauri::test::mock_app();
        let menu =
            build_tray_menu_for(&app, UnifiedStatus::Ready, &TrayScope::Local).expect("menu");
        assert_eq!(
            menu_text(&menu, "server-scope"),
            Some(("This computer".to_string(), false))
        );
        assert_eq!(
            menu_text(&menu, "attach-server"),
            Some(("Connect to a server...".to_string(), true))
        );
        assert_eq!(menu_text(&menu, "detach-server"), None);
    }

    #[test]
    fn the_tray_names_the_attached_host_and_offers_detach() {
        let app = tauri::test::mock_app();
        let scope = TrayScope::Attached {
            host: "dc.example.com".to_string(),
        };
        let menu = build_tray_menu_for(&app, UnifiedStatus::Ready, &scope).expect("menu");
        assert_eq!(
            menu_text(&menu, "server-scope"),
            Some(("Connected to dc.example.com".to_string(), false))
        );
        assert_eq!(
            menu_text(&menu, "detach-server"),
            Some(("Disconnect from dc.example.com".to_string(), true))
        );
        assert_eq!(menu_text(&menu, "attach-server"), None);
        let quitting = build_tray_menu_for(&app, UnifiedStatus::Quitting, &scope).expect("menu");
        assert_eq!(
            menu_text(&quitting, "detach-server").map(|(_, enabled)| enabled),
            Some(false)
        );
    }

    #[test]
    fn the_tray_offers_neither_attach_nor_detach_under_an_environment_override() {
        let app = tauri::test::mock_app();
        let scope = TrayScope::Environment {
            host: "127.0.0.1".to_string(),
        };
        let menu = build_tray_menu_for(&app, UnifiedStatus::Ready, &scope).expect("menu");
        assert_eq!(
            menu_text(&menu, "server-scope"),
            Some((
                "Connected to 127.0.0.1 (set by environment)".to_string(),
                false
            ))
        );
        assert_eq!(menu_text(&menu, "attach-server"), None);
        assert_eq!(menu_text(&menu, "detach-server"), None);
    }

    #[test]
    fn the_attach_and_detach_tray_items_dispatch() {
        assert_eq!(
            tray_action_for_menu_id("attach-server"),
            TrayAction::AttachServer
        );
        assert_eq!(
            tray_action_for_menu_id("detach-server"),
            TrayAction::DetachServer
        );
        assert_eq!(tray_action_for_menu_id("server-scope"), TrayAction::Unknown);
    }

    #[test]
    fn the_tray_scope_follows_the_attach_target() {
        use crate::attach::{AttachTarget, Attachment};
        assert_eq!(tray_scope_for(&AttachTarget::Local, None), TrayScope::Local);
        assert_eq!(
            tray_scope_for(
                &AttachTarget::Saved(Attachment {
                    origin: "https://dc.example.com".to_string(),
                    label: "l".to_string(),
                    paired_at: "t".to_string(),
                    server_key: None,
                }),
                None
            ),
            TrayScope::Attached {
                host: "dc.example.com".to_string()
            }
        );
        assert_eq!(
            tray_scope_for(
                &AttachTarget::Environment,
                Some("http://127.0.0.1:4310".to_string())
            ),
            TrayScope::Environment {
                host: "127.0.0.1:4310".to_string()
            }
        );
    }

    #[test]
    fn the_console_url_prefers_the_environment_then_the_saved_server() {
        use crate::attach::{AttachTarget, Attachment};
        let saved = AttachTarget::Saved(Attachment {
            origin: "https://dc.example.com".to_string(),
            label: "l".to_string(),
            paired_at: "t".to_string(),
            server_key: None,
        });
        assert_eq!(
            console_url_source(Some("http://127.0.0.1:9/x?y".to_string()), &saved),
            "http://127.0.0.1:9/x?y"
        );
        assert_eq!(console_url_source(None, &saved), "https://dc.example.com");
        assert_eq!(
            console_url_source(None, &AttachTarget::Environment),
            DEFAULT_CONSOLE_URL
        );
        assert_eq!(
            console_url_source(None, &AttachTarget::Local),
            DEFAULT_CONSOLE_URL
        );
    }

    #[test]
    fn a_valid_session_opens_the_console() {
        let startup = attached_startup(
            "https://dc.example.com",
            None,
            crate::attach::AttachedLaunch::OpenConsole {
                session: "sess".to_string(),
            },
            true,
        );
        assert_eq!(
            startup,
            AttachedStartup::OpenConsole {
                session: "sess".to_string()
            }
        );
    }

    #[test]
    fn an_ended_pairing_forgets_the_session_and_asks_to_pair_again() {
        use crate::attach_window::AttachPrefill;
        let launch = crate::attach::AttachedLaunch::PairAgain {
            notice: crate::attach::PAIRING_ENDED_NOTICE.to_string(),
        };
        assert_eq!(
            attached_startup("https://dc.example.com", None, launch.clone(), true),
            AttachedStartup::PairAgain {
                prefill: AttachPrefill {
                    input: Some("https://dc.example.com".to_string()),
                    notice: Some(crate::attach::PAIRING_ENDED_NOTICE.to_string()),
                    identity_changed: None,
                },
                forget_session: true,
            }
        );
        // No session was read (missing, or the keychain is locked): keep
        // whatever the keychain holds.
        match attached_startup("https://dc.example.com", None, launch, false) {
            AttachedStartup::PairAgain { forget_session, .. } => assert!(!forget_session),
            other => panic!("expected pair again, got {other:?}"),
        }
    }

    #[test]
    fn an_unreachable_server_keeps_the_pairing_and_names_the_origin() {
        let message = crate::attach::AttachError::Unreachable.message("https://dc.example.com");
        let startup = attached_startup(
            "https://dc.example.com",
            None,
            crate::attach::AttachedLaunch::Unreachable {
                message: message.clone(),
            },
            true,
        );
        match startup {
            AttachedStartup::Unreachable { prefill, error } => {
                assert!(error.contains("https://dc.example.com"), "{error}");
                assert_eq!(prefill.input.as_deref(), Some("https://dc.example.com"));
                assert_eq!(prefill.notice.as_deref(), Some(message.as_str()));
            }
            other => panic!("expected unreachable, got {other:?}"),
        }
    }

    fn unpinned(origin: &str) -> crate::attach::Attachment {
        crate::attach::Attachment {
            origin: origin.to_string(),
            label: "DataConnect desktop (test)".to_string(),
            paired_at: "2026-11-17T00:00:00Z".to_string(),
            server_key: None,
        }
    }

    fn pinned(origin: &str, key: &ed25519_dalek::SigningKey) -> crate::attach::Attachment {
        crate::attach::Attachment {
            server_key: Some(crate::attach::tests::key_text(key)),
            ..unpinned(origin)
        }
    }

    /// A pinned start proves the server first: the stored session is sent
    /// only after a valid signature, and never to a server that fails it.
    #[tokio::test]
    async fn a_pinned_start_verifies_the_server_before_sending_the_session() {
        use crate::attach::tests::{pdpp_route, serve_with, test_key};
        let key = test_key(31);
        let signer = key.clone();
        let (origin, server) = serve_with(2, move |origin, request| {
            pdpp_route(origin, request, Some(&signer))
        });
        let keychain = keychain_with(&origin, "sess-pinned");
        let memory = crate::attach::MemorySessionStore::default();
        let startup =
            resolve_attached_startup(&pinned(&origin, &key), &keychain, &memory, None).await;
        let requests = server.join().expect("server");
        assert_eq!(
            startup,
            AttachedStartup::OpenConsole {
                session: "sess-pinned".to_string()
            }
        );
        let identity_at = requests
            .iter()
            .position(|request| request.starts_with("post /owner/desktop-pairings/identity "))
            .expect("identity probe");
        let first_session_at = requests
            .iter()
            .position(|request| request.contains("pdpp_owner_session=sess-pinned"))
            .expect("session check");
        assert!(identity_at < first_session_at, "{requests:?}");
    }

    #[tokio::test]
    async fn a_changed_identity_sends_nothing_and_keeps_the_pairing() {
        use crate::attach::tests::{pdpp_route, response, serve_with, server_id, test_key};
        use crate::attach::SessionStore;
        let pinned_key = test_key(32);
        let other = test_key(33);
        // Another key answers; a missing route; a broken proof.
        type Handler = Box<dyn Fn(&str, &crate::attach::tests::Request) -> String + Send>;
        let signer = other.clone();
        let cases: Vec<(Handler, Option<String>)> = vec![
            (
                Box::new(move |origin, request| pdpp_route(origin, request, Some(&signer))),
                Some(server_id(&other)),
            ),
            (
                Box::new(|origin, request| pdpp_route(origin, request, None)),
                None,
            ),
            (
                Box::new(|_, _| response("200 OK", "Content-Type: application/json\r\n", "{}")),
                None,
            ),
        ];
        for (handler, answering) in cases {
            let (origin, server) = serve_with(1, handler);
            let keychain = keychain_with(&origin, "sess-kept");
            let memory = crate::attach::MemorySessionStore::default();
            let startup =
                resolve_attached_startup(&pinned(&origin, &pinned_key), &keychain, &memory, None)
                    .await;
            let requests = server.join().expect("server");
            assert_eq!(requests.len(), 1, "only the identity probe: {requests:?}");
            assert!(
                requests
                    .iter()
                    .all(|request| !request.contains("pdpp_owner_session")),
                "{requests:?}"
            );
            match startup {
                AttachedStartup::IdentityChanged { prefill } => {
                    let changed = prefill.identity_changed.expect("identity state");
                    assert_eq!(changed.answering_id, answering);
                    assert_eq!(prefill.input.as_deref(), Some(origin.as_str()));
                }
                other => panic!("expected IdentityChanged, got {other:?}"),
            }
            assert_eq!(
                keychain.load(&origin),
                Ok(Some("sess-kept".to_string())),
                "the pairing record and session stay"
            );
        }
    }

    /// A pinned server that cannot be reached keeps the pairing and sends nothing.
    #[tokio::test]
    async fn a_pinned_start_with_an_unreachable_server_keeps_the_pairing() {
        use crate::attach::tests::{closed_origin, test_key};
        let origin = closed_origin();
        let keychain = keychain_with(&origin, "sess-kept");
        let memory = crate::attach::MemorySessionStore::default();
        let startup =
            resolve_attached_startup(&pinned(&origin, &test_key(34)), &keychain, &memory, None)
                .await;
        assert!(
            matches!(startup, AttachedStartup::Unreachable { .. }),
            "{startup:?}"
        );
    }

    /// A proxy answering 503 while the server restarts is "cannot reach", not
    /// "identity changed": the pairing, the pin and the session all stay.
    #[tokio::test]
    async fn a_pinned_start_while_the_server_restarts_behind_a_proxy_keeps_the_pairing() {
        use crate::attach::tests::{response, serve_with, test_key};
        use crate::attach::SessionStore;
        let (origin, server) = serve_with(1, |_, _| response("503 Service Unavailable", "", ""));
        let keychain = keychain_with(&origin, "sess-kept");
        let memory = crate::attach::MemorySessionStore::default();
        let startup =
            resolve_attached_startup(&pinned(&origin, &test_key(35)), &keychain, &memory, None)
                .await;
        let requests = server.join().expect("server");
        assert!(
            matches!(&startup, AttachedStartup::Unreachable { error, .. } if error.contains("kept")),
            "{startup:?}"
        );
        assert_eq!(requests.len(), 1, "only the identity probe: {requests:?}");
        assert_eq!(keychain.load(&origin), Ok(Some("sess-kept".to_string())));
    }

    /// "Sign out everywhere" ends the stored session. The server still proves
    /// its pinned key, answers 401 to the session, and the app asks to pair
    /// again. It sends the session once, deletes it, and the next launch asks
    /// again without any request, so there is no retry loop.
    #[tokio::test]
    async fn a_pinned_start_after_the_session_was_revoked_asks_to_pair_again_without_looping() {
        use crate::attach::tests::{pdpp_route, response, serve_with, test_key};
        use crate::attach::SessionStore;
        let key = test_key(36);
        let signer = key.clone();
        let (origin, server) = serve_with(2, move |origin, request| {
            if request.path == "/owner/session" {
                response("401 Unauthorized", "", "")
            } else {
                pdpp_route(origin, request, Some(&signer))
            }
        });
        let keychain = keychain_with(&origin, "sess-revoked");
        let memory = crate::attach::MemorySessionStore::default();
        let attachment = pinned(&origin, &key);

        let first = resolve_attached_startup(&attachment, &keychain, &memory, None).await;
        let requests = server.join().expect("server");
        let AttachedStartup::PairAgain {
            prefill,
            forget_session,
        } = first
        else {
            panic!("expected PairAgain, got {first:?}");
        };
        assert!(forget_session);
        assert_eq!(prefill.notice.as_deref(), Some(crate::attach::PAIRING_ENDED_NOTICE));
        assert_eq!(prefill.input.as_deref(), Some(origin.as_str()));
        assert!(prefill.identity_changed.is_none(), "an ended session is not an identity change");
        assert_eq!(requests.len(), 2, "{requests:?}");
        assert!(requests[0].starts_with("post /owner/desktop-pairings/identity "));
        assert!(requests[1].contains("pdpp_owner_session=sess-revoked"));
        assert_eq!(keychain.load(&origin), Ok(None), "the ended session is deleted");

        // The server is gone now; a second launch must ask again with no request.
        let second = resolve_attached_startup(&attachment, &keychain, &memory, None).await;
        assert!(
            matches!(
                &second,
                AttachedStartup::PairAgain { forget_session: false, prefill }
                    if prefill.notice.as_deref() == Some(crate::attach::PAIRING_ENDED_NOTICE)
            ),
            "{second:?}"
        );
        assert_eq!(attachment.server_key, pinned(&origin, &key).server_key, "the pin is untouched");
    }

    /// A stored session the startup reads, as a keychain that works.
    fn keychain_with(origin: &str, session: &str) -> crate::attach::MemorySessionStore {
        use crate::attach::SessionStore;
        let keychain = crate::attach::MemorySessionStore::default();
        keychain.save(origin, session).expect("store");
        keychain
    }

    #[tokio::test]
    async fn an_attached_start_forgets_a_session_the_server_ended() {
        use crate::attach::tests::{pdpp_metadata, response, serve};
        use crate::attach::SessionStore;
        let (origin, server) = serve(vec![pdpp_metadata(), response("401 Unauthorized", "", "")]);
        let keychain = keychain_with(&origin, "sess-ended");
        let memory = crate::attach::MemorySessionStore::default();
        let startup = resolve_attached_startup(&unpinned(&origin), &keychain, &memory, None).await;
        server.join().expect("server");
        assert!(
            matches!(
                startup,
                AttachedStartup::PairAgain {
                    forget_session: true,
                    ..
                }
            ),
            "{startup:?}"
        );
        assert_eq!(keychain.load(&origin), Ok(None));
    }

    #[tokio::test]
    async fn an_attached_start_keeps_the_session_when_the_server_is_unreachable() {
        use crate::attach::tests::{closed_origin, pdpp_metadata, response, serve};
        use crate::attach::SessionStore;
        let (origin, server) = serve(vec![
            pdpp_metadata(),
            response("500 Internal Server Error", "", ""),
        ]);
        let closed = closed_origin();
        for origin in [origin, closed] {
            let keychain = keychain_with(&origin, "sess-kept");
            let memory = crate::attach::MemorySessionStore::default();
            let startup =
                resolve_attached_startup(&unpinned(&origin), &keychain, &memory, None).await;
            assert!(
                matches!(startup, AttachedStartup::Unreachable { .. }),
                "{origin}: {startup:?}"
            );
            assert_eq!(keychain.load(&origin), Ok(Some("sess-kept".to_string())));
        }
        server.join().expect("server");
    }

    /// A locked keychain is not an ended pairing: nothing is deleted.
    #[tokio::test]
    async fn an_attached_start_with_a_locked_keychain_deletes_nothing() {
        let memory = crate::attach::MemorySessionStore::default();
        let startup = resolve_attached_startup(
            &unpinned("https://dc.example.com"),
            &crate::attach::tests::BrokenKeychain,
            &memory,
            None,
        )
        .await;
        match startup {
            AttachedStartup::PairAgain {
                prefill,
                forget_session,
            } => {
                assert!(!forget_session);
                assert_eq!(
                    prefill.notice.as_deref(),
                    Some(crate::attach::KEYCHAIN_LOST_NOTICE)
                );
            }
            other => panic!("expected pair again, got {other:?}"),
        }
    }

    /// The receiving side of a restart after a memory-only pairing: the
    /// session leaves the environment once and opens the console.
    #[tokio::test]
    async fn a_handed_off_session_leaves_the_environment_and_opens_the_console() {
        use crate::attach::tests::{pdpp_metadata, response, serve, BrokenKeychain};
        use crate::attach::SESSION_HANDOFF_ENV;
        let (origin, server) = serve(vec![pdpp_metadata(), response("204 No Content", "", "")]);
        std::env::set_var(SESSION_HANDOFF_ENV, "sess-handed-off");
        crate::attach::take_session_handoff_from_env();
        assert_eq!(std::env::var_os(SESSION_HANDOFF_ENV), None);
        let handed_off = crate::attach::take_handed_off_session();
        assert_eq!(crate::attach::take_handed_off_session(), None, "taken once");
        let memory = crate::attach::MemorySessionStore::default();
        let startup =
            resolve_attached_startup(&unpinned(&origin), &BrokenKeychain, &memory, handed_off)
                .await;
        let requests = server.join().expect("server");
        assert_eq!(
            startup,
            AttachedStartup::OpenConsole {
                session: "sess-handed-off".to_string()
            }
        );
        assert!(
            requests[1].contains("cookie: pdpp_owner_session=sess-handed-off"),
            "{}",
            requests[1]
        );

        std::env::set_var(SESSION_HANDOFF_ENV, "");
        crate::attach::take_session_handoff_from_env();
        assert_eq!(std::env::var_os(SESSION_HANDOFF_ENV), None);
        assert_eq!(
            crate::attach::take_handed_off_session(),
            None,
            "empty is ignored"
        );
    }
}


#[cfg(test)]
#[test]
fn startup_disk_full_copy_asks_owner_to_free_space() {
    let copy = startup_window_copy(UnifiedStatus::Error, Some(StartupFailureKind::DiskFull));
    assert!(copy.failed);
    assert!(copy.message.contains("Free some space, then try again"));
    assert!(matches!(
        bootstrap_io_failure("test", std::io::Error::from(std::io::ErrorKind::StorageFull)),
        BootstrapFailure::Other { kind: StartupFailureKind::DiskFull, .. }
    ));
    assert!(matches!(
        bootstrap_io_failure("test", std::io::Error::other("ENOSPC")),
        BootstrapFailure::Other { kind: StartupFailureKind::Unknown, .. }
    ));
}
