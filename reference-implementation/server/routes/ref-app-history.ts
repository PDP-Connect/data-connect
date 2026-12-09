// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { readAppHistory, readAppLastReads, readRecentAppRecords } from "../../lib/app-history.ts";
import type { PersonScope } from "../person-scope.ts";
import { HistoryInputError } from "../../lib/history-query.ts";
import { parseHistoryInput, type HistoryRequest, type HistoryResponse, type HistoryRouteApp, type HistoryRouteContext } from "./ref-sync-history.ts";
export function mountRefAppHistory(app: HistoryRouteApp, ctx: HistoryRouteContext & { ownerScope: (req: HistoryRequest) => PersonScope }): void {
  app.get("/_ref/app-history/last-read", ctx.requireOwnerSession, async (req: HistoryRequest, res: HistoryResponse) => {
    try {
      return res.json(await readAppLastReads(ctx.ownerScope(req), parseHistoryInput(req.query ?? {})));
    } catch (error) {
      if (error instanceof HistoryInputError) return ctx.pdppError(res, 400, "invalid_request", error.message);
      return ctx.handleError(res, error);
    }
  });
  app.get("/_ref/app-history", ctx.requireOwnerSession, async (req: HistoryRequest, res: HistoryResponse) => {
    try {
      const input = parseHistoryInput(req.query ?? {});
      const clientIds = req.query?.client_ids;
      return res.json(await readAppHistory(ctx.ownerScope(req), { ...input,
        ...(clientIds ? { client_ids: String(clientIds).split(",").filter(Boolean) } : {}) }));
    } catch (error) {
      if (error instanceof HistoryInputError) return ctx.pdppError(res, 400, "invalid_request", error.message);
      return ctx.handleError(res, error);
    }
  });
  app.get("/_ref/app-history/records", ctx.requireOwnerSession, async (req: HistoryRequest, res: HistoryResponse) => {
    try {
      const query = req.query ?? {};
      const keys = Object.keys(query);
      const [key] = keys;
      if (keys.length !== 1 || (key !== "grant_ids" && key !== "client_ids")) {
        throw new HistoryInputError("A grant or app is required");
      }
      const ids = query[key];
      if (typeof ids !== "string") {
        throw new HistoryInputError("Expected comma-separated IDs");
      }
      const values = ids.split(",");
      if (values.some(id => !id.trim())) {
        throw new HistoryInputError("Expected comma-separated IDs");
      }
      const scope = key === "grant_ids" ? { grant_ids: values } : { client_ids: values };
      return res.json(await readRecentAppRecords(ctx.ownerScope(req), scope));
    } catch (error) {
      if (error instanceof HistoryInputError) {
        return ctx.pdppError(res, 400, "invalid_request", error.message);
      }
      return ctx.handleError(res, error);
    }
  });
}
