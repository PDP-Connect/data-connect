// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Metadata } from "next";
import { notFound } from "next/navigation";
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
  const [{ isAdmin, source }, { test }] = await Promise.all([loadOwnerPasswordState(), searchParams]);
  if (!isAdmin) {
    notFound();
  }

  return (
    <RecordroomShellWithPalette>
      <TaskPage intro="If you already run a sign-in service, people can use it to sign in to DataConnect. Passwords keep working." title={title} trail={settingsTrail(title)}>
        <ProviderSettings hasPassword={source !== null && source !== "provider"} testResult={typeof test === "string" ? test : undefined} />
      </TaskPage>
    </RecordroomShellWithPalette>
  );
}
