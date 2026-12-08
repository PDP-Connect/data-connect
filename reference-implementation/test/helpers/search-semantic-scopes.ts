// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The scopes a one-person semantic-search test passes. The person is the
 * install's default owner, who owns every connection these tests create.
 */

import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../../server/owner-auth.ts";
import { personScopeFromCheckedSubject, systemScope } from "../../server/person-scope.ts";

export const TEST_PERSON_SCOPE = personScopeFromCheckedSubject(OWNER_AUTH_DEFAULT_SUBJECT_ID, "owner_session");
export const TEST_SYSTEM_SCOPE = systemScope("test: rebuild the search index for every connection");
