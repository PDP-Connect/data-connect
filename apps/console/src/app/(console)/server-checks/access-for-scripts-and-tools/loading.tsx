// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { SCRIPT_ACCESS_LABEL } from "../../deployment/tokens/script-access-label.ts";

import { developersTrail } from "../../settings/settings-trail.ts";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { NamedPageLoadingSkeleton } from "../../components/named-page-loading.tsx";

/** Route-level loading state for tokens for scripts and tools: its trail, its title and the rows it shows. */
export default function TokensLoading() {
  return (
    <RecordroomShellWithPalette>
      <NamedPageLoadingSkeleton breadcrumbs={developersTrail({ label: SCRIPT_ACCESS_LABEL })} framed label="tokens" shape="list" title={SCRIPT_ACCESS_LABEL} />
    </RecordroomShellWithPalette>
  );
}
