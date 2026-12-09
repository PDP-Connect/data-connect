// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Callout } from "@pdpp/operator-ui/components/primitives";
import type { ReactNode } from "react";

/**
 * The one way a part of a page says it could not be read: one sentence in a notice, and when a retry can
 * help, a real "Try again" button (TryAgain or TryAgainLink) beside it. The button sits under the words,
 * so a narrow screen needs no second layout. Pass `retry` only for an actual failure; a check that is still running shows no retry.
 */
export function FailureNotice({ children, retry }: { children: ReactNode; retry?: ReactNode }) {
  return (
    <Callout tone="danger">
      <div className="rr-g-stack">
        <p>{children}</p>
        {retry ? <div className="rr-g-buttons">{retry}</div> : null}
      </div>
    </Callout>
  );
}
