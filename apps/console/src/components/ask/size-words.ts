// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { spaceWords } from "../../app/(console)/settings/space-used-words.ts";

/** The declared download size follows the same decimal words as other known sizes. */
export const modelDownloadSize = (bytes: number) =>
	bytes > 0 ? spaceWords(bytes) : "size unknown";

/** Keep the settings progress counter numeric rather than using stored-size descriptions for tiny amounts. */
export const downloadedGb = (bytes: number) =>
	bytes > 0 ? `${(bytes / 1e9).toFixed(2)} GB` : "size unknown";
