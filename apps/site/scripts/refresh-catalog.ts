// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Write the published catalog to public/catalog.json, the copy the page is built from and a static host serves.
// Run with `pnpm run catalog:refresh`. Then `pnpm test`: it fails until every new service has a place on the wall.

import { writeFileSync } from "node:fs";
import { fetchPublishedCatalog } from "../edge/registry.ts";

const target = new URL("../public/catalog.json", import.meta.url);

fetchPublishedCatalog(fetch).then(
  (catalog) => {
    const { generated_at, source_commit, connectors } = catalog;
    writeFileSync(target, `${JSON.stringify({ generated_at, source_commit, connectors }, null, 2)}\n`);
    console.log(`catalog.json: ${connectors.length} connectors, generated ${generated_at}`);
  },
  (error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  },
);
