// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { ReferenceServerUnreachableError } from "../../lib/owner-token.ts";
import { readAddSourceCatalog } from "./add-source-catalog-read.ts";
import { AddSourceTask } from "./add-source-header.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import { isDeterministicSourcesReadError } from "../read-error-classification.ts";
import { ADD_SOURCE_COPY, buildAddSourceList } from "./add-source-list-model.ts";
import { AddSourceList, AddSourceLoadFailed } from "./add-source-list.tsx";
import { setupErrorCopy } from "./setup-error-copy.ts";

export const dynamic = "force-dynamic";

interface PageParams {
  error?: string;
  source_q?: string;
}

export default async function AddSourcePage({ searchParams }: { searchParams: Promise<PageParams> }) {
  const params = await searchParams;
  let model: ReturnType<typeof buildAddSourceList>;
  let existingAccountsUnavailable = false;
  let notFresh: Awaited<ReturnType<typeof readAddSourceCatalog>>["catalogNotFresh"];
  try {
    const read = await readAddSourceCatalog();
    notFresh = read.catalogNotFresh;
    existingAccountsUnavailable = read.existingAccountsUnavailable;
    model = buildAddSourceList(read);
  } catch (err) {
    if (err instanceof ReferenceServerUnreachableError || isDeterministicSourcesReadError(err)) {
      return (
        <RecordroomShellWithPalette>
          <AddSourceTask>
            <AddSourceLoadFailed />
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
        {existingAccountsUnavailable ? <p role="alert"><StateMark tone="attention">Could not check which accounts you have added. Reload this page to try again.</StateMark></p> : null}
        <AddSourceList model={model} notFresh={notFresh} query={sourceQuery} />
      </AddSourceTask>
    </RecordroomShellWithPalette>
  );
}
