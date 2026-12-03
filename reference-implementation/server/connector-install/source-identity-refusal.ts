// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Wire codes for a connector registration the held source identity refuses.
 * Both answer HTTP 409. The registration rolls back, so the previous install
 * and its grants stay as they were, and a retry returns the same refusal.
 * Dependency-free so the console can import them.
 *
 * `SOURCE_IDENTITY_REFUSED`: the connector still retains the identity the server
 * projected for it before sources had published identities (the legacy
 * `connectors/<id>` form), and no verified move to the incoming source applies.
 * Only this state is an older setup.
 *
 * `SOURCE_IDENTITY_COLLISION`: any other refusal. The retained identity is a
 * current one (declared, or moved by an earlier verified install) that differs
 * from the incoming one, or a verified move applies but cannot be made safely
 * because another current connector holds the same identity or a handle or
 * webhook record already exists under the new one.
 */
export const SOURCE_IDENTITY_REFUSED = "connector_source_identity_refused";
export const SOURCE_IDENTITY_COLLISION = "connector_source_identity_collision";
