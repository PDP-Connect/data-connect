// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { parseArgs, requirePositional } from "../lib/args.ts";
import { readJsonInput } from "../lib/common.ts";
import { PdppUsageError } from "../lib/errors.ts";
import { attachReferenceQueryMetadata, bodyDataArray, fetchJson, ownerSessionHeaders } from "../lib/fetch.ts";
import { resolveFormat, writeData } from "../lib/output.ts";
import { resolveReferenceAsUrl } from "../lib/reference.ts";

export async function runGrant(argv: string[]): Promise<void> {
  const [subcommand, ...rest] = argv;
  const { flags, positionals } = parseArgs(rest);
  const asUrl = await resolveReferenceAsUrl(flags);

  if (subcommand === "start") {
    const source = requirePositional(positionals, 0, "path-or--");
    const request = readJsonInput(source);
    const { body, headers } = await fetchJson(`${asUrl}/oauth/par`, {
      body: JSON.stringify(request),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    const format = resolveFormat(flags, "json", "json");
    writeData(format === "json" ? attachReferenceQueryMetadata(body, headers) : body, format);
    return;
  }

  const grantId = requirePositional(positionals, 0, "grant-id");

  if (subcommand === "revoke") {
    // The server refuses an owner's request without this choice. An app that gives up its own grant makes none.
    const disposition = flags.data;
    if (disposition !== undefined && disposition !== "keep" && disposition !== "delete") {
      throw new PdppUsageError("--data is keep (the app may keep what it has) or delete (the app must delete it).");
    }
    // The reference revoke endpoint requires an owner bearer or the grant's
    // own client bearer. See
    // openspec/changes/harden-reference-auth-surfaces/specs/
    //   reference-implementation-architecture/spec.md
    const { PDPP_CLIENT_TOKEN: clientToken, PDPP_OWNER_TOKEN: ownerToken } = process.env;
    // Only the owner makes the choice, so a call that carries it acts as the owner when both tokens are set.
    const token = flags.token || (disposition ? ownerToken || clientToken : clientToken || ownerToken);
    if (token && token === ownerToken && disposition === undefined) {
      throw new PdppUsageError(
        "Add --data keep (the app may keep what it has) or --data delete (the app must delete it)."
      );
    }
    if (!token) {
      throw new PdppUsageError(
        "Missing required token. Use --token, PDPP_OWNER_TOKEN, or PDPP_CLIENT_TOKEN. " +
          "An owner bearer revokes only its own person's grants; a client bearer only revokes the grant it is bound to."
      );
    }
    const { body, headers } = await fetchJson(`${asUrl}/grants/${encodeURIComponent(grantId)}/revoke`, {
      body: JSON.stringify(disposition ? { pdpp_disposition: disposition } : {}),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      method: "POST",
    });
    const format = resolveFormat(flags, "json", "json");
    writeData(format === "json" ? attachReferenceQueryMetadata(body, headers) : body, format);
    return;
  }

  if (subcommand === "timeline") {
    const { body } = await fetchJson(`${asUrl}/_ref/grants/${encodeURIComponent(grantId)}/timeline`, {
      headers: { ...ownerSessionHeaders() },
    });
    const format = resolveFormat(flags, "table", "json");
    writeData(format === "table" ? bodyDataArray(body) : body, format);
    return;
  }

  throw new PdppUsageError(
    "Usage: pdpp grant <start|revoke|timeline> ...\n" +
      "  start <path-or-> [--as-url <url> | --rs-url <url>] [--format json|table]\n" +
      "  revoke <grant-id> --data keep|delete [--as-url <url> | --rs-url <url>] [--format json|table]\n" +
      "  timeline <grant-id> [--as-url <url> | --rs-url <url>] [--format json|table]"
  );
}
