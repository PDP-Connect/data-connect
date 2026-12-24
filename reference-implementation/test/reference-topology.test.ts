// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_REFERENCE_BROWSER_ORIGIN,
  REFERENCE_MODE_COMPOSED,
  REFERENCE_MODE_DIRECT,
  resolveReferenceBrowserOrigin,
  resolveReferenceMode,
  resolveReferenceTopology,
} from "../server/reference-topology.ts";

test("reference topology defaults to direct mode when no composed-origin signals are present", () => {
  assert.equal(
    resolveReferenceMode({
      env: {},
    }),
    REFERENCE_MODE_DIRECT
  );
});

test("reference topology switches to composed mode from explicit mode or browser-origin signals", () => {
  assert.equal(
    resolveReferenceMode({
      env: {},
      explicitMode: "composed",
    }),
    REFERENCE_MODE_COMPOSED
  );
  assert.equal(
    resolveReferenceMode({
      env: { PDPP_REFERENCE_ORIGIN: "http://localhost:3200" },
    }),
    REFERENCE_MODE_COMPOSED
  );
  assert.equal(
    resolveReferenceMode({
      env: { AS_PUBLIC_URL: "http://localhost:3200" },
    }),
    REFERENCE_MODE_COMPOSED
  );
});

test("reference topology ignoreAmbient keeps ephemeral servers honest", () => {
  assert.equal(
    resolveReferenceMode({
      env: {
        AS_PUBLIC_URL: "http://localhost:3200",
        PDPP_REFERENCE_MODE: "composed",
        PDPP_REFERENCE_ORIGIN: "http://localhost:3200",
        RS_PUBLIC_URL: "http://localhost:3200",
      },
      ignoreAmbient: true,
    }),
    REFERENCE_MODE_DIRECT
  );
});

test("reference topology resolves composed public urls from the browser origin", () => {
  const topology = resolveReferenceTopology({
    env: {},
    explicitMode: "composed",
    referenceOrigin: "http://localhost:3200/",
  });

  assert.equal(topology.mode, REFERENCE_MODE_COMPOSED);
  assert.equal(topology.browserOrigin, "http://localhost:3200");
  assert.equal(topology.asPublicUrl, "http://localhost:3200");
  assert.equal(topology.rsPublicUrl, "http://localhost:3200");
});

// Regression for a real GDC-demo discrepancy: composed mode with no
// operator-configured origin (the deploy artifacts used to bake
// PDPP_REFERENCE_ORIGIN=http://localhost:3000 here, which republishing the
// container on a different host port silently invalidated) must NOT let
// the browser-origin placeholder (DEFAULT_REFERENCE_BROWSER_ORIGIN) leak
// into rsPublicUrl/asPublicUrl — those feed the AS/RS's own protocol-
// critical resource_metadata/issuer URLs, unlike browserOrigin, which is
// only ever an advisory display hint. An unset origin must leave
// rsPublicUrl/asPublicUrl empty so callers fall through to per-request
// Host-header derivation instead of a boot-time-fixed wrong port.
test("reference topology in composed mode with no configured origin does not leak the browser-origin placeholder into public urls", () => {
  const topology = resolveReferenceTopology({
    env: {},
    explicitMode: "composed",
  });

  assert.equal(topology.mode, REFERENCE_MODE_COMPOSED);
  assert.equal(topology.asInternalUrl, "http://127.0.0.1:7662");
  assert.equal(topology.rsInternalUrl, "http://127.0.0.1:7663");
  assert.equal(topology.browserOrigin, DEFAULT_REFERENCE_BROWSER_ORIGIN, "advisory browserOrigin keeps its default");
  assert.equal(topology.asPublicUrl, "", "asPublicUrl must not inherit the browser-origin placeholder");
  assert.equal(topology.rsPublicUrl, "", "rsPublicUrl must not inherit the browser-origin placeholder");
});

// Regression: the conformance kit starts the server with a clean
// environment carrying AS_PUBLIC_URL/RS_PUBLIC_URL on numeric loopback
// and no explicit options. RS_PUBLIC_URL selected composed mode but was
// never read into rsPublicUrl, so the advertised resource fell back to
// a runtime localhost address instead of the configured 127.0.0.1 one.
test("reference topology advertises the configured RS_PUBLIC_URL host verbatim", () => {
  const topology = resolveReferenceTopology({
    env: {
      AS_PUBLIC_URL: "http://127.0.0.1:42677",
      PDPP_REFERENCE_ORIGIN: "http://localhost:3200",
      RS_PUBLIC_URL: "http://127.0.0.1:34535/",
    },
  });

  assert.equal(topology.mode, REFERENCE_MODE_COMPOSED);
  assert.equal(topology.rsPublicUrl, "http://127.0.0.1:34535");
});

test("reference topology explicit rsPublicUrl and ignoreAmbient outrank RS_PUBLIC_URL", () => {
  const env = { RS_PUBLIC_URL: "http://127.0.0.1:34535" };

  assert.equal(
    resolveReferenceTopology({ env, rsPublicUrl: "https://resource.example.test/" }).rsPublicUrl,
    "https://resource.example.test"
  );
  assert.equal(
    resolveReferenceTopology({ env, ignoreAmbient: true }).rsPublicUrl,
    "",
    "ephemeral isolation must not inherit a leaked RS_PUBLIC_URL"
  );
});

test("reference browser origin falls back to the default local web origin", () => {
  assert.equal(resolveReferenceBrowserOrigin({ env: {} }), DEFAULT_REFERENCE_BROWSER_ORIGIN);
});

test("reference browser origin uses the browser-visible request origin before container configuration", () => {
  assert.equal(
    resolveReferenceBrowserOrigin({
      env: { PDPP_REFERENCE_ORIGIN: "http://localhost:3000" },
      explicitOrigin: "http://localhost:3000",
      requestOrigin: "http://localhost:3012",
    }),
    "http://localhost:3012"
  );
});

test("unsupported explicit topology modes fail before public hints are considered", () => {
  for (const hints of [{}, { asPublicUrl: "https://reference.example.test" }]) {
    assert.throws(() => resolveReferenceTopology({
      explicitMode: "compsoed",
      env: {},
      ...hints,
    }), /explicit reference mode/i);
  }
});

test("unsupported ambient topology modes fail only when that source is consulted", () => {
  const env = { PDPP_REFERENCE_MODE: "compsoed", AS_PUBLIC_URL: "https://reference.example.test" };
  assert.throws(() => resolveReferenceMode({ env }), /PDPP_REFERENCE_MODE/);
  assert.equal(resolveReferenceMode({ env, ignoreAmbient: true }), "direct");
  assert.equal(resolveReferenceMode({ env, explicitMode: " DIRECT " }), "direct");
  assert.equal(resolveReferenceMode({ env, asPublicUrl: "https://reference.example.test" }), "composed");
});

test("blank and missing modes keep the existing inference and defaults", () => {
  assert.equal(resolveReferenceMode({ env: {} }), "direct");
  assert.equal(resolveReferenceMode({ explicitMode: "  ", env: { PDPP_REFERENCE_MODE: " " } }), "direct");
  assert.equal(resolveReferenceMode({
    explicitMode: " ",
    env: { PDPP_REFERENCE_MODE: " ", AS_PUBLIC_URL: "https://reference.example.test" },
  }), "composed");
  assert.equal(resolveReferenceMode({ env: { PDPP_REFERENCE_MODE: " CoMpOsEd " } }), "composed");
});
