// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as navigation from "next/navigation";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { bannedCopyProblems, visibleText } from "./banned-copy.ts";
import { type GettingReadyDeps, getServiceReady, type ReadinessCheck } from "./getting-ready.ts";

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module("next/navigation", {
  namedExports: { ...navigation, useRouter: () => ({ refresh() {}, replace() {}, push() {} }) },
});

const bodyModule = import("./getting-ready.tsx");

/** A clock the test moves by hand, so no test waits in real time. */
function fakeClock() {
  let now = 0;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
}

function deps(overrides: Partial<GettingReadyDeps> & Pick<GettingReadyDeps, "check">): GettingReadyDeps {
  const clock = fakeClock();
  return {
    install: async () => ({ ok: true }),
    needsInstall: true,
    now: clock.now,
    sleep: clock.sleep,
    ...overrides,
  };
}

// Design "Getting ready": "When ready, the form appears on the same page without a click."
test("getting ready: installs once, then opens the form when the server reports ready", async () => {
  let installs = 0;
  let checks = 0;
  const outcome = await getServiceReady(
    deps({
      check: async (): Promise<ReadinessCheck> => (++checks < 3 ? { state: "waiting" } : { href: "/connect/browser-session/amazon", state: "ready" }),
      install: async () => {
        installs += 1;
        return { ok: true };
      },
    })
  );
  assert.deepEqual(outcome, { href: "/connect/browser-session/amazon", kind: "ready" });
  assert.equal(installs, 1);
  assert.equal(checks, 3);
});

test("getting ready: a service already on this computer skips the install call", async () => {
  let installs = 0;
  const outcome = await getServiceReady(
    deps({
      check: async () => ({ href: "/x", state: "ready" }),
      install: async () => {
        installs += 1;
        return { ok: true };
      },
      needsInstall: false,
    })
  );
  assert.equal(outcome.kind, "ready");
  assert.equal(installs, 0);
});

// Design 6B: only a confirmed download failure gets download wording.
test("getting ready: a known download failure gets a distinct outcome", async () => {
  const outcome = await getServiceReady(
    deps({ check: async () => ({ state: "waiting" }), install: async () => ({ downloadFailed: true, ok: false }) })
  );
  assert.deepEqual(outcome, { kind: "download-failed" });
});

test("getting ready: still waiting after the limit ends as failed instead of waiting forever", async () => {
  let checks = 0;
  const outcome = await getServiceReady(
    deps({
      check: async (): Promise<ReadinessCheck> => {
        checks += 1;
        return { state: "waiting" };
      },
      intervalMs: 1000,
      maxWaitMs: 5000,
    })
  );
  assert.equal(outcome.kind, "unconfirmed");
  assert.ok(checks >= 5 && checks <= 7, `checked ${checks} times`);
});

test("getting ready: a read that throws ends as failed", async () => {
  const outcome = await getServiceReady(
    deps({
      check: async () => {
        throw new Error("Cannot reach resource server");
      },
    })
  );
  assert.deepEqual(outcome, { kind: "unconfirmed" });
});

// Design 6B: checking is distinct from installing.
test("getting ready: checking view gives the service and the current step", async () => {
  const { GettingReadyBody } = await bodyModule;
  const html = renderToStaticMarkup(createElement(GettingReadyBody, { name: "Amazon", onRetry() {}, view: { kind: "checking" } }));
  const text = visibleText(html).replace(/\s+/g, " ");
  assert.match(text, /Checking that Amazon is ready…/);
  assert.doesNotMatch(html, /<button/);
  assert.deepEqual(bannedCopyProblems(html), []);
});

test("getting ready: failed download names the source and offers a retry", async () => {
  const { GettingReadyBody } = await bodyModule;
  const html = renderToStaticMarkup(
    createElement(GettingReadyBody, { name: "Amazon", onRetry: () => undefined, view: { kind: "download-failed" } })
  );
  const text = visibleText(html).replace(/\s+/g, " ");
  assert.match(text, /Couldn't download support for Amazon\./);
  assert.match(text, /Check your internet connection/);
  assert.match(html, />Try again</);

  assert.ok(!html.includes("<details"));
  assert.deepEqual(bannedCopyProblems(html), []);
});

test("getting ready: an unavailable catalog stops polling and offers retry", async () => {
  let checks = 0;
  const outcome = await getServiceReady(deps({
    check: async () => {
      checks += 1;
      return { state: "retry" };
    },
    needsInstall: false,
    sleep: async () => assert.fail("retry must not wait"),
  }));
  assert.equal(checks, 1);
  assert.equal(outcome.kind, "unconfirmed");

});

test("a readiness retry checks before install and skips it when ready", async () => {
  const calls: string[] = [];
  const outcome = await getServiceReady(deps({
    checkFirst: true,
    check: async () => {
      calls.push("check");
      return { href: "/ready", state: "ready" };
    },
    install: async () => {
      calls.push("install");
      return { ok: true };
    },
  }));
  assert.deepEqual(calls, ["check"]);
  assert.deepEqual(outcome, { href: "/ready", kind: "ready" });
});

test("installation and readiness show distinct progress", async () => {
  const { GettingReadyBody } = await bodyModule;
  const installing = renderToStaticMarkup(createElement(GettingReadyBody, { name: "Amazon", onRetry() {}, view: { kind: "installing" } }));
  const checking = renderToStaticMarkup(createElement(GettingReadyBody, { name: "Amazon", onRetry() {}, view: { kind: "checking" } }));
  assert.match(installing, /Installing support for Amazon…/);
  assert.match(installing, /The first time this can take up to a minute\. The form opens by itself when it is ready\./);
  assert.doesNotMatch(checking, /The first time this can take up to a minute/);
  assert.match(checking, /Checking that Amazon is ready…/);
});

test("a retry uses the current install target only when the check still requires it", async () => {
  const target = { connectorId: "example", digest: "sha256:abcd" };
  const calls: unknown[] = [];
  let checks = 0;
  const outcome = await getServiceReady(deps({
    checkFirst: true,
    check: async () => (++checks === 1 ? { state: "install", target } : { href: "/ready", state: "ready" }),
    install: async (selected) => {
      calls.push(selected);
      return { ok: true };
    },
  }));
  assert.deepEqual(calls, [target]);
  assert.deepEqual(outcome, { href: "/ready", kind: "ready" });
});

test("an unconfirmed registration offers a check action without a download verdict", async () => {
  const { GettingReadyBody } = await bodyModule;
  const html = renderToStaticMarkup(createElement(GettingReadyBody, { name: "Amazon", onRetry() {}, view: { kind: "unconfirmed" } }));
  assert.match(visibleText(html), /DataConnect hasn't confirmed Amazon is ready\./);
  assert.match(html, />Check again</);
});

test("a failed install offers retry without checking registration or exposing diagnostics", async () => {
  const result = await getServiceReady(deps({
    check: async () => assert.fail("failed installs must not advance to readiness"),
    install: async () => ({ ok: false, message: "package path: /server/private/path" }),
  }));
  assert.ok(result.kind === "install-failed");
  const { GettingReadyBody } = await bodyModule;
  const html = renderToStaticMarkup(createElement(GettingReadyBody, { name: "Example", onRetry: () => undefined, view: result }));
  assert.ok(visibleText(html).includes("Couldn't install support for Example."));
  assert.ok(html.includes(">Try again<"));
  assert.ok(!html.includes("/server/private/path"));
});

test("a changed release asks the person to try again before reading the catalog", async () => {
  const result = await getServiceReady(deps({
    check: async () => assert.fail("the catalog is checked again only after the person retries"),
    install: async () => ({ ok: false, releaseChanged: true }),
  }));
  assert.ok(result.kind === "release-changed");
  const { GettingReadyBody } = await bodyModule;
  const html = renderToStaticMarkup(createElement(GettingReadyBody, {
    name: "Example",
    onRetry: () => undefined,
    view: result,
  }));
  assert.ok(visibleText(html).includes("The release changed. Try again to use the newest version."));
  assert.ok(html.includes(">Try again<"));
});

test("a full disk shows the reason and offers retry without exposing diagnostics", async () => {
  const result = await getServiceReady(deps({
    check: async () => assert.fail("failed installs must not advance to readiness"),
    install: async () => ({ ok: false, diskSpace: true, message: "/server/private/path" }),
  }));
  assert.ok(result.kind === "disk-space");
  const { GettingReadyBody } = await bodyModule;
  const html = renderToStaticMarkup(createElement(GettingReadyBody, { name: "Example", onRetry: () => undefined, view: result }));
  assert.match(visibleText(html), /isn’t enough disk space/);
  assert.match(html, />Try again</);
  assert.doesNotMatch(html, /private\/path/);
});
