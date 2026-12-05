// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import type { RefDatasetSummaryStreamsEnvelope } from "../operations/ref-dataset-summary-streams/index.ts"
import { getDb } from "../server/db.ts"
import { postgresQuery } from "../server/postgres-storage.ts"
import {
  type PeopleWorld,
  type Person,
  startPeopleWorld,
} from "./helpers/people/world.ts"

const RECORDED_AT = "2026-04-01T00:00:00Z"
let world: PeopleWorld

before(async () => {
  world = await startPeopleWorld()
  const { B } = world.people
  const query = new URLSearchParams({
    connector_id: B.connectorId,
    connector_instance_id: B.connectionId,
  })
  const key = "msg_b_asymmetric_count"
  const extraRecord = await fetch(
    `${world.rsUrl}/v1/ingest/messages?${query}`,
    {
      body: `${JSON.stringify({
        data: {
          id: key,
          received_at: RECORDED_AT,
          subject: "Synthetic extra message",
          thread_id: "b_count",
        },
        emitted_at: RECORDED_AT,
        key,
      })}\n`,
      headers: {
        Authorization: `Bearer ${B.ownerToken}`,
        "Content-Type": "application/x-ndjson",
      },
      method: "POST",
    }
  )
  assert.equal(extraRecord.status, 200)
  const ingestResult = (await extraRecord.json()) as {
    records_accepted?: number
  }
  assert.equal(ingestResult.records_accepted, 1)
})

after(async () => {
  await world?.close()
})

test("each person sees their own stream totals when both use the same stream names", async () => {
  const { A, B } = world.people
  const expected = [
    { messageCount: 1, person: A },
    { messageCount: 2, person: B },
  ]
  await Promise.all(
    expected.map(async ({ person, messageCount }) => {
      const response = await fetch(
        `${world.asUrl}/_ref/dataset/summary/streams`,
        {
          headers: { Cookie: person.sessionCookie },
        }
      )
      assert.equal(response.status, 200)
      const body = (await response.json()) as RefDatasetSummaryStreamsEnvelope
      assert.equal(body.streams.length, 2)
      assert.deepEqual(
        Object.fromEntries(
          body.streams.map(({ stream, record_count }) => [stream, record_count])
        ),
        {
          attachments: 1,
          messages: messageCount,
        }
      )
    })
  )
})

test("each person sees their own largest stored records and sources", async () => {
  await Promise.all(
    Object.values(world.people).map(async person => {
      await Promise.all(
        ["connection", "stream", "record", "blob"].map(async scope => {
          const response = await fetch(
            `${world.asUrl}/_ref/dataset/top?scope=${scope}`,
            {
              headers: { Cookie: person.sessionCookie },
            }
          )
          assert.equal(response.status, 200, scope)
          const { rows } = (await response.json()) as {
            rows: { connector_instance_id: string }[]
          }
          assert.deepEqual(
            [...new Set(rows.map(row => row.connector_instance_id))],
            [person.connectionId],
            scope
          )
        })
      )
    })
  )
})

async function addPackage(person: Person, suffix: number): Promise<void> {
  const packageId = `gpkg_people_count_${person.id}_${suffix}`
  const packageJson = JSON.stringify({
    client: {
      client_display: null,
      client_id: person.app.clientId,
      registration_mode: "dynamic",
    },
    package_id: packageId,
    subject: { id: person.subject },
    version: "reference.mcp_package.v2",
  })
  const row = [
    packageId,
    person.subject,
    person.app.clientId,
    packageJson,
    RECORDED_AT,
    RECORDED_AT,
  ]
  // Count has no member join. Seed only the package rows that this route reads.
  if (world.backend === "postgres") {
    await postgresQuery(
      `INSERT INTO grant_packages(package_id, subject_id, client_id, package_json, created_at, approved_at, status, trace_id)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, 'active', 'people-package-count')`,
      row
    )
    return
  }
  getDb()
    .prepare(
      `INSERT INTO grant_packages(package_id, subject_id, client_id, package_json, created_at, approved_at, status, trace_id)
     VALUES (?, ?, ?, ?, ?, ?, 'active', 'people-package-count')`
    )
    .run(...row)
}

test("each person sees only the package count for their own approved apps", async () => {
  const { A, B } = world.people
  await Promise.all([addPackage(A, 1), addPackage(B, 1), addPackage(B, 2)])
  const expected = [
    { count: 1, person: A },
    { count: 2, person: B },
  ]
  await Promise.all(
    expected.map(async ({ person, count }) => {
      const response = await fetch(`${world.asUrl}/_ref/grant-packages/count`, {
        headers: { Cookie: person.sessionCookie },
      })
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), {
        count,
        object: "grant_package_count",
      })
    })
  )
})
