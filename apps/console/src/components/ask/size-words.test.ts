// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { downloadedGb, modelDownloadSize } from "./size-words.ts";

test("the declared model size follows the shared decimal rule, without implying a zero-sized model", () => {
	assert.equal(modelDownloadSize(4_370_000_000), "4.4 GB");
	assert.equal(modelDownloadSize(1_049_615_680), "1 GB");
	assert.equal(modelDownloadSize(900_000), "Less than 1 MB");
	assert.equal(modelDownloadSize(0), "size unknown");
	assert.equal(modelDownloadSize(-1), "size unknown");
});

test("download progress keeps its existing numeric wording for a loaded amount", () => {
	assert.equal(downloadedGb(500), "0.00 GB");
	assert.equal(downloadedGb(1_230_000_000), "1.23 GB");
});
