// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The reference server did not answer at all (connection refused, timed out, DNS). Kept apart from
 * `owner-token.ts` because that module is server-only and the shared page loaders are also loaded by
 * a bare Node test suite; `owner-token.ts` re-exports this class so there is one class to test with.
 */
export class ReferenceServerUnreachableError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "ReferenceServerUnreachableError";
  }
}
