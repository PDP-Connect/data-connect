// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Only an explicit listener collision is eligible for another fresh start.
// This marker survives the owned harness only if its existing cleanup succeeds.
export class StartupPortCollision extends Error {
  constructor(cause) {
    super(cause.message, { cause })
  }
}

export function startupBindError(error, diagnostic = "") {
  const bindFailure = diagnostic.split("\n").some(line => {
    if (/^\s*(?:Error:\s*)?listen EADDRINUSE: address already in use\b/.test(line)) return true
    try {
      const row = JSON.parse(line), detail = row?.err ?? row
      return detail?.code === "EADDRINUSE" && detail?.syscall === "listen"
    } catch { return false }
  })
  if (error?.code === "EADDRINUSE" || bindFailure)
    return new StartupPortCollision(error)
  return error
}

export async function retryPortStartup(start) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await start()
    } catch (error) {
      if (!(error instanceof StartupPortCollision)) throw error
      if (attempt === 3) throw error.cause
    }
  }
}

// Keep the same visible child output while retaining a bounded startup diagnostic.
// A closed output pipe and observed exit are required before a retry.
export function observeStartupOutput(child) {
  let diagnostic = ""
  let closed = false
  let finished
  const drained = new Promise(resolve => { finished = resolve })
  const attach = (source, target) => source?.on("data", chunk => {
    target.write(chunk)
    diagnostic = (diagnostic + chunk.toString()).slice(-128 * 1024)
  })
  attach(child.stdout, process.stdout)
  attach(child.stderr, process.stderr)
  child.once("close", () => { closed = true; finished() })
  return async (error, observed) => {
    const result = observed?.result()
    if (!result || result.code == null || result.code === 0) return error
    let timer
    if (!closed) await Promise.race([drained, new Promise(resolve => {
      timer = setTimeout(resolve, 500)
    })]).finally(() => clearTimeout(timer))
    return closed ? startupBindError(error, diagnostic) : error
  }
}

// A fixture whose public origins must be known before its two listeners start.
// Its caller must prove the previous owned start was cleaned up before an
// EADDRINUSE can qualify. Never retry the assertions or the rest of a test.
export async function startPortPair({ allocate, start, cleanupConfirmed }) {
  return retryPortStartup(async () => {
    const asPort = await allocate()
    const rsPort = await allocate()
    try {
      return await start({ asPort, rsPort })
    } catch (error) {
      if (error?.code === "EADDRINUSE") {
        let confirmed = false
        try { confirmed = await cleanupConfirmed(error) === true } catch { /* preserve original start error */ }
        if (confirmed) throw startupBindError(error)
      }
      throw error
    }
  })
}
