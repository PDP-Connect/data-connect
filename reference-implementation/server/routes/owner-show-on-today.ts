// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ShowOnTodayStore } from "../show-on-today-store.ts"
import type { MiddlewareHandler, RouteArg } from "./_route-contract.ts"

interface Req { body?: unknown; tokenInfo?: { sub?: string } }
interface Res { json(body: unknown): unknown; status(code: number): Res }
type Handler = (req: Req, res: Res) => unknown | Promise<unknown>
interface App { get(path: string, ...args: RouteArg<Handler>[]): App; post(path: string, ...args: RouteArg<Handler>[]): App }

export function mountOwnerShowOnToday(app: App, ctx: {
  store: ShowOnTodayStore
  requireToken: MiddlewareHandler
  requireOwner: MiddlewareHandler
  ownerSubjectId: (req: Req) => string
  pdppError: (res: Res, status: number, code: string, message: string, param?: string | null) => void
  handleError: (res: unknown, err: unknown) => void
}): void {
  const guarded = [ctx.requireToken, ctx.requireOwner] as const
  app.get("/v1/owner/show-on-today", ...guarded, async (req, res) => {
    try {
      res.json({ data: await ctx.store.list(ctx.ownerSubjectId(req)), object: "show_on_today_preferences" })
    } catch (err) { ctx.handleError(res, err) }
  })
  app.post("/v1/owner/show-on-today", ...guarded, async (req, res) => {
    const body = req.body as { connectionId?: unknown; stream?: unknown; show?: unknown } | undefined
    if (!body || typeof body.connectionId !== "string" || !body.connectionId || typeof body.stream !== "string" || !body.stream || typeof body.show !== "boolean") {
      ctx.pdppError(res, 400, "invalid_request", "body must be { connectionId, stream, show }", null)
      return
    }
    try {
      await ctx.store.set(ctx.ownerSubjectId(req), body.connectionId, body.stream, body.show)
      res.json({ data: { connectionId: body.connectionId, stream: body.stream, show: body.show }, object: "show_on_today_preference" })
    } catch (err) { ctx.handleError(res, err) }
  })
}
