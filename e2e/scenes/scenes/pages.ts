// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The pages an owner meets most, in the states the scene server can honestly be put in. */

import { defineScene, done, type SceneStep } from "../scene-types.ts"
import { failedDone, steam, steamRun, venmo, venmoSecurityCheck } from "./kit.ts"

const auto = (key: string, as: string): SceneStep => ({ as, connect: key, first: "auto" })

export const pageScenes = [
  defineScene({
    id: "home-nothing-connected",
    journey: "home",
    pages: [{ expect: "Add a data source", path: "/" }],
    step: 1,
    steps: [],
    title: "Home: nothing connected",
  }),
  defineScene({
    id: "home-one-healthy",
    journey: "home",
    pages: [{ expect: "Steam", path: "/" }],
    step: 2,
    steps: [steam("a", steamRun(2))],
    title: "Home: one source, healthy",
  }),
  defineScene({
    id: "home-one-needs-attention",
    journey: "home",
    pages: [{ expect: "Venmo", path: "/" }],
    step: 3,
    steps: [steam("a", steamRun(2)), venmo("b", { answers: { req_security_check: "leave" }, messages: [venmoSecurityCheck, done(0)] })],
    title: "Home: one healthy source, one waiting for a security code",
  }),
  defineScene({
    id: "home-source-failed",
    journey: "home",
    pages: [{ expect: "Steam", path: "/" }],
    step: 4,
    steps: [steam("a", { messages: [failedDone("upstream_unavailable", "Steam answered 503", 0, true)] })],
    title: "Home: a first sync failed because Steam was not available",
  }),
  defineScene({
    id: "home-many-sources",
    journey: "home",
    pages: [{ expect: "Steam", path: "/" }],
    step: 5,
    steps: [
      steam("a", steamRun(2)),
      auto("github", "b"),
      venmo("c", { answers: { req_security_check: "leave" }, messages: [venmoSecurityCheck, done(0)] }),
      auto("ynab", "d"),
      { on: "d", owner: "pause" },
      auto("readwise", "e"),
      auto("notion", "f"),
      auto("oura", "g"),
    ],
    title: "Home: seven sources in mixed states",
  }),
  defineScene({
    id: "add-catalog",
    journey: "add-source",
    pages: [{ expect: "Steam", path: "/sources/add" }],
    step: 1,
    steps: [{ register: ["steam", "venmo", "github", "amazon", "chase", "github_browser"] }, { catalog: [{ available: "1.0.0", connector: "steam", installed: "1.0.0" }, { available: "1.0.0", connector: "venmo", installed: "1.0.0" }, { available: "1.0.0", connector: "github", installed: "1.0.0" }, { available: "1.0.0", connector: "amazon", installed: "1.0.0" }, { available: "1.0.0", connector: "chase", installed: "1.0.0" }, { available: "1.0.0", connector: "github_browser", installed: "1.0.0" }] }],
    title: "Add a data source: the catalog",
  }),
  defineScene({
    id: "add-key-form",
    journey: "add-source",
    pages: [{ expect: "Steam", path: "/sources/add/steam" }],
    step: 2,
    steps: [{ register: ["steam", "venmo", "github", "amazon", "chase", "github_browser"] }, { catalog: [{ available: "1.0.0", connector: "steam", installed: "1.0.0" }, { available: "1.0.0", connector: "venmo", installed: "1.0.0" }, { available: "1.0.0", connector: "github", installed: "1.0.0" }, { available: "1.0.0", connector: "amazon", installed: "1.0.0" }, { available: "1.0.0", connector: "chase", installed: "1.0.0" }, { available: "1.0.0", connector: "github_browser", installed: "1.0.0" }] }],
    title: "Add a data source: the form for a source that takes a saved key",
  }),
  defineScene({
    id: "add-source-blocked",
    journey: "add-source",
    pages: [{ expect: "can't be added here yet", path: "/sources/add/github_browser" }],
    step: 3,
    steps: [{ register: ["steam", "venmo", "github", "amazon", "chase", "github_browser"] }, { catalog: [{ available: "1.0.0", connector: "steam", installed: "1.0.0" }, { available: "1.0.0", connector: "venmo", installed: "1.0.0" }, { available: "1.0.0", connector: "github", installed: "1.0.0" }, { available: "1.0.0", connector: "amazon", installed: "1.0.0" }, { available: "1.0.0", connector: "chase", installed: "1.0.0" }, { available: "1.0.0", connector: "github_browser", installed: "1.0.0" }] }],
    title: "Add a data source: a browser-sign-in source this computer cannot set up yet",
  }),
  defineScene({
    id: "add-setup-in-progress",
    journey: "add-source",
    pages: [{ expect: "Venmo", path: "/connect/status/{conn:a}" }],
    step: 4,
    steps: [{ as: "a", draft: "venmo" }],
    title: "Add a data source: setup started, sign-in not saved",
  }),
  defineScene({
    id: "settings-default",
    journey: "settings",
    pages: [{ expectedConsole: [{ match: "status of 409", why: "The scene stack has no background service, so the reachability reads answer 409 and the page says so." }], expect: "Settings", name: "settings", path: "/settings" }, { expectedConsole: [{ match: "status of 409", why: "The scene stack has no background service, so the reachability reads answer 409 and the page says so." }], expect: "Remote access", name: "remote-access", path: "/settings/remote-access" }],
    step: 1,
    steps: [],
    title: "Settings: a fresh server, remote access off",
  }),
  defineScene({
    id: "settings-sections",
    journey: "settings",
    pages: [
      { expect: "Password", name: "sign-in", path: "/settings/sign-in" },
      { expect: "Data source updates", name: "packages", path: "/settings/packages" },
      { expect: "Tokens", name: "tokens", path: "/deployment/tokens" },
      { expect: "Notifications", name: "notifications", path: "/notifications" },
      { expect: "Privacy", name: "privacy", path: "/privacy" },
      { expectedConsole: [{ match: "status of 409", why: "The scene stack has no background service, so the reachability reads answer 409 and the page says so." }], expect: "technical details", name: "technical", path: "/settings/technical" },
      { expect: "Collectors", name: "collectors", path: "/device-exporters" },
      { expect: "Webhooks", name: "webhooks", path: "/event-subscriptions" },
      { expect: "Server", name: "server", path: "/deployment" },
      { expect: "Sign-in apps", name: "provider-apps", path: "/deployment/provider-apps" },
    ],
    step: 2,
    steps: [],
    title: "Settings: each section as it loads on a fresh server",
  }),
  defineScene({
    id: "apps-connect-an-app",
    journey: "apps",
    pages: [{ expect: "Connect an app", path: "/connect" }],
    step: 2,
    steps: [],
    title: "Connect an app: the address to give an assistant, remote access off",
  }),
  defineScene({
    id: "apps-none",
    journey: "apps",
    pages: [{ expect: "Apps", path: "/grants" }],
    step: 1,
    steps: [],
    title: "Apps that can read: none",
  }),
] as const
