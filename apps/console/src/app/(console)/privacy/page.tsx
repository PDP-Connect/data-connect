// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { ThingPage } from "../components/page-kinds.tsx"
import type { Metadata } from "next"
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx"
import { PrivacyContent } from "./privacy-content.tsx"
import { settingsTrail } from "../settings/settings-trail.ts"

export const metadata: Metadata = {
  title: "Privacy",
}

export default function PrivacyPage() {
  return (
    <RecordroomShellWithPalette>
      <ThingPage title="Privacy" trail={settingsTrail("Privacy")}>
        <PrivacyContent />
      </ThingPage>
    </RecordroomShellWithPalette>
  )
}
