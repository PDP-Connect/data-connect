// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { chase, installed } from "../app/(console)/sources/add/add-flow-fixtures.ts";
import { buildAddSourceList } from "../app/(console)/sources/add/add-source-list-model.ts";
import { AddSourceList } from "../app/(console)/sources/add/add-source-list.tsx";

Object.assign(globalThis, { React });

test("registry and bundled aliases retain the declared service and its distinct ways", () => {
  const catalog = ["GitHub", "Claude"].flatMap((name) => {
    const key = name.toLowerCase();
    const declared = { serviceId: `urn:service:${key}`, serviceName: name };
    return [
      { ...chase, ...declared, connectorKey: `${key}_live`, displayName: name, readiness: { action: "configure" as const, browserBound: true, connectorKey: `${key}_live`, detail: null, reason: "host_requirement_unmet" as const } },
      { ...chase, serviceId: null, serviceName: null, connectorKey: `${key}-live`, displayName: name },
      { ...chase, ...declared, connectorKey: `${key}-export`, displayName: `${name} export`, browserExport: true },
    ];
  });
  const model = buildAddSourceList({
    catalog,
    existingAccountsUnavailable: false,
    catalogTransientlyUnavailable: false,
    existingConnectionIds: {},
    lifecycleFor: (entry) => installed(entry.connectorKey),
  });
  for (const name of ["GitHub", "Claude"]) {
    const key = name.toLowerCase();
    for (const query of ["", name]) {
      const html = renderToStaticMarkup(React.createElement(AddSourceList, { model, query }));
      // The two aliases of one way are one row; the two ways are two rows, and there is no chooser between them.
      assert.equal(html.split(`>${name}<`).length - 1, 2, `${name} has one row per way for query "${query}"`);
      assert.doesNotMatch(html, /How do you want to copy/u);
      for (const way of ["live", "export"]) {
        assert.ok(html.includes(`href="/data-sources/add/${key}-${way}"`), `${name} keeps its ${way} setup path`);
      }
    }
  }
});
