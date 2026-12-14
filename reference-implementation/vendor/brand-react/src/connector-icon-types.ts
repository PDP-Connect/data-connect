// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export interface ConnectorIconLike {
  /** Display-only backdrop from the connector brand declaration. */
  readonly backgroundColor?: string | null;
  readonly color?: string | null;
  readonly kind?: string | null;
  readonly svg?: string | null;
}
