// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile, realpath, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { HostCapabilities } from "@tnunamak/gozar";
import type { ObservedConsole } from "../instance-identity.ts";
import { ownerPasswordOwnerSet } from "../owner-password-owner-set.ts";
import { offRemoteAccessConfig } from "../remote-access-config.ts";
import { createRemoteAccessConfigStore, remoteAccessConfigPath } from "../remote-access-store.ts";
import { isCredentialEncryptionConfigured } from "../stores/credential-encryption.ts";
import { ReachabilityError } from "./approvals.ts";
import { consoleChallengeHeader, consoleProof, consoleProofHeader, consoleProofPath, consoleRunHeader, launcherPid } from "./console-proof.ts";
import { createRemoteAccessRoute } from "./factory.ts";
import { CHOSEN_WAY_FILE, type StartedReachability } from "./host.ts";
import type { HostSettingsBridge } from "./host-settings.ts";
import { parseDesktopLanPauseReason } from "./lan-pause.ts";
import { HOME_UNUSABLE, REACHABILITY_HOME_ENV, settleDesktopGozarHome } from "./socket-home.ts";
import { fixStatePaths, inspectStatePaths } from "./state-paths.ts";
import { createHostSecretBackend, createSealedSecretBackend } from "./secret-backend.ts";

function known<T>(value: T) {
  return { known: true as const, value };
}

const unknown = { known: false as const, reason: "supervised-console-unavailable" };

type Lease = { pid: number; owner_pid: number; owner_started_at_ticks: number; port: number };
async function desktopLease(dataDir: string, label: "console" | "reference-implementation"): Promise<Lease> {
  const raw = JSON.parse(await readFile(join(dirname(dataDir), "run", `${label}.json`), "utf8")) as Lease & { label: string };
  if (raw.label !== label || !Number.isSafeInteger(raw.pid) || raw.pid < 1 ||
      !Number.isSafeInteger(raw.owner_pid) || raw.owner_pid < 1 || !Number.isSafeInteger(raw.owner_started_at_ticks) ||
      raw.owner_started_at_ticks <= 0 || !Number.isSafeInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
    throw new ReachabilityError("host_supervisor_unavailable");
  }
  return raw;
}

async function observedConsole(dataDir: string, proofKey: string): Promise<Lease & { run: string }> {
  const [reference, console] = await Promise.all([
    desktopLease(dataDir, "reference-implementation"),
    desktopLease(dataDir, "console"),
  ]);
  // Both leases name launcher processes. Each launcher is the direct
  // parent of the Node server it supervises.
  if (reference.pid !== launcherPid() || console.owner_pid !== reference.owner_pid ||
      console.owner_started_at_ticks !== reference.owner_started_at_ticks) {
    throw new ReachabilityError("host_supervisor_unavailable");
  }
  const challenge = randomBytes(32).toString("hex");
  const response = await fetch(`http://127.0.0.1:${console.port}${consoleProofPath}`, {
    cache: "no-store",
    headers: { [consoleChallengeHeader]: challenge },
    redirect: "error",
    signal: AbortSignal.timeout(2000),
  });
  const proof = response.headers.get(consoleProofHeader);
  const run = response.headers.get(consoleRunHeader);
  if (response.status !== 204 || !run || !proof || !/^[0-9a-f]{64}$/.test(proof) ||
      !timingSafeEqual(Buffer.from(proof, "hex"), Buffer.from(consoleProof(proofKey, challenge, console.pid, console.port, run), "hex"))) {
    await response.body?.cancel();
    throw new ReachabilityError("host_supervisor_unavailable");
  }
  return { ...console, run };
}

/**
 * The desktop app's console as it answers now, or null: not the desktop app, no console yet, or another program on its
 * port. The console proves itself with the key the desktop app gave both processes. Asked anew each time.
 */
export async function observeConsole(dataDir: string): Promise<ObservedConsole | null> {
  const proofKey = process.env.PDPP_OWNER_CREDENTIAL_REVEAL_PROOF;
  if (process.env.PDPP_MANAGED_DESKTOP_HOST !== "1" || !proofKey) return null;
  try {
    const { port, run } = await observedConsole(await realpath(dataDir), proofKey);
    return { id: run, port };
  } catch {
    return null;
  }
}

/**
 * What remote access reports when the home cannot be settled: the sentence for the owner, under its own
 * code. An error `settleDesktopGozarHome` raised on purpose already holds that sentence; any other failure
 * is wrapped in one.
 */
export function homeRefusal(problem: unknown): ReachabilityError {
  const error = new ReachabilityError("host_home_unusable");
  const message = problem instanceof Error ? problem.message : String(problem);
  const meant = (problem as { code?: unknown } | null)?.code === HOME_UNUSABLE;
  Object.assign(error, {
    homeProblem: meant ? message : `DataConnect could not settle where remote access keeps its files: ${message}. Remote access stays off; the rest of DataConnect works. Restart DataConnect, or set ${REACHABILITY_HOME_ENV} to a folder you choose.`,
  });
  return error;
}

/**
 * When the desktop may open a route, and where it points. Two gates sit in front of every route:
 * the owner must have chosen a password (a route with no password would put an open install on
 * the internet), and the saved remote access posture must be off (the older tunnel settings own
 * the console's address while they are on). `prepare` runs when a route is reviewed and
 * `currentTarget` when it is reviewed and again when it is applied, so a password that is gone by
 * apply time refuses the route there. The target is always the supervised console's loopback port.
 */
export function desktopRoutePolicy(input: {
  passwordReady: () => Promise<boolean>;
  posture: () => Promise<string>;
  observe: () => Promise<{ port: number } | null>;
}): { prepare: () => Promise<void>; currentTarget: () => Promise<string> } {
  const requireGates = async () => {
    if (!await input.passwordReady()) throw new ReachabilityError("owner_password_required");
    if (await input.posture() !== "off") throw new ReachabilityError("host_policy_denied");
  };
  return {
    prepare: requireGates,
    currentTarget: async () => {
      await requireGates();
      const listener = await input.observe();
      if (!listener) throw new ReachabilityError("host_supervisor_unavailable");
      return `127.0.0.1:${listener.port}`;
    },
  };
}

export async function startDesktopReachability(input: {
  dataDir: string;
  bindHost: string;
  owner: string;
  passwordConfigured: boolean;
}): Promise<StartedReachability | undefined> {
  const proofKey = process.env.PDPP_OWNER_CREDENTIAL_REVEAL_PROOF;
  if (process.env.PDPP_MANAGED_DESKTOP_HOST !== "1" || input.bindHost !== "127.0.0.1" || !proofKey) return;
  const dataDir = await realpath(input.dataDir);
  const reference = await desktopLease(dataDir, "reference-implementation").catch(() => null);
  if (reference?.pid !== launcherPid()) return;
  const passwordReady = async () => input.passwordConfigured && await ownerPasswordOwnerSet(dataDir);
  // Any failure to settle the home, expected or not, leaves remote access unavailable: no service, no
  // custody, nothing that can create or read an identity, and no path written to. The server still starts, so
  // the rest of the app works; the owner routes answer with `unavailable` (routes/owner-reachability.ts).
  let settled: Awaited<ReturnType<typeof settleDesktopGozarHome>>;
  try { settled = await settleDesktopGozarHome(dataDir); } catch (error) {
    return {
      service: null,
      unavailable: homeRefusal(error),
      passwordSet: passwordReady,
    };
  }
  const { home, conflict } = settled;
  // An earlier folder that a move could not remove is not in use: say so once per start, with what blocked it.
  if (settled.leftover) console.error(`[reachability] the earlier remote access folder ${settled.leftover.path} could not be removed (${settled.leftover.why})`);
  const observe = () => observedConsole(dataDir, proofKey).catch(() => null);
  const lanPaused = parseDesktopLanPauseReason(process.env.PDPP_DESKTOP_LAN_PAUSED);
  const config = createRemoteAccessConfigStore(dataDir, undefined, lanPaused ? { lanPaused } : {});
  // The desktop app starts without settings it cannot read. Here they still count as on, so nothing opens a
  // route until the owner turns them off, which writes a file that can be read.
  const loadSaved = () => config.load().then(
    (saved) => ({ ...saved, unreadable: false }),
    () => ({ ...offRemoteAccessConfig(), posture: "public_url" as const, lan_paused: undefined, unreadable: true })
  );
  // Not the refusal a readable setting gives: that one forgets the owner's way, and one failed read must not.
  const savedPosture = async () => {
    const saved = await loadSaved();
    if (saved.unreadable) throw new ReachabilityError("host_settings_unreadable");
    return saved.posture;
  };
  const read: HostSettingsBridge["read"] = async () => {
    const [saved, listener, password] = await Promise.all([loadSaved(), observe(), passwordReady()]);
    return {
      revision: createHash("sha256").update(JSON.stringify([
        saved.posture, saved.lan_paused ?? null, saved.console_port ?? null, listener?.pid ?? null, listener?.port ?? null,
        ...(saved.unreadable ? ["unreadable"] : []),
      ])).digest("hex"),
      mode: saved.posture === "off" ? "off" : saved.posture === "my_devices_only" ? "lan" : "route",
      ...(saved.lan_paused ? { lanPaused: saved.lan_paused } : {}),
      ...(saved.unreadable ? { unreadable: true as const } : {}),
      password: known(password),
      confinement: listener ? known(true) : unknown,
      port: listener ? known(listener.port) : unknown,
      target: listener ? known(`127.0.0.1:${listener.port}`) : unknown,
    };
  };
  const hostSettings: HostSettingsBridge = {
    read,
    async apply({ expectedRevision, mode, port }) {
      if (mode !== "off") throw new ReachabilityError("unsupported");
      const existing = await read();
      if (existing.revision !== expectedRevision) throw new ReachabilityError("configuration_stale");
      const saved = await loadSaved();
      if (saved.posture === "off" && (saved.console_port ?? null) === port) return existing;
      // They may come from a newer version, or be whole behind a read that failed: keep them beside the new file.
      if (saved.unreadable) {
        const path = remoteAccessConfigPath(dataDir);
        await rename(path, `${path}.unreadable-${Date.now()}`);
      }
      // The desktop's existing config watcher owns the stack restart. Return
      // only what this running process can still observe.
      await config.save({ ...offRemoteAccessConfig(), ...(port === null ? {} : { console_port: port }) });
      return read();
    },
  };
  const hostCapabilities: HostCapabilities = {
    "installer.execute": known(false),
    "privilege.elevate": known(false),
    "runtime.attached": known(true),
    "runtime.durable": known(false),
    // A session lasts while DataConnect runs; the library renews it.
    "runtime.session": known(true),
    "secrets.backend": known(isCredentialEncryptionConfigured()),
  };
  await fixStatePaths(home, dataDir).catch(() => undefined);
  const service = await createRemoteAccessRoute({
    forwardHome: home,
    identity: { instanceId: createHash("sha256").update(dataDir).digest("hex"), bootId: randomUUID() },
    hostCapabilities,
    secretBackend: createHostSecretBackend(createSealedSecretBackend(join(home, "custody"))),
  }, {
    gate: desktopRoutePolicy({
      passwordReady,
      posture: savedPosture,
      observe,
    }),
    owner: input.owner,
    wayFile: join(dataDir, "reachability", CHOSEN_WAY_FILE),
  });
  return {
    hostCapabilities,
    hostSettings,
    hostSettingsDisconnect: true,
    service,
    statePaths: {
      inspect: async () => ({ ...await inspectStatePaths(home, dataDir), ...(conflict ? { conflict } : {}) }),
      fix: () => fixStatePaths(home, dataDir),
    },
    passwordSet: passwordReady,
    readPausedLanReason: async () => (await config.load()).lan_paused,
  };
}
