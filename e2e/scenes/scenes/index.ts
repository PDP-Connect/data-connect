// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Every scene. Order is gallery order. */

import { firstSyncScenes, manifestWithoutDisplay } from "./first-sync.ts"
import { sourceRowScenes } from "./source-rows.ts"
import { helperScenes } from "./helper.ts"
import { pageScenes } from "./pages.ts"
import { listScenes } from "./lists.ts"
import { recordPlaceScenes } from "./record-places.ts"
import { exploreStateScenes } from "./explore-states.ts"
import { browseScenes } from "./browse.ts"
import { routeScenes } from "./routes.ts"
import { worldStateScenes } from "./world-states.ts"
import { largeAccount, largeAccountRequest } from "./large-account.ts"
import { sitePerson } from "./site-person.ts"
import { redesignScenes } from "./redesign.ts"
import { desktopWalkScenes } from "./desktop-walk.ts"
import { unknownFailureScenes } from "./unknown-failure.ts"
import { peopleInviteScenes } from "./people-invite.ts"

import { importantViewScenes } from "./important-views.ts"
import { peopleScenes } from "./people.ts"

export const scenes = [...firstSyncScenes, manifestWithoutDisplay, ...sourceRowScenes, ...listScenes, ...helperScenes, ...pageScenes, ...browseScenes, ...recordPlaceScenes, ...exploreStateScenes, ...routeScenes, ...worldStateScenes, ...redesignScenes, ...unknownFailureScenes, ...importantViewScenes, ...desktopWalkScenes, ...peopleInviteScenes, ...peopleScenes, largeAccount, largeAccountRequest, sitePerson] as const

export type SceneId = (typeof scenes)[number]["id"]
