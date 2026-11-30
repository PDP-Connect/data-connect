// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { formatTimestamp } from "./rs-client.ts";

import { pickSemanticTimestamp, type SemanticTimestamp } from "./semantic-timestamp.ts";

export { pickSemanticTimestamp, type SemanticTimestamp };

const UNDERSCORE_RE = /_/g;
const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function humanizeFieldName(field: string): string {
  return field.replace(UNDERSCORE_RE, " ");
}

export function formatSemanticTimestamp(value: string): string {
  if (ISO_DATE_ONLY_RE.test(value)) {
    return value;
  }
  return formatTimestamp(value);
}

export function primaryTimestamp(
  semanticTimestamp: SemanticTimestamp,
  emittedAt: string
): { value: string; label: string; secondary: { label: string; value: string } | null } {
  if (semanticTimestamp) {
    return {
      label: humanizeFieldName(semanticTimestamp.field),
      secondary: { label: "ingested", value: formatTimestamp(emittedAt) },
      value: formatSemanticTimestamp(semanticTimestamp.value),
    };
  }
  return {
    label: "ingested",
    secondary: null,
    value: formatTimestamp(emittedAt),
  };
}
