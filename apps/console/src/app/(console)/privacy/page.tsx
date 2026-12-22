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
  const durability = await getAccessHistoryDurability().catch(() => ({
    statement: ["Couldn't read what a restored backup does to ended access. Reload to try again."],
  }));
  const statements = Array.isArray(durability?.statement) && durability.statement.every(line => typeof line === "string")
    ? durability.statement : undefined;
  return (
    <RecordroomShellWithPalette>
      <DocumentPage title="Privacy" trail={settingsTrail("Privacy")}>
        <PrivacyContent builtInDesktopServer={isManagedDesktopHost(null)} durabilityStatements={statements} />
      </DocumentPage>
    </RecordroomShellWithPalette>
  );
}
