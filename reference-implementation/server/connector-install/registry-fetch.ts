// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The `fetch` every connector package download goes through. A package carries the source's declaration, so each
 * request here is a declaration retrieval (Core section 5, "Declaration acceptance"): HTTPS only, no ambient
 * credentials, every redirect checked, and each connection only to an address checked right before it. Connections
 * are reused, so the check runs once per connection, not once per request.
 *
 * The installer core sends all of its requests (token, manifest, signature, blob) through the `fetch` it is given.
 * The only credential on them is the anonymous pull token the registry itself issued during the same download.
 */

import http from "node:http";
import https from "node:https";
import { isIPv6 } from "node:net";
import tls from "node:tls";
import { buildConnector } from "undici";
import {
  createCheckedDispatcher,
  type DnsLookupAll,
  isGlobalUnicastAddress,
  resolveAllowedAddresses,
} from "../ssrf-guard.ts";

const MAX_REDIRECTS = 5;
/** A CDN can answer with more addresses than the pinned dialer tries; all of them are still checked. */
const MAX_ADDRESSES = 32;
const PROXY_WAIT_MS = 10_000;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
/** A redirect is followed only where the request already names the digest its answer is checked against. */
const DIGEST_REQUEST = /\/(?:blobs|manifests)\/sha256:[0-9a-f]{64}$/;
const CREDENTIAL_HEADERS = ["authorization", "cookie", "proxy-authorization"];
const LIST_SEPARATOR = /[\s,]+/;
const REFUSAL = /Connector download refused: (.*?)\.(?=$|;)/;

export class ConnectorDownloadRefused extends Error {
  readonly code = "connector_download_refused";
  constructor(what: string) {
    super(`Connector download refused: ${what}.`);
    this.name = "ConnectorDownloadRefused";
  }
}

/**
 * The installer core keeps a failed request's words but not its error, and reports it as a registry it could not
 * reach. A refusal is recognised by its words and restored, so it is never shown as "you are offline".
 */
export function throwDownloadRefusal(error: unknown): never {
  const refused = error instanceof Error ? REFUSAL.exec(error.message)?.[1] : undefined;
  throw refused ? new ConnectorDownloadRefused(refused) : error;
}

export interface RegistryFetchOptions {
  /** TLS settings for the registry connection; tests name their own certificate authority here. */
  readonly tls?: tls.ConnectionOptions;
  readonly isAllowedAddress?: (address: string) => boolean;
  readonly proxyFor?: (url: URL) => URL | null;
  readonly resolveDns?: DnsLookupAll;
}

/**
 * The forward proxy an operator switched on for this process (`NODE_USE_ENV_PROXY` or `--use-env-proxy` with
 * `HTTPS_PROXY`), which Node's own `fetch` would use. A proxy variable without the switch is ignored, as by Node.
 */
export function environmentProxy(
  url: URL,
  env: NodeJS.ProcessEnv = process.env,
  execArgv: readonly string[] = process.execArgv
): URL | null {
  const switchedOn =
    env.NODE_USE_ENV_PROXY === "1" ||
    execArgv.includes("--use-env-proxy") ||
    Boolean(env.NODE_OPTIONS?.includes("--use-env-proxy"));
  const value = env.https_proxy || env.HTTPS_PROXY;
  if (!(switchedOn && value)) {
    return null;
  }
  const exempt = (env.no_proxy || env.NO_PROXY || "").split(LIST_SEPARATOR).filter(Boolean);
  const host = url.hostname.toLowerCase();
  const isExempt = exempt.some((entry) => {
    const name = entry.toLowerCase().replace(/^\*?\./, "");
    return entry === "*" || host === name || host.endsWith(`.${name}`);
  });
  return isExempt ? null : new URL(value);
}

/**
 * Dial through a forward proxy by asking it for the checked address, not the host name, so the proxy cannot choose
 * where the connection goes. TLS still authenticates the host name.
 */
function tunnelThrough(proxy: URL, tlsOptions: tls.ConnectionOptions): ReturnType<typeof buildConnector> {
  return (options, callback) => {
    const port = options.port || "443";
    const authority = `${isIPv6(options.hostname) ? `[${options.hostname}]` : options.hostname}:${port}`;
    const request = (proxy.protocol === "https:" ? https : http).request({
      // Not the global agent: with the environment switch on, that one would proxy this request again.
      agent: false,
      headers: { host: authority },
      host: proxy.hostname,
      method: "CONNECT",
      path: authority,
      port: proxy.port || (proxy.protocol === "https:" ? 443 : 80),
      timeout: PROXY_WAIT_MS,
    });
    request.once("connect", (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        callback(new Error(`The proxy answered ${response.statusCode} to a connection request.`), null);
        return;
      }
      const secured = tls.connect({
        ...tlsOptions,
        ALPNProtocols: ["http/1.1"],
        ...(options.servername ? { servername: options.servername } : {}),
        socket,
      });
      const fail = (error: Error) => callback(error, null);
      secured.once("error", fail);
      secured.once("secureConnect", () => {
        secured.removeListener("error", fail);
        callback(null, secured);
      });
    });
    request.once("timeout", () => request.destroy(new Error("The proxy did not answer.")));
    request.once("error", (error) => callback(error, null));
    request.end();
  };
}

export function createRegistryFetch({
  tls: tlsOptions,
  isAllowedAddress = isGlobalUnicastAddress,
  proxyFor = environmentProxy,
  resolveDns,
}: RegistryFetchOptions = {}): typeof fetch {
  const checkedAddresses = async (hostname: string): Promise<string[]> => {
    const name = hostname.replace(/^\[|\]$/g, "");
    const resolved = await resolveAllowedAddresses(name, {
      ...(resolveDns ? { dnsLookupImpl: resolveDns } : {}),
      isGlobalUnicastAddressImpl: isAllowedAddress,
      maxAddresses: MAX_ADDRESSES,
    });
    if (resolved.ok) {
      // IPv4 first: the pinned dialer tries addresses in turn, and a host without IPv6 should not wait on it.
      return resolved.addresses.sort((left, right) => Number(isIPv6(left)) - Number(isIPv6(right)));
    }
    if (resolved.kind === "forbidden_address") {
      throw new ConnectorDownloadRefused(`${name} resolves to ${resolved.address}, which is not a public address`);
    }
    if (resolved.kind === "too_many_addresses") {
      throw new ConnectorDownloadRefused(`${name} resolves to ${resolved.count} addresses, too many to check`);
    }
    throw Object.assign(new Error(`Could not resolve ${name}.`), { code: "ENOTFOUND" });
  };

  const dispatchers = new Map<string, ReturnType<typeof createCheckedDispatcher>>();
  const dispatcherThrough = (proxy: URL | null) => {
    const key = proxy?.href ?? "";
    let dispatcher = dispatchers.get(key);
    if (!dispatcher) {
      let dial: ReturnType<typeof buildConnector> | undefined;
      if (proxy) {
        dial = tunnelThrough(proxy, tlsOptions ?? {});
      } else if (tlsOptions) {
        dial = buildConnector(tlsOptions as buildConnector.BuildOptions);
      }
      dispatcher = createCheckedDispatcher(checkedAddresses, dial);
      dispatchers.set(key, dispatcher);
    }
    return dispatcher;
  };

  /** One request: check the URL, send it on a checked connection, follow nothing. */
  const sendOnce = async (url: URL, headers: Headers, signal: AbortSignal): Promise<Response> => {
    if (url.protocol !== "https:") {
      throw new ConnectorDownloadRefused(`${url.protocol}//${url.host} is not an HTTPS address`);
    }
    if (url.username || url.password) {
      throw new ConnectorDownloadRefused(`the address of ${url.host} carries a user name or password`);
    }
    const proxy = proxyFor(url);
    if (proxy?.username || proxy?.password) {
      throw new ConnectorDownloadRefused(
        "the configured proxy needs a sign-in, and no stored sign-in is sent while downloading a connector"
      );
    }
    try {
      return await fetch(url, {
        credentials: "omit",
        dispatcher: dispatcherThrough(proxy),
        headers,
        redirect: "manual",
        signal,
      } as unknown as RequestInit);
    } catch (error) {
      // `fetch` wraps what the connector threw; the refusal's own words are the ones to report.
      const cause = (error as Error).cause;
      throw cause instanceof ConnectorDownloadRefused ? cause : error;
    }
  };

  return async (input, init) => {
    const request = new Request(input, init);
    if (request.method !== "GET") {
      throw new ConnectorDownloadRefused(`a ${request.method} request is not a download`);
    }
    const headers = new Headers(request.headers);
    const requested = new URL(request.url);
    let url = requested;
    for (let redirects = 0; ; redirects += 1) {
      const response = await sendOnce(url, headers, request.signal);
      if (request.redirect === "manual" || !REDIRECT_STATUS.has(response.status)) {
        return response;
      }
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (redirects >= MAX_REDIRECTS) {
        throw new ConnectorDownloadRefused(`${requested.host} redirected more than ${MAX_REDIRECTS} times`);
      }
      if (!DIGEST_REQUEST.test(requested.pathname)) {
        throw new ConnectorDownloadRefused(`${requested.host} redirected a request whose content no digest fixes`);
      }
      if (!location) {
        throw new ConnectorDownloadRefused(`${url.host} redirected without saying where`);
      }
      const next = new URL(location, url);
      if (next.origin !== url.origin) {
        // The registry's token is for the registry; it never reaches the host a redirect names.
        for (const name of CREDENTIAL_HEADERS) {
          headers.delete(name);
        }
      }
      url = next;
    }
  };
}

export const registryFetch: typeof fetch = createRegistryFetch();
