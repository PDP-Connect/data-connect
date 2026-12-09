// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { Fragment } from "react";
import { sourceNameBreakParts } from "../app/(console)/lib/connection-display-name.ts";

/**
 * A data source's name as every page draws it: never cut with "…", wrapping after "@", "." and "-"
 * first, and a word with none of them breaking anywhere only when it would overflow (grammar.css,
 * `.rr-source-name`). The name read or copied is unchanged: the break points are `<wbr>` and hold no text.
 */
export function SourceName({ value }: { value: string }) {
  return (
    <bdi className="rr-source-name">
      {sourceNameBreakParts(value).map((part, index) => (
        <Fragment key={`${index}:${part}`}>{part}{/[@.-]$/u.test(part) ? <wbr /> : null}</Fragment>
      ))}
    </bdi>
  );
}
