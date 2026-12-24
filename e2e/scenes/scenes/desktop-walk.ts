// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { gettingReadyCopy, programCopy } from "../../../apps/console/src/app/(console)/sources/add/connect-copy.ts"
import { defineScene } from "../scene-types.ts"

const collectorKey = "codex"
const collectorPage = `/data-sources/add/${collectorKey}`
const addCollector = [{ role: "button", name: gettingReadyCopy.add("OpenAI Codex CLI") }] as const
const localSetup = [{ role: "button", name: programCopy.localSetup }] as const
const showDeviceSources = { enableEarlyFeature: "Data sources that copy from your own devices" } as const
const installedCollector = [
  { register: [collectorKey] },
  { catalog: [{ connector: collectorKey, installed: "1.0.0", available: "1.0.0" }] },
  showDeviceSources,
] as const
const practiceMessage = "The practice library book drop closes at 6 p.m."
const retiredKind = {
  stream: "coverage_diagnostics",
  key: "practice-copy-check",
  data: { id: "practice-copy-check", status: "collected", reason: "Practice copy diagnostics" },
} as const

export const desktopWalkScenes = [
  defineScene({
    id: "desktop-collector-feature-off",
    title: "A direct link to a device data source while its Early feature is off",
    steps: [{ register: [collectorKey] }, { catalog: [{ connector: collectorKey, installed: "1.0.0", available: "1.0.0" }] }],
    pages: [{
      absent: ["Page not found", programCopy.copySetup],
      also: ["Data sources that copy from your own devices"],
      expect: "Early features",
      path: collectorPage,
    }],
  }),
  defineScene({
    id: "desktop-collector-network-setup",
    title: "Add a data source: copy a one-time setup command for the same network",
    publicOrigin: "http://192.168.23.7:7664",
    // This scene shows the setup command, not installing its package. Seed the
    // practice package so the real setup page can prepare the command on open.
    steps: installedCollector,
    pages: [{ also: [programCopy.sameNetwork, programCopy.copySetup], expect: programCopy.enrollmentLifetime(15), path: collectorPage }],
  }),
  defineScene({
    id: "desktop-collector-local-only",
    title: "Add a data source: the command can only work on this computer",
    steps: [showDeviceSources],
    pages: [{ actions: addCollector, changesWorld: true, also: [programCopy.remoteRequired], expect: programCopy.localSetup, path: collectorPage }],
  }),
  defineScene({
    id: "desktop-collector-before-sync",
    title: "The collector checked in and sent only retired diagnostics",
    steps: installedCollector,
    pages: [
      { actions: localSetup, enrollCollector: { as: "a", records: [retiredKind] }, expect: "Waiting for the first sync", path: collectorPage },
      { expect: "Not synced yet", path: "/" },
      { expect: "Not synced yet", path: "/data-sources" },
      { absent: ["Copy everything again", "This computer OpenAI Codex CLI"], also: ["This computer", "Copy everything", "Remove OpenAI Codex CLI"], expect: "Not synced yet", path: "/data-sources/{conn:a}" },
    ],
  }),
  defineScene({
    id: "desktop-collector-after-sync",
    title: "The collector has records and skips retired diagnostics",
    steps: [{ picker: { as: "reader", client: "Practice reader" } }, ...installedCollector],
    pages: [
      {
        actions: localSetup,
        enrollCollector: {
          as: "a",
          waitForSyncTime: true,
          records: [
            retiredKind,
            { stream: "messages", key: "practice-message", data: { id: "practice-message", session_id: "practice-session", content: practiceMessage, role: "user" } },
          ],
        },
        expect: "See your data",
        path: collectorPage,
      },
      { expect: practiceMessage, path: "/" },
      { expect: practiceMessage, path: "/explore" },
      { also: [{ in: "From your devices", text: "OpenAI Codex CLI · This computer" }], expect: "just now", heardOnce: ["time: Last synced just now"], path: "/data-sources" },
      { absent: ["This computer OpenAI Codex CLI"], also: ["This computer", "Copy everything again", "Remove OpenAI Codex CLI"], expect: "Synced ", path: "/data-sources/{conn:a}" },
      { expect: "1 older record of a type this source no longer provides", path: "/data-sources/{conn:a}/technical" },
      { expect: "Practice reader", path: "/oauth/authorize?{picker:reader}" },
    ],
  }),
  defineScene({
    id: "desktop-password-unset",
    title: "The owner can set a password from the desktop console",
    dials: { password: "desktop" },
    localDesktop: true,
    steps: [],
    pages: [
      { expect: "No password yet", path: "/settings" },
      { expect: "Choose a password", path: "/settings/password-and-sign-in" },
    ],
  }),
  defineScene({
    id: "desktop-settings-this-computer",
    title: "This computer with launch at login off",
    dials: { desktopService: "present" },
    localDesktop: true,
    steps: [],
    pages: [{
      also: ["Launch at login", "Start minimized", "Keep running when the window is closed", "Quit DataConnect"],
      expect: "Start DataConnect automatically when you sign in to this computer. Off by default.",
      heading: "This computer",
      path: "/settings/this-computer",
    }],
  }),
  defineScene({
    id: "desktop-settings-recovery-code",
    title: "Recovery code before it is shown",
    dials: { desktopService: "present" },
    localDesktop: true,
    steps: [],
    pages: [{
      also: ["Show recovery code", "this code unlocks them again"],
      expect: "Recovery code",
      heading: "Recovery code",
      path: "/settings/recovery-code",
    }],
  }),
  defineScene({
    id: "desktop-password-chosen",
    title: "The desktop console now offers to change the owner's password",
    dials: { password: "desktop-chosen" },
    localDesktop: true,
    steps: [],
    pages: [
      { expect: "Password set", path: "/settings" },
      { expect: "Change password", path: "/settings/password-and-sign-in" },
    ],
  }),
] as const
