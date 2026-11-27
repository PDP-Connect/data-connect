// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Every scene. Order is gallery order. */

import { firstSyncScenes } from "./first-sync.ts"
import { sourceRowScenes } from "./source-rows.ts"
import { listScenes } from "./lists.ts"

export const scenes = [...firstSyncScenes, ...sourceRowScenes, ...listScenes] as const

export type SceneId = (typeof scenes)[number]["id"]
