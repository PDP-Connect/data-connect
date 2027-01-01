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

test("a two-port fixture uses fresh addresses after a confirmed owned collision", async t => {
  const { startPortPair } = await import("../scripts/retry-port-startup.mjs")
  const held = createServer()
  held.listen(0, "127.0.0.1")
  await once(held,"listening")
  t.after(()=>new Promise(resolve=>held.close(resolve)))
  const guesses=[held.address().port]
  const used=new Set(guesses)
  const allocate=async()=>{
    if(guesses.length) return guesses.shift()
    for (;;) {
      const probe=createServer()
      probe.listen(0,"127.0.0.1")
      await once(probe,"listening")
      const port=probe.address().port
      await new Promise(resolve=>probe.close(resolve))
      if(!used.has(port)) {used.add(port);return port}
    }
  }
  const pairs=[]
  const started=await startPortPair({
    allocate,
    start:async pair=>{
      pairs.push(pair)
      const server=createServer()
      server.listen(pair.asPort,"127.0.0.1")
      await once(server,"listening")
      return server
    },
    cleanupConfirmed:()=>true, // failed bind opened no owned listener
  })
  t.after(()=>new Promise(resolve=>started.close(resolve)))
  assert.equal(pairs.length,2)
  assert.equal(new Set(pairs.flatMap(p=>[p.asPort,p.rsPort])).size,4)
  assert.notEqual(started.address().port,held.address().port)
})

test("an unconfirmed startup cleanup or other failure is never retried", async ()=>{
  const { startPortPair }=await import("../scripts/retry-port-startup.mjs")
  for(const code of ["EADDRINUSE","EACCES"]){
    let attempts=0
    const error=Object.assign(new Error("synthetic startup failure"),{code})
    await assert.rejects(startPortPair({allocate:()=>1+attempts,start:async()=>{attempts++;throw error},
      cleanupConfirmed:()=>false}),caught=>caught===error)
    assert.equal(attempts,1)
  }
})
