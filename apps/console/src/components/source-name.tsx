// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { Fragment } from "react";
import { sourceNameBreakParts } from "../app/(console)/lib/connection-display-name.ts";

/**
 * A data source's name as every page draws it: never cut with "…", and never broken inside an
 * address or a word when it can break at "·" — the break comes after "·", so an address stays
 * whole on its line. A name with no "·" (an account alone under a heading) still wraps after
 * "@", "." and "-" first. A segment breaks anywhere else only when it alone would overflow
 * (grammar.css, `.rr-source-name`). The name read or copied is unchanged: `<wbr>` holds no text.
 */
export function SourceName({ value }: { value: string }) {
  return (
    <bdi className="rr-source-name">
      {sourceNameParts(value).map((part, index) => (
        <Fragment key={`${index}:${part}`}>{part}{breaksAfter(value, part) ? <wbr /> : null}</Fragment>
      ))}
    </bdi>
  );
}

function sourceNameParts(value: string): string[] {
  return value.includes("· ") ? value.split(/(?<=· )/u) : sourceNameBreakParts(value);
}

function breaksAfter(value: string, part: string): boolean {
  return value.includes("· ") ? part.endsWith("· ") : /[@.-]$/u.test(part);
}
