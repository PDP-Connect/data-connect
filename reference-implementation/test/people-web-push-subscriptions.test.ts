// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict"
import { test } from "node:test"

import { startPeopleWorld } from "./helpers/people/world.ts"

interface Subscription {
  device_label: string
  endpoint: string
  id: string
  owner_subject_id: string
}

test("browser registrations with the same endpoint belong to each signed-in person", async t => {
  const world = await startPeopleWorld()
  t.after(() => world.close())
  const { A, B } = world.people
  const endpoint = "https://push.example.invalid/sub/registration-ownership"
  const subscription = {
    endpoint,
    keys: { auth: "fixture-auth", p256dh: "fixture-key" },
  }
  async function register(person: typeof A, label: string): Promise<string> {
    const registered = await fetch(
      `${world.asUrl}/_ref/web-push/subscriptions`,
      {
        body: JSON.stringify({ device_label: label, subscription }),
        headers: {
          "Content-Type": "application/json",
          Cookie: person.sessionCookie,
        },
        method: "POST",
      }
    )
    assert.equal(registered.status, 201)
    const body = (await registered.json()) as { subscription: Subscription }
    assert.equal(body.subscription.owner_subject_id, person.subject)
    assert.equal(body.subscription.device_label, label)
    assert.equal(body.subscription.endpoint, endpoint)
    assert.ok(body.subscription.id)
    return body.subscription.id
  }

  async function assertRegistration(
    person: typeof A,
    id: string,
    label: string
  ): Promise<void> {
    const list = await fetch(`${world.asUrl}/_ref/web-push/subscriptions`, {
      headers: { Cookie: person.sessionCookie },
    })
    assert.equal(list.status, 200)
    const body = (await list.json()) as { data: Subscription[] }
    const found = body.data.filter(row => row.endpoint === endpoint)
    assert.deepEqual(
      found.map(row => [row.id, row.owner_subject_id, row.device_label]),
      [[id, person.subject, label]]
    )
  }

  const aId = await register(A, "A's browser")
  const bId = await register(B, "B's browser")
  const updatedAId = await register(A, "A's renamed browser")
  assert.notEqual(aId, bId)
  assert.equal(aId, updatedAId)
  await assertRegistration(A, aId, "A's renamed browser")
  await assertRegistration(B, bId, "B's browser")
})
