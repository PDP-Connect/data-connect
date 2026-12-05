// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";

import { buildPendingConsentAuthorizationUrl } from "../server/consent-link.ts";
import { resolvePublicUrl } from "../server/metadata.ts";
import { resolveReferenceTopology } from "../server/reference-topology.ts";
import { CONSENT_LINK_LAYOUTS } from "./helpers/consent-link-layouts.ts";

// Risk: the console page links a staged request's consent address, and the console's own test says which base the
// reference server writes in each layout. If the server's rules move, that table goes stale and the page test proves
// nothing. Oracle: the base the server's own resolvers give, per layout, equals the table the page test renders.

const REQUEST_URI = "urn:pdpp:pending-consent:abc";

for (const layout of CONSENT_LINK_LAYOUTS) {
  test(`the staged consent address is written on the table's base: ${layout.name}`, () => {
    const topology = resolveReferenceTopology({
      env: { ...layout.env },
      ignoreAmbient: false,
      referenceOrigin: layout.consoleOrigin,
    });
    const request = {
      get: (name: string) => (name.toLowerCase() === "host" ? layout.asHost : undefined),
      protocol: "http",
    };
    const base = resolvePublicUrl(request, topology.asPublicUrl || null);
    assert.equal(base, layout.base);
    assert.equal(
      buildPendingConsentAuthorizationUrl(REQUEST_URI, { baseUrl: base }),
      `${layout.base}/consent?request_uri=${encodeURIComponent(REQUEST_URI)}`,
    );
  });
}
