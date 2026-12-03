// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Wire codes for a connector registration the held source identity refuses.
 * Both answer HTTP 409. The registration rolls back, so the previous install
 * and its grants stay as they were, and a retry returns the same refusal.
 * Dependency-free so the console can import them.
 *
 * `SOURCE_IDENTITY_REFUSED`: the registration names a different source than the
 * one the connector retains from its older setup (Core Section 5), and no
 * verified move to the new source applies.
 *
 * `SOURCE_IDENTITY_COLLISION`: a verified move to the new source applies, but
 * it cannot be made safely, because another current connector holds the same
 * identity or a handle or webhook record already exists under the new one.
 */
export const SOURCE_IDENTITY_REFUSED = "connector_source_identity_refused";
export const SOURCE_IDENTITY_COLLISION = "connector_source_identity_collision";
