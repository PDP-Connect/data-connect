// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:net"
import test from "node:test"
import { retryPortStartup, startupBindError } from "./harness.mjs"

test("a held first port is retried with a new listener", async t => {
  const held = createServer()
  held.listen(0, "127.0.0.1")
  await once(held, "listening")
  t.after(() => new Promise(resolve => held.close(resolve)))
  let attempts = 0
  const bound = await retryPortStartup(async () => {
    const server = createServer()
    server.listen(++attempts === 1 ? held.address().port : 0, "127.0.0.1")
    try {
      await once(server, "listening")
      return server
    } catch (error) {
      assert.equal(server.listening, false)
      throw startupBindError(error)
    }
  })
  t.after(() => new Promise(resolve => bound.close(resolve)))
  assert.equal(attempts, 2)
  assert.notEqual(bound.address().port, held.address().port)
})

test("a different startup failure ends once with the same error", async () => {
  let attempts = 0
  const failure = new Error("synthetic unrelated startup failure")
  await assert.rejects(retryPortStartup(async () => {
    attempts++
    throw startupBindError(failure, "an unrelated warning mentions listen EADDRINUSE: address already in use")
  }), error => error === failure)
  assert.equal(attempts, 1)
})

test("a listener diagnostic qualifies without changing the last error", async () => {
  let attempts = 0
  const failure = new Error("fixture child exited")
  const answer = await retryPortStartup(async () => {
    if (++attempts === 1) throw startupBindError(failure, 'Error: listen EADDRINUSE: address already in use 127.0.0.1')
    return "started"
  })
  assert.equal(answer, "started")
  assert.equal(attempts, 2)
})

test("no fourth attempt after repeated listener collisions", async () => {
  let attempts = 0
  const failure = Object.assign(new Error("port busy"), { code: "EADDRINUSE" })
  await assert.rejects(retryPortStartup(async () => {
    attempts++
    throw startupBindError(failure)
  }), error => error === failure)
  assert.equal(attempts, 3)
})
