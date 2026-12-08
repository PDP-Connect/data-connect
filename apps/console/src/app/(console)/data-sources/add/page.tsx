// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { ReferenceServerUnreachableError } from "../../lib/owner-token.ts";
import { readAddSourceCatalog } from "../../sources/add/add-source-catalog-read.ts";
import { AddSourceTask } from "../../sources/add/add-source-header.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import { isDeterministicSourcesReadError } from "../../sources/read-error-classification.ts";
import { loadOwnerPasswordState } from "../../settings/owner-password-data.ts";
import { buildAddSourceList, setupGroup } from "../../sources/add/add-source-list-model.ts";
import { AddSourceList, AddSourceLoadFailed } from "../../sources/add/add-source-list.tsx";
import { setupErrorCopy } from "../../sources/add/setup-error-copy.ts";

export const dynamic = "force-dynamic";

interface PageParams {
  error?: string;
  catalog_retry?: string;
  source_q?: string;
}

export default async function AddSourcePage({ searchParams }: { searchParams: Promise<PageParams> }) {
  const params = await searchParams;
  const retryToken = typeof params.catalog_retry === "string" ? params.catalog_retry : undefined;
  let model: ReturnType<typeof buildAddSourceList>;
  let notFresh: Awaited<ReturnType<typeof readAddSourceCatalog>>["catalogNotFresh"];
  try {
    const [read, ownerAccess] = await Promise.all([
      readAddSourceCatalog({ boundedCatalog: true, checkKeyStorage: true, retryToken }),
      loadOwnerPasswordState(),
    ]);
    notFresh = read.catalogNotFresh;
    // Sources set up on the computer that runs DataConnect are offered to an admin only. A member gets no
    // tile for them, so a search for one ends in the ordinary "nothing matches" line.
    model = buildAddSourceList(ownerAccess.isAdmin
      ? read
      : { ...read, catalog: read.catalog.filter((entry) => setupGroup(entry) !== "computer") });
  } catch (err) {
    if (err instanceof ReferenceServerUnreachableError || isDeterministicSourcesReadError(err)) {
      return (
        <RecordroomShellWithPalette>
          <AddSourceTask>
            <AddSourceLoadFailed retryToken={retryToken} />
          </AddSourceTask>
        </RecordroomShellWithPalette>
      );
    }
    throw err;
  }
  const sourceQuery = typeof params.source_q === "string" ? params.source_q.trim() : "";
  const setupError = setupErrorCopy(typeof params.error === "string" ? params.error : undefined);
  return (
    <RecordroomShellWithPalette>
      <AddSourceTask>
        {setupError ? <p role="alert"><StateMark tone="attention">{setupError}</StateMark></p> : null}
        <AddSourceList model={model} notFresh={notFresh} query={sourceQuery} retryToken={retryToken} />
      </AddSourceTask>
    </RecordroomShellWithPalette>
  );
}
