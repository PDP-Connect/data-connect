// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Metadata } from "next";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { DocumentPage } from "../components/page-kinds.tsx";
import { isManagedDesktopHost } from "../settings/settings-host.ts";
import { settingsTrail } from "../settings/settings-trail.ts";
import { PrivacyContent } from "./privacy-content.tsx";
import { getAccessHistoryDurability } from "../lib/ref-client.ts";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Privacy",
};

export default async function PrivacyPage() {
  const durability = await getAccessHistoryDurability().then(value => ({ value, unavailable: false }), () => ({ value: null, unavailable: true }));
  const statements = Array.isArray(durability.value?.statement) && durability.value.statement.every(line => typeof line === "string")
    ? durability.value.statement : undefined;
  return (
    <RecordroomShellWithPalette>
      <DocumentPage title="Privacy" trail={settingsTrail("Privacy")}>
        <PrivacyContent builtInDesktopServer={isManagedDesktopHost(null)} durabilityStatements={statements} durabilityUnavailable={durability.unavailable} />
      </DocumentPage>
    </RecordroomShellWithPalette>
  );
}
