// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { HistoryInputError, historyBounds, historyLimit, type HistoryInput } from "../../lib/history-query.ts";
import { readSyncHistory } from "../../lib/sync-history.ts";
import { readScheduledOwnerWaits } from "../../lib/scheduled-owner-waits.ts";
import { ownPersonScope } from "../person-scope.ts";
import type { ReadAuthority } from "../read-authority.ts";
import type { MiddlewareHandler, PdppErrorFn } from "./_route-contract.ts";
export function parseHistoryInput(query: Record<string, unknown>): HistoryInput {
  const input: HistoryInput = {
    first: String(query.first ?? ""), last: String(query.last ?? ""), offset: Number(query.offset ?? 0),
    ...(query.time_zone !== undefined ? { time_zone: String(query.time_zone) } : {}),
    ...(query.connection_id ? { connection_id: String(query.connection_id) } : {}),
    ...(query.before ? { before: String(query.before) } : {}),
    ...(query.days ? { days: Number(query.days) } : {}),
    ...(query.day ? { day: String(query.day) } : {}),
    ...(query.limit ? { limit: Number(query.limit) } : {}),
    ...(query.cursor ? { cursor: String(query.cursor) } : {}),
    ...(query.as_of ? { as_of: String(query.as_of) } : {}),
  };
  historyBounds(input); historyLimit(input);
  return input;
}
export interface HistoryRequest { query?: Record<string, unknown>; readAuthority?: ReadAuthority }
export interface HistoryResponse { json: (body: unknown) => unknown }
export type HistoryHandler = (req: HistoryRequest, res: HistoryResponse) => Promise<unknown>;
export interface HistoryRouteApp { get: (path: string, ...handlers: (MiddlewareHandler | HistoryHandler)[]) => unknown }
export interface HistoryRouteContext {
  requireOwnerSession: MiddlewareHandler;
  pdppError: PdppErrorFn;
  handleError: (res: unknown, error: unknown) => void;
}
export interface SyncHistoryRouteContext extends HistoryRouteContext {
  /** Resolves the person reading and sets `req.readAuthority`. */
  requireReadAuthority: MiddlewareHandler;
}
export function mountRefSyncHistory(app: HistoryRouteApp, ctx: SyncHistoryRouteContext): void {
  app.get("/_ref/sync-history/scheduled-waits", ctx.requireOwnerSession, ctx.requireReadAuthority, async (req: HistoryRequest, res: HistoryResponse) => {
    try {
      const raw = req.query?.connections;
      if (typeof raw !== "string" || raw.length > 16_384) return ctx.pdppError(res, 400, "invalid_request", "Supply up to 100 connections");
      const connections = raw.split(",").filter(Boolean);
      if (connections.length > 100) return ctx.pdppError(res, 400, "invalid_request", "Supply up to 100 connections");
      return res.json({ connection_ids: await readScheduledOwnerWaits(ownPersonScope(req), connections) });
    } catch (error) {
      return ctx.handleError(res, error);
    }
  });
  app.get("/_ref/sync-history", ctx.requireOwnerSession, ctx.requireReadAuthority, async (req: HistoryRequest, res: HistoryResponse) => {
    try {
      const input = parseHistoryInput(req.query ?? {});
      return res.json(await readSyncHistory({ ...input, scope: ownPersonScope(req), only_problems: req.query?.only_problems === "true", with_syncs: req.query?.with_syncs === "true", ...(req.query?.run_id ? { run_id: String(req.query.run_id) } : {}) }));
    } catch (error) {
      if (error instanceof HistoryInputError) return ctx.pdppError(res, 400, "invalid_request", error.message);
      return ctx.handleError(res, error);
    }
  });
}
