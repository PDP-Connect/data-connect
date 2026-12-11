// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The owner API, called the way the console calls it: an owner bearer minted
 * through the device flow with the signed-in owner's session cookie
 * (`dataconnect-console` client), then plain HTTP to the resource server.
 * Shared by the seed (to install through the real install routes) and facts.
 */

import type { APIRequestContext } from "playwright"

const CLIENT_ID = "dataconnect-console"

export class OwnerApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly body: unknown
  ) {
    super(`${path} answered ${status}: ${JSON.stringify(body).slice(0, 400)}`)
  }
}

async function json(response: { text(): Promise<string> }): Promise<unknown> {
  const text = await response.text()
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/** A bearer for the owner, minted with the session cookie `request` carries. */
export async function mintOwnerToken(request: APIRequestContext, asUrl: string): Promise<string> {
  const post = async (path: string, data: unknown) => {
    const response = await request.fetch(`${asUrl}${path}`, { data, headers: { Accept: "application/json" }, method: "POST" })
    const body = await json(response)
    if (!response.ok()) throw new OwnerApiError(response.status(), path, body)
    return body as Record<string, string>
  }
  const device = await post("/oauth/device_authorization", { client_id: CLIENT_ID })
  await post("/device/approve", { user_code: device.user_code })
  const token = await post("/oauth/token", { client_id: CLIENT_ID, device_code: device.device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code" })
  return token.access_token as string
}

export interface OwnerApi {
  get(path: string): Promise<unknown>
  /** The answer and its status, without throwing on an error status. */
  send(method: "POST" | "PUT" | "DELETE", path: string, body?: unknown): Promise<{ status: number; body: unknown }>
}

export function ownerApi(rsUrl: string, token: string): OwnerApi {
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${rsUrl}${path}`, {
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      method,
    })
    return { body: await json(response), status: response.status }
  }
  return {
    async get(path) {
      const { body, status } = await call("GET", path)
      if (status >= 400) throw new OwnerApiError(status, path, body)
      return body
    },
    send: (method, path, body) => call(method, path, body),
  }
}
