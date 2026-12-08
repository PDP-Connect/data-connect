// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { pairwiseOwnerReadMap, type PairwiseReadToken } from "./pairwise-rs-identity.ts";

/** Owner control information is still useful when an older AS supplies no read handles. */
export function ownerConnectionReadHandles(token: PairwiseReadToken | null | undefined): ReadonlyMap<string, string> {
  if (token?.pdpp_instance_bindings === undefined) {
    return new Map();
  }
  return pairwiseOwnerReadMap(token).byInternalId;
}
