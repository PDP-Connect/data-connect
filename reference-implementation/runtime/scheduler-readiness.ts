// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { canonicalConnectorKeyFromManifest } from "../server/connector-key.ts";
import { approvedLocalPathValue, type ConnectorEnvironmentBinding } from "./connector-child-environment.ts";
import type { ConnectorSchedule, SchedulerManifest, SchedulerReadinessResult } from "./scheduler-domain-types.ts";

// ─── Automatic-run readiness checks ────────────────────────────────────────

interface RuntimeRequirements {
  readonly bindings?: Record<string, { readonly required?: boolean } | undefined>;
  readonly external_tools?: readonly {
    readonly detect?: {
      readonly args?: readonly string[];
      readonly executable?: string;
      /**
       * Name of an env var that, when set, overrides `detect.executable` with
       * an operator-supplied binary path. Manifest-declared so this module
       * never hardcodes which tool's override var it is checking — the
       * connector names its own override var, the RI just reads it.
       */
      readonly executable_env_override?: string;
      readonly exit_code?: number;
    };
    readonly install_hint?: string;
    readonly name?: string;
  }[];
  /**
   * Declares the local filesystem paths a local-collector connector reads
   * from, so scheduler-readiness can preflight them WITHOUT hardcoding which
   * connector uses which path or env var — the connector declares its own
   * home directory and path layout, the RI just checks whatever it declared.
   * Mirrors the override contract declared by the installed connector profile;
   * this module reads that contract generically instead of re-deriving it by
   * connector name or depending on a locally vendored source path.
   */
  readonly local_paths?: {
    /** Env var overriding the connector's home directory (e.g. "CODEX_HOME"). */
    readonly home_env_override?: string;
    /** Home directory used when `home_env_override` is unset, relative to the OS user home (e.g. ".codex"). */
    readonly home_default_relative_to_user_home: string;
    readonly paths: readonly {
      /** Path relative to the resolved home directory (e.g. "sessions"). */
      readonly default_relative_to_home: string;
      /** Env var overriding this specific path (e.g. "CODEX_SESSIONS_DIR"). */
      readonly env_override?: string;
      /** Human-readable label used in the not-ready reason string. */
      readonly label: string;
      /** Only paths marked true are preflight-checked for scheduler readiness. */
      readonly required_for_readiness?: boolean;
    }[];
  };
}

function getRuntimeRequirements(manifest: SchedulerManifest): RuntimeRequirements {
  const requirements = manifest.runtime_requirements;
  if (requirements && typeof requirements === "object") {
    return requirements as RuntimeRequirements;
  }
  return {};
}

async function canAccessPath(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function runExecutable(file: string, args: readonly string[], expectedExitCode: number): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { stdio: "ignore" });
    const timeout = setTimeout(() => {
      child.kill();
      resolve(false);
    }, 5000);
    child.once("error", () => {
      clearTimeout(timeout);
      resolve(false);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      resolve(code === expectedExitCode);
    });
  });
}

type Bindings = readonly ConnectorEnvironmentBinding[];

/** What the operator's policy gives this connector for a local path its manifest names. */
function localPathVariable(manifest: SchedulerManifest, bindings: Bindings, name: string | undefined): string | undefined {
  return name ? approvedLocalPathValue(bindings, canonicalConnectorKeyFromManifest(manifest), name)?.trim() : undefined;
}

function runDetectCommand(
  manifest: SchedulerManifest,
  bindings: Bindings,
  tool: NonNullable<RuntimeRequirements["external_tools"]>[number]
): Promise<boolean> {
  const expectedExitCode = Number.isInteger(tool.detect?.exit_code) ? Number(tool.detect?.exit_code) : 0;
  const overridePath = localPathVariable(manifest, bindings, tool.detect?.executable_env_override);
  if (overridePath) {
    return runExecutable(overridePath, tool.detect?.args || [], expectedExitCode);
  }

  const executable = tool.detect?.executable;
  if (!executable) {
    return Promise.resolve(true);
  }
  return runExecutable(executable, tool.detect?.args || [], expectedExitCode);
}

function formatMissingToolReason(tool: NonNullable<RuntimeRequirements["external_tools"]>[number]): string {
  const name = tool.name || "required external tool";
  const hint = tool.install_hint ? ` ${tool.install_hint}` : "";
  return `required external tool ${name} is not available.${hint}`;
}

function requiredBindingEnabled(manifest: SchedulerManifest, binding: string): boolean {
  return getRuntimeRequirements(manifest).bindings?.[binding]?.required === true;
}

function browserSurfaceConfigured(): boolean {
  // Host capability provider: the server leases a browser from the loopback
  // agent before dispatching the connector, so the endpoint is the admission
  // signal rather than a CDP URL known at scheduler-check time.
  if (
    process.env.PDPP_BROWSER_SURFACE_MODE?.trim() === "host" &&
    process.env.PDPP_BROWSER_SURFACE_HOST_ENDPOINT?.trim()
  ) {
    return true;
  }
  // Direct CDP URL — connector receives the URL in env and talks to it directly.
  if (process.env.PDPP_BROWSER_SURFACE_REMOTE_CDP_URL?.trim()) {
    return true;
  }
  // Managed neko surface (static mode): a single shared n.eko container whose
  // CDP port is exposed at PDPP_NEKO_CDP_HTTP_URL.  The controller owns leasing;
  // the connector does not discover the CDP endpoint itself.
  if (process.env.PDPP_NEKO_CDP_HTTP_URL?.trim()) {
    return true;
  }
  // Managed neko surface (dynamic mode): the allocator spawns per-connector
  // n.eko containers; PDPP_NEKO_MANAGED_CONNECTORS lists the connector IDs
  // eligible for those surfaces.
  if (process.env.PDPP_NEKO_MANAGED_CONNECTORS?.trim()) {
    return true;
  }
  // Managed in-image browser: the browser-capable Core image sets
  // PDPP_RUNTIME_BROWSER=1 and the supervisor (deploy/railway/core-supervisor.ts)
  // starts Xvfb and stamps DISPLAY into this server process's own env before
  // spawning it — not just into connector-child env, so process.env.DISPLAY is
  // directly observable here. This MUST stay identical to the
  // `managedDisplayAvailable` predicate in
  // packages/polyfill-connectors/src/browser-launch.ts (which the actual
  // browser launch gates on) — that module can't be imported here (it isn't in
  // @pdpp/polyfill-connectors's package exports, and the dependency direction
  // between the two packages runs the other way), so the two checks are kept
  // in sync by hand. Changing one without the other reintroduces the exact
  // disagreement this comment exists to prevent.
  if (process.env.PDPP_RUNTIME_BROWSER === "1" && process.env.DISPLAY?.trim()) {
    return true;
  }
  return false;
}

/**
 * Core's image excludes the connector package, so the runtime keeps its own
 * container check (the same two signals as the connector runtime).
 */
export function inContainer(): boolean {
  return process.env.PDPP_FORCE_CONTAINER === "1" || existsSync("/.dockerenv");
}

/** The launcher can open a local browser outside a container even without a managed surface. */
export function attendedBrowserHostAvailable(): boolean {
  return !inContainer() ||
    browserSurfaceConfigured() ||
    process.env.PDPP_ALLOW_HEADED_CONTAINER_BROWSER === "1" ||
    process.env.PDPP_BROWSER_HEADLESS?.trim() === "1";
}

/**
 * Resolves the connector-declared local home directory and the subset of its
 * declared paths marked `required_for_readiness`, applying each level's env
 * override generically. No connector name is read here — only whatever
 * `runtime_requirements.local_paths` this manifest declared.
 */
function resolveRequiredLocalPaths(
  manifest: SchedulerManifest,
  bindings: Bindings,
  localPaths: NonNullable<RuntimeRequirements["local_paths"]>
): readonly { readonly label: string; readonly path: string }[] {
  const home =
    localPathVariable(manifest, bindings, localPaths.home_env_override) ||
    join(homedir(), localPaths.home_default_relative_to_user_home);
  return localPaths.paths
    .filter((entry) => entry.required_for_readiness)
    .map((entry) => ({
      label: entry.label,
      path:
        localPathVariable(manifest, bindings, entry.env_override) || join(home, entry.default_relative_to_home),
    }));
}

async function checkFirstPartyLocalSourceReadiness(
  manifest: SchedulerManifest,
  bindings: Bindings
): Promise<string | null> {
  if (!requiredBindingEnabled(manifest, "filesystem")) {
    return null;
  }
  const localPaths = getRuntimeRequirements(manifest).local_paths;
  if (!localPaths) {
    return null;
  }
  const missing: string[] = [];
  for (const { label, path } of resolveRequiredLocalPaths(manifest, bindings, localPaths)) {
    // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
    if (!(await canAccessPath(path))) {
      missing.push(`${label}=${path}`);
    }
  }
  if (missing.length === 0) {
    return null;
  }
  const key = canonicalConnectorKeyFromManifest(manifest);
  const unused = [localPaths.home_env_override, ...localPaths.paths.map((entry) => entry.env_override)].filter(
    (name) => name && !bindings.some((entry) => entry.connectorId === key && entry.logicalKey === name)
  );
  const hint = unused.length > 0 ? `. This server does not read ${unused.join(", ")} for this connector; keep the files at the path above, or name the variable in PDPP_CONNECTOR_ENVIRONMENT_POLICY` : "";
  return `required local source path(s) are missing or unreadable: ${missing.join(", ")}${hint}`;
}

async function checkHostRequirements(
  manifest: SchedulerManifest,
  options: { readonly bindings: Bindings; readonly unattendedBrowser: boolean }
): Promise<SchedulerReadinessResult> {
  const requirements = getRuntimeRequirements(manifest);
  for (const tool of requirements.external_tools || []) {
    // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
    if (!(await runDetectCommand(manifest, options.bindings, tool))) {
      return { ready: false, reason: formatMissingToolReason(tool) };
    }
  }

  if (
    options.unattendedBrowser && requiredBindingEnabled(manifest, "browser") &&
    !browserSurfaceConfigured() && process.env.PDPP_ALLOW_UNMANAGED_BROWSER_SCHEDULES !== "1"
  ) {
    return {
      ready: false,
      reason: "required browser runtime is not configured for unattended scheduled runs",
    };
  }

  const localSourceReason = await checkFirstPartyLocalSourceReadiness(manifest, options.bindings);
  if (localSourceReason) {
    return { ready: false, reason: localSourceReason };
  }

  return { ready: true };
}

/**
 * Whether this host can run a connector unattended, on a schedule: external
 * tools, a configured browser surface, and local source paths. The scheduler
 * asks this before an automatic run.
 */
export function checkManifestHostReadiness(
  manifest: SchedulerManifest,
  bindings: Bindings = []
): Promise<SchedulerReadinessResult> {
  return checkHostRequirements(manifest, { bindings, unattendedBrowser: true });
}

/**
 * Whether this host can run a connector the owner is watching, as in account
 * setup: external tools and local source paths. It does not require the
 * unattended browser surface; the launcher opens a local headed browser for an
 * attended run outside a container.
 */
export function checkAttendedEnrollmentHostReadiness(
  manifest: SchedulerManifest,
  bindings: Bindings = []
): Promise<SchedulerReadinessResult> {
  return checkHostRequirements(manifest, { bindings, unattendedBrowser: false });
}

export function defaultReadinessChecker(
  schedule: ConnectorSchedule,
  bindings: Bindings = []
): Promise<SchedulerReadinessResult> {
  return checkManifestHostReadiness(schedule.manifest, bindings);
}
