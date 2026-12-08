// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type PersonScope, personScopeFromCheckedSubject } from "../../server/person-scope.ts";

/** A person scope for a test that calls a store directly with the person it seeded. */
export function scopeFor(subjectId: string): PersonScope {
  return personScopeFromCheckedSubject(subjectId, "owner_session");
}
