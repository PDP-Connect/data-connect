// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export class ConnectionFileUploadError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: { readonly bytes_needed: number } | undefined;
  constructor(status: number, code: string, message: string, details?: { readonly bytes_needed: number }) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
