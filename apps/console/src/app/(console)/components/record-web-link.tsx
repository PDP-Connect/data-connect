// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";

import { openResource } from "../../../../../../src/lib/open-resource.ts";

export function RecordWebLink({ href, host }: { href: string; host: string }) {
  return (
    <a href={href} onClick={event => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      // Navigate the existing frame so the desktop console's navigation handler can open the system browser.
      void openResource(href, { kind: "external-url", newTab: false });
    }}>
      {host}
    </a>
  );
}
