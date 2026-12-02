// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Shown instead of the outage notice while the reference server is still starting.
 * The words are the ones the reference proxy's own startup page uses ("Starting up",
 * "The data service is warming up.").
 */
export function ServerStarting() {
  return (
    <div className="rounded-r-md border border-l-4 border-l-border px-4 py-3" role="status">
      <h2 className="pdpp-title">Starting up</h2>
      <p className="pdpp-body mt-1 text-muted-foreground">The data service is warming up.</p>
      {/* An empty href reloads the current page, query included. */}
      <a className="pdpp-caption mt-3 inline-block underline underline-offset-2 hover:text-foreground" href="">
        Reload
      </a>
    </div>
  );
}
