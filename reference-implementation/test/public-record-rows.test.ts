// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { withPublicRecordRows } from "../server/public-record-rows.ts";

test("list projection preserves data and pages while converting the instance and self link", () => {
  const data = { connection_id: "attribute supplied by the source" };
  const page = {
    next_cursor: "cursor",
    data: [{
      id: "record",
      connection_id: "stored",
      connector_instance_id: "stored",
      data,
      links: { self: "/v1/streams/mail/records/record?connection_id=stored&fields=text" },
    }],
  };
  assert.deepEqual(withPublicRecordRows(page, new Map([["stored", "handle"]])), {
    next_cursor: "cursor",
    data: [{
      id: "record",
      instance_id: "handle",
      data,
      links: { self: "/v1/streams/mail/records/record?fields=text&instance_id=handle" },
    }],
  });
});
