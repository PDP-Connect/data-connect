// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Metadata } from "next";
import { requireAdminConsolePage } from "../admin-page-guard.ts";
import { TaskPage } from "../../components/page-kinds.tsx";
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx";
import { loadOwnerPasswordState } from "../owner-password-data.ts";
import { settingsTrail } from "../settings-trail.ts";
import { ProviderSettings } from "./provider-settings.tsx";

const title = "How people sign in";
export const metadata: Metadata = { title };

export default async function ProviderSettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ test?: string | string[] }>;
}) {
  const { enabled } = await requireAdminConsolePage("/settings/how-people-sign-in");
  const { test } = await searchParams;
  const password = enabled ? await loadOwnerPasswordState() : null;

  return (
    <RecordroomShellWithPalette>
      <TaskPage intro="Use a sign-in service your home already uses." title={title} trail={settingsTrail(title)}>
        {enabled
          ? <ProviderSettings hasPassword={password?.source != null} testResult={typeof test === "string" ? test : undefined} />
          : <p>Turn on sign-in to set up a sign-in service.</p>}
      </TaskPage>
    </RecordroomShellWithPalette>
  );
}
