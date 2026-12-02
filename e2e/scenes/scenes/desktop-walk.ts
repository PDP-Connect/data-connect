// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { defineScene } from "../scene-types.ts"

const collectorPage = "/sources/add/codex"
const localSetup = [{ role: "button", name: "Set up on this computer" }] as const
const practiceMessage = "The practice library book drop closes at 6 p.m."
const retiredKind = {
  stream: "coverage_diagnostics",
  key: "practice-copy-check",
  data: { id: "practice-copy-check", status: "collected", reason: "Practice copy diagnostics" },
} as const

export const desktopWalkScenes = [
  defineScene({
    id: "desktop-collector-network-setup",
    title: "Add a data source: copy a one-time setup command for the same network",
    collectorOrigin: "http://192.168.23.7:7664",
    steps: [],
    pages: [{ expect: "This command works once and for 15 minutes.", path: collectorPage }],
  }),
  defineScene({
    id: "desktop-collector-local-only",
    title: "Add a data source: the command can only work on this computer",
    steps: [],
    pages: [{ expect: "Set up on this computer", path: collectorPage }],
  }),
  defineScene({
    id: "desktop-collector-before-sync",
    title: "The collector checked in and sent only retired diagnostics",
    steps: [{ skipSetup: true }],
    pages: [
      { actions: localSetup, enrollCollector: { as: "device", records: [retiredKind] }, expect: "Waiting for the first sync", path: collectorPage },
      { expect: "Not synced yet", path: "/" },
      { expect: "Not synced yet", path: "/sources" },
      { expect: "Not synced yet", path: "/sources/{conn:device}" },
    ],
  }),
  defineScene({
    id: "desktop-collector-after-sync",
    title: "The collector has records and skips retired diagnostics",
    steps: [{ picker: { as: "reader", client: "Practice reader" } }, { skipSetup: true }],
    pages: [
      {
        actions: localSetup,
        enrollCollector: {
          as: "device",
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
      { expect: "Synced", path: "/sources" },
      { expect: "Synced 1 minute ago.", path: "/sources/{conn:device}" },
      { expect: "1 older record of a kind this source no longer provides", path: "/sources/{conn:device}/technical" },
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
      { expect: "Set a password", path: "/settings/sign-in" },
    ],
  }),
  defineScene({
    id: "desktop-password-chosen",
    title: "The desktop console now offers to change the owner's password",
    dials: { password: "desktop-chosen" },
    localDesktop: true,
    steps: [],
    pages: [
      { expect: "Password set", path: "/settings" },
      { expect: "Change password", path: "/settings/sign-in" },
    ],
  }),
] as const
