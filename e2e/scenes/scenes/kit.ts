// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Short builders so each scene is a few lines. All data is invented.
 * Steam (static secret, background-safe) is the default source because its
 * first sync needs no sign-in prompt and it may run on a schedule; Venmo is the
 * source with a security check (OTP).
 */

import { defineScene, done, record, type Scene, type SceneMessage, type SceneStep, type Script } from "../scene-types.ts"

export const STEAM_ID = "76561190000000001"

export const steamProfile = record("profile", STEAM_ID, { personaname: "Sam Plays", steamid: STEAM_ID })
export const steamGame = (n: number) =>
  record("owned_games", `${STEAM_ID}:${n}`, { appid: 400 + n, id: `${STEAM_ID}:${n}`, name: `Portal ${n}`, playtime_forever: 60 * n, steamid: STEAM_ID })

/** A Steam run: profile plus `games` owned games, then the given extra messages, then DONE. */
export function steamRun(games = 2, extra: SceneMessage[] = [], status: "succeeded" | "failed" = "succeeded"): Script {
  const records = [steamProfile, ...Array.from({ length: games }, (_, i) => steamGame(i + 1))]
  const last: SceneMessage =
    status === "succeeded"
      ? done(records.length)
      : ({ error: { code: "upstream_unavailable", message: "Steam answered 503", retryable: true }, records_emitted: records.length, status: "failed", type: "DONE" } as SceneMessage)
  return { messages: [...records, ...extra, last] }
}

export const steam = (as: string, first: Script, displayName?: string, steamId = STEAM_ID): SceneStep => ({
  as,
  connect: "steam",
  displayName,
  fields: { steamid: steamId },
  first,
})

export const venmoSecurityCheck: SceneMessage = {
  kind: "otp",
  message: "Enter the code Venmo sent to your phone",
  request_id: "req_security_check",
  timeout_seconds: 600,
  type: "INTERACTION",
} as SceneMessage

export const venmo = (as: string, first: Script): SceneStep => ({
  as,
  connect: "venmo",
  first,
  secret: { password: "scene-password", username: "sam@example.com" },
})

export const skip = (stream: string, reason: string, message: string): SceneMessage =>
  ({ message, reason, stream, type: "SKIP_RESULT" }) as SceneMessage

export const failedDone = (code: string, message: string, records = 0, retryable = false): SceneMessage =>
  ({ error: { code, message, retryable }, records_emitted: records, status: "failed", type: "DONE" }) as SceneMessage

/** DONE that claims every requested stream was fully collected (the scene connector fills in START's scope). */
export const doneCovered = (records: number): SceneMessage =>
  ({ coverage: "_all_collected", records_emitted: records, status: "succeeded", type: "DONE" }) as unknown as SceneMessage

export const hold: SceneMessage = { type: "_hold" }

/** A first-sync page scene for one connection named "a". */
export function firstSync<const I extends string>(id: I, title: string, steps: SceneStep[], expect: string, step: number): Scene & { id: I } {
  return defineScene({
    id,
    journey: "first-sync",
    pages: [{ expect, path: "/connect/status/{conn:a}" }],
    step,
    steps,
    title,
  })
}

/** A source-status scene: the Data sources list and the source's own page. */
export function sourceRow<const I extends string>(id: I, title: string, steps: SceneStep[], listExpect: string, pageExpect = listExpect, extraPages: Scene["pages"] = [], sourceAbsent: readonly string[] = []): Scene & { id: I } {
  return defineScene({
    id,
    journey: "source-status",
    pages: [
      { expect: listExpect, name: "sources", path: "/data-sources" },
      { absent: sourceAbsent, expect: pageExpect, name: "source", path: "/data-sources/{conn:a}" },
      ...extraPages,
    ],
    steps,
    title,
  })
}
