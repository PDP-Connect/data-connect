// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { enumReading } from "../lib/enum-labels.ts";

/** A stored value as a person reads it: its label, or the shared unknown sentence with the value as a labelled code. */
export function ValueReading({ value }: { value: unknown }) {
  const { code, text } = enumReading(value);
  return (
    <>
      {text}
      {code ? (
        <>
          {" "}
          Code: <code className="font-mono">{code}</code>
        </>
      ) : null}
    </>
  );
}
