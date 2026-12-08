// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Sign-in links made before they recorded the client they were made under.
 *
 * A provider can give each client its own subject for a person, so a link counts only while it was made under the
 * active client. These old links carry no client and no time, so nothing says which client made them, and the old
 * rule let the household move from client A to client B while keeping every link. Giving each one the client active
 * at upgrade would treat a subject made for A as verified for B.
 *
 * One kind of link does have positive evidence. The old rule refused to change the client or the provider while
 * someone depended on the provider (no password the sign-in page can use, see `canSignInWithPassword`), so a person
 * who depends on it today joined after the last change: their link was made under the client that is active now.
 * Every other link stays without a client. It counts as needing to be linked again, which the person does with their
 * password; nothing is matched by email. The install's first admin signs in with the server's own password, so
 * they link again too.
 *
 * One statement for SQLite and PostgreSQL. It runs once, when the column is added.
 */
export const FILL_LEGACY_LINK_CLIENT_SQL = `UPDATE people_oidc_identities SET client_id = (
  SELECT c.client_id FROM people_oidc_config c WHERE c.slot = 'active' AND c.issuer = people_oidc_identities.issuer
)
WHERE client_id IS NULL
  AND person_id IN (
    SELECT p.person_id FROM people p
    WHERE p.verifier_json IS NULL OR (p.sign_in_name IS NULL AND (SELECT COUNT(*) FROM people) > 1)
  )
  AND person_id NOT IN (
    SELECT p.person_id FROM people p JOIN people_install_state s ON s.adopted_subject_id = p.subject_id
  )`;
