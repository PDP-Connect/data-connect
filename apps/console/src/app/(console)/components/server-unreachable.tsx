// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import Link from "next/link";
import { getRsInternalUrl } from "../lib/owner-token.ts";

export function ServerUnreachable({ address = getRsInternalUrl() }: { address?: string } = {}) {
  return (
    <div className="rounded-r-md border border-l-4 border-l-destructive/60 bg-destructive/5 px-4 py-3">
      <h2 className="pdpp-title text-destructive">DataConnect can’t reach its server</h2>
      <p className="pdpp-body mt-1 text-muted-foreground">
        Check that your server is running, then reload this page.
      </p>
      <Link className="pdpp-caption mt-3 inline-block underline underline-offset-2 hover:text-foreground" href="/deployment">
        Server checks
      </Link>
      <details className="pdpp-caption mt-3 text-muted-foreground">
        <summary className="cursor-pointer">Technical details</summary>
        <p>Server address <code className="break-all font-mono text-foreground">{address}</code></p>
      </details>
    </div>
  );
}
