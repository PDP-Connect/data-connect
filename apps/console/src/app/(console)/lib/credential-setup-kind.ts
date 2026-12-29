// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const KEY_KIND = /(?:^|_)(?:key|token)$/;

/** The manifest declares the way a key or token (an API key, an access token), whatever else it also asks for. */
export function declaresKey(kind: string): boolean {
  return KEY_KIND.test(kind);
}

export function isSinglePastedKey(capture: { kind: string; fields: readonly { secret: boolean }[] }): boolean {
  return capture.fields.length === 1 && capture.fields[0]?.secret === true && declaresKey(capture.kind);
}

/** The button for an optional extra, in the connector's own label. "Optional" is dropped: "Add Optional …" reads wrong. */
export function extraActionWords(label: string, saved: boolean): string {
  const what = label.replace(/^optional\b[\s:,–—-]*/iu, "").replace(/\s*\(optional\)\s*$/iu, "") || label;
  return `${saved ? "Change" : "Add"} ${what}`;
}
