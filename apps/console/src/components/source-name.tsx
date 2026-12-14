// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { Fragment } from "react";

/**
 * A data source's name as every page draws it: never cut with "…", and never broken inside an
 * address or a word when it can break at "·" — the break comes after "·", so an address stays
 * whole on its line. A segment with no "·" breaks only when it alone would overflow
 * (grammar.css, `.rr-source-name`). The name read or copied is unchanged: `<wbr>` holds no text.
 */
export function SourceName({ value }: { value: string }) {
  return (
    <bdi className="rr-source-name">
      {value.split(/(?<=· )/u).map((part, index) => (
        <Fragment key={`${index}:${part}`}>{part}{part.endsWith("· ") ? <wbr /> : null}</Fragment>
      ))}
    </bdi>
  );
}
