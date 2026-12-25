// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The names of the server checks, written once. A check has a name the server-side rows carry
 * (`check:` in the readiness rows) and the server checks screen turns it into a name a person reads.
 */

/** The names the readiness rows carry; the screen maps each to the name a person reads. */
export const CHECK_OWNER_PASSWORD_GATE = "Owner password gate";
export const CHECK_REFERENCE_ORIGIN_ALIGNMENT = "Reference origin alignment";
export const CHECK_STORAGE_BACKEND = "Storage backend";
export const CHECK_EMBEDDING_CACHE = "Embedding cache";
export const CHECK_MCP_REFRESH_TOKEN_ADVERTISEMENT = "MCP refresh-token advertisement";

/** The name a person reads for the storage check on the technical list. */
export const STORAGE_CHECK_NAME = "Storage";

/** The name a person reads for the check of the index that search by meaning reads. */
export const SEARCH_INDEX_CHECK_NAME = "Search index";
