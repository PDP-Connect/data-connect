// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { contentTypeForFileName } from "../../polyfill-connectors/src/local-media-blob-hydration.ts";

test("AVIF photo hydration keeps the image media type", () => {
  assert.equal(contentTypeForFileName("photo.AVIF"), "image/avif");
  assert.equal(contentTypeForFileName("photo.avif.backup"), "application/octet-stream");
});
