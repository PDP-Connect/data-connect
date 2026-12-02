// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { canRestartDesktop, desktopRestartOffer, isDesktopWebview } from "./desktop-restart.ts";

type Win = { __PDPP_DESKTOP_WEBVIEW__?: boolean };
const g = globalThis as unknown as { window?: Win };

function withWindow(win: Win | undefined, run: () => void) {
  const before = g.window;
  if (win === undefined) delete g.window;
  else g.window = win;
  try {
    run();
  } finally {
    if (before === undefined) delete g.window;
    else g.window = before;
  }
}

test("not the desktop window: no restart, and no crash while rendering on the server", () => {
  withWindow(undefined, () => {
    assert.equal(isDesktopWebview(), false);
    assert.equal(canRestartDesktop({ launchId: "a", viaNavigation: true }), false);
  });
  withWindow({}, () => assert.equal(canRestartDesktop({ launchId: "a", viaNavigation: true }), false));
});

test("desktop window whose host handles restart: restart is offered", () => {
  withWindow({ __PDPP_DESKTOP_WEBVIEW__: true }, () => {
    assert.equal(canRestartDesktop({ launchId: "a", viaNavigation: true }), true);
  });
});

test("desktop window whose host does not handle restart, or no offer: not offered", () => {
  withWindow({ __PDPP_DESKTOP_WEBVIEW__: true }, () => {
    assert.equal(canRestartDesktop({ launchId: "a", viaNavigation: false }), false);
    assert.equal(canRestartDesktop(null), false);
  });
});

test("the offer is read from the host's environment", () => {
  const keep = { ...process.env };
  process.env.PDPP_DESKTOP_LAUNCH_ID = "launch-1";
  process.env.PDPP_DESKTOP_RESTART_VIA_NAVIGATION = "1";
  try {
    assert.deepEqual(desktopRestartOffer(), { launchId: "launch-1", viaNavigation: true });
  } finally {
    process.env.PDPP_DESKTOP_LAUNCH_ID = keep.PDPP_DESKTOP_LAUNCH_ID;
    process.env.PDPP_DESKTOP_RESTART_VIA_NAVIGATION = keep.PDPP_DESKTOP_RESTART_VIA_NAVIGATION;
    if (keep.PDPP_DESKTOP_LAUNCH_ID === undefined) delete process.env.PDPP_DESKTOP_LAUNCH_ID;
    if (keep.PDPP_DESKTOP_RESTART_VIA_NAVIGATION === undefined) delete process.env.PDPP_DESKTOP_RESTART_VIA_NAVIGATION;
  }
});
