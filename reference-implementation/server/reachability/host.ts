// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { HostCapabilities, Usage } from "@tnunamak/gozar";
import { isLoopbackBindHost } from "../reachability-contract.ts";
import type { OwnerReachabilityContext } from "../routes/owner-reachability.ts";
import { createCredentialCipher, resolveCredentialEncryptionKey, type CredentialCipher } from "../stores/credential-encryption.ts";
import { ReachabilityError } from "./approvals.ts";
import { startDesktopReachability, requireUsableSocketHome } from "./desktop-host.ts";
import { createReachabilityService } from "./factory.ts";
import { loadHostIdentity } from "./identity.ts";
import type { DesktopLanPauseReason } from "./lan-pause.ts";
import { OPERATIONS_FOLDER } from "./operations.ts";
import { HOME_RECORD, REACHABILITY_HOME_ENV } from "./socket-home.ts";
import { createHostSecretBackend } from "./secret-backend.ts";
import { createSealedFileSecretBackend } from "./sealed-file-secret-backend.ts";
import type { RecoveryRetry } from "./service.ts";

/**
 * What the process that hosts remote access injects into the server. It has a service, or says why it has none:
 * a context with neither would leave the server unable to tell whether an earlier route is still live.
 */
export type StartedReachability = Pick<OwnerReachabilityContext, "passwordSet" | "statePaths" | "usage"> & {
  /** Answers the service challenge on the resource-server listener. Absent where another process answers it. */
  serviceVerifier?: (req: unknown, res: unknown) => boolean;
  /** Only the supervised desktop can report a paused, saved Same Wi-Fi choice. */
  readPausedLanReason?: () => Promise<DesktopLanPauseReason | undefined>;
} & (
    | { service: NonNullable<OwnerReachabilityContext["service"]>; unavailable?: undefined }
    | { service: null; unavailable: NonNullable<OwnerReachabilityContext["unavailable"]> }
  );

type Row = {
  capabilities: Record<
    "installer.execute" | "privilege.elevate" | "runtime.attached" | "runtime.durable" | "secrets.backend",
    boolean
  >;
  usage: ReadonlySet<Usage["kind"]>;
};

// What differs between the processes that run this server. The browser never
// chooses any of it. The desktop row lives in desktop-host.ts: its settings
// bridge, supervised console and key custody belong to the desktop supervisor.
// The server row is for a headless process with no supervisor: a container or a
// service that owns its data directory.
const SERVER_ROW: Row = {
  capabilities: {
    // The public API has no installer executor; the image carries what the
    // providers need. False reads as "denied by this host".
    "installer.execute": false,
    // The server user has no elevation channel.
    "privilege.elevate": false,
    // The server holds attached leases for its whole life, and the data volume
    // lets durable records survive a restart.
    "runtime.attached": true,
    "runtime.durable": true,
    // The sealed-file backend is always the one in use. A missing or wrong key
    // is a state that `presence` reports, and a returning key clears a lock.
    "secrets.backend": true,
  },
  // A session route has no owner-visible lifetime control in this host.
  usage: new Set<Usage["kind"]>(["attached", "durable"]),
};
// This is a storage namespace, independent of the authenticated login subject.
// Existing server installations key their provider configuration and routes by it.
const SERVER_STORAGE_OWNER = "pdpp-reference-server";
const DURABLE_ROUTE_ID = "owner-route";

export type ReachabilityHostInput = {
  dataDir: string;
  env: NodeJS.ProcessEnv;
  bindHost: string;
  /** The resource-server port the route's traffic reaches. */
  rsPort: number;
  owner: string;
  passwordConfigured: boolean;
  /**
   * Whether the server asks for the owner's sign-in right now. The server row opens a route only while it
   * does: with no sign-in, a request a route relays from outside can look like one from this device.
   * Defaults to `passwordConfigured`.
   */
  ownerSignInOn?: () => boolean;
  /** Test seam; when omitted the service keeps its production recovery policy. */
  recoveryRetry?: Partial<RecoveryRetry>;
  /** "server" asks for the headless row where no desktop supervisor is present. */
  profile?: "server" | undefined;
};

/**
 * Picks the host row for this process. A desktop supervisor selects the desktop
 * row; the server row starts only when the caller asks for it, so a process that
 * embeds the server (a test, a tool) does not start a route host by accident.
 */
export async function startHostReachability(input: ReachabilityHostInput): Promise<StartedReachability | undefined> {
  if (input.env.PDPP_MANAGED_DESKTOP_HOST === "1") {
    return startDesktopReachability({
      bindHost: input.bindHost,
      dataDir: input.dataDir,
      owner: input.owner,
      passwordConfigured: input.passwordConfigured,
      ...(input.recoveryRetry !== undefined ? { recoveryRetry: input.recoveryRetry } : {}),
    });
  }
  return input.profile === "server" ? startServerReachability(input) : undefined;
}

/**
 * With no host selected for this process, whether a route an earlier run opened may still deliver requests
 * here. No host can list or close such a route, so it is ruled out only when the data shows that remote access
 * was never set up for it: no chosen home, no host folder or home record, and an empty operation journal. Every
 * route start is journaled in this folder before it reaches the library, whichever row started it, so a desktop
 * launch whose supervisor evidence did not select the desktop row is judged by the same data. Anything else,
 * including a folder that cannot be read, keeps the route possible. Synchronous: start-up reads it in one step.
 */
export function unhostedRouteMayRemain(input: { dataDir: string; env: NodeJS.ProcessEnv }): boolean {
  if (input.env[REACHABILITY_HOME_ENV]?.trim()) return true;
  const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
  for (const name of ["reachability", "reachability-home", HOME_RECORD]) {
    try {
      lstatSync(join(input.dataDir, name));
      return true;
    } catch (error) {
      if (!missing(error)) return true;
    }
  }
  try {
    return readdirSync(join(input.dataDir, OPERATIONS_FOLDER)).length > 0;
  } catch (error) {
    return !missing(error);
  }
}

// Resolves the key on every call so a mount that returns unlocks the backend.
// The same key value gives the same cipher object: the backend caches what it
// learns per cipher, so a poll does not pay the key derivation again.
function cipherSource(env: NodeJS.ProcessEnv): () => CredentialCipher | null {
  let last: { key: string; cipher: CredentialCipher } | null = null;
  return () => {
    try {
      const key = resolveCredentialEncryptionKey(env);
      if (!key) {
        return null;
      }
      if (last?.key !== key) {
        last = { cipher: createCredentialCipher(key), key };
      }
      return last.cipher;
    } catch {
      return null;
    }
  };
}

/**
 * The server row's gates, in one place so they can be tested: a route opens, and is applied, only while the
 * server asks for the owner's sign-in. `prepare` runs when a route is reviewed and `currentTarget` when it is
 * reviewed and again when it is applied. The target is always the resource server's loopback port.
 */
export function serverRoutePolicy(input: {
  ownerSignInOn: () => boolean;
  rsPort: number;
  socketHomeUsable: () => void;
}): { prepare: () => Promise<void>; currentTarget: () => Promise<string> } {
  const requireSignIn = () => {
    if (!input.ownerSignInOn()) throw new ReachabilityError("owner_password_required");
  };
  return {
    prepare: async () => {
      input.socketHomeUsable();
      requireSignIn();
    },
    currentTarget: async () => {
      requireSignIn();
      return `127.0.0.1:${input.rsPort}`;
    },
  };
}

export async function startServerReachability(input: ReachabilityHostInput): Promise<StartedReachability | undefined> {
  if (!(Number.isInteger(input.rsPort) && input.rsPort > 0)) {
    // A route needs a fixed target. An ephemeral port is not one.
    return undefined;
  }
  const { createServiceVerifier } = await import("@tnunamak/gozar");
  const { dataDir, env } = input;
  const identity = loadHostIdentity(join(dataDir, "reachability"));
  const home = join(dataDir, "reachability-home");
  mkdirSync(home, { mode: 0o700, recursive: true });
  const hostCapabilities: HostCapabilities = Object.fromEntries(
    Object.entries(SERVER_ROW.capabilities).map(([id, value]) => [id, { known: true, value }] as const)
  );
  hostCapabilities["runtime.session"] = { known: true, value: SERVER_ROW.usage.has("session") };
  const ownerSignInOn = input.ownerSignInOn ?? (() => input.passwordConfigured);
  const policy = serverRoutePolicy({
    ownerSignInOn,
    rsPort: input.rsPort,
    socketHomeUsable: () => requireUsableSocketHome(home, "PDPP_DATA_DIR"),
  });
  const service = await createReachabilityService(
    {
      hostCapabilities,
      identity,
      secretBackend: createHostSecretBackend(
        createSealedFileSecretBackend(join(dataDir, "reachability-secrets"), cipherSource(env))
      ),
    },
    {
      // A route change never rebinds this server's own listener, so there is no
      // connection of the owner's for it to cut off.
      recoverAtBoot: true,
      ...(input.recoveryRetry !== undefined ? { recoveryRetry: input.recoveryRetry } : {}),
      acknowledgeDisconnect: async () => undefined,
      ...policy,
      query: {
        home,
        owner: SERVER_STORAGE_OWNER,
        requirements: {
          address: "any",
          payloadAccess: "allow-provider",
          protocols: [],
          reach: "internet",
          setup: "allow",
          transport: "https",
        },
        schemaVersion: 1,
        target: `127.0.0.1:${input.rsPort}`,
      },
    }
  );
  // Where the listener binds is the one fact the lifecycle needs about confinement.
  service.observeHostConfinement({ known: true, value: isLoopbackBindHost(input.bindHost) });
  return {
    passwordSet: async () => ownerSignInOn(),
    service,
    serviceVerifier: createServiceVerifier(),
    usage: (kind) => {
      if (kind === "attached" && SERVER_ROW.usage.has("attached")) {
        return { kind: "attached" };
      }
      if (kind === "durable" && SERVER_ROW.usage.has("durable")) {
        return { kind: "durable", routeId: DURABLE_ROUTE_ID };
      }
      throw new ReachabilityError("invalid_input");
    },
  };
}
