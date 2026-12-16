// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Browser-friendly landing pages for the bare AS/RS reference roots.
 *
 * Spec: openspec/changes/split-public-site-and-operator-console
 *   - `reference-surface-topology` SHALL serve a content-negotiated HTML
 *     landing at the AS/RS root when the client wants HTML; JSON discovery
 *     remains byte-identical for JSON-shaped clients.
 *
 * This module is reference-only UI (hosted-ui style: plain strings + the
 * shared `hosted-ui` stylesheet). It is reachable from
 * `reference-implementation` alone and does NOT require `apps/console` to
 * be running.
 */

import {
  readHostedThemeChoiceFromCookieHeader,
  renderHostedDocument,
  renderKeyValueList,
  renderPageIntro,
  renderSurface,
} from "./hosted-ui.ts";
import { heldRoutePublicOrigin } from "./metadata.ts";
import { getReachabilityRequestContext } from "./reachability-contract.ts";
import { DEFAULT_REFERENCE_BROWSER_ORIGIN } from "./reference-topology.ts";
import { isThisDeviceHost } from "./this-device-host.ts";

/** Matches an `Accept` header that declares `text/html`. */
const ACCEPTS_HTML_PATTERN = /\btext\/html\b/;
/** Matches an `Accept` header that declares `application/json`. */
const ACCEPTS_JSON_PATTERN = /\bapplication\/json\b/;

/** Minimal Express-style request the landing negotiation reads. */
interface LandingRequest {
  accepts?: ((types: string[]) => string | false) | undefined;
  headers?: { accept?: unknown; cookie?: string | null } | undefined;
  query?: { format?: unknown } | undefined;
}

/** Minimal Express-style response the landing writes to. */
interface LandingResponse {
  send: (body: string) => void;
  setHeader: (name: string, value: string) => void;
}

interface LandingOptions {
  consoleOrigin?: string | null;
  env?: NodeJS.ProcessEnv;
  providerName: string;
  referenceRevision: string;
  role: string;
}

/**
 * Resolve the operator console origin to advertise on the landing page, or
 * null when no console address is known to serve this visitor (the page then
 * omits the link rather than guessing one).
 *
 * Which address serves the console, by layout (the same rule
 * `consentConsoleUrl` in routes/as-authorize.ts already applies):
 *   - Desktop install with a held public route: the console answers at the
 *     route's published origin. `heldRoutePublicOrigin` (metadata.ts) reads
 *     that from the reachability request context, which only names a route
 *     this server holds and the request actually arrived for — no Host or
 *     X-Forwarded-Host header is parsed here, so a forged Host cannot change
 *     the printed link. It overrides a loopback-only configured address.
 *   - Composed deployment: `PDPP_REFERENCE_ORIGIN` (else `CONSOLE_PUBLIC_URL`)
 *     is the configured browser/console origin; a non-loopback value is
 *     printed as configured.
 *   - Bare reference server / loopback-only configuration: there is no
 *     public console address. A loopback link is printed only for a request
 *     proven to come from this device (`provenLocal` in the reachability
 *     context); a remote visitor gets no console link at all. With nothing
 *     configured, a proven-local request keeps the bare-default
 *     `http://localhost:3002` developer link.
 */
export function resolveConsoleOriginForLanding({
  consoleOrigin,
  env = process.env,
  req,
}: {
  consoleOrigin?: string | null | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  req?: LandingRequest | undefined;
} = {}): string | null {
  const configured = [consoleOrigin, env.PDPP_REFERENCE_ORIGIN, env.CONSOLE_PUBLIC_URL]
    .map((value) => value?.trim())
    .find((value) => value);
  const configuredOrigin = configured ? parseHttpOrigin(configured) : null;
  if (req) {
    const heldOrigin = heldRoutePublicOrigin(
      req as Parameters<typeof heldRoutePublicOrigin>[0],
      configuredOrigin
    );
    if (heldOrigin) {
      return heldOrigin;
    }
  }
  if (configuredOrigin && !isLoopbackOrigin(configuredOrigin)) {
    return configuredOrigin;
  }
  const provenLocal = req
    ? getReachabilityRequestContext(req as Parameters<typeof getReachabilityRequestContext>[0])?.provenLocal ===
      true
    : false;
  if (!provenLocal) {
    return null;
  }
  return configuredOrigin ?? DEFAULT_REFERENCE_BROWSER_ORIGIN;
}

function parseHttpOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

function isLoopbackOrigin(origin: string): boolean {
  const { hostname } = new URL(origin);
  return isThisDeviceHost(hostname) || hostname === "0.0.0.0";
}

function renderRootLanding({
  role,
  providerName,
  referenceRevision,
  consoleOrigin,
  themeChoice = "system",
}: {
  role: string;
  providerName: string;
  referenceRevision: string;
  consoleOrigin: string | null;
  themeChoice?: string;
}): string {
  const isAs = role === "authorization_server";
  const roleLabel = isAs ? "Authorization Server" : "Resource Server";
  const wellKnownPath = isAs ? "/.well-known/oauth-authorization-server" : "/.well-known/oauth-protected-resource";
  const wellKnownLabel = isAs ? "oauth-authorization-server" : "oauth-protected-resource";

  const intro = renderPageIntro({
    eyebrow: `PDPP reference · ${roleLabel}`,
    lede: consoleOrigin
      ? "You are looking at the bare reference server. Operator UIs live on the console origin below; " +
        "discovery JSON is available at the well-known endpoints."
      : "You are looking at the bare reference server. Discovery JSON is available at the well-known endpoints.",
    title: providerName,
  });

  const facts = renderSurface({
    ariaLabel: "Reference facts",
    // The item objects use `key` (not the `KeyValueListItem.label` the hosted-ui
    // contract declares). This is the exact shape the JS module has always
    // passed; a types-only migration preserves the emitted HTML byte-for-byte,
    // so the array is passed through as-is rather than reshaped.
    children: renderKeyValueList([
      { key: "Role", value: roleLabel },
      { key: "Provider", value: providerName },
      { key: "Reference revision", value: referenceRevision },
      {
        key: "Discovery JSON",
        value: `<code><a href="${wellKnownPath}">${wellKnownLabel}</a></code>`,
      },
      ...(consoleOrigin
        ? [
            {
              key: "Operator console",
              value: `<code><a href="${consoleOrigin}/">${consoleOrigin}/</a></code>`,
            },
          ]
        : []),
    ] as unknown as Parameters<typeof renderKeyValueList>[0]),
    surface: "protocol",
  });

  const guidance = renderSurface({
    ariaLabel: "Next steps",
    children: `
      <p class="pdpp-body">
        JSON clients receive the discovery index unchanged — re-request this URL with
        <code>Accept: application/json</code>.
      </p>
      ${
        consoleOrigin
          ? `<p class="pdpp-body">
        Browsers should use the operator console for run, schedule, grant, and connector surfaces.
        The console origin shown above is taken from <code>PDPP_REFERENCE_ORIGIN</code>; override it
        per deployment if your console lives elsewhere.
      </p>`
          : ""
      }
    `,
  });

  return renderHostedDocument({
    body: `${intro}\n${facts}\n${guidance}`,
    providerName,
    themeChoice,
    title: `${providerName} · PDPP ${roleLabel}`,
  });
}

/**
 * Express-style negotiation: serve HTML to browsers, fall through to JSON
 * for JSON-shaped clients (existing discovery contract).
 *
 * Caller pattern:
 *   if (servedRootLandingIfBrowser(req, res, {...})) return;
 *   res.json(executeAsDiscoveryIndex(...));
 *
 * Negotiation rules:
 *   - explicit `?format=json` → JSON path (caller proceeds).
 *   - `Accept` containing `application/json` → JSON path.
 *   - Otherwise, if the client explicitly prefers HTML (`Accept: text/html`),
 *     render the landing page and return true.
 *   - No Accept header or `Accept: *\/*` → JSON (preserves the existing
 *     default for tooling and curl-like probes).
 */
export function servedRootLandingIfBrowser(
  req: LandingRequest,
  res: LandingResponse,
  options: LandingOptions
): boolean {
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const role = options.role;
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const providerName = options.providerName;
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const referenceRevision = options.referenceRevision;

  if (req.query && req.query.format === "json") {
    return false;
  }

  // `req.accepts` is added by Express. When the client explicitly asks for
  // JSON (or sends no Accept header), keep the existing JSON contract.
  const accept = req.headers?.accept;
  if (typeof accept !== "string" || accept.length === 0) {
    return false;
  }
  if (accept === "*/*") {
    return false;
  }

  // `req.accepts(['html', 'json'])` returns the best match the client
  // declared. We only want to switch to HTML when the client prefers it.
  let best: string | false | null = null;
  if (typeof req.accepts === "function") {
    best = req.accepts(["html", "json"]);
  } else if (ACCEPTS_HTML_PATTERN.test(accept)) {
    // Conservative fallback when running outside Express.
    best = "html";
  } else if (ACCEPTS_JSON_PATTERN.test(accept)) {
    best = "json";
  }
  if (best !== "html") {
    return false;
  }

  const consoleOrigin = resolveConsoleOriginForLanding({
    consoleOrigin: options.consoleOrigin,
    env: options.env,
    req,
  });
  const themeChoice = readHostedThemeChoiceFromCookieHeader(req.headers?.cookie);
  const html = renderRootLanding({
    consoleOrigin,
    providerName,
    referenceRevision,
    role,
    themeChoice,
  });

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.send(html);
  return true;
}

export const __testOnly = {
  renderRootLanding,
};
