// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The sign-in helper over the fake remote browser (see ../fake-cdp.ts). */

import { defineScene } from "../scene-types.ts"
import { done } from "../scene-types.ts"
import type { SceneMessage } from "../scene-types.ts"
import { venmo } from "./kit.ts"

const signInRequest = (message: string) =>
  ({
    kind: "manual_action",
    message,
    request_id: "req_sign_in",
    timeout_seconds: 600,
    type: "INTERACTION",
  }) as SceneMessage
const signInInBrowser = signInRequest("Sign in to Venmo in the browser")

export const helperScenes = [
  defineScene({
    id: "helper-waiting-for-password",
    journey: "sign-in-helper",
    pages: [{ expect: "Venmo", heardOnce: ["Step 1 of 2: sign in", "Sign in to Venmo in the browser"], name: "helper", path: "/sync-history/{run:a}/stream?auto_open=1" }],
    step: 1,
    steps: [venmo("a", { answers: { req_sign_in: "leave" }, messages: [signInInBrowser, done(0)] })],
    title: "Venmo: the sign-in helper waits for the password, over a remote browser",
  }),
  defineScene({
    id: "helper-waiting-for-security-code",
    journey: "sign-in-helper",
    pages: [{ expect: "Venmo", heardOnce: ["Step 2 of 2: enter the security code", "Enter the code Venmo sent to your phone, in the browser"], name: "helper", path: "/sync-history/{run:a}/stream?auto_open=1" }],
    step: 2,
    steps: [venmo("a", { answers: { req_sign_in: "leave" }, messages: [{ type: "_fakeBrowser", mode: "code" } as unknown as SceneMessage, signInRequest("Enter the code Venmo sent to your phone, in the browser"), done(0)] })],
    title: "Venmo: the sign-in helper waits for a security code typed in the browser",
  }),
  defineScene({
    id: "helper-browser-lost",
    journey: "sign-in-helper",
    pages: [{ expectedConsole: [{ match: "status of 500", why: "The scene's browser is lost on purpose, so the action that opens it fails; the page turns that into \"Couldn't reach the browser.\"", requireText: "Couldn't reach the browser" }], expect: "Try again", heardOnce: ["reach the browser"], name: "helper", path: "/sync-history/{run:a}/stream?auto_open=1" }],
    step: 3,
    steps: [venmo("a", { answers: { req_sign_in: "leave" }, messages: [{ type: "_fakeBrowser", mode: "lost" } as unknown as SceneMessage, signInInBrowser, done(0)] })],
    title: "Venmo: the remote browser was lost while the helper was open",
  }),
] as const
