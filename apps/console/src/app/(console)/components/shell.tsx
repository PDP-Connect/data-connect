// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import Link from "next/link";
import { getOwnerLoginPath } from "../lib/owner-token.ts";

export { ServerUnreachable } from "./server-unreachable.tsx";

// ──────────────────────────────────────────────────────────────────────────
// Selective callouts — the few places where a real boundary deserves a box.
// ──────────────────────────────────────────────────────────────────────────

export function OwnerTokenRequired() {
  return (
    <div className="rounded-md px-4 py-3" data-surface="human">
      <h2 className="pdpp-title text-foreground">Owner token required</h2>
      <p className="pdpp-body mt-1 text-muted-foreground">
        This surface reads the owner self-export record APIs. When owner sign-in is enabled, the dashboard
        cannot auto-approve a device flow in the background.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Link
          className="pdpp-label inline-flex items-center rounded-md border border-border px-3 py-1.5 hover:bg-muted/60"
          href="/deployment/tokens"
        >
          Issue owner token →
        </Link>
        <a
          className="pdpp-label inline-flex items-center rounded-md border border-border px-3 py-1.5 hover:bg-muted/60"
          href={getOwnerLoginPath()}
        >
          Owner access →
        </a>
      </div>
    </div>
  );
}
