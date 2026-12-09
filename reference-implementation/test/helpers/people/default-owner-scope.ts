// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { personScopeFromOwnerToken } from "../../../server/person-scope.ts";

/** The install's default owner, as an owner token checked at a route would name it: for one-person tests of calls that now take a scope. */
export const defaultOwnerScope = personScopeFromOwnerToken({});
