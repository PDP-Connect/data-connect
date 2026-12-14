// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { Fragment } from "react";
import { sourceNameBreakParts } from "../app/(console)/lib/connection-display-name.ts";

const SOURCE_ADDRESS = /\S+@\S+/u;
const LONG_SOURCE_ADDRESS_LENGTH = 32;

export function hasSourceAddress(value: string | undefined): boolean {
  return value !== undefined && SOURCE_ADDRESS.test(value);
}

/** Keep addresses together when they fit, and joined names break between parts first. */
export function SourceName({ value }: { value: string }) {
  const parts = value.split(/(?<=·) /u);
  return (
    <bdi className="rr-source-name">
      {parts.length > 1 || hasSourceAddress(value) ? parts.map((part, index) => (
        <Fragment key={`${index}:${part}`}>
          {index > 0 ? " " : null}<span className="rr-source-name__part" data-source-address={hasSourceAddress(part) && part.length >= LONG_SOURCE_ADDRESS_LENGTH ? "long" : undefined}>{part}</span>
        </Fragment>
      )) : sourceNameBreakParts(value).map((part, index) => (
        <Fragment key={`${index}:${part}`}>{part}{/[@.-]$/u.test(part) ? <wbr /> : null}</Fragment>
      ))}
    </bdi>
  );
}
