// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { enumReading } from "../lib/enum-labels.ts";

/** The labelled code beside a value that has no label yet. Renders nothing for a known value. */
export function UnknownValueCode({ value }: { value: unknown }) {
  const { code } = enumReading(value);
  return code ? (
    <>
      {" "}
      Code: <code className="font-mono">{code}</code>
    </>
  ) : null;
}
