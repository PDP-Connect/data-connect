// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { exploreRecordTitle } from "../explore/explore-presentation.ts";
import { resolveReadRecords } from "./resolve-read-records.ts";

test("resolves an exact record reference with the same declared title as Home", async () => {
  const reference = { connection_id: "cin_one", stream: "field_notes", record_id: "note-4" };
  const entries = await resolveReadRecords([reference], {
    listConnectorSummaries: ({ connectionRouteId }) => {
      assert.equal(connectionRouteId, reference.connection_id);
      return Promise.resolve({
        object: "list",
        data: [{
          connection_id: "cin_one",
          connector_instance_id: "instance-one",
          connector_id: "notebook",
          connector_display_name: "Notebook",
          display_name: "Field journal",
          membership_state: "complete",
          streams: [reference.stream],
        }],
        has_more: false,
      });
    },
    getRecord: (connector, stream, id, options) => {
      assert.deepEqual([connector, stream, id, options?.connectionId], ["notebook", reference.stream, reference.record_id, "cin_one"]);
      return Promise.resolve({
        object: "record", stream, id, emitted_at: "2026-11-30T12:00:00Z",
        data: { title: "Undeclared title", label: "A walk by the river" }, warnings: [],
      });
    },
    listConnectorManifests: async () => [{
      connector_id: "notebook",
      streams: [{ name: "field_notes", schema: { properties: { label: { type: "string", x_pdpp_role: "primary-title" } } } }],
    }],
  });
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assert.ok(entry);
  assert.equal(entry.connectionId, reference.connection_id);
  assert.equal(entry.recordId, reference.record_id);
  assert.equal(exploreRecordTitle(entry), "A walk by the river");
});
