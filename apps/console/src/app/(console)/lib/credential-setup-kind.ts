// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export function isSinglePastedKey(capture: { kind: string; fields: readonly { secret: boolean }[] }): boolean {
  return capture.fields.length === 1 && capture.fields[0]?.secret === true && /(?:^|_)(?:key|token)$/.test(capture.kind);
}
