"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { LivePoller } from "./live-poller.tsx";

/** How often the starting view asks the server again; the reference proxy's own startup page retries every 2 s. */
const RETRY_INTERVAL_MS = 2000;

/**
 * Shown instead of the outage notice while the reference server is starting. It asks
 * again every couple of seconds, so it turns into the real page, or into the outage
 * notice once the start-up deadline passes, without a click. The words are the ones
 * the reference proxy's own startup page uses ("Starting up", "The data service is
 * warming up."). When the server is preparing a large store, `note` says why this start is long.
 */
export function ServerStarting({ note = null }: { note?: string | null }) {
  return (
    <div className="rounded-r-md border border-l-4 border-l-border px-4 py-3" role="status">
      <LivePoller enabled intervalMs={RETRY_INTERVAL_MS} />
      <h2 className="pdpp-title">Starting up</h2>
      <p className="pdpp-body mt-1 text-muted-foreground">The data service is warming up.</p>
      {note ? <p className="pdpp-body mt-1 text-muted-foreground">{note}</p> : null}
      <button
        className="pdpp-caption mt-3 inline-block underline underline-offset-2 hover:text-foreground"
        onClick={() => window.location.reload()}
        type="button"
      >
        Reload
      </button>
    </div>
  );
}
