// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { parseArgs, requirePositional } from "../lib/args.ts";
import { appendQuery, resolveClientToken, resolveRsUrl } from "../lib/common.ts";
import { PdppUsageError } from "../lib/errors.ts";
import { attachReferenceQueryMetadata, bearer, bodyDataArray, fetchJson } from "../lib/fetch.ts";
import { resolveFormat, writeData } from "../lib/output.ts";

// A flag that is not listed is refused, not dropped: an ignored near-miss such as `--instance-ids=...` would run a
// wider read than the one asked for. Only record detail takes an instance handle; the server answers 400 on the
// others ("Unsupported query parameter: instance_id"), so they refuse the flag here instead of sending it.
const COMMON_FLAGS = ["rs-url", "token", "format"];
const SUBCOMMAND_FLAGS: Record<string, readonly string[]> = {
  get: [...COMMON_FLAGS, "instance-id"],
  records: [...COMMON_FLAGS, "changes-since", "cursor", "fields", "limit", "view"],
  streams: COMMON_FLAGS,
};

export async function runQuery(argv: string[]): Promise<void> {
  const [subcommand, ...rest] = argv;
  const { flags, positionals } = parseArgs(rest);
  const instanceId = resolveInstanceId(flags, rest, subcommand);
  const rsUrl = resolveRsUrl(flags);
  const token = resolveClientToken(flags);
  if (!token) {
    throw new PdppUsageError("Missing client token. Use --token or PDPP_CLIENT_TOKEN.");
  }

  if (subcommand === "streams") {
    const { body, headers } = await fetchJson(`${rsUrl}/v1/streams`, { headers: bearer(token) });
    const format = resolveFormat(flags, "table", "json");
    writeData(format === "json" ? attachReferenceQueryMetadata(body, headers) : bodyDataArray(body), format);
    return;
  }

  if (subcommand === "records") {
    const stream = requirePositional(positionals, 0, "stream");
    const url = appendQuery(`${rsUrl}/v1/streams/${encodeURIComponent(stream)}/records`, {
      changes_since: flags["changes-since"],
      cursor: flags.cursor,
      fields: flags.fields,
      limit: flags.limit,
      view: flags.view,
    });
    const { body, headers } = await fetchJson(url, { headers: bearer(token) });
    writeData(attachReferenceQueryMetadata(body, headers), resolveFormat(flags, "json", "json"));
    return;
  }

  if (subcommand === "get") {
    const stream = requirePositional(positionals, 0, "stream");
    const recordId = requirePositional(positionals, 1, "record-id");
    const { body, headers } = await fetchJson(
      appendQuery(`${rsUrl}/v1/streams/${encodeURIComponent(stream)}/records/${encodeURIComponent(recordId)}`, {
        instance_id: instanceId,
      }),
      { headers: bearer(token) }
    );
    writeData(attachReferenceQueryMetadata(body, headers), resolveFormat(flags, "json", "json"));
    return;
  }

  throw new PdppUsageError("Usage: pdpp query <streams|records|get> ... [--rs-url <url>] [--token <token>]");
}

/**
 * The `--instance-id` handle of `pdpp query get`, trimmed. Refused: an unknown flag for the subcommand (so a near-miss
 * such as `--instance-ids=...` fails), an empty, missing or whitespace-only value, and two different values.
 * The raw argv is read as well because the flag parser keeps only the last of a repeated flag.
 */
function resolveInstanceId(
  flags: Record<string, string | true>,
  argv: string[],
  subcommand: string | undefined
): string | undefined {
  const allowed = SUBCOMMAND_FLAGS[subcommand ?? ""];
  if (!allowed) {
    return;
  }
  for (const name of Object.keys(flags)) {
    if (!allowed.includes(name)) {
      throw new PdppUsageError(`Unknown flag: --${name}. Valid flags: ${allowed.map((flag) => `--${flag}`).join(", ")}`);
    }
  }
  const values: unknown[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      break;
    }
    if (arg === "--instance-id") {
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("--")) {
        values.push(next);
        index += 1;
      } else {
        values.push(true);
      }
    } else if (arg?.startsWith("--instance-id=")) {
      values.push(arg.slice("--instance-id=".length));
    }
  }
  const handles = values.map((value) => {
    if (typeof value !== "string" || value.trim() === "") {
      throw new PdppUsageError("--instance-id requires a non-empty string handle.");
    }
    return value.trim();
  });
  if (handles.some((handle) => handle !== handles[0])) {
    throw new PdppUsageError("Use only one value for --instance-id.");
  }
  return handles[0];
}
