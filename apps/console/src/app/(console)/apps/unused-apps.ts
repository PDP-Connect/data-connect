// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { newestRegistrationReads } from "./app-presentation.ts";
import type { AppAccess } from "./app-access.ts";
export function unusedApps(apps: readonly AppAccess[], now = Date.now(), everyRegistration: readonly AppAccess[] = apps): AppAccess[] {
  return apps.filter((app) => {
    // An ended registration of the app counts: it is the same app reading. One that still reads does not, so an old
    // connection left beside a newer one can still be removed.
    const { lastRead } = newestRegistrationReads(app, everyRegistration.filter((other) => other.state === "stopped"));
    return app.state === "reading" && Boolean(app.since) && Date.parse(app.since as string) < now - 30 * 86_400_000 && (!lastRead || Date.parse(lastRead) < now - 30 * 86_400_000);
  });
}
/** Count the actual data sources behind an all-accounts row. */
export function appSourceCount(app: AppAccess): number {
  if (app.sourceCount !== undefined) return app.sourceCount;
  return new Set(app.sourceAccess.filter(source=>source.in_force).flatMap(source=>source.connection_ids?.length ? source.connection_ids : [source.source.connection_id ?? JSON.stringify(source.source)])).size;
}
