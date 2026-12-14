// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** A package COMMIT may have succeeded, so the request cannot safely mint a replacement. */
export class HostedMcpPackageCommitUnknown extends Error {
  readonly packageId: string;

  constructor(packageId: string, cause: unknown) {
    super("Could not confirm whether the grant package was saved", { cause });
    this.packageId = packageId;
  }
}
