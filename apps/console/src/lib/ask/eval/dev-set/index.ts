// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ExpectedConversation } from "../turn-format.ts";
import { CORE } from "./core.ts";
import { EDGES } from "./edges.ts";
import { PHRASING } from "./phrasing.ts";

/** The 40-conversation development set over the invented world. The held-out set is not in this repository. */
export const DEV_SET: readonly ExpectedConversation[] = [
	...CORE,
	...EDGES,
	...PHRASING,
];
