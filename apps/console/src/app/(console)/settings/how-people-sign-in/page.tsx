// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Metadata } from "next";
import { requireAdminConsolePage } from "../admin-page-guard.ts";
import { TaskPage } from "../../components/page-kinds.tsx";
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx";
import { loadOwnerPasswordState } from "../owner-password-data.ts";
import { settingsTrail } from "../settings-trail.ts";
import { ProviderSettings } from "./provider-settings.tsx";
import { TurnOnSignInLink } from "../turn-on-server-sign-in.tsx";
import { PEOPLE_SIGN_IN_INTRO, PEOPLE_SIGN_IN_TITLE } from "./provider-settings-words.ts";

export const metadata: Metadata = { title: PEOPLE_SIGN_IN_TITLE };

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
      <TaskPage intro={PEOPLE_SIGN_IN_INTRO} title={PEOPLE_SIGN_IN_TITLE} trail={settingsTrail(PEOPLE_SIGN_IN_TITLE)}>
        {enabled
          // A person who signs in only through the service has no password of their own ("provider").
          ? <ProviderSettings hasPassword={password?.source != null && password.source !== "provider"} testResult={typeof test === "string" ? test : undefined} />
          : <p>Turn on sign-in before setting up a sign-in service. See <TurnOnSignInLink>how to turn on sign-in on this server</TurnOnSignInLink>.</p>}
      </TaskPage>
    </RecordroomShellWithPalette>
  );
}
