// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Points PDPP_DATA_DIR at a fresh temp directory. Import it first in a test
 * file: the controller builds its install store when its module loads, and that
 * store reads the data directory then. ES module imports run in order, so this
 * runs before the controller does.
 */
export const dataDir = mkdtempSync(join(tmpdir(), "pdpp-test-data-dir-"));
process.env.PDPP_DATA_DIR = dataDir;
process.once("exit", () => rmSync(dataDir, { force: true, recursive: true }));
