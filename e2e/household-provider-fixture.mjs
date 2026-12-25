// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { execFile } from "node:child_process"
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer } from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { assertLoopbackOnly } from "./harness-safety.mjs"

const run = promisify(execFile)
const loopback = "127.0.0.1"
const clientId = "household-fixture"
const keyId = "household-fixture-signing"
const lifetime = 300
const people = new Map([
  [
    "sam",
    {
      sub: "household-sam",
      name: "Sam Rivera",
      preferred_username: "sam",
      groups: ["family"],
    },
  ],
  [
    "maya",
    {
      sub: "household-maya",
      name: "Maya Rivera",
      preferred_username: "maya",
      groups: ["family"],
      email: "maya@household.invalid",
      email_verified: true,
    },
  ],
  [
    // Same email as Maya, different subject: a different account at the provider.
    "maya-other",
    {
      sub: "household-maya-other",
      name: "Maya Other",
      preferred_username: "maya.other",
      groups: ["family"],
      email: "maya@household.invalid",
      email_verified: false,
    },
  ],
])
const challengePattern = /^[A-Za-z0-9_-]{43}$/
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/

function opaqueValue() {
  return randomBytes(32).toString("base64url")
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000)
}

function encodeJson(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url")
}

function response(res, status, type, body) {
  res.writeHead(status, { "Cache-Control": "no-store", "Content-Type": type })
  res.end(body)
}

function json(res, status, body) {
  response(res, status, "application/json", JSON.stringify(body))
}

async function readForm(req) {
  if (
    req.headers["content-type"]?.split(";")[0] !==
    "application/x-www-form-urlencoded"
  ) {
    return null
  }
  const chunks = []
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    if (length > 8192) return null
    chunks.push(chunk)
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"))
}

function authorizationRequest(params, callbackUrl, clients) {
  const state = params.get("state")
  const nonce = params.get("nonce")
  const challenge = params.get("code_challenge") ?? ""
  if (
    !clients.has(params.get("client_id")) ||
    params.get("redirect_uri") !== callbackUrl ||
    params.get("response_type") !== "code" ||
    !params.get("scope")?.split(" ").includes("openid") ||
    params.get("code_challenge_method") !== "S256" ||
    !challengePattern.test(challenge) ||
    !state ||
    !nonce
  )
    return null
  return { challenge, clientId: params.get("client_id"), nonce, state, expires: nowSeconds() + lifetime }
}

function authorizationPage(attempt) {
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Choose a household fixture account</title>
<main>
<h1>Choose an account</h1>
<form action="/authorize" method="post">
<input type="hidden" name="attempt" value="${attempt}">
<button type="submit" name="person" value="sam">Sam Rivera</button>
<button type="submit" name="person" value="maya">Maya Rivera</button>
<button type="submit" name="person" value="maya-other">Maya Other</button>
</form>
</main>
</html>`
}

// What a misbehaving provider does to the next ID token. A test sets one with
// setFault() and the token endpoint applies it; the default is an honest provider.
const faults = new Set([
  "none",
  // Signed under a key id the provider never published.
  "unknown-kid",
  "wrong-issuer",
  "wrong-audience",
  "bad-signature",
  "expired",
  // A provider that reuses a sign-in from an hour ago although it was asked for a new one (prompt=login, max_age=0).
  "stale-auth-time",
])

function fixtureHandler(callbackUrl, attempts, codes, state) {
  return async (req, res, issuer) => {
    const url = new URL(req.url ?? "/", issuer)
    const action = `${req.method} ${url.pathname}`

    switch (action) {
      case "GET /.well-known/openid-configuration":
        state.discoveryArrived?.()
        await state.discoveryHold
        return json(res, 200, {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          response_types_supported: ["code"],
          response_modes_supported: ["query"],
          grant_types_supported: ["authorization_code"],
          subject_types_supported: ["public"],
          scopes_supported: ["openid", "profile", "email"],
          id_token_signing_alg_values_supported: ["RS256"],
          token_endpoint_auth_methods_supported: ["none"],
          code_challenge_methods_supported: ["S256"],
        })
      case "GET /jwks":
        state.jwksRequests += 1
        state.keyArrived?.()
        await state.keyHold
        return json(res, 200, { keys: state.jwks })
      case "GET /authorize": {
        const request = authorizationRequest(url.searchParams, callbackUrl, state.clients)
        if (!request) return json(res, 400, { error: "invalid_request" })
        const attempt = opaqueValue()
        attempts.set(attempt, request)
        return response(
          res,
          200,
          "text/html; charset=utf-8",
          authorizationPage(attempt)
        )
      }
      case "POST /authorize": {
        const form = await readForm(req)
        const attempt = form?.get("attempt")
        const request = attempts.get(attempt)
        const person = people.get(form?.get("person"))
        if (!request || request.expires <= nowSeconds() || !person) {
          return json(res, 400, { error: "invalid_request" })
        }
        attempts.delete(attempt)
        const code = opaqueValue()
        codes.set(code, {
          ...request,
          person,
          authenticatedAt: nowSeconds(),
          expires: nowSeconds() + lifetime,
        })
        const redirect = new URL(callbackUrl)
        redirect.searchParams.set("code", code)
        redirect.searchParams.set("state", request.state)
        res.writeHead(303, {
          "Cache-Control": "no-store",
          Location: redirect.href,
        })
        return res.end()
      }
      case "POST /token": {
        // A test can hold the token response to model a slow provider.
        await state.tokenHold
        const form = await readForm(req)
        if (
          !form ||
          form.get("grant_type") !== "authorization_code" ||
          !state.clients.has(form.get("client_id"))
        ) {
          return json(res, 400, { error: "invalid_request" })
        }
        const code = form.get("code")
        const issued = codes.get(code)
        // The registration the code was issued to is the one that redeems it.
        if (issued && issued.clientId !== form.get("client_id")) return json(res, 400, { error: "invalid_grant" })
        const verifier = form.get("code_verifier") ?? ""
        if (
          !issued ||
          issued.expires <= nowSeconds() ||
          form.get("redirect_uri") !== callbackUrl ||
          !verifierPattern.test(verifier) ||
          createHash("sha256").update(verifier).digest("base64url") !==
            issued.challenge
        )
          return json(res, 400, { error: "invalid_grant" })
        codes.delete(code)
        const issuedAt = nowSeconds()
        const expired = state.fault === "expired"
        const header = encodeJson({ alg: "RS256", kid: state.fault === "unknown-kid" ? "never-published" : state.kid, typ: "JWT" })
        const claims = encodeJson({
          ...issued.person,
          // A client registered after the first sees its own subject for each person, as a provider with pairwise subjects gives.
          sub: issued.clientId === clientId ? issued.person.sub : `${issued.person.sub}@${issued.clientId}`,
          iss: state.fault === "wrong-issuer" ? "https://not-the-provider.invalid" : issuer,
          aud: state.fault === "wrong-audience" ? "another-application" : issued.clientId,
          auth_time: state.fault === "stale-auth-time" ? issued.authenticatedAt - 3600 : issued.authenticatedAt,
          iat: expired ? issuedAt - 2 * lifetime : issuedAt,
          exp: expired ? issuedAt - lifetime : issuedAt + lifetime,
          nonce: issued.nonce,
        })
        const input = `${header}.${claims}`
        const key = state.fault === "bad-signature" || state.fault === "unknown-kid" ? state.otherKey : state.signingKey
        return json(res, 200, {
          access_token: opaqueValue(),
          token_type: "Bearer",
          expires_in: lifetime,
          id_token: `${input}.${sign("RSA-SHA256", Buffer.from(input), key).toString("base64url")}`,
        })
      }
      default:
        return json(res, 404, { error: "not_found" })
    }
  }
}

/** Starts a test issuer for one explicitly registered callback. The caller owns close(). `port` 0 lets the system pick one. */
export async function startHouseholdProviderFixture({ callbackUrl, port = 0 }) {
  assertLoopbackOnly()
  const callback = new URL(callbackUrl)
  if (
    !["http:", "https:"].includes(callback.protocol) ||
    callback.hostname !== loopback ||
    callback.href !== callbackUrl ||
    callback.username ||
    callback.password ||
    callback.hash ||
    callback.search
  ) {
    throw new Error(
      "Register an exact loopback callback URL without credentials, query, or fragment."
    )
  }

  const directory = await mkdtemp(join(tmpdir(), "pdpp-household-provider-"))
  const certificatePath = join(directory, "certificate.pem")
  const keyPath = join(directory, "tls-key.pem")
  try {
    await run(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-sha256",
        "-days",
        "1",
        "-subj",
        `/CN=${loopback}`,
        "-addext",
        `subjectAltName=IP:${loopback}`,
        "-keyout",
        keyPath,
        "-out",
        certificatePath,
      ],
      { timeout: 10_000 }
    )
    const [cert, key] = await Promise.all([
      readFile(certificatePath),
      readFile(keyPath),
    ])
    await rm(keyPath)

    function newSigningKey(kid) {
      const { privateKey, publicKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
      })
      return {
        privateKey,
        jwk: { ...publicKey.export({ format: "jwk" }), alg: "RS256", kid, use: "sig" },
      }
    }
    const first = newSigningKey(keyId)
    const attempts = new Map()
    const codes = new Map()
    const state = {
      fault: "none",
      clients: new Set([clientId]),
      kid: keyId,
      signingKey: first.privateKey,
      jwks: [first.jwk],
      jwksRequests: 0,
      tokenHold: undefined,
      discoveryHold: undefined,
      discoveryArrived: undefined,
      keyHold: undefined,
      keyArrived: undefined,
      // Signs under the published key id, so only the signature is wrong.
      otherKey: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey,
    }
    const handle = fixtureHandler(callbackUrl, attempts, codes, state)
    let issuer
    const server = createServer({ cert, key }, (req, res) => {
      handle(req, res, issuer).catch(() => {
        if (res.headersSent) res.destroy()
        else json(res, 400, { error: "invalid_request" })
      })
    })
    server.listen(port, loopback)
    await once(server, "listening")
    issuer = `https://${loopback}:${server.address().port}`

    let closing
    function close() {
      closing ??= new Promise((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()))
        server.closeAllConnections()
      }).finally(async () => {
        attempts.clear()
        codes.clear()
        await rm(directory, { force: true, recursive: true })
      })
      return closing
    }

    function setFault(fault) {
      if (!faults.has(fault)) throw new Error(`Unknown provider fault: ${fault}`)
      state.fault = fault
    }

    /** The provider rotates: it signs with a new key id and publishes only that key. */
    function rotateKey() {
      const next = newSigningKey(`${keyId}-${state.jwks.length + 1}`)
      state.kid = next.jwk.kid
      state.signingKey = next.privateKey
      state.jwks = [next.jwk]
    }

    /** Registers another client at the provider. It sees its own subject for each person (pairwise subjects). */
    function registerClient(newClientId) {
      state.clients.add(newClientId)
    }

    /** Holds every token response until the returned function is called. */
    function holdTokens() {
      let release
      state.tokenHold = new Promise(resolve => { release = resolve })
      return () => { state.tokenHold = undefined; release() }
    }

    /** Holds every discovery response; `arrived` settles once one is waiting, `release` lets them go. */
    function holdDiscovery() {
      let release
      let arrive
      const arrived = new Promise(resolve => { arrive = resolve })
      state.discoveryHold = new Promise(resolve => { release = resolve })
      state.discoveryArrived = arrive
      return { arrived, release: () => { state.discoveryHold = undefined; state.discoveryArrived = undefined; release() } }
    }

    /** Holds every key-set response until the returned function is called; its `arrived` settles once one is waiting. */
    function holdKeys() {
      let release
      let arrive
      const arrived = new Promise(resolve => { arrive = resolve })
      state.keyHold = new Promise(resolve => { release = resolve })
      state.keyArrived = arrive
      return Object.assign(() => { state.keyHold = undefined; state.keyArrived = undefined; release() }, { arrived })
    }

    return {
      issuer, clientId, certificatePath, close, setFault, rotateKey, registerClient, holdTokens, holdKeys, holdDiscovery,
      jwksRequests: () => state.jwksRequests,
    }
  } catch (error) {
    await rm(directory, { force: true, recursive: true })
    throw error
  }
}
