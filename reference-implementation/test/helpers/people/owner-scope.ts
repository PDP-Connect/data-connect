// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { personScopeFromOwnerToken } from "../../../server/person-scope.ts";

/** A named person, as an owner token checked at a route would name them: for tests of calls that now take a scope. */
export function scopeForOwner(subjectId: string) {
  return personScopeFromOwnerToken({ tokenInfo: { subject_id: subjectId } });
}
