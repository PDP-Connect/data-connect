// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { ownPersonScope } from "../person-scope.ts"
import type { ReadAuthority } from "../read-authority.ts"
import type { OwnerShowOnTodayStore } from "../stores/owner-show-on-today-store.ts"
import type { PdppErrorFn, RouteArg } from "./_route-contract.ts"

interface Req { body?: unknown; tokenInfo?: { subject_id?: string | null }; readAuthority?: ReadAuthority }
interface Res { json(body: unknown): unknown; status(code: number): Res }
type Handler<Request extends Req, Response extends Res> = (req: Request, res: Response) => unknown | Promise<unknown>
type Middleware<Request, Response> = (req: Request, res: Response, next: () => void) => unknown
interface App<Request extends Req, Response extends Res> {
  get(path: string, ...args: (RouteArg<Handler<Request, Response>> | Middleware<Request, Response>)[]): App<Request, Response>
  post(path: string, ...args: (RouteArg<Handler<Request, Response>> | Middleware<Request, Response>)[]): App<Request, Response>
}

export interface MountOwnerShowOnTodayContext<Request extends Req, Response extends Res> {
  store: OwnerShowOnTodayStore
  requireToken: Middleware<Request, Response>
  requireOwner: Middleware<Request, Response>
  requireReadAuthority: Middleware<Request, Response>
  pdppError: PdppErrorFn
  handleError: (res: Response, err: Error) => void
}

export function mountOwnerShowOnToday<Request extends Req, Response extends Res>(
  app: App<Request, Response>,
  ctx: MountOwnerShowOnTodayContext<Request, Response>,
): void {
  const guarded = [ctx.requireToken, ctx.requireOwner, ctx.requireReadAuthority] as const
  app.get("/v1/owner/show-on-today", ...guarded, async (req: Request, res: Response) => {
    try {
      res.json({ data: await ctx.store.listHidden(ownPersonScope(req)), object: "show_on_today_preferences" })
    } catch (err) { ctx.handleError(res, err instanceof Error ? err : new Error(String(err))) }
  })
  app.post("/v1/owner/show-on-today", ...guarded, async (req: Request, res: Response) => {
    const body = req.body as { connectionId?: unknown; stream?: unknown; show?: unknown } | undefined
    if (!body || typeof body.connectionId !== "string" || !body.connectionId || typeof body.stream !== "string" || !body.stream || typeof body.show !== "boolean") {
      ctx.pdppError(res, 400, "invalid_request", "body must be { connectionId, stream, show }", null)
      return
    }
    try {
      await ctx.store.set(ownPersonScope(req), body.connectionId, body.stream, body.show)
      res.json({ data: { connectionId: body.connectionId, stream: body.stream, show: body.show }, object: "show_on_today_preference" })
    } catch (err) { ctx.handleError(res, err instanceof Error ? err : new Error(String(err))) }
  })
}
