// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const EDGE_SEPARATOR = /^\s*[—·-](?:\s|$)|(?:^|\s)[—·-]\s*$/u;
const EMAIL_ACCOUNT = /^\S+@\S+$/u;

export function exploreSourceAccount(label: string) {
  if (EDGE_SEPARATOR.test(label)) return undefined;

  // DataConnect joins the service and account with a middle dot. Keep the
  // existing em dash and hyphen-before-email forms, but split at the last join.
  const displayJoin = Math.max(label.lastIndexOf(" · "), label.lastIndexOf(" — "));
  const hyphen = label.lastIndexOf(" - ");
  const emailJoin = hyphen >= 0 && EMAIL_ACCOUNT.test(label.slice(hyphen + 3)) ? hyphen : -1;
  const join = Math.max(displayJoin, emailJoin);
  if (join === -1) return undefined;

  const name = label.slice(0, join);
  const account = label.slice(join + 3);
  if (!name.trim() || !account.trim() || EDGE_SEPARATOR.test(name) || EDGE_SEPARATOR.test(account)) return undefined;
  return { name, account };
}
