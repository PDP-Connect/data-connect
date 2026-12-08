// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { enumReading } from "../lib/enum-labels.ts";

/** A stored value as a person reads it: its label, or for a value with no label its code alone, labelled. */
export function ValueReading({ value }: { value: unknown }) {
  const { code, text } = enumReading(value);
  return (
    <>
      {text}
      {code ? (
        <>
          {text ? " " : null}
          Code: <code className="font-mono">{code}</code>
        </>
      ) : null}
    </>
  );
}
