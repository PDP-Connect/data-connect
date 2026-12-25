// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The made-up data the journeys use: games on Steam, payments on Venmo, repositories on GitHub. */
import { done, record, type SceneMessage, type SceneStep, type Script } from "../scenes/scene-types.ts"
import { STEAM_ID, steam, steamProfile } from "../scenes/scenes/kit.ts"
import type { World } from "./person.ts"

/** A Steam sync that finds these games. The names are the words a journey looks for. */
export function games(names: readonly string[], firstNumber = 1): Script {
  const found = names.map((name, index) => {
    const id = `${STEAM_ID}:${firstNumber + index}`
    return record("owned_games", id, { appid: 400 + firstNumber + index, id, name, playtime_forever: 60, steamid: STEAM_ID })
  })
  return { messages: [steamProfile, ...found, done(found.length + 1)] }
}

/** Steam is connected and its first sync found these games. */
export const steamWith = (names: readonly string[]): SceneStep => steam("steam", games(names))

export const payment = (id: string, note: string): SceneMessage =>
  record("transactions", id, { amount_cents: 1200, date_created: new Date().toISOString(), id, is_owner_actor: true, note, payment_type: "pay" })

export const repository = (name: string): Script => ({
  messages: [record("repositories", name, { full_name: `sam/${name}`, id: name, name }), done(1)],
})

export function sourcePage(world: World, as: string): string {
  const id = world.seeded.connections[as]
  if (!id) throw new Error(`The made-up data has no data source "${as}"`)
  return `/data-sources/${encodeURIComponent(id)}`
}
