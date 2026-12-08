// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Small fixtures with the shapes the real Gozar 0.5.0 host returns, built by hand
// from its adapters so a test fails for the reason the packaged app failed.
// Addresses use example.com and example.test only.

import type { RouteView } from "@tnunamak/gozar";
import { projectInventory, projectRoute } from "pdpp-reference-implementation/reachability-projection";

const trialDisclosureText =
  "Start a public HTTPS trial through the relay for the requested lifetime. " +
  "This allows outbound SSH on TCP port 22 and first-use trust in the session's private known-hosts file. " +
  "The relay terminates TLS and can read payloads.";

/**
 * The temporary-address setup action, as the host projects it.
 * Source: @tnunamak/gozar adapters/providers/localhost-run/ssh-setup.mjs:25-37 (`start`, id `trial-consent`):
 * kind `instructions`, an owner step with host verification and purpose `authorize`.
 * The text ends "Start the route through the Gozar route approval to open the connection."
 */
export const trialConsentAction = {
  id: "trial-consent",
  kind: "instructions",
  label: "Review the public HTTPS trial",
  digest: "9102587c43e2623a09590d64789ab205ebb593dd33a5b5676c069767883be6e4",
  instructions:
    "Allow this computer to connect to relay.example.com on outbound TCP port 22 for the approved trial lifetime. " +
    "The relay terminates HTTPS and can read application payloads. No provider account is needed. " +
    "Start the route through the Gozar route approval to open the connection.",
  disclosure: { revision: "disc-60cfdc367ce9", text: trialDisclosureText, links: [] },
  step: {
    actor: "owner",
    verification: "host",
    purpose: "authorize",
    permission: { id: "trial-consent", label: "Review the public HTTPS trial" },
  },
  consent: {
    consentFactsDigest: "consent-v1:54785bbef6f0ce123fe5f0a1b4e0dff20e8648e761107ee2310ca7d951972700",
    facts: [
      {
        id: "payload-readers",
        group: "privacy",
        label: "Payload readers",
        known: true,
        value: "The relay can read the traffic.",
        reason: null,
        source: "https://relay.example.com/",
        asOf: null,
        affectsConsent: true,
      },
    ],
    // The host nests the action itself under `action` (see the walk: keys Action, Digest, Kind, Revision).
    disclosures: {
      action: {
        id: "trial-consent",
        kind: "instructions",
        label: "Review the public HTTPS trial",
        digest: "9102587c43e2623a09590d64789ab205ebb593dd33a5b5676c069767883be6e4",
        disclosure: { revision: "disc-60cfdc367ce9", text: trialDisclosureText, links: [] },
        step: { actor: "owner", verification: "host", purpose: "authorize", permission: { id: "trial-consent", label: "Review the public HTTPS trial" } },
      },
    },
    scope: {
      kind: "setup",
      actionId: "trial-consent",
      actionDigest: "9102587c43e2623a09590d64789ab205ebb593dd33a5b5676c069767883be6e4",
      disclosureRevision: "disc-60cfdc367ce9",
      providerId: "localhost-run",
    },
  },
};

/**
 * What the host throws when a state folder is group-writable.
 * Source: @tnunamak/gozar packages/gozar-node/error-normalizer.mjs:27-35 (`stateAction`, mapping
 * `unsafe_state_path` to `setup_required`), read back through the real host in
 * reference-implementation/test/reachability-state-paths.test.ts. It has no `cause`.
 */
export const unsafeStateFolderError = Object.assign(new Error("The state folder can be written by others"), {
  code: "setup_required",
  nextAction: {
    id: "fix-state-permissions",
    kind: "instructions",
    label: "Fix the state directory permissions",
    digest: "sha256:gozar-fix-state-permissions",
    instructions: "Make the invoking user own the Gozar state directory, with no group or world write.",
    disclosure: { revision: "gozar-local-1", text: "Gozar changes nothing; you fix the directory yourself.", links: [] },
  },
});

/**
 * Tailscale's catalog prerequisites as the host reports them.
 * Source: @tnunamak/gozar packages/gozar-node/embedding-state.mjs:16-27 (`prerequisitesFor`): `present` when
 * the tool is detected, `missing` when it is not, `unknown` when the probe could not tell. The version is
 * always `{ known: false, reason: "not-observed" }`, so a signed-out and a signed-in daemon look the same.
 */
const tailscalePrerequisite = (state: "present" | "missing" | "unknown") => ({
  id: "local-setup",
  label: "Local prerequisites",
  state,
  observedAt: "2026-01-01T00:00:00.000Z",
  version: { known: false, reason: "not-observed" },
  remedy: null,
});
export const tailscaleFacts = {
  /** No Tailscale tool, or the daemon cannot be asked. */
  notRunning: [tailscalePrerequisite("unknown")],
  notInstalled: [tailscalePrerequisite("missing")],
  /** The tool is there and the daemon answers; whether anyone is signed in is not in the catalog. */
  signedOut: [tailscalePrerequisite("present")],
  /** Signed in looks the same in the catalog; the host's services list shows the setup was committed. */
  signedIn: [tailscalePrerequisite("present")],
};

/**
 * A route after its tunnel process was killed with no stop from the owner: the host reports it released,
 * the route inactive and the cleanup confirmed. The host's /state adds `stopRequested: false` because no
 * settled stop operation names its handle (reference-implementation owner-reachability.ts `ownerStopped`).
 */
export const diedRoute = {
  state: "released",
  routeState: "inactive",
  cleanup: { state: "confirmed" },
  verification: { status: "unverified", vantage: "public", observedAt: "2026-01-01T00:00:00.000Z" },
  handle: { kind: "session" },
  stopRequested: false,
};

/** Closed-schema route values, with example-only evidence and prose. */
export const typedRouteDisclosures = {
  ownership: "gozar-owned",
  reach: "internet",
  transport: "https",
  traffic: {
    providerCanReadPayload: true,
    tlsTermination: "provider",
    readers: ["route-service"],
    metadataVisibleTo: ["route-service", "connection-operator"],
    evidenceRef: "https://example.test/route-evidence",
  },
  address: { stability: "stable", scope: "a fixed public address" },
  cost: { kind: "free", summary: "There is no charge." },
  lifetimes: ["session", "attached"],
  supervision: "host-supervised",
  protocols: { sse: true, streamableHttp: true, oauthDcr: false },
  disclosure: { text: "This route connects to this computer.", links: [], revision: "example-v1" },
};

/** Project library-shaped fixtures through the same boundary as the owner API. */
export function projectCatalogFixture(catalog: { schemaVersion: number; catalogRevision: string; observedAt: string; providers: unknown[] }) {
  return projectInventory(catalog as Parameters<typeof projectInventory>[0]);
}

export function projectRouteFixture(address?: { portInAddress?: boolean | null; portNote?: string | null }, providerId: string | null = null) {
  const unknown = { known: false as const, reason: "not-observed" };
  const origin = address?.portInAddress ? "https://one.example.invalid:8443" : "https://one.example.invalid";
  const route = {
    schemaVersion: 2,
    actions: [],
    binding: { authority: "owner", remedy: null, target: unknown },
    cleanup: { state: "none", nextAction: null },
    expiresAt: unknown,
    facts: [],
    handle: { generation: 1, id: "route-1", kind: "session" },
    hostConfiguration: { target: unknown, localPort: unknown, bindTarget: unknown, origin: unknown },
    operationId: null,
    origin,
    ownership: "gozar-owned",
    properties: {
      ...typedRouteDisclosures,
      address: { stability: "stable", scope: "internet", conditions: [], ports: [443, 8443], ...address },
      traffic: { ...typedRouteDisclosures.traffic, tlsTermination: "endpoint" },
      cost: { kind: "free", summary: "There is no charge." },
      reach: "internet",
      transport: "https",
      lifetimes: ["session", "attached"],
      supervision: "host-supervised",
      needsAccount: false,
      proof: { vantage: "public", checks: [] },
    },
    published: origin,
    routeState: "verified",
    state: "usable",
    verification: {
      checkedAt: "2026-11-18T12:00:00.000Z",
      checks: [],
      observedAt: "2026-11-18T12:00:00.000Z",
      results: [],
      status: "verified",
      subject: null,
      validUntil: { known: true, value: "2026-11-18T12:00:30.000Z" },
      vantage: "public",
    },
    ingress: null,
    limits: { recommendedPollIntervalMs: 3_000, idleTimeoutMs: null },
  } satisfies RouteView;
  return projectRoute(route, { providerId, approvedConsentFactsDigest: null });
}

/**
 * The words the relay library writes for a person, for each of its ten ways, as approved in the
 * R28 words proposal (way-words table). A library that declares them sends them on each catalog row as
 * `person`; the server passes them on unchanged.
 */
export const approvedWayWords = {
  "localhost-run": { title: "Temporary address", line: "Free. No account. For a quick test only: the address can stop working within minutes.", sentenceName: "the temporary address", reader: "The service that provides the temporary address" },
  "tailscale-funnel": { title: "Tailscale · public address", line: "Free account. Keeps the same address.", sentenceName: "Tailscale", reader: "Tailscale" },
  "own-address": { title: "Your own address", line: "Needs a web address you already use.", sentenceName: "your own address", reader: "The server behind your address" },
  "cloudflare-named": { title: "Cloudflare", line: "Needs a domain you own, set up with Cloudflare.", sentenceName: "Cloudflare", reader: "Cloudflare" },
  "ngrok-https-edge": { title: "ngrok", line: "Free. Needs an ngrok account. ngrok shows its own warning page before your sign-in page.", sentenceName: "ngrok", reader: "ngrok" },
  "tunnl-gg": { title: "tunnl.gg", line: "Free. Needs a free tunnl.gg account. Keeps the same address.", sentenceName: "tunnl.gg", reader: "tunnl.gg" },
  "tailscale-private": { title: "Tailscale · my devices only", line: "Free. Needs the Tailscale app on your phone and computer.", sentenceName: "Tailscale", reader: "Tailscale" },
  lan: { title: "Same Wi-Fi only", line: "Free. Your phone and computer need the same Wi-Fi.", sentenceName: "your Wi-Fi", reader: "Anyone on your Wi-Fi" },
  "ngrok-tls-passthrough": { title: "ngrok encrypted web address", line: "Needs an ngrok account. Check your plan for cost. The connection stays encrypted until it reaches this computer.", sentenceName: "ngrok", reader: "ngrok" },
  "ngrok-tcp-passthrough": { title: "ngrok network address", line: "Needs an ngrok account. Check your plan for cost. Uses an address without a domain name. The connection stays encrypted until it reaches this computer.", sentenceName: "ngrok", reader: "ngrok" },
} as const;

const wayKnown = <T,>(value: T) => ({ known: true as const, value });
const wayUnknown = (reason: string) => ({ known: false as const, reason });

/**
 * A catalog row's words for a person, its `offered` fact and its address stability, in the library's shape.
 * `ngrok-tcp-passthrough` is the one way the library does not offer (detect-only); `localhost-run` is the one
 * whose address can stop within minutes. Spread into a hand-built row; a way with no approved words gets the
 * library's "not declared" answer for each, which lists nothing for it.
 */
export function libraryWayFacts(providerId: string) {
  const words = (approvedWayWords as Record<string, (typeof approvedWayWords)[keyof typeof approvedWayWords]>)[providerId];
  if (!words) {
    const none = wayUnknown("not-declared");
    return { person: { title: none, line: none, sentenceName: none, reader: none }, offered: none, addressStability: none };
  }
  return {
    person: { title: wayKnown<string>(words.title), line: wayKnown<string>(words.line), sentenceName: wayKnown<string>(words.sentenceName), reader: wayKnown<string>(words.reader) },
    offered: wayKnown(providerId !== "ngrok-tcp-passthrough"),
    addressStability: wayKnown<"stable" | "ephemeral">(providerId === "localhost-run" ? "ephemeral" : "stable"),
  };
}
