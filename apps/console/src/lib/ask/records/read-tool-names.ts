// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The DataConnect server's own read tools, used only if the server stops
 * marking its tools read-only. A test pins this list to the server's.
 */
export const DATACONNECT_READ_TOOL_NAMES = [
	"schema",
	"query_records",
	"search",
	"fetch",
	"aggregate",
	"read_record_field",
] as const;
