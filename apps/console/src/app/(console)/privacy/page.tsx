// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Metadata } from "next";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { DocumentPage } from "../components/page-kinds.tsx";
import { isManagedDesktopHost } from "../settings/settings-host.ts";
import { settingsTrail } from "../settings/settings-trail.ts";
import { PrivacyContent } from "./privacy-content.tsx";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Privacy",
};

export default function PrivacyPage() {
  return (
    <RecordroomShellWithPalette>
      <DocumentPage title="Privacy" trail={settingsTrail("Privacy")}>
        <PrivacyContent builtInDesktopServer={isManagedDesktopHost(null)} />
      </DocumentPage>
    </RecordroomShellWithPalette>
  );
}
