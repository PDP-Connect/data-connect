// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { HostCapabilities } from "@tnunamak/gozar";
import { ReachabilityError, type UnsupportedReason } from "../reachability/approvals.ts";
import { type HostSettingsBridge, projectHostSettings, validateHostSettingsInput } from "../reachability/host-settings.ts";
import type { RemoteAccessRoute } from "../reachability/remote-access-route.ts";
import { type StatePathReport, unsafeStatePathCause } from "../reachability/state-paths.ts";
import { assertRouteGuards, type MiddlewareHandler, type RouteArg } from "./_route-contract.ts";

interface Request {
  body?: unknown;
  params: Record<string, string>;
  query?: Record<string, unknown>;
}
interface Response {
  setHeader(name: string, value: string): unknown;
  json(body: unknown): unknown;
  status(code: number): Response;
}
type Handler = (request: Request, response: Response) => Promise<unknown>;
interface App {
  get(path: string, ...args: RouteArg<Handler>[]): unknown;
  post(path: string, ...args: RouteArg<Handler>[]): unknown;
}
export type OwnerReachabilityContext = {
  service: RemoteAccessRoute | null;
  /** Why there is no route when the host chose not to build one (its remote access files cannot be used): every owner route answers with this. */
  unavailable?: ReachabilityError;
  requireToken: MiddlewareHandler;
  requireOwner: MiddlewareHandler;
  requireAdmin: MiddlewareHandler;
  /** Refuses a bearer that is not an admin's. Runs after `requireToken` and `requireOwner`. */
  requireAdminBearer: MiddlewareHandler;
  /** What this host lets the library do, for the page to say when remote access cannot run here. */
  hostCapabilities?: HostCapabilities;
  /** The desktop's saved remote access settings. Absent on a server with no supervisor. */
  hostSettings?: HostSettingsBridge;
  /** Changing the settings restarts what serves the console (the desktop): the owner must say they accept that. */
  hostSettingsDisconnect?: boolean;
  /** The folders Gozar's safety check refuses, and the one repair for those inside the data directory. */
  statePaths?: { inspect: () => Promise<StatePathReport>; fix: () => Promise<StatePathReport> };
  /** Whether the owner has chosen a password. Absent where remote access is not hosted. */
  passwordSet?: () => Promise<boolean>;
  /** Where a failure the owner only sees as `reachability_unavailable` is recorded: its class and code, never its message. */
  logMaskedFailure?: (failure: { errorClass: string; code: string | null }) => void;
};
const safeCodes = new Set([
  "step_changed",
  "busy",
  "host_policy_denied",
  "host_settings_unreadable",
  "artifact_integrity_failed",
  "verification_failed",
  "requirements_unsatisfied",
  "consent_required",
  "consent_unknown",
  "configuration_migration_required",
  "internal_error",
  "operation_conflict",
  "host_supervisor_unavailable",
  "host_runtime_unavailable",
  "consent_details_unavailable",
  "invalid_input",
  "configuration_stale",
  "configuration_in_use",
  "consent_kind_mismatch",
  "consent_changed",
  "consent_expired",
  "consent_mismatch",
  "candidate_stale",
  "setup_required",
  "secret_input_unavailable",
  "secret_backend_locked",
  "secret_backend_unavailable",
  "secret_in_use",
  "route_not_found",
  "provider_unavailable",
  "proof_refresh_unsupported",
  "embedding_contract_unavailable",
  "owner_password_required",
  "host_home_unusable",
  "host_system_unsupported",
  "remote_disconnect_acknowledgment_required",
  "unsupported",
  "cleanup_debt",
  "unsafe_state_path",
]);
const unsupportedReasonText: Record<UnsupportedReason, string> = {
  provider_properties_unsupported: "This provider reports a reach or connection type that this host does not support.",
  reach_unknown:
    "Where this route can be reached from is not known yet. Set its address, commit the setup, then review it again.",
};
const migrationReasons = new Set(["ambiguous", "incompatible", "taken", "conflict", "absent", "inflight", "in_use", "retired"]);
/** The sentence for an owner whose remote access files cannot be used (see `socket-home.ts`): the folder and what to do. */
function homeProblemMessage(error: unknown): string | null {
  const problem = error instanceof ReachabilityError ? error.homeProblem : undefined;
  return typeof problem === "string" && problem !== "" ? problem : null;
}

export function publicReachabilityError(error: unknown): { code: string; message: string; reason?: string } {
  const candidate = unsafeStatePathCause(error) ? "unsafe_state_path" : error && typeof error === "object" && "code" in error ? error.code : null;
  const code = typeof candidate === "string" && safeCodes.has(candidate) ? candidate : "reachability_unavailable";
  const reason = error instanceof ReachabilityError && code === "unsupported" ? error.reason : null;
  // Never echo raw messages, causes or arbitrary error properties.
  return {
    code,
    ...(code === "configuration_migration_required" && error && typeof error === "object" && "reason" in error &&
      typeof error.reason === "string" && migrationReasons.has(error.reason) ? { reason: error.reason } : {}),
    message:
      code === "proof_refresh_unsupported"
        ? "This route cannot safely refresh its proof. It remains unpublished. Stop it before starting a new route."
        : reason
          ? unsupportedReasonText[reason]
          : code === "host_home_unusable" && homeProblemMessage(error)
            ? homeProblemMessage(error)!
            : "The reachability operation could not complete. Review its current state before retrying.",
  };
}
function body(request: Request): Record<string, unknown> {
  if (!request.body || typeof request.body !== "object" || Array.isArray(request.body)) {
    throw new ReachabilityError("invalid_input");
  }
  return request.body as Record<string, unknown>;
}
const defaultMaskedFailureLog = (failure: { errorClass: string; code: string | null }) =>
  console.error(`remote access: a ${failure.errorClass} with code ${failure.code ?? "none"} was answered as reachability_unavailable`);

/** Gozar supports Linux and macOS only, so on Windows opening DataConnect again never brings a host. */
export const noHostReason = (platform: NodeJS.Platform = process.platform): ReachabilityError =>
  new ReachabilityError(platform === "win32" ? "host_system_unsupported" : "host_runtime_unavailable");

export function mountOwnerReachability(app: App, ctx: OwnerReachabilityContext): void {
  assertRouteGuards("Owner reachability", ctx, ["requireToken", "requireOwner", "requireAdmin", "requireAdminBearer"]);
  function service(): RemoteAccessRoute {
    if (!ctx.service) {
      throw ctx.unavailable ?? noHostReason();
    }
    return ctx.service;
  }
  const guarded = [ctx.requireToken, ctx.requireOwner, ctx.requireAdminBearer];
  function get(path: string, run: (request: Request) => Promise<unknown>) {
    app.get(`/v1/owner/reachability${path}`, ...guarded, wrap(run));
  }
  function post(path: string, run: (request: Request) => Promise<unknown>) {
    app.post(`/v1/owner/reachability${path}`, ctx.requireAdmin, wrap(run));
  }
  function wrap(run: (request: Request) => Promise<unknown>): Handler {
    return async (request, response) => {
      response.setHeader("Cache-Control", "no-store");
      try {
        return response.json({ data: await run(request) });
      } catch (error) {
        const shown = publicReachabilityError(error);
        if (shown.code === "reachability_unavailable") {
          const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : null;
          const errorClass = error instanceof Error ? error.constructor.name : error === null ? "null" : typeof error;
          (ctx.logMaskedFailure ?? defaultMaskedFailureLog)({ code, errorClass });
        }
        return response.status(409).json({ error: shown });
      }
    };
  }
  // The one status of remote access, as the library reports it, and whether the owner has a password.
  get("/state", async () => ({
    passwordSet: ctx.passwordSet ? await ctx.passwordSet() : null,
    route: service().snapshot(),
    // What may be reachable now: "unknown" until the first startup check succeeds, so no page says safely off before it.
    exposure: service().exposure(),
    exposurePending: service().exposureCheckPending(),
    // The same status in the words every page shows for an address that stays on (settings/stay-on-status.ts).
    stayOn: service().stayOn(),
  }));
  // The ways this computer can be reached now, recommended first, and why the others are not offered.
  // `?for=assistant`: for an assistant on the internet, so lasting addresses come first.
  get("/ways", async (request) => service().ways({ forAssistant: request.query?.for === "assistant" }));
  post("/start", async (request) => {
    const input = body(request);
    if (input.retryRevision !== undefined) return service().retry(input.retryRevision);
    return service().start({ need: input.need, way: input.way });
  });
  post("/answer", async (request) => service().answer(body(request)));
  post("/stop", async () => service().stop());
  get("/host-capabilities", async () => ({
    ...Object.fromEntries(Object.entries(ctx.hostCapabilities ?? {}).map(([id, observation]) => [id, observation])),
    // The operating system this process runs on: the console says plainly when remote access cannot run there.
    "host.platform": { known: true, value: process.platform },
  }));
  get("/state-paths", async () => {
    if (!ctx.statePaths) throw ctx.unavailable ?? noHostReason();
    return ctx.statePaths.inspect();
  });
  post("/state-paths/fix", async () => {
    if (!ctx.statePaths) throw ctx.unavailable ?? noHostReason();
    return ctx.statePaths.fix();
  });
  get("/host-settings", async () =>
    ctx.hostSettings
      ? { known: true, value: projectHostSettings(await ctx.hostSettings.read()) }
      : { known: false, reason: "host-supervisor-unavailable" }
  );
  post("/host-settings", async (request) => {
    const input = body(request);
    const bridge = ctx.hostSettings;
    if (!bridge) throw new ReachabilityError("host_supervisor_unavailable");
    // Changing the desktop's settings restarts what serves the console; the owner says they accept that.
    if (ctx.hostSettingsDisconnect && input.acknowledgeDisconnect !== true) throw new ReachabilityError("remote_disconnect_acknowledgment_required");
    const settings = validateHostSettingsInput({ expectedRevision: input.expectedRevision, mode: input.mode, port: input.port });
    const before = await bridge.read();
    if (before.revision !== settings.expectedRevision) throw new ReachabilityError("configuration_stale");
    // Settings that could not be read held the owner's way back for the next start. Turn off means that way too, and
    // first: saving the settings can restart this server, and a way still saved then would open again.
    if (before.unreadable && settings.mode === "off") await ctx.service?.stop();
    const applied = await bridge.apply(settings);
    // The route served the listener being replaced: it is turned off with the settings.
    if (ctx.service && ctx.service.snapshot()?.intent === "on") await ctx.service.stop();
    return projectHostSettings(applied);
  });
}
