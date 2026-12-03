// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { defineScene, done, record } from "../scene-types.ts"

const amazonLogin = { password: "scene-password", username: "sam@example.com" }

/**
 * A person removed one of two Amazon connections, and its records stayed stored.
 * Explore lists the live connection only; Data sources says what is still stored
 * and offers Look at them, Keep and Delete; the storage figures say they are included.
 */
export const removedConnectionScenes = [defineScene({
  id: "records-removed-connection",
  title: "Amazon: records from a removed connection are still stored (Data sources line, Look at them, storage line)",
  steps: [
    { connect: "amazon", as: "live", secret: amazonLogin, first: { messages: [
      record("orders", "live-order-1", { id: "live-order-1", order_date: "2026-11-20" }),
      done(1),
    ] } },
    { connect: "amazon", as: "gone", secret: { ...amazonLogin, username: "old@example.com" }, first: { messages: [
      record("orders", "removed-order-1", { id: "removed-order-1", order_date: "2026-10-02" }),
      record("orders", "removed-order-2", { id: "removed-order-2", order_date: "2026-10-09" }),
      done(2),
    ] } },
    {
      store: "A removed connection that left its records behind",
      why: "Removing a connection through the owner route deletes its records too. Records stayed stored when connections were removed by older code, so remove only the connection's row and keep the records, as that state is.",
      sql: [
        "DELETE FROM connector_schedules WHERE connector_instance_id = '{conn:gone}'",
        "DELETE FROM connector_instances WHERE connector_instance_id = '{conn:gone}'",
      ],
    },
  ],
  pages: [
    { path: "/sources", name: "data-sources-line", expect: "2 records from 1 Amazon connection you removed are still stored." },
    { path: "/explore/removed?service=amazon", name: "look-at-them", expect: "From an Amazon connection you removed" },
    { path: "/explore", name: "explore-live-only", expect: "Friday, November 20, 2026" },
    { path: "/deployment/technical?notice=dataset_summary_rebuilt", name: "storage-line", expect: "Includes 2 records from 1 connection that no longer exists." },
  ],
})] as const
