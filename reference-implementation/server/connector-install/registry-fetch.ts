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

import { AsyncLocalStorage } from "node:async_hooks";
import http from "node:http";
import https from "node:https";
import { isIP, isIPv6 } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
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
const IPV6_BRACKETS = /^\[|\]$/g;

/** What the person can do about a refusal differs, so each of these has its own code. */
export type DownloadRefusalCode =
  /** The registry's own name resolves to an address that is not public: the network the person is on. */
  | "connector_download_address_refused"
  | "connector_download_proxy_sign_in"
  /** The download was sent somewhere it may not go. */
  | "connector_download_refused";

export class ConnectorDownloadRefused extends Error {
  readonly code: DownloadRefusalCode;
  constructor(what: string, code: DownloadRefusalCode = "connector_download_refused") {
    super(`Connector download refused: ${what}.`);
    this.name = "ConnectorDownloadRefused";
    this.code = code;
  }
}

const PROXY_SIGN_IN = "the configured proxy needs a sign-in, and no stored sign-in is sent while downloading a connector";

/**
 * The requests of one operation: reading the list, or checking and installing one package. Core refuses a declaration
 * whole when any check fails, so the first refusal ends the operation. Every later request fails with it, the installer
 * core's waits between attempts are cut, and `run` throws it even where the core went on and reported success.
 */
export function downloadOperation(baseFetch: typeof fetch) {
  let refused: ConnectorDownloadRefused | undefined;
  const throwIfRefused = () => {
    if (refused) {
      throw refused;
    }
  };
  const operationFetch: typeof fetch = async (input, init) => {
    throwIfRefused();
    try {
      return await baseFetch(input, init);
    } catch (error) {
      if (error instanceof ConnectorDownloadRefused) {
        refused ??= error;
      }
      throw refused ?? error;
    }
  };
  return {
    fetch: operationFetch,
    /** Passed to the installer core, whose retry loop waits through this. */
    retryOptions: {
      sleep: async (milliseconds: number) => {
        throwIfRefused();
        await delay(milliseconds);
      },
    },
    async run<T>(work: () => Promise<T>): Promise<T> {
      try {
        const result = await work();
        throwIfRefused();
        return result;
      } catch (error) {
        throw refused ?? error;
      }
    },
  };
}

export interface RegistryFetchOptions {
  /** TLS settings for the registry connection; tests name their own certificate authority here. */
  readonly tls?: tls.ConnectionOptions;
  readonly isAllowedAddress?: (address: string) => boolean;
  readonly proxyFor?: (url: URL) => URL | null;
  /** How long a forward proxy has to open a tunnel, and then the TLS handshake through it has again. */
  readonly proxyWaitMs?: number;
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

/** The signal of the request a connection is being opened for, so that abandoning it also closes a half-made tunnel. */
const dialingFor = new AsyncLocalStorage<AbortSignal>();

/**
 * Dial through a forward proxy by asking it for the checked address, not the host name, so the proxy cannot choose
 * where the connection goes. TLS still authenticates the host name, and an HTTPS proxy its own name.
 */
function tunnelThrough(proxy: URL, tlsOptions: tls.ConnectionOptions, waitMs: number): ReturnType<typeof buildConnector> {
  const proxyHost = proxy.hostname.replace(IPV6_BRACKETS, "");
  const secureProxy = proxy.protocol === "https:";
  return (options, done) => {
    // The dialer tries its next address from inside this callback; bound, that attempt still sees the request's signal.
    const callback = AsyncLocalStorage.bind(done);
    const port = options.port || "443";
    const authority = `${isIPv6(options.hostname) ? `[${options.hostname}]` : options.hostname}:${port}`;
    const signal = dialingFor.getStore();
    if (signal?.aborted) {
      // The dialer goes on to the next address after an abandoned one.
      callback(new Error("The download was abandoned."), null);
      return;
    }
    const request = (secureProxy ? https : http).request({
      // Not the global agent: with the environment switch on, that one would proxy this request again.
      agent: false,
      // Without this, Node takes the proxy's server name from the Host header, which names the destination.
      ...(secureProxy ? { ...(tlsOptions.ca ? { ca: tlsOptions.ca } : {}), servername: isIP(proxyHost) ? "" : proxyHost } : {}),
      headers: { host: authority },
      host: proxyHost,
      method: "CONNECT",
      path: authority,
      port: proxy.port || (secureProxy ? 443 : 80),
    });
    let opening: { destroy: (error?: Error) => void } = request;
    const abandon = (why: string) => opening.destroy(new Error(why));
    let timer = setTimeout(abandon, waitMs, "The proxy did not answer.");
    const onAbort = () => abandon("The download was abandoned.");
    signal?.addEventListener("abort", onAbort, { once: true });
    let settled = false;
    const settle = (error: Error | null, socket: tls.TLSSocket | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error) {
        callback(error, null);
      } else {
        callback(null, socket as tls.TLSSocket);
      }
    };
    request.once("connect", (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        settle(
          response.statusCode === 407
            ? new ConnectorDownloadRefused(PROXY_SIGN_IN, "connector_download_proxy_sign_in")
            : new Error(`The proxy answered ${response.statusCode} to a connection request.`),
          null
        );
        return;
      }
      const secured = tls.connect({
        ...tlsOptions,
        ALPNProtocols: ["http/1.1"],
        ...(options.servername ? { servername: options.servername } : {}),
        socket,
      });
      opening = secured;
      clearTimeout(timer);
      timer = setTimeout(abandon, waitMs, "The connection through the proxy did not complete.");
      const fail = (error: Error) => {
        socket.destroy();
        settle(error, null);
      };
      secured.once("error", fail);
      secured.once("secureConnect", () => {
        secured.removeListener("error", fail);
        settle(null, secured);
      });
    });
    request.once("error", (error) => settle(error, null));
    request.end();
  };
}

export function createRegistryFetch({
  tls: tlsOptions,
  isAllowedAddress = isGlobalUnicastAddress,
  proxyFor = environmentProxy,
  proxyWaitMs = PROXY_WAIT_MS,
  resolveDns,
}: RegistryFetchOptions = {}): typeof fetch {
  const checkedAddresses = async (hostname: string): Promise<string[]> => {
    const name = hostname.replace(IPV6_BRACKETS, "");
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
      throw new ConnectorDownloadRefused(
        `${name} resolves to ${resolved.address}, which is not a public address`,
        "connector_download_address_refused"
      );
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
        dial = tunnelThrough(proxy, tlsOptions ?? {}, proxyWaitMs);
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
      throw new ConnectorDownloadRefused(PROXY_SIGN_IN, "connector_download_proxy_sign_in");
    }
    try {
      const dispatcher = dispatcherThrough(proxy);
      return await dialingFor.run(signal, () =>
        fetch(url, { credentials: "omit", dispatcher, headers, redirect: "manual", signal } as unknown as RequestInit)
      );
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
      const response = await sendOnce(url, headers, request.signal).catch((error: unknown) => {
        // A redirect target that is not public is the download being sent astray, not the person's network.
        if (redirects > 0 && error instanceof ConnectorDownloadRefused && error.code === "connector_download_address_refused") {
          throw new ConnectorDownloadRefused(error.message.slice("Connector download refused: ".length, -1));
        }
        throw error;
      });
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
