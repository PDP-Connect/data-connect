// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { compareNames } from "@pdpp/display/plain-words";
import { pendingApprovalAppName, UNKNOWN_APP_NAME, type AppAccess } from "../apps/app-access.ts";

export const UNNAMED_ACTIVITY_APP = ":unnamed-apps";
const UNNAMED_ACTIVITY_LABEL = "Apps that gave no name";

function offered(app: AppAccess): boolean {
  return app.state === "reading" || (app.state === "stopped" && !app.neverRead);
}

function unnamed(app: AppAccess): boolean {
  // Practice models and older fixtures may not carry whether the app gave a name.
  return app.nameGiven === false || (app.nameGiven === undefined
    && (app.name === UNKNOWN_APP_NAME || pendingApprovalAppName(app.name, "") === ""));
}

export function appFilterOptions(apps: readonly AppAccess[]) {
  const candidates = apps.filter(offered);
  const named = candidates.filter(app => !unnamed(app))
    .sort((a, b) => compareNames(a.name, b.name))
    .map(app => ({ value: app.hrefId, label: `${app.name}${apps.some(other => other !== app && other.name === app.name) ? ` (${app.place})` : ""}` }));
  return [
    { value: "", label: "All apps" },
    ...(candidates.some(unnamed) ? [{ value: UNNAMED_ACTIVITY_APP, label: UNNAMED_ACTIVITY_LABEL }] : []),
    ...named,
  ];
}

/** Only the already owner-scoped Activity inventory can contribute client IDs. */
export function activityClientIds(apps: readonly AppAccess[], value: string): ReadonlySet<string> {
  if (value === UNNAMED_ACTIVITY_APP) {
    return new Set(apps.filter(app => offered(app) && unnamed(app)).flatMap(app => app.clientIds));
  }
  return new Set(apps.find(app => app.hrefId === value)?.clientIds);
}
