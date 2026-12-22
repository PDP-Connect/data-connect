// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type AppAccess, type AppAccessSourceIdentity, sameAppAccessSource } from "./app-access.ts";

export interface RemoveAppAccessInput {
  client_ids: string[];
  pdpp_disposition: "keep" | "delete";
  source?: AppAccessSourceIdentity;
}

export const ENDING_DISPOSITION_REQUIRED = "Say whether the app may keep the data or must delete it: pdpp_disposition is keep or delete.";

export interface RemoveAppAccessResult {
  object: "app_access_remove_result";
  ended_count: number;
  failed_count: number;
  ended_grant_ids: string[];
  failed_grant_ids: string[];
}

export class AppAccessRemovalError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

interface RemovalDependencies {
  /** Looks the package up and checks it belongs to this owner and these apps; throws when it does not or cannot be read. */
  authorizePackage: (id: string) => Promise<void>;
  list: () => Promise<AppAccess[]>;
  /**
   * Ends all of it in one store transaction: it returns only after everything ended, and throws having ended nothing.
   * It returns the grants the transaction itself ended, which can include a grant that joined a package after the
   * request was read; the receipt reports that list, not the one worked out beforehand.
   */
  endAccess: (ids: { grantIds: string[]; packageIds: string[] }) => Promise<{ ended_grant_ids: string[] }>;
}

/** Authorize every registration, then end all selected access in one transaction: all of it ends or none of it does. */
export async function removeAppAccess(
  input: RemoveAppAccessInput,
  deps: RemovalDependencies,
): Promise<RemoveAppAccessResult> {
  if (input.pdpp_disposition !== "keep" && input.pdpp_disposition !== "delete") {
    throw new AppAccessRemovalError(ENDING_DISPOSITION_REQUIRED);
  }
  const apps = await deps.list();
  const selected = [...new Set(input.client_ids)].map((id) => {
    const app = apps.find((entry) => entry.client_id === id);
    if (!app) {
      throw new AppAccessRemovalError("Registration has no permissions for this owner", 403);
    }
    return app;
  });
  const targets = new Set<string>();
  const packageIds = new Set<string>();
  for (const app of selected) {
    const sources = app.sources.filter(
      (entry) => !input.source || sameAppAccessSource(entry.source, input.source),
    );
    for (const source of sources) {
      for (const id of source.active_grant_ids) {
        targets.add(id);
      }
      if (!input.source && source.active_grant_ids.length) {
        for (const id of source.package_ids) {
          packageIds.add(id);
        }
      }
    }
    if (
      input.source &&
      app.sources.some(
        (entry) =>
          !sameAppAccessSource(entry.source, input.source as AppAccessSourceIdentity) &&
          entry.active_grant_ids.some((id) => targets.has(id)),
      )
    ) {
      throw new AppAccessRemovalError(
        "A permission covers other connections; remove the app's complete access instead",
      );
    }
  }
  // A package that cannot be looked up or is not this owner's stops the removal before the first write:
  // a failed lookup is an error, never a silent partial removal.
  for (const id of packageIds) {
    await deps.authorizePackage(id);
  }
  // The package cascade owns its tokens and member rows. Scoped removal never reaches it (packageIds is empty).
  const grantIds = [...targets];
  const ended =
    grantIds.length || packageIds.size
      ? (await deps.endAccess({ grantIds, packageIds: [...packageIds] })).ended_grant_ids
      : [];
  return {
    object: "app_access_remove_result",
    ended_count: ended.length,
    failed_count: 0,
    ended_grant_ids: ended,
    failed_grant_ids: [],
  };
}
