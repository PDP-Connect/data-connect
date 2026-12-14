// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { Fragment } from "react";
import { sourceNameBreakParts } from "../app/(console)/lib/connection-display-name.ts";

/** A joined source name wraps between its parts before breaking inside any part. */
export function SourceName({ value }: { value: string }) {
  const parts = value.split(/(?<=·) /u);
  return (
    <bdi className="rr-source-name">
      {parts.length > 1 ? parts.map((part, index) => (
        <Fragment key={`${index}:${part}`}>
          {index > 0 ? " " : null}<span className="rr-source-name__part" data-source-address={/\S+@\S+/u.test(part) || undefined}>{part}</span>
        </Fragment>
      )) : sourceNameBreakParts(value).map((part, index) => (
        <Fragment key={`${index}:${part}`}>{part}{/[@.-]$/u.test(part) ? <wbr /> : null}</Fragment>
      ))}
    </bdi>
  );
}
