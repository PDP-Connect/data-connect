// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Owner live-invalidation channel:
//
//   POST /_ref/owner-live/sessions      -> mint a short-lived attach token
//   GET  /_ref/owner-live/:token/events -> SSE: hello / invalidate / ping
//   GET  /v1/owner/live/revisions       -> the same map `hello` carries
//
// The channel says only "topic X changed, here is its revision". It never
// carries data; the console refetches the topic through its normal owner
// route. On every (re)connect `hello` sends all current revisions, so a
// client that missed events while disconnected catches up by comparing
// revisions. There is no replay log and no Last-Event-ID.
//
// Auth: both `/_ref` routes pass `requireOwnerSession` and resolve the live
// token's owner with read authority. The console's mint Server Action runs its own
// `requireDashboardAccess` first and forwards the owner cookie, like
// `mintRunInteractionStream`. `/v1/owner/live/revisions` takes the owner
// bearer (`requireToken` + `requireOwner`), like every other `/v1/owner/*`
// route.
//
// Pings are real `event: ping` messages, not `:` comments: ngrok drops
// comment-only SSE lines, so a comment keepalive never reaches the browser
// and cannot prove the channel is alive.

import { randomBytes } from "node:crypto"
import { ADMIN_LIVE_TOPICS, type LiveTopic, withoutAdminTopics } from "../live-topics.ts"
import type { LiveRevisions } from "../live-revisions.ts"
import { ownDataOwner, type ReadAuthority, type ReadAuthorityRequest } from "../read-authority.ts"
import type { MiddlewareHandler, RouteArg } from "./_route-contract.ts"

export const LIVE_PING_INTERVAL_MS = 25_000
export const LIVE_TOKEN_TTL_MS = 60_000

interface RawResponse {
  end: () => void
  flushHeaders?: () => void
  setHeader: (name: string, value: string) => void
  statusCode: number
  write: (chunk: string) => boolean
}

interface RouteRequest extends ReadAuthorityRequest {
  readAuthority?: ReadAuthority
  params?: Record<string, string>
  raw?: { on: (event: "close", listener: () => void) => void }
}

interface RouteResponse {
  hijack?: () => void
  json: (body: unknown) => unknown
  raw?: RawResponse
  setHeader: (name: string, value: string) => void
  status: (code: number) => RouteResponse
}

type RouteHandler = (req: RouteRequest, res: RouteResponse) => unknown | Promise<unknown>

interface AppLike {
  get: (path: string, ...args: RouteArg<RouteHandler>[]) => unknown
  post: (path: string, ...args: RouteArg<RouteHandler>[]) => unknown
}

type PdppError = (res: RouteResponse, status: number, code: string, message: string) => unknown

export interface MountOwnerLiveAsContext {
  /**
   * Who this request's session is now, and whether that person may receive the install-wide admin topics
   * (`ADMIN_LIVE_TOPICS`). One read, made at the moment an event is written: the session, the person and
   * the role are judged together, so a role that changed after the event was built is not trusted.
   */
  readCurrentAuthority: (req: ReadAuthorityRequest) => Promise<{ admin: boolean; subject: string | null }>
  live: LiveRevisions
  now?: () => number
  onSessionLogout: (req: RouteRequest, listener: () => void) => () => void
  pdppError: PdppError
  pingIntervalMs?: number
  requireOwnerSession: MiddlewareHandler
  requireReadAuthority: MiddlewareHandler
}

export function mountOwnerLiveAs(app: AppLike, ctx: MountOwnerLiveAsContext): void {
  const now = ctx.now ?? Date.now
  const pingIntervalMs = ctx.pingIntervalMs ?? LIVE_PING_INTERVAL_MS
  // A token may attach more than once before expiry for the same person.
  const tokens = new Map<string, { expiresAt: number; ownerSubjectId: string }>()

  app.post("/_ref/owner-live/sessions", ctx.requireOwnerSession, ctx.requireReadAuthority, (req: RouteRequest, res: RouteResponse) => {
    const issuedAt = now()
    for (const [token, liveToken] of tokens) {
      if (liveToken.expiresAt <= issuedAt) tokens.delete(token)
    }
    const token = randomBytes(32).toString("base64url")
    const expiresAt = issuedAt + LIVE_TOKEN_TTL_MS
    tokens.set(token, { expiresAt, ownerSubjectId: ownDataOwner(req) })
    return res.status(201).json({
      events_path: `/_ref/owner-live/${token}/events`,
      expires_at: new Date(expiresAt).toISOString(),
      object: "owner_live_session",
    })
  })

  app.get(
    "/_ref/owner-live/:token/events",
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      const token = req.params?.token ?? ""
      const liveToken = tokens.get(token)
      if (liveToken === undefined || liveToken.expiresAt <= now()) {
        tokens.delete(token)
        ctx.pdppError(res, 401, "invalid_token", "Live channel token is unknown or expired")
        return
      }
      if (liveToken.ownerSubjectId !== ownDataOwner(req)) {
        ctx.pdppError(res, 401, "invalid_token", "Live channel token belongs to another person")
        return
      }
      if (!(res.hijack && res.raw && req.raw)) {
        ctx.pdppError(res, 500, "api_error", "Transport does not support streaming responses")
        return
      }

      res.hijack()
      const raw = res.raw
      raw.statusCode = 200
      raw.setHeader("Content-Type", "text/event-stream")
      raw.setHeader("Cache-Control", "no-cache, no-transform")
      raw.setHeader("Connection", "keep-alive")
      raw.setHeader("X-Accel-Buffering", "no")
      raw.flushHeaders?.()

      let closed = false
      let pendingSend = Promise.resolve()
      // `produce` builds the event and `shape` trims it for the reader's role. Both run inside the ordered queue,
      // and the authority is read after `produce` finishes, so no await sits between the role judged and the write.
      const send = <T>(
        name: string,
        produce: () => Promise<T> | T,
        shape: (data: T, admin: boolean) => unknown = data => data
      ) => {
        pendingSend = pendingSend.then(async () => {
          if (closed) return
          try {
            const data = await produce()
            const current = await ctx.readCurrentAuthority(req)
            if (closed) return
            if (current.subject !== liveToken.ownerSubjectId) {
              close()
              return
            }
            const eventData = shape(data, current.admin)
            if (eventData !== null) raw.write(`event: ${name}\ndata: ${JSON.stringify(eventData)}\n\n`)
          } catch {
            // Close if current authority cannot be verified.
            close()
          }
        })
        return pendingSend
      }

      // Subscribe before the snapshot so a change between the two is not lost.
      // A person who is not an admin gets only their own topic: the install-wide topics are dropped at the write,
      // against the role read there, so a person demoted while attached stops receiving them.
      const unsubscribe = ctx.live.subscribe((topic, revision) => {
        void send("invalidate", () => ({ revision, topic }), (event, admin) =>
          !ADMIN_LIVE_TOPICS.includes(topic as LiveTopic) || admin ? event : null)
      }, liveToken.ownerSubjectId)
      const hello = send(
        "hello",
        async () => ({ revisions: await ctx.live.snapshot(liveToken.ownerSubjectId) }),
        (event, admin) => (admin ? event : { revisions: withoutAdminTopics(event.revisions) })
      )
      let pingPending = false
      const ping = setInterval(() => {
        if (closed || pingPending) return
        pingPending = true
        void send("ping", () => ({})).finally(() => { pingPending = false })
      }, pingIntervalMs)
      let stopWatchingLogout: () => void = () => undefined
      const close = () => {
        if (closed) return
        closed = true
        clearInterval(ping)
        unsubscribe()
        stopWatchingLogout()
        try {
          raw.end()
        } catch {
          /* response already gone; subscriptions and timer are still removed */
        }
      }
      stopWatchingLogout = ctx.onSessionLogout(req, close)
      if (closed) stopWatchingLogout()
      req.raw.on("close", close)
      await hello
    }
  )
}

export interface MountOwnerLiveRsContext {
  /** Whether the person behind this owner bearer may read the install-wide admin topics (`ADMIN_LIVE_TOPICS`). */
  callerSeesAdminTopics: (req: RouteRequest) => Promise<boolean>
  live: LiveRevisions
  ownerSubjectId: (req: RouteRequest) => string
  requireOwner: MiddlewareHandler
  requireToken: MiddlewareHandler
}

export function mountOwnerLiveRs(app: AppLike, ctx: MountOwnerLiveRsContext): void {
  app.get(
    "/v1/owner/live/revisions",
    ctx.requireToken,
    ctx.requireOwner,
    async (req: RouteRequest, res: RouteResponse) => {
      res.setHeader("Cache-Control", "private, no-store")
      // The role is read after the snapshot, the last await before the answer, and trims what the reader may not see.
      const all = await ctx.live.snapshot(ctx.ownerSubjectId(req))
      const revisions = (await ctx.callerSeesAdminTopics(req)) ? all : withoutAdminTopics(all)
      return res.json({ data: { revisions }, object: "owner_live_revisions" })
    }
  )
}
