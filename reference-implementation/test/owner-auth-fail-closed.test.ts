// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * requireOwnerSession fail-closed behavior (security audit S-1, lane A1).
 *
 * Before the fix, `requireOwnerSession` did `if (!enabled) next()` — an unset
 * PDPP_OWNER_PASSWORD silently opened every protected owner route. Now the
 * disabled-auth branch only falls through when the host says so
 * (`allowUnauthenticatedWhenDisabled`); otherwise it fails closed (401 JSON /
 * login redirect). These tests drive the middleware directly with a tiny
 * request/response shim — the same fabrication style the module documents.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { createOwnerAuthPlaceholder, type OwnerAuthPlaceholder } from "../server/owner-auth.ts";
import { createEphemeralInstanceIdentity } from "../server/instance-identity.ts";
import { createPeopleStore, type PersonRecord } from "../server/stores/people-store.ts";

const ephemeralIdentity = createEphemeralInstanceIdentity();

interface TestAuthRequestHeaders {
  accept?: string;
}

interface TestAuthRequest {
  headers: TestAuthRequestHeaders;
  method: string;
  originalUrl: string;
  url: string;
}

interface TestAuthResponseJsonBody {
  error?: { code?: string };
}

type TestAuthResponseBody = TestAuthResponseJsonBody | string | null;

interface TestAuthResponse {
  _sent: boolean;
  body: TestAuthResponseBody;
  end: () => void;
  getHeader: (name: string) => string | string[] | undefined;
  headers: Record<string, string | string[]>;
  json: (body: TestAuthResponseJsonBody) => TestAuthResponse;
  redirect: (url: string) => void;
  redirectedTo: string | null;
  send: (body: string) => TestAuthResponse;
  sendNotFound: () => TestAuthResponse;
  setHeader: (name: string, value: string | string[]) => TestAuthResponse;
  status: (code: number) => TestAuthResponse;
  statusCode: number;
}

function makeReqRes({ accept }: { accept?: string } = {}): { req: TestAuthRequest; res: TestAuthResponse } {
  const res: TestAuthResponse = {
    _sent: false,
    body: null,
    end() {
      this._sent = true;
    },
    getHeader(name) {
      return this.headers[name.toLowerCase()];
    },
    headers: {},
    json(body) {
      this.body = body;
      this._sent = true;
      return this;
    },
    redirect(url) {
      this.redirectedTo = url;
      this._sent = true;
    },
    redirectedTo: null,
    send(body) {
      this.body = body;
      this._sent = true;
      return this;
    },
    sendNotFound() {
      this.statusCode = 404;
      this._sent = true;
      return this;
    },
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    statusCode: 200,
  };
  const req: TestAuthRequest = {
    headers: accept ? { accept } : {},
    method: "GET",
    originalUrl: "/_ref/connectors",
    url: "/_ref/connectors",
  };
  return { req, res };
}

async function runRequireOwnerSession(
  auth: OwnerAuthPlaceholder,
  opts?: { accept?: string }
): Promise<{ req: TestAuthRequest; res: TestAuthResponse; nextCalled: boolean }> {
  const { req, res } = makeReqRes(opts);
  let nextCalled = false;
  await auth.requireOwnerSession(req, res, () => {
    nextCalled = true;
  });
  return { nextCalled, req, res };
}

// ── disabled + NOT allowed (hosted defense-in-depth) → fail closed ───────────
test("disabled auth + allowUnauthenticatedWhenDisabled=false → JSON caller gets 401, no next()", async () => {
  const auth = createOwnerAuthPlaceholder({
    instanceIdentity: () => ephemeralIdentity,
    allowUnauthenticatedWhenDisabled: false,
    password: null,
  });
  assert.equal(auth.enabled, true, "fail-closed posture keeps the auth gate active before setup claim");
  const { res, nextCalled } = await runRequireOwnerSession(auth, { accept: "application/json" });
  assert.equal(nextCalled, false, "must NOT fall through to the protected handler");
  assert.equal(res.statusCode, 401, "unauthenticated owner route returns 401");
  const jsonBody = typeof res.body === "object" ? res.body : null;
  assert.equal(jsonBody?.error?.code, "owner_session_required");
});

test("disabled auth + allowUnauthenticatedWhenDisabled=false → HTML caller redirects to /owner/login", async () => {
  const auth = createOwnerAuthPlaceholder({
    instanceIdentity: () => ephemeralIdentity,
    allowUnauthenticatedWhenDisabled: false,
    password: null,
  });
  const { res, nextCalled } = await runRequireOwnerSession(auth, { accept: "text/html" });
  assert.equal(nextCalled, false);
  assert.ok(res.redirectedTo?.startsWith("/owner/login?return_to="), "browser redirected to login");
});

// ── disabled + allowed (local-dev / override) → open fall-through preserved ──
test("disabled auth + allowUnauthenticatedWhenDisabled=true → a request from this device falls through (local-dev convenience)", async () => {
  const auth = createOwnerAuthPlaceholder({
    instanceIdentity: () => ephemeralIdentity,
    allowUnauthenticatedWhenDisabled: true,
    isFromThisDevice: () => true,
    password: null,
  });
  const { res, nextCalled } = await runRequireOwnerSession(auth, { accept: "application/json" });
  assert.equal(nextCalled, true, "local-dev open behavior preserved");
  assert.equal(res._sent, false, "no response written when falling through");
});

test("with no locality answer wired, the open posture admits nobody as the owner", async () => {
  // A wiring that leaves out isFromThisDevice must not count every request as this device.
  const auth = createOwnerAuthPlaceholder({ instanceIdentity: () => ephemeralIdentity, password: null });
  const { res, nextCalled } = await runRequireOwnerSession(auth, { accept: "application/json" });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
  const jsonBody = typeof res.body === "object" ? res.body : null;
  assert.equal(jsonBody?.error?.code, "local_requests_only");
});

// ── enabled (password set) → always requires a session regardless of flag ────
test("enabled auth + no session → 401 even when allowUnauthenticatedWhenDisabled=true", async () => {
  const auth = createOwnerAuthPlaceholder({
    instanceIdentity: () => ephemeralIdentity,
    allowUnauthenticatedWhenDisabled: true,
    password: "secret",
  });
  assert.equal(auth.enabled, true);
  const { res, nextCalled } = await runRequireOwnerSession(auth, { accept: "application/json" });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  const jsonBody = typeof res.body === "object" ? res.body : null;
  assert.equal(jsonBody?.error?.code, "owner_session_required");
});

// ── GET /owner/session follows the same decision ─────────────────────────────
function ownerSessionRoute(auth: OwnerAuthPlaceholder): (req: TestAuthRequest, res: TestAuthResponse) => unknown {
  const routes = new Map<string, (req: TestAuthRequest, res: TestAuthResponse) => unknown>();
  auth.attachRoutes({
    get: (path, handler) => routes.set(`GET ${path}`, handler as never),
    post: (path, handler) => routes.set(`POST ${path}`, handler as never),
  });
  const route = routes.get("GET /owner/session");
  assert.ok(route, "GET /owner/session is attached");
  return route;
}

test("GET /owner/session: disabled auth that fails closed answers 401, not 204", async () => {
  const route = ownerSessionRoute(
    createOwnerAuthPlaceholder({ instanceIdentity: () => ephemeralIdentity, allowUnauthenticatedWhenDisabled: false, password: null })
  );
  const { req, res } = makeReqRes({ accept: "application/json" });
  await route(req, res);
  assert.equal(res.statusCode, 401);
  const jsonBody = typeof res.body === "object" ? res.body : null;
  assert.equal(jsonBody?.error?.code, "owner_session_required");
});

test("GET /owner/session: disabled auth in the open local-dev posture answers 204", async () => {
  const route = ownerSessionRoute(
    createOwnerAuthPlaceholder({ instanceIdentity: () => ephemeralIdentity, allowUnauthenticatedWhenDisabled: true, isFromThisDevice: () => true, password: null })
  );
  const { req, res } = makeReqRes({ accept: "application/json" });
  await route(req, res);
  assert.equal(res.statusCode, 204);
  assert.equal(res._sent, true);
});

test("open People refuses the roster if another person becomes active after the first role read", async () => {
  const admin: PersonRecord = {
    personId: "admin",
    subjectId: "admin",
    name: "Administrator",
    nameSource: "typed",
    signInName: null,
    isAdmin: true,
    createdAt: 0,
    pausedAt: null,
    removedAt: null,
    purgedAt: null,
    lastSignedInAt: null,
    hasVerifier: false,
    hasRecoveryCode: false,
  };
  const other = { ...admin, personId: "member", subjectId: "member", isAdmin: false };
  let active = [admin];
  const peopleStore = {
    ...createPeopleStore(),
    async list() {
      // The next database read observes that the other person has become active.
      const snapshot = active;
      active = [admin, other];
      return snapshot;
    },
    async findBySubject(subjectId: string) {
      return active.find((person) => person.subjectId === subjectId) ?? null;
    },
  };
  const auth = createOwnerAuthPlaceholder({ instanceIdentity: () => ephemeralIdentity, isFromThisDevice: () => true, password: null, peopleStore });
  type Middleware = (req: TestAuthRequest, res: TestAuthResponse, next: () => void) => unknown;
  let chain: Middleware[] = [];
  auth.attachRoutes({
    get: ((path: string, ...handlers: Middleware[]) => {
      if (path === "/owner/people") chain = handlers;
    }) as never,
    post() {},
  });
  const { req, res } = makeReqRes({ accept: "application/json" });
  // A request from this computer passes the shared no-password gate, then the role recheck refuses it.
  const [rosterGuard] = chain;
  assert.ok(rosterGuard);
  await rosterGuard(req, res, () => assert.fail("the roster handler must not read any rows"));
  assert.equal(res.statusCode, 401);
  assert.deepEqual(Object.keys(res.body ?? {}), ["error"]);
});
