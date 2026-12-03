// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Wire code for a connector registration refused because it would change the
 * source identity the connector already holds (Core Section 5), or because the
 * identity move could not be attributed to one connector. The registration
 * rolls back, so the previous install and its grants stay as they were, and a
 * retry returns the same refusal. Dependency-free so the console can import it.
 */
export const SOURCE_IDENTITY_REFUSED = "connector_source_identity_refused";
