// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {validateConnectorManifest} from "../server/connector-manifest-validation.ts";
import {buildStreamMetadataEntry} from "../server/connector-schema-builder.ts";
import {buildFieldCapabilities, buildStreamDiscoveryCapabilities} from "../server/schema-capabilities.ts";
const fixture = () => JSON.parse(readFileSync(new URL("./fixtures/shipped-manifests/connectors/gmail/manifest.json", import.meta.url), "utf8"));
test("feed_role is validated as a closed display enum in the real manifest validator", () => {
  for (const role of ["row", "part", "facet", "account"]) {
    const manifest = fixture(); manifest.streams[0].display.feed_role = role;
    assert.doesNotThrow(() => validateConnectorManifest(manifest));
  }
  const manifest = fixture(); manifest.streams[0].display.feed_role = "hidden";
  assert.throws(() => validateConnectorManifest(manifest), /feed_role/);
});
test("a part retains query and grant capabilities and projects its display role", () => {
  const stream = fixture().streams[0];
  const fields = Object.keys(stream.schema.properties);
  const before = buildFieldCapabilities(stream, {fields});
  stream.display.feed_role = "part";
  assert.deepEqual(buildFieldCapabilities(stream, {fields}), before);
  assert.equal(buildStreamDiscoveryCapabilities({stream}).records, true);
  const metadata = buildStreamMetadataEntry({manifestStream: stream, streamGrant: {name: stream.name, fields}});
  assert.deepEqual(metadata.display, {feed_role: "part"});
  assert.deepEqual(Object.keys((metadata.schema as {properties: object}).properties), fields);
});
test("currency annotations surface alongside type without changing capabilities", () => {
  const stream = {name: "expenses", schema: {properties: {amount: {type: "number", x_pdpp_type: "currency_major_units", x_pdpp_currency: "EUR", x_pdpp_currency_field: "code"}}}};
  const field = buildFieldCapabilities(stream).amount!;
  assert.equal(field.type, "currency_major_units");
  assert.equal(field.currency, "EUR");
  assert.equal(field.currency_field, "code");
});
