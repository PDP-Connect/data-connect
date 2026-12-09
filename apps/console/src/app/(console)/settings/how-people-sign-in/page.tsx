// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import Link from "next/link";
import type { Metadata } from "next";
import { requireAdminConsolePage } from "../admin-page-guard.ts";
import { TaskPage } from "../../components/page-kinds.tsx";
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx";
import { loadOwnerPasswordState } from "../owner-password-data.ts";
import { settingsTrail } from "../settings-trail.ts";
import { ProviderSettings } from "./provider-settings.tsx";
import { TurnOnSignInLink } from "../turn-on-server-sign-in.tsx";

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
      <TaskPage intro="If you already run a sign-in service, people can use it to sign in to DataConnect. Passwords keep working." title={title} trail={settingsTrail(title)}>
        {enabled
          // A person who signs in only through the service has no password of their own ("provider").
          ? <ProviderSettings hasPassword={password?.source != null && password.source !== "provider"} testResult={typeof test === "string" ? test : undefined} />
          : <p>Turn on sign-in before setting up a sign-in service. See <TurnOnSignInLink>how to turn on sign-in on this server</TurnOnSignInLink>.</p>}
      </TaskPage>
    </RecordroomShellWithPalette>
  );
}
