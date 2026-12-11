// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The provider a typed sign-in is checked against, one level below the server's
 * credential prober: the product's own probe (`probeCredential` in
 * @pdpp/polyfill-connectors) runs and decides the words; this stand-in replaces
 * only its network transport (GitHub's /user call, Gmail's IMAP login). The
 * `provider` dial answers as the provider would: accept, reject the credential
 * (HTTP 401 / IMAP auth failure), or not answer at all.
 */

import { errorAnswer, logCall } from "./call-log.ts"
import { readDials } from "./dials.ts"

/** The login a world's GitHub answers with. Invented. */
export const WORLD_GITHUB_LOGIN = "scene-account"

export function createWorldProbeTransport(worldDir: string, connectorKey: string) {
  const answer = async <T>(operation: string, run: (dial: string) => T): Promise<T> => {
    const dial = readDials(worldDir).provider
    try {
      const result = run(dial)
      logCall(worldDir, { answer: JSON.stringify(result) ?? "ok", caller: "static-secret-credential", dependency: "provider", detail: { connector: connectorKey }, dial, operation })
      return result
    } catch (error) {
      logCall(worldDir, { answer: errorAnswer(error), caller: "static-secret-credential", dependency: "provider", detail: { connector: connectorKey }, dial, operation })
      throw error
    }
  }
  const unreachable = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) })
  return {
    // GitHub: GET https://api.github.com/user with the token.
    getUser: () =>
      answer("github-user", dial => {
        if (dial === "down") throw unreachable()
        return dial === "rejects" ? { login: null, status: 401 } : { login: WORLD_GITHUB_LOGIN, status: 200 }
      }),
    // Gmail: an IMAP login; any failure is read as a rejected app password.
    imapLogin: () =>
      answer("gmail-imap-login", dial => {
        if (dial === "down") throw unreachable()
        if (dial === "rejects") throw new Error("Invalid credentials (Failure)")
        return undefined
      }),
  }
}
