// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Caption, Eyebrow } from "@pdpp/brand-react";
import { formatCount } from "@pdpp/display/plain-words";
import type { CanonicalReadWarning } from "../lib/read-envelope.ts";

function warningKey(warning: CanonicalReadWarning): string {
  return [warning.code, warning.dropped_parameter ?? "", warning.message ?? ""].join(":");
}

/**
 * Out-of-band surface for canonical `meta.warnings`. Renders nothing when
 * empty so callers can pass it through unconditionally. We never drop data
 * because of a warning — warnings are advisory by contract.
 *
 * The structured `code` is the source of truth; `message` is a short hint
 * when the runtime supplies it. We render both compactly to keep the
 * dashboard parseable when stacked warnings appear (e.g. a
 * `deprecated_alias_used` plus a `count_downgraded`).
 */
export function WarningsBanner({ warnings }: { warnings: CanonicalReadWarning[] }) {
  if (warnings.length === 0) {
    return null;
  }
  const hasMultipleWarnings = warnings.length > 1;
  return (
    <div
      aria-live="polite"
      className="mb-4 rounded-md border border-warning/40 bg-warning-tint px-3 py-2"
      role="status"
    >
      <Eyebrow as="p" className="mb-1 text-warning">
        {hasMultipleWarnings ? `${formatCount(warnings.length, "en-US")} read warnings` : "Read warning"}
      </Eyebrow>
      <Caption as="ul" className="space-y-0.5">
        {warnings.map((w) => (
          <li className="text-foreground" key={warningKey(w)}>
            <code className="font-mono text-warning">{w.code}</code>
            {w.dropped_parameter ? (
              <>
                {" "}
                <span className="text-muted-foreground">dropped</span>{" "}
                <code className="font-mono">{w.dropped_parameter}</code>
              </>
            ) : null}
            {w.message ? <span className="text-muted-foreground"> — {w.message}</span> : null}
          </li>
        ))}
      </Caption>
    </div>
  );
}
