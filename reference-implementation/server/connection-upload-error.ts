// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export class ConnectionFileUploadError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
