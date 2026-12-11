// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export interface SenderDisplayFields {
  readonly name?: string | null;
  readonly email?: string | null;
}

/** Accept display fields, never an account or source identifier. */
export function senderLabel({ name, email }: SenderDisplayFields): string | undefined {
  const displayName = name?.trim();
  if (displayName) {
    return displayName;
  }
  const address = email?.trim();
  return address && /^[^\s@<>]+@[^\s@<>]+$/u.test(address) ? address : undefined;
}
