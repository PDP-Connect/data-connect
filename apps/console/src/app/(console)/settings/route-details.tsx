// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { UNKNOWN_VALUE_SENTENCE } from "../lib/enum-labels.ts";
import { ValueReading } from "./value-reading.tsx";

type Observed<T> = { known: true; value: T } | { known: false; reason: string };

function ObservedText({ observed }: { observed: Observed<string> }) {
  return observed.known ? (
    <>{observed.value}</>
  ) : (
    <>
      {UNKNOWN_VALUE_SENTENCE}{" "}
      Code: <code className="font-mono">{observed.reason}</code>
    </>
  );
}

/** The address lines of one route's details: what was asked for, what is in use, and whether it was stopped here. */
export function RouteAddressDetails({
  asked,
  authority,
  inUse,
  stoppedLocally,
}: {
  asked: Observed<string>;
  authority: unknown;
  inUse: Observed<string>;
  stoppedLocally: boolean;
}) {
  return (
    <>
      <p className="break-words">
        Address you asked for: <ObservedText observed={asked} />
      </p>
      <p className="break-words">
        Address in use (reported by <ValueReading value={authority} />
        ): <ObservedText observed={inUse} />
      </p>
      <p>{stoppedLocally ? "Stopped locally" : "Not confirmed as stopped on this computer"}</p>
    </>
  );
}

/** The codes under a turn-on or turn-off operation. The recovery reason is a code, not a sentence. */
export function OperationCodes({ failureCode, recoveryReason }: { failureCode?: string | null; recoveryReason?: string | null }) {
  return (
    <>
      {failureCode ? (
        <p>
          Code: <code className="font-mono">{failureCode}</code>
        </p>
      ) : null}
      {recoveryReason ? (
        <p>
          Recovery code: <code className="font-mono">{recoveryReason}</code>
        </p>
      ) : null}
    </>
  );
}
