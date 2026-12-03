// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** A model's size in gigabytes, written one way everywhere: two decimals. */
export const gb = (bytes: number) =>
	bytes > 0 ? `${(bytes / 1e9).toFixed(2)} GB` : "size unknown";
