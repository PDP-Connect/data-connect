// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Metadata } from "next";
import Link from "next/link";
import { ListPage } from "../../components/page-kinds.tsx";
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx";
import { requireAdminConsolePage } from "../admin-page-guard.ts";
import { loadStorage } from "../people/people-data.ts";
import { STORAGE_PATH } from "../people/people-model.ts";
import { StorageFigures } from "./storage-figures.tsx";

export const metadata: Metadata = { title: "Storage" };

export default async function StoragePage() {
  await requireAdminConsolePage(STORAGE_PATH);
  const storage = await loadStorage();
  return (
    <RecordroomShellWithPalette>
      {storage ? (
        <StorageFigures storage={storage} />
      ) : (
        <ListPage title="Storage">
          <p>
            Couldn’t load Storage. <Link href={STORAGE_PATH}>Try again</Link>.
          </p>
        </ListPage>
      )}
    </RecordroomShellWithPalette>
  );
}
