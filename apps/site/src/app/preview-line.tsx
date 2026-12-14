// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The one line a preview build (SITE_PINNED_CATALOG=1) carries above the bar, saying the page shows the next release's catalog. Plain text at the top of the
// page, not fixed to the screen, so a picture can leave it out. With `pinned` false it renders nothing: the public site never carries it.

import { Count } from "./built-catalog.tsx";

export function PreviewLine({ pinned }: { readonly pinned: boolean }) {
  if (!pinned) return null;
  return (
    <p className="site-preview">
      Preview: shows the <Count tier="offered" /> services offered at the next release.
    </p>
  );
}
