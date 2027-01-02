// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as navigation from "next/navigation";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { amazon, notInstalled } from "./add-flow-fixtures.ts";
import { bannedCopyProblems, visibleText } from "./banned-copy.ts";
import { type GettingReadyDeps, getServiceReady, type ReadinessCheck } from "./getting-ready.ts";

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module("next/navigation", {
  namedExports: { ...navigation, useRouter: () => ({ refresh() {}, replace() {}, push() {} }) },
});

const installCalls: [string, string][] = [];
const readinessCalls: string[] = [];
let installOk = true;
let nextReadiness: ReadinessCheck = { href: "/connect/browser-session/amazon", state: "ready" };
mock.module("./connector-install-actions.ts", {
  namedExports: { installConnectorAction: async (id: string, digest: string) => {
    installCalls.push([id, digest]);
    return { ok: installOk };
  } },
});
mock.module("./service-ready-actions.ts", {
  namedExports: { serviceReadinessAction: async (key: string) => {
    readinessCalls.push(key);
    return nextReadiness;
  } },
});

const bodyModule = import("./getting-ready.tsx");

async function mount(
  element: React.ReactNode,
  check: (
    container: HTMLElement,
    rerender: (next: React.ReactNode) => Promise<void>,
    renderInsideAct: (next: React.ReactNode) => void,
  ) => Promise<void>,
) {
  const dom = new JSDOM('<div id="root"></div>');
  const globals = { self: dom.window, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true };
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await React.act(async () => root.render(createElement(React.StrictMode, null, element)));
    const render = (next: React.ReactNode) => root.render(createElement(React.StrictMode, null, next));
    await check(container, (next) => React.act(async () => render(next)), render);
  } finally {
    await React.act(async () => root.unmount());
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
}

test("the setup page explains an uninstalled service between its heading and Add; the installed path is unchanged", async () => {
  const { ConnectTask } = await import("./connect-parts.tsx");
  const { GettingReady } = await bodyModule;
  const name = "Example source";
  const sentence = "DataConnect needs to add Example source before you can connect it. This takes a moment.";
  const page = (install: { connectorId: string; digest: string } | null) => renderToStaticMarkup(createElement(
    ConnectTask,
    { connectorKey: "example", icon: null, name },
    createElement(GettingReady, { connectorKey: "example", install, name }),
  ));
  const uninstalledHtml = page({ connectorId: "example", digest: "sha256:aaaa" });
  const heading = uninstalledHtml.match(/<h1[^>]*>Connect Example source<\/h1>/)?.[0];
  const addButton = uninstalledHtml.match(/<button[^>]*>Add Example source<\/button>/)?.[0];
  assert.ok(heading);
  assert.ok(addButton);
  assert.ok(uninstalledHtml.indexOf(heading) < uninstalledHtml.indexOf(sentence));
  assert.ok(uninstalledHtml.indexOf(sentence) < uninstalledHtml.indexOf(addButton));
  const installedHtml = page(null);
  assert.doesNotMatch(installedHtml, /DataConnect needs to add|>Add Example source<\/button>/);
  assert.match(installedHtml, /Checking that Example source is ready…/);
});

test("an uninstalled service does not install on mount, then installs once on Add", async () => {
  const { GettingReady } = await bodyModule;
  installCalls.length = 0;
  readinessCalls.length = 0;
  installOk = false;
  try {
    await mount(createElement(GettingReady, {
      connectorKey: "amazon", install: { connectorId: "amazon", digest: "sha256:aaaa" }, name: "Amazon",
    }), async (container) => {
      assert.deepEqual(installCalls, [], "opening the page is not permission to install");
      assert.deepEqual(readinessCalls, []);
      const buttons = Array.from(container.querySelectorAll("button"));
      assert.deepEqual(buttons.map((button) => button.textContent), ["Add Amazon"]);
      await React.act(async () => buttons[0]?.click());
      assert.deepEqual(installCalls, [["amazon", "sha256:aaaa"]]);
      assert.match(container.textContent ?? "", /Couldn’t install support for Amazon\./);
      assert.equal(container.querySelector("button")?.textContent, "Try again");
      installOk = true;
      await React.act(async () => container.querySelector("button")?.click());
      assert.equal(installCalls.length, 1, "retry finds the service ready without another install");
      assert.deepEqual(readinessCalls, ["amazon"]);
    });
  } finally {
    installOk = true;
  }
});

test("choosing the data source in the list is the yes: its page installs once, and a later visit asks again", async () => {
  const { GettingReady } = await bodyModule;
  const { chooseToAdd } = await import("./chosen-to-add.ts");
  const page = (key: string) => createElement(GettingReady, {
    connectorKey: key, install: { connectorId: key, digest: "sha256:aaaa" }, name: "Example",
  });
  installCalls.length = 0;
  installOk = false;
  try {
    chooseToAdd("other");
    await mount(page("example"), async (container) => {
      assert.deepEqual(installCalls, [], "a press on another data source is no yes to this one");
      assert.equal(container.querySelector("button")?.textContent, "Add Example");
    });
    chooseToAdd("example");
    await mount(page("example"), async (container) => {
      assert.deepEqual(installCalls, [["example", "sha256:aaaa"]]);
      assert.equal(container.querySelector("button")?.textContent, "Try again");
    });
    await mount(page("example"), async (container) => {
      assert.equal(installCalls.length, 1, "the press counts once");
      assert.equal(container.querySelector("button")?.textContent, "Add Example");
    });
    // The source was already there, so its page never used the press up; much later it needs installing again.
    const now = Date.now();
    const clock = mock.method(Date, "now", () => now);
    chooseToAdd("example");
    clock.mock.mockImplementation(() => now + 31_000);
    try {
      await mount(page("example"), async (container) => {
        assert.equal(installCalls.length, 1, "an old press is no yes");
        assert.equal(container.querySelector("button")?.textContent, "Add Example");
      });
    } finally {
      clock.mock.restore();
    }
  } finally {
    chooseToAdd(null);
    installOk = true;
  }
});

test("a check-only retry never installs, even when a refresh now offers an install", async () => {
  const { GettingReady } = await bodyModule;
  installCalls.length = 0;
  readinessCalls.length = 0;
  const view = (install: { connectorId: string; digest: string } | null) =>
    createElement(GettingReady, { connectorKey: "amazon", install, name: "Amazon" });
  try {
    nextReadiness = { state: "retry" };
    await mount(view(null), async (container, rerender) => {
      assert.equal(container.querySelector("button")?.textContent, "Check again");
      // The person presses Check again; the check now says support must be installed, and the page refreshes.
      nextReadiness = { state: "install", target: { connectorId: "amazon", digest: "sha256:bbbb" } };
      await React.act(async () => container.querySelector("button")?.click());
      await rerender(view({ connectorId: "amazon", digest: "sha256:bbbb" }));
      assert.deepEqual(installCalls, [], "only the Add press permits an install");
      assert.equal(container.querySelector("button")?.textContent, "Add Amazon");
      // Two presses before React commits still install once.
      nextReadiness = { href: "/connect/browser-session/amazon", state: "ready" };
      await React.act(async () => {
        const add = container.querySelector("button");
        add?.click();
        add?.click();
      });
      assert.deepEqual(installCalls, [["amazon", "sha256:bbbb"]]);
    });
    installCalls.length = 0;
    readinessCalls.length = 0;
    nextReadiness = { state: "install", target: { connectorId: "amazon", digest: "sha256:cccc" } };
    await mount(view(null), async (container) => {
      assert.deepEqual(installCalls, [], "an installed service whose check now needs an install never installs");
      assert.deepEqual(readinessCalls, ["amazon"]);
      assert.equal(container.querySelector("button")?.textContent, "Check again", "until the refresh offers Add");
    });
  } finally {
    nextReadiness = { href: "/connect/browser-session/amazon", state: "ready" };
  }
});

test("Check again after an Add never installs again, and offers Add when an install is needed", async () => {
  const { GettingReady } = await bodyModule;
  installCalls.length = 0;
  readinessCalls.length = 0;
  const view = (digest: string) =>
    createElement(GettingReady, { connectorKey: "amazon", install: { connectorId: "amazon", digest }, name: "Amazon" });
  try {
    nextReadiness = { state: "retry" };
    await mount(view("sha256:aaaa"), async (container, rerender, renderInsideAct) => {
      await React.act(async () => container.querySelector("button")?.click());
      assert.deepEqual(installCalls, [["amazon", "sha256:aaaa"]]);
      assert.equal(container.querySelector("button")?.textContent, "Check again");
      nextReadiness = { state: "install", target: { connectorId: "amazon", digest: "sha256:cccc" } };
      // The press and the refresh that follows land in one commit, so the check cannot finish first.
      await React.act(async () => {
        container.querySelector("button")?.click();
        renderInsideAct(view("sha256:cccc"));
      });
      await rerender(view("sha256:cccc"));
      assert.deepEqual(installCalls, [["amazon", "sha256:aaaa"]], "Check again only checks");
      assert.equal(container.querySelector("button")?.textContent, "Add Amazon");
    });
  } finally {
    nextReadiness = { href: "/connect/browser-session/amazon", state: "ready" };
  }
});

test("a check that needs an install, when the refresh offers none, leaves Check again rather than a stuck page", async () => {
  const { GettingReady } = await bodyModule;
  installCalls.length = 0;
  readinessCalls.length = 0;
  try {
    nextReadiness = { state: "install", target: { connectorId: "amazon", digest: "sha256:dddd" } };
    await mount(createElement(GettingReady, { connectorKey: "amazon", install: null, name: "Amazon" }), async (container) => {
      assert.deepEqual(installCalls, []);
      assert.equal(container.querySelector("button")?.textContent, "Check again");
      nextReadiness = { href: "/connect/browser-session/amazon", state: "ready" };
      await React.act(async () => container.querySelector("button")?.click());
      assert.deepEqual(readinessCalls, ["amazon", "amazon"]);
      assert.deepEqual(installCalls, []);
    });
  } finally {
    nextReadiness = { href: "/connect/browser-session/amazon", state: "ready" };
  }
});

test("an already installed service checks readiness on mount without installing", async () => {
  const { GettingReady } = await bodyModule;
  installCalls.length = 0;
  readinessCalls.length = 0;
  await mount(createElement(GettingReady, { connectorKey: "amazon", install: null, name: "Amazon" }), async (container) => {
    assert.deepEqual(installCalls, []);
    assert.deepEqual(readinessCalls, ["amazon"]);
    assert.doesNotMatch(container.textContent ?? "", /Add Amazon/);
  });
});

test("opening the actual add route for an uninstalled service does not install, even after mount", async (t) => {
  const entry = { ...amazon, registrationStatus: undefined };
  t.mock.module("../../components/recordroom-shell-with-palette.tsx", {
    namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => children },
  });
  t.mock.module("./add-source-list.tsx", { namedExports: { AddSourceLoadFailed: () => null } });
  t.mock.module("./program-connect.tsx", { namedExports: { ProgramConnect: () => null } });
  t.mock.module("./add-source-catalog-read.ts", {
    namedExports: {
      findCatalogEntry: () => entry,
      readAddSourceCatalog: async () => ({
        catalog: [entry], catalogTransientlyUnavailable: false, lifecycleFor: () => notInstalled("amazon"),
      }),
    },
  });
  const { default: ConnectServicePage } = await import("../../data-sources/add/[connector]/page.tsx");
  installCalls.length = 0;
  readinessCalls.length = 0;
  const page = await ConnectServicePage({ params: Promise.resolve({ connector: "amazon" }) });
  const html = renderToStaticMarkup(page);
  assert.deepEqual(installCalls, []);
  await mount(page, async (container) => {
    assert.deepEqual(installCalls, [], "the page + mounted control must not install");
    assert.deepEqual(readinessCalls, []);
    assert.equal(container.querySelector("button")?.textContent, "Add Amazon");
    assert.match(html, />Add Amazon<\/button>/);
  });
});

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

// Once the person starts installation, continue to the form when the service is ready.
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
  assert.doesNotMatch(html, /data-loading-deadline|This page didn’t finish loading/);
  assert.doesNotMatch(html, /<button/);
  assert.deepEqual(bannedCopyProblems(html), []);
});

test("getting ready: failed download names the source and offers a retry", async () => {
  const { GettingReadyBody } = await bodyModule;
  const html = renderToStaticMarkup(
    createElement(GettingReadyBody, { name: "Amazon", onRetry: () => undefined, view: { kind: "download-failed" } })
  );
  const text = visibleText(html).replace(/\s+/g, " ");
  assert.match(text, /Couldn’t download support for Amazon\./);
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
  assert.match(installing, /Adding Amazon…/);
  assert.match(installing, /This can take a few minutes\. The form opens by itself when it is ready\./);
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
  assert.match(visibleText(html), /DataConnect hasn’t confirmed Amazon is ready\./);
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
  assert.ok(visibleText(html).includes("Couldn’t install support for Example."));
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

test("getting ready: a refused download says what was refused and offers a retry", async () => {
  const reason = "DataConnect stopped this download because it was sent somewhere it shouldn’t go.";
  const outcome = await getServiceReady(
    deps({ check: async () => ({ state: "waiting" }), install: async () => ({ message: reason, ok: false, refused: true }) })
  );
  assert.deepEqual(outcome, { kind: "download-refused", reason });
  const { GettingReadyBody } = await bodyModule;
  const html = renderToStaticMarkup(createElement(GettingReadyBody, { name: "Amazon", onRetry: () => undefined, view: outcome as never }));
  const text = visibleText(html).replace(/\s+/g, " ");
  assert.match(text, /Couldn’t download support for Amazon\./);
  assert.match(text, /sent somewhere it shouldn’t go/);
  assert.match(html, />Try again</);
  assert.deepEqual(bannedCopyProblems(html), []);
});
