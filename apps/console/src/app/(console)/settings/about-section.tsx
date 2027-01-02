// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { KV, KVRow } from "@pdpp/brand-react"
import Link from "next/link"
import { OpenExternalLink } from "../components/open-external-link.tsx"
import { RowGroup } from "../components/row.tsx"

const PROJECT_URL = "https://github.com/PDP-Connect/data-connect"
const DOCS_URL = "https://pdpp.dev"
const LICENSE_URL = "https://www.apache.org/licenses/LICENSE-2.0"
const NOTICES_URL = `${PROJECT_URL}/blob/main/NOTICE`
const SUPPORT_URL = `${PROJECT_URL}/issues`

// TODO(legal): confirm the canonical privacy-policy URL and whether one policy
// covers both the DataConnect desktop and the PDPP self-hosted console.
// TODO(legal): replace the repository NOTICE link with a complete third-party
// notices artifact for every dependency shipped in the desktop bundle.

export function AboutSection() {
  return (
    <RowGroup label="About">
      <KV>
        <KVRow k="Copyright">© 2026 The PDP-Connect Contributors</KVRow>
      </KV>
      <p>Removing the desktop app does not delete your data or settings. They stay on your computer, and so does the browser the app downloaded. Turn off Launch at login before you remove the app. The README, under Source, says where the files are.</p>
      <nav aria-label="Product resources" className="rr-g-links">
        <OpenExternalLink
          href={DOCS_URL}
        >
          Docs
        </OpenExternalLink>
        <OpenExternalLink
          href={PROJECT_URL}
        >
          Source
        </OpenExternalLink>
        <OpenExternalLink
          href={LICENSE_URL}
        >
          Apache-2.0 license
        </OpenExternalLink>
        <OpenExternalLink
          href={NOTICES_URL}
        >
          Third-party notices
        </OpenExternalLink>
        <OpenExternalLink
          href={SUPPORT_URL}
        >
          Support
        </OpenExternalLink>
        <Link href="/privacy">Privacy</Link>
      </nav>
    </RowGroup>
  )
}
