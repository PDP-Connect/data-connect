// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/performance/useTopLevelRegex: each regex sits beside the obligation it pins.

/**
 * Browser-reachable failures must render pages, not JSON.
 *
 * Roughly thirty distinct failures on the authorize path return a raw JSON
 * body to the browser: `Unknown client_id`, `redirect_uri does not match a
 * registered redirect URI`, `code_challenge_method must be S256`, `Unknown
 * connector: <id>`, `No active connection for <id>`, `access_mode must be
 * 'single_use' or 'continuous'`, and more. An owner who hits any of them
 * mid-consent sees a JSON blob — on the most critical UI in the server.
 *
 * These pin the owner-facing page: what it says, what it must never say, and
 * that it stays a page for a browser while API clients still get their JSON.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { escapeHtml, renderKeyValueList } from "../server/hosted-ui.ts";
import { mountAsAuthorize } from "../server/routes/as-authorize.ts";
import {
  type ConsentUiRenderer,
  HOSTED_DENIAL_COPY,
  prefersHtmlErrorPage,
  renderHostedErrorPage,
} from "../server/routes/as-consent-ui-helpers.ts";

const ui: ConsentUiRenderer = {
  escapeHtml,
  renderActionRow: (actions) => actions.map((a) => `<button>${escapeHtml(a.label)}</button>`).join("\n"),
  renderHostedDocument: ({ body, providerName, title }) =>
    `<!doctype html><html><title>${escapeHtml(title)}</title><body><header>${escapeHtml(providerName)}</header>${body}</body></html>`,
  renderKeyValueList,
  renderPageIntro: ({ title, lede }) => `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(lede ?? "")}</p>`,
  renderResultState: ({ title, body }) => `<div>${escapeHtml(title)}${escapeHtml(body)}</div>`,
  renderSurface: ({ children }) => `<section>${children}</section>`,
};

function render(code: string, description = "", providerName = "Alex's Data Server"): string {
  return renderHostedErrorPage({ code, description, providerName, ui });
}

// ── Content negotiation: a browser gets a page, an API client gets JSON ──────

test("only a browser navigation asks for an error page", () => {
  // Browsers always send text/html in Accept on a top-level navigation; API
  // clients send application/json, or */* without text/html.
  assert.equal(prefersHtmlErrorPage("text/html,application/xhtml+xml,*/*;q=0.9"), true, "browser navigation");
  assert.equal(prefersHtmlErrorPage("application/json"), false, "API client");
  assert.equal(prefersHtmlErrorPage("*/*"), false, "curl default must keep JSON");
  assert.equal(prefersHtmlErrorPage(undefined), false, "no Accept header keeps the JSON contract");
  assert.equal(prefersHtmlErrorPage(""), false, "empty Accept keeps the JSON contract");
  assert.equal(prefersHtmlErrorPage("text/html;q=0, */*"), false, "a client that refuses HTML never gets a page");
  assert.equal(prefersHtmlErrorPage("application/json, text/html; q=0.0"), false, "the same, beside JSON");
  assert.equal(prefersHtmlErrorPage("application/json, text/html;q=0.5"), false, "JSON is preferred");
  assert.equal(prefersHtmlErrorPage("text/html;q=0.5"), true, "HTML is the only type it takes");
  assert.equal(prefersHtmlErrorPage("Text/HTML, */*; Q=0.8"), true, "types and parameter names have no case");
  assert.equal(prefersHtmlErrorPage("text/*"), true, "a range that covers HTML and not JSON");
  assert.equal(prefersHtmlErrorPage("text/html-sandboxed"), false, "another type that starts the same way");
});

const BROWSER_ACCEPT = "text/html,application/xhtml+xml,*/*;q=0.9";

/** Opens an app's link on the mounted route. No request is on file, and `known-app` is the only registered app. */
async function openAppLink(query: Record<string, string>, accept: string): Promise<{ html: string | null; json: string | null; status: number }> {
  let open: ((req: unknown, res: unknown) => Promise<unknown>) | undefined;
  const app = {
    get: (path: string, ...handlers: unknown[]) => {
      if (path === "/oauth/authorize") open = handlers.at(-1) as typeof open;
      return app;
    },
    post: () => app,
  };
  mountAsAuthorize(app as never, {
    claimPushedAuthorizationRequest: async () => null,
    consentUi: ui,
    ensureRequestId: () => "req_test",
    getRegisteredClient: async (id: string) => (id === "known-app" ? { metadata: { redirect_uris: ["https://client.example/callback"] } } : null),
    oauthError: (_res: unknown, status: number, code: string) => { answer.status = status; answer.json = code; },
    providerName: "Alex's Data Server",
    requireOwnerSession: () => undefined,
    resolveIssuer: () => "http://as.example",
    resolvePublicUrl: () => "http://as.example",
  } as never);
  const answer: { html: string | null; json: string | null; status: number } = { html: null, json: null, status: 0 };
  const res = {
    send: (html: string) => { answer.html = html; return res; },
    status: (status: number) => { answer.status = status; return res; },
  };
  assert.ok(open, "the authorize route is mounted");
  await open({ headers: { accept }, query }, res);
  return answer;
}

test("an app's link that cannot be used shows the person a page, and an API client keeps the JSON", async () => {
  const cases: Array<[string, Record<string, string>, RegExp, string]> = [
    ["a link opened twice or too late", { client_id: "known-app", request_uri: "urn:pdpp:pending-consent:used" }, /This link expired or was already used\./, "invalid_request"],
    ["an app this server does not know", { client_id: "gone-app", redirect_uri: "https://client.example/callback" }, /does not recognize this app/, "invalid_client"],
    ["a return address the app did not register", { client_id: "known-app", redirect_uri: "https://other.example/callback" }, /can&#39;t accept the link this app sent/, "invalid_request"],
  ];
  for (const [name, query, words, code] of cases) {
    const page = await openAppLink(query, BROWSER_ACCEPT);
    assert.equal(page.status, 400, name);
    assert.equal(page.json, null, `${name}: no JSON in a browser`);
    assert.match(page.html ?? "", words, name);
    const api = await openAppLink(query, "application/json");
    assert.deepEqual([api.status, api.html, api.json], [400, null, code], `${name}: an API client keeps its JSON`);
  }
});

// ── The page says something the owner can act on ─────────────────────────────

test("each known failure renders owner copy, not the protocol string", () => {
  // Apostrophes arrive HTML-escaped, so match the escaped form the owner's
  // browser actually receives rather than the source string.
  const cases: Array<[string, RegExp]> = [
    // server-consent.md #1: stopped pages state what happened and where to go next.
    ["stale_review", /This request changed while you were reviewing it\./],
    ["expired_link", /This link expired or was already used\./],
    ["unknown_client", /Your server does not recognize this app, so nothing was shared\./],
    ["server_error", /Your server could not finish this\./],
  ];
  for (const [code, expected] of cases) {
    assert.match(render(code), expected, `${code} must render its owner-facing sentence`);
  }
});

test("an unmapped failure still renders a page, never a raw protocol string", () => {
  // The ~30 failures are not individually enumerable, and a new one must not
  // fall through to a blank page or to the developer's own error text.
  const html = render("invalid_request", "code_challenge_method must be S256");
  assert.match(html, /<h1[^>]*>/, "an unmapped failure still renders a real page");
  // server-consent.md #1: fallback pages use the same plain, terminal wording.
  assert.match(html, /Your server could not finish this\./, "it falls back to the safe sentence");
  assert.equal(
    html.includes("code_challenge_method"),
    false,
    "the protocol description is for the log, never for the owner"
  );
});

test("the page never leaks protocol identifiers to the owner", () => {
  const html = render("invalid_request", "redirect_uri does not match a registered redirect URI for client_id https://chatgpt.com/oauth/abc/client.json");
  for (const leak of ["redirect_uri", "client_id", "chatgpt.com/oauth", "invalid_request"]) {
    assert.equal(html.includes(leak), false, `"${leak}" must not reach the owner surface`);
  }
});

test("the page states that nothing was shared", () => {
  // The single fact an owner most needs from a failed consent: their data did
  // not move. Every terminal failure says it.
  for (const code of ["unknown_client", "invalid_link", "stale_review"]) {
    assert.match(render(code), /[Nn]othing was shared/, `${code} must reassure on data`);
  }
  // An unnamed failure says it only when the caller knows that the answer was refused.
  for (const code of ["server_error", "boom"]) {
    assert.match(renderHostedErrorPage({ code, providerName: "Data", refusedStatus: 400, ui }), /<h1>Nothing was shared<\/h1>/, code);
    const unknown = render(code);
    assert.match(unknown, /<h1>This request could not be completed\.<\/h1>/, code);
    assert.doesNotMatch(unknown, /[Nn]othing was shared/, `${code}: the page does not claim what the caller did not say`);
  }
  // A used link may be one the person approved a minute ago, so that page must not deny it.
  assert.doesNotMatch(render("expired_link"), /[Nn]othing was shared/);
});

test("the error page carries the instance brand, not the protocol's", () => {
  const html = render("server_error", "", "Alex's Data Server");
  assert.match(html, /Alex&#39;s Data Server/, "the instance names the page");
  assert.equal(/<h1[^>]*>PDPP/.test(html), false, "PDPP does not headline the owner's error page");
});

test("an interrupted submission sends the owner back to the requesting app", () => {
  const html = render("interrupted");
  assert.match(html, /This request could not be completed\./);
  assert.match(html, /Go back to the app that asked and try again\./);
  assert.doesNotMatch(html, /Back to Apps/);
});

test("a stale review offers a way back, not a dead end", () => {
  // The empty picker used to be a hard dead end. An error page must not
  // become the new one.
  const html = render("stale_review");
  // server-consent.md #1: result pages give the same next step as the console.
  assert.match(html, /Go back to the app and start again\./, "the owner is told what to do next");
});

// ── The denial page tells the owner what happened to their data ──────────────

test("refusal copy states the consequence, and does not say the same thing three times", () => {
  // The denial page read "Access Denied" / "Request rejected" / "The pending
  // data access request was rejected and cleared." — three ways of saying one
  // thing, in the passive voice, in protocol register, and never stating the
  // fact the owner actually wants: that their data did not move.
  assert.match(
    HOSTED_DENIAL_COPY.body,
    /didn&apos;t get any of your data|didn't get any of your data/,
    "the body names the consequence for the owner's data"
  );
  // server-consent.md #1: denial keeps the shared next-step sentence.
  assert.match(HOSTED_DENIAL_COPY.body, /close this page/, "the owner is told the flow is over");
  assert.equal(
    /pending|cleared|rejected/i.test(HOSTED_DENIAL_COPY.body),
    false,
    "no protocol-register restatement of the refusal"
  );
  // The result title must not simply repeat the page title.
  assert.notEqual(
    HOSTED_DENIAL_COPY.title.toLowerCase(),
    "access denied",
    "the result heading says something the H1 did not"
  );
});
