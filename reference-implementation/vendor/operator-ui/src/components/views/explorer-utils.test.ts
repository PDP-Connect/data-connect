// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { buildBlobAffordance, buildPeekFields, exactWindowSummaryText, feedCountLabel, hasFieldCapabilities, isFieldGranted, omitWithheldFields } from "./explorer-utils.ts";

test("buildPeekFields represents ungranted metadata fields as withheld", () => {
  const fields = buildPeekFields({ id: "rec_1", summary: "sensitive note", title: "Visible title" }, [
    { granted: true, name: "title", type: "text" },
    { granted: false, name: "summary", type: "text" },
  ]);

  assert.deepEqual(
    fields.map((field) => ({ name: field.name, state: field.state, valueJson: field.valueJson })),
    [
      { name: "title", state: "visible", valueJson: "Visible title" },
      { name: "summary", state: "withheld", valueJson: null },
      { name: "id", state: "visible", valueJson: "rec_1" },
    ]
  );
});

test("buildPeekFields carries declared fixed and sibling currency", () => {
  const fields = buildPeekFields({ amount_cents: 100, fee_cents: 5, fee_currency: "EUR" }, [
    { currency: "USD", granted: true, name: "amount_cents", type: "currency_minor_units" },
    { currency_field: "fee_currency", granted: true, name: "fee_cents", type: "currency_minor_units" },
  ]);
  assert.equal(fields[0]?.currency, "USD");
  assert.equal(fields[1]?.currencyField, "fee_currency");
});

test("buildBlobAffordance links only granted declared blob fields", () => {
  assert.deepEqual(
    buildBlobAffordance({ blob_ref: { blob_id: "blob_1", fetch_url: "/v1/blobs/blob_1" } }, [
      { granted: true, name: "blob_ref", type: "blob" },
    ]),
    { fieldName: "blob_ref", href: "/v1/blobs/blob_1", sizeBytes: null, state: "available" }
  );
  assert.deepEqual(
    buildBlobAffordance({ blob_ref: { blob_id: "blob 2" } }, [{ granted: true, name: "blob_ref", type: "blob" }], "cin_a&b"),
    { fieldName: "blob_ref", href: "/v1/blobs/blob%202?instance_id=cin_a%26b", sizeBytes: null, state: "available" }
  );
  // The server refuses a file request that names no account, so no such link is shown.
  assert.equal(
    buildBlobAffordance({ blob_ref: { blob_id: "blob_2" } }, [{ granted: true, name: "blob_ref", type: "blob" }]),
    null
  );

  assert.deepEqual(
    buildBlobAffordance({ blob_ref: { blob_id: "blob_1", fetch_url: "/v1/blobs/blob_1" } }, [
      { granted: false, name: "blob_ref", type: "blob" },
    ]),
    {
      fieldName: "blob_ref",
      reason: "Blob unavailable under active projection.",
      state: "unavailable",
    }
  );

  assert.equal(buildBlobAffordance({ blob_ref: { blob_id: "blob_1" } }, [{ granted: true, name: "blob_ref" }]), null);
});

test("feedCountLabel uses singular nouns only for an exact, non-truncated count of one", () => {
  // Plural for zero and many.
  assert.equal(feedCountLabel(0, false, false), "0 records");
  assert.equal(feedCountLabel(50, false, false), "50 records");
  assert.equal(feedCountLabel(12, true, false), "12 matches");
  // Singular for exactly one.
  assert.equal(feedCountLabel(1, false, false), "1 record");
  assert.equal(feedCountLabel(1, true, false), "1 match");
  // Truncation forces plural even at one — "1+ records", never "1+ record".
  assert.equal(feedCountLabel(1, false, true), "1+ records");
  assert.equal(feedCountLabel(7, true, true), "7+ matches");
});

test("exactWindowSummaryText is explicit about exact loaded-stream scope", () => {
  assert.equal(
    exactWindowSummaryText({
      earliestAt: "2026-01-01T00:00:00.000Z",
      latestAt: "2026-03-01T00:00:00.000Z",
      total: 12,
    }),
    "exact for loaded streams: 12 records from 2026-01-01 to 2026-03-01"
  );
});

test("omitWithheldFields drops ungranted fields by canonical name and keeps the rest", () => {
  const data = { diagnosed_at: "SECRET-time", subject: "Re: lunch" };
  const capabilities = [
    { granted: false, name: "diagnosed_at", type: "timestamp" },
    { granted: true, name: "subject", type: "text" },
  ];
  assert.deepEqual(omitWithheldFields(data, capabilities), { subject: "Re: lunch" });
  assert.equal(data.diagnosed_at, "SECRET-time", "the input is not mutated");
});

test("omitWithheldFields leaves an already-redacted body alone and the field still reads as withheld", () => {
  const redacted = { subject: "Re: lunch" };
  const capabilities = [
    { granted: false, name: "diagnosed_at", type: "timestamp" },
    { granted: true, name: "subject", type: "text" },
  ];
  assert.deepEqual(omitWithheldFields(redacted, capabilities), redacted);
  assert.deepEqual(
    buildPeekFields(omitWithheldFields(redacted, capabilities), capabilities).map((f) => [f.name, f.state]),
    [["diagnosed_at", "withheld"], ["subject", "visible"]]
  );
});

test("omitWithheldFields returns null, never the raw body, when the capabilities are unknown", () => {
  assert.equal(omitWithheldFields({ diagnosed_at: "SECRET-time" }, null), null);
});

test("isFieldGranted reads only `granted`; `usable` is not an access signal", () => {
  assert.equal(isFieldGranted({ granted: true }), true);
  assert.equal(isFieldGranted({ granted: false }), false);
  assert.equal(isFieldGranted({ granted: true, usable: false } as { granted: boolean }), true);
});

test("hasFieldCapabilities is true only for a field_capabilities object", () => {
  assert.equal(hasFieldCapabilities({ field_capabilities: { a: {} } }), true);
  assert.equal(hasFieldCapabilities({ field_capabilities: {} }), true);
  assert.equal(hasFieldCapabilities({}), false);
  assert.equal(hasFieldCapabilities(null), false);
  assert.equal(hasFieldCapabilities({ field_capabilities: [] }), false);
});
