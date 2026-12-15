// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";

mock.module("../add/add-source-catalog-read.ts", {
  namedExports: {
    readAddSourceCatalog: () =>
      new Promise(() => {
        /* Deliberately never settles: the registry is unreachable. */
      }),
    findCatalogEntry: () => null,
  },
});
mock.module("../../components/existing-sources-by-connector.ts", {
  namedExports: { existingSourcesByConnectorCatalog: () => Promise.resolve({}) },
});
mock.module("../../lib/connector-install-client.ts", {
  namedExports: { getConnectorInstallSnapshot: () => Promise.resolve(null) },
});
const { AddAnotherAccount } = await import("./add-another-account.tsx");
// The catalog never settles, so returning at all proves the deadline fired; the
// timeout fails a hang without racing a wall-clock bound against a busy runner.
test("an optional catalog that never answers cannot keep the source page stream open", { timeout: 5_000 }, async () => {
  const result = await AddAnotherAccount({ connectorKey: "gmail", deadlineMs: 5 });
  const { document } = new JSDOM(renderToStaticMarkup(result)).window;
  const row = document.querySelector(".rr-g-row");
  assert.equal(row?.querySelector(".rr-g-row__name")?.textContent, "Add another account");
  assert.equal(row?.querySelector('.rr-g-row__second [role="alert"]')?.textContent, "Could not check whether another account can be added.");
  assert.equal(row?.querySelector(".rr-g-row__trail button")?.textContent, "Try again");
});
