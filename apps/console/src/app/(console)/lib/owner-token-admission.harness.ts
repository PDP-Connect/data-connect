// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Shared harness for the `owner-token-admission.*.test.ts` files.
 *
 * It runs the REAL console modules (`owner-token.ts`, the app-config client,
 * the desktop-settings Server Actions) against a REAL reference server
 * started in-process. Only the Next.js request boundary is substituted:
 * `next/headers` reads the current request's cookie from an
 * AsyncLocalStorage store (as Next's own request store does),
 * `next/navigation`'s `redirect()` throws a recognizable signal, and
 * `server-only` is emptied. Each topology lives in its own test file because
 * `owner-token.ts` reads `PDPP_OWNER_PASSWORD` once, at import.
 *
 * Needs `--experimental-test-module-mocks` (the console `test` script passes
 * it). The reference server's app-config store writes under `$HOME`, so this
 * harness points `HOME` at a scratch directory before the server starts.
 */

import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type test from "node:test";

export const OWNER_PASSWORD = "synthetic-owner-password-for-tests";
export const OWNER_SESSION_COOKIE = "pdpp_owner_session";

interface RequestContext {
  readonly cookie: string | null;
  readonly csrf: string | null;
  /** The headers the request arrived with at the console, as Next hands them to server code. */
  readonly incoming: Record<string, string>;
  readonly renderCache: Map<unknown, unknown>;
}

/** A browser on this device reaching the console at its local address. */
export const LOCAL_CONSOLE_REQUEST: Readonly<Record<string, string>> = { host: "localhost" };

const requestStore = new AsyncLocalStorage<RequestContext>();

export class RedirectSignal extends Error {
  readonly url: string;
  constructor(url: string) {
    super(`NEXT_REDIRECT ${url}`);
    this.url = url;
  }
}

/**
 * Run `fn` as one incoming browser request carrying `cookie` (or none), and `csrf` when the browser holds one.
 * `incoming` is the request's headers as the console received them; the default is this device's own browser.
 */
export function asRequest<T>(
  cookie: string | null,
  fn: () => Promise<T>,
  csrf: string | null = null,
  incoming: Readonly<Record<string, string>> = LOCAL_CONSOLE_REQUEST
): Promise<T> {
  return requestStore.run({ cookie, csrf, incoming: { ...incoming }, renderCache: new Map() }, fn);
}

export function installNextRequestMocks(t: typeof test, { renderCache = false } = {}): void {
  assert.equal(
    typeof t.mock.module,
    "function",
    "run with --experimental-test-module-mocks (pnpm --dir apps/console test passes it)"
  );
  if (renderCache) {
    // React's cache is a passthrough outside an RSC render. Give zero-argument
    // cache calls the same request lifetime as the mocked Next headers.
    t.mock.module("react", {
      namedExports: {
        cache(fn: (...args: unknown[]) => unknown) {
          return (...args: unknown[]) => {
            const requestCache = requestStore.getStore()?.renderCache;
            if (!requestCache || args.length > 0) return fn(...args);
            if (!requestCache.has(fn)) requestCache.set(fn, fn());
            return requestCache.get(fn);
          };
        },
      },
    });
  }
  t.mock.module("server-only", { namedExports: {} });
  t.mock.module("next/headers", {
    namedExports: {
      cookies: async () => ({
        get(name: string) {
          const request = requestStore.getStore();
          const cookie = name === OWNER_SESSION_COOKIE ? request?.cookie : name === "pdpp_owner_csrf" ? request?.csrf : null;
          return cookie ? { name, value: cookie } : undefined;
        },
      }),
      headers: async () => new Headers(requestStore.getStore()?.incoming ?? LOCAL_CONSOLE_REQUEST),
    },
  });
  t.mock.module("next/navigation", {
    namedExports: {
      redirect(url: string): never {
        throw new RedirectSignal(url);
      },
    },
  });
}

/** Records every outbound request so tests can prove which server was consulted. */
export function recordFetches(): { calls: string[]; restore: () => void } {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    return original(input, init);
  };
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

interface StartedReference {
  asUrl: string;
  /** The client a token was issued to, read by the reference server's introspection. */
  clientIdOf: (token: string) => Promise<string | null | undefined>;
  rsUrl: string;
  stop: () => Promise<void>;
}

interface CloseableServer {
  close: (cb: () => void) => void;
  closeAllConnections: () => void;
}

/**
 * Start a real reference AS+RS on loopback ephemeral ports and point the
 * console topology (`PDPP_AS_URL` / `PDPP_RS_URL`) at it. Call before the
 * console modules are imported.
 */
export async function startReference(opts: Record<string, unknown>): Promise<StartedReference> {
  const home = await mkdtemp(join(tmpdir(), "owner-token-admission-"));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  // Keep the server's own files (instance identity, recovery state) in this run's folder, not in `data/`
  // under the current directory, where a test run would leave a private key in the working tree.
  const previousDataDir = process.env.PDPP_DATA_DIR;
  if (previousDataDir === undefined) {
    process.env.PDPP_DATA_DIR = join(home, "data");
  }
  // Non-literal specifiers keep the reference server out of the console's
  // type-check program; it is type-checked under its own tsconfig.
  const serverDir: string = "../../../../../../reference-implementation/server";
  const { startServer } = (await import(`${serverDir}/index.ts`)) as {
    startServer: (opts: Record<string, unknown>) => Promise<unknown>;
  };
  const { closeDb } = (await import(`${serverDir}/db.ts`)) as { closeDb: () => void };
  const { introspect } = (await import(`${serverDir}/auth.ts`)) as {
    introspect: (token: string) => Promise<{ client_id?: string | null }>;
  };
  const server = (await startServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0, ...opts })) as {
    asPort: number;
    asServer: CloseableServer;
    rsPort: number;
    rsServer: CloseableServer;
    schedulerManager?: { stop?: () => void };
    abortStartupBackfill?: (reason: string) => void;
  };
  const asUrl = `http://127.0.0.1:${server.asPort}`;
  const rsUrl = `http://127.0.0.1:${server.rsPort}`;
  process.env.PDPP_AS_URL = asUrl;
  process.env.PDPP_RS_URL = rsUrl;
  return {
    asUrl,
    clientIdOf: async (token) => (await introspect(token)).client_id,
    rsUrl,
    async stop() {
      server.schedulerManager?.stop?.();
      server.abortStartupBackfill?.("test shutdown");
      for (const srv of [server.asServer, server.rsServer]) {
        srv.closeAllConnections();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
      closeDb();
      process.env.HOME = previousHome;
      if (previousDataDir === undefined) {
        delete process.env.PDPP_DATA_DIR;
      }
      await rm(home, { force: true, recursive: true });
    },
  };
}

function getSetCookies(resp: Response): string[] {
  if (typeof resp.headers.getSetCookie === "function") {
    return resp.headers.getSetCookie();
  }
  const single = resp.headers.get("set-cookie");
  return single ? [single] : [];
}

function findCookiePair(setCookies: readonly string[], name: string): string | null {
  for (const header of setCookies) {
    const pair = header.split(";", 1)[0] ?? "";
    if (pair.startsWith(`${name}=`)) {
      return pair;
    }
  }
  return null;
}

function csrfField(html: string): string {
  const match = html.match(/<input type="hidden" name="_csrf" value="([^"]+)"\s*\/>/);
  assert.ok(match?.[1], "login page must include a CSRF field");
  return match[1];
}

/** Issue a session cookie value through the real AS login route. */
export async function issueSessionCookie(asUrl: string, password: string, signInName?: string): Promise<string> {
  const loginPage = await fetch(`${asUrl}/owner/login`, { headers: { Accept: "text/html" }, redirect: "manual" });
  const csrfCookie = findCookiePair(getSetCookies(loginPage), "pdpp_owner_csrf");
  const body = new URLSearchParams({
    _csrf: csrfField(await loginPage.text()),
    password,
    return_to: "/",
    ...(signInName ? { signInName } : {}),
  });
  const login = await fetch(`${asUrl}/owner/login`, {
    body: body.toString(),
    headers: {
      Accept: "text/html",
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: csrfCookie ?? "",
    },
    method: "POST",
    redirect: "manual",
  });
  assert.equal(login.status, 302);
  const sessionCookie = findCookiePair(getSetCookies(login), OWNER_SESSION_COOKIE);
  assert.ok(sessionCookie, "login must issue an owner session cookie");
  return sessionCookie.slice(`${OWNER_SESSION_COOKIE}=`.length);
}

export function isLoginRedirect(err: unknown): boolean {
  return err instanceof RedirectSignal && err.url.startsWith("/owner/login");
}
