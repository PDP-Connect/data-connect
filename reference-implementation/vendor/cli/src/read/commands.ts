// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { ConnectError, normalizeProviderUrl, readStoredCredential } from "../connect/flow.ts";
import { type ParsedFlags, parseArgs, requirePositional } from "../ref/args.ts";
import type { CommandIo } from "../ref/commands/call.ts";
import { PdppCliError, PdppHttpError, PdppUsageError } from "../ref/errors.ts";
import { validateRecordsListPage } from "../ref/list-envelope.ts";
import { extractEnvelopeWarnings, resolveFormat, writeData, writeEnvelopeWarnings } from "../ref/output.ts";

// Search endpoints select sources by connection only; they reject connector_id.
const SOURCE_FLAGS = ["connector-id", "connection-id"];
const COMMON_FLAGS = ["connection-id", "cache-root", "format", "data", "allow-partial"];
const BOOLEAN_FLAGS = ["data", "allow-partial"];
const COMMAND_FLAGS: Record<string, string[]> = {
  schema: ["connector-id", "stream", "view"],
  streams: ["connector-id", "connector-instance-id"],
  "query-records": ["connector-id", "connector-instance-id", "cursor", "limit", "order", "sort", "count", "changes-since", "fields", "filter", "filter-json"],
  fetch: ["connector-id", "connector-instance-id", "fields"],
  "field-window": ["connector-id", "field", "cursor", "offset-chars", "limit-chars", "q", "before-chars", "after-chars"],
  search: ["connector-instance-id", "cursor", "limit", "streams", "mode"],
  aggregate: ["connector-id", "connector-instance-id", "field", "granularity", "limit", "metric", "time-zone", "group-by", "group-by-time"],
};
// How many arguments each command takes after <provider-url>. A surplus one
// is refused, not ignored: it is usually a value typed after a switch
// (`--allow-partial false`) or an unquoted search query, and dropping it
// would run a different read than the one asked for.
const COMMAND_ARGUMENTS: Record<string, number> = {
  schema: 0,
  streams: 0,
  "query-records": 1,
  fetch: 2,
  "field-window": 2,
  search: 1,
  aggregate: 1,
};
const SEARCH_MODE_PATHS: Record<string, string> = {
  semantic: "/v1/search/semantic",
  hybrid: "/v1/search/hybrid",
};

export function readHelp(binName = "pdpp"): string {
  return `Grant-scoped reads (uses pdpp connect/token cache, never owner credentials). Client filters require the grant's frozen filter_fields; pass precise numeric operands as JSON strings:
  All commands accept --connection-id <cin> and --allow-partial; all but search accept --connector-id <id>.
  With --data, rows stay on stdout; the next page cursor or next changes-since token is printed on stderr when available.
  ${binName} read schema <provider-url> [--view compact] [--stream <name>] [--connection-id <cin>] [--cache-root <dir>] [--format json|table]
  ${binName} read streams <provider-url> [--connection-id <cin>] [--cache-root <dir>] [--format json|table]
  ${binName} read query-records <provider-url> <stream> [--connection-id <cin>] [--limit <n>] [--cursor <cursor>] [--fields a,b] [--sort <spec>] [--count none|estimated|exact] [--filter-json <json>] [--format json|jsonl|table]
  ${binName} read fetch <provider-url> <stream> <record-id> [--connection-id <cin>] [--fields a,b] [--format json|table]
  ${binName} read field-window <provider-url> <stream> <record-id> --field <path> [--connection-id <cin>] [--q <text>] [--offset-chars <n>] [--limit-chars <n>] [--before-chars <n>] [--after-chars <n>] [--format json|table]
  ${binName} read search <provider-url> <query> [--connection-id <cin>] [--streams a,b] [--mode lexical|semantic|hybrid] [--limit <n>] [--format json|jsonl|table]
  ${binName} read aggregate <provider-url> <stream> --metric <metric> [--field <field>] [--connection-id <cin>] [--group-by <field> | --group-by-time <field> --granularity <unit>] [--limit <n>] [--format json|table]`;
}

export async function runRead(
  argv: string[],
  io: CommandIo = {},
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<number> {
  const out = io.stdout || process.stdout;
  const err = io.stderr || process.stderr;
  const [command, ...rest] = argv;

  if (!command || command === "--help" || command === "-h" || command === "help") {
    out.write(`${readHelp()}\n`);
    return 0;
  }

  let flags: ParsedFlags = {};
  try {
    const parsedArgs = parseArgs(rest, { booleanFlags: BOOLEAN_FLAGS });
    flags = parsedArgs.flags;
    if (!Object.hasOwn(COMMAND_FLAGS, command)) {
      throw new PdppUsageError(`Unknown read command: ${command}`);
    }

    const { positionals } = parsedArgs;
    validateInvocation(command, positionals.slice(1), flags);
    const format = resolveFormat(flags, "json", "json");
    if (!["json", "jsonl", "table"].includes(format)) {
      throw new PdppUsageError(`Unsupported format: ${format}`, { param: "format" });
    }
    const providerUrl = requirePositional(positionals, 0, "provider-url");
    let credential: { access_token: string };
    let normalizedProviderUrl: string;
    try {
      const stored = await readStoredCredential(providerUrl, {
        cacheRoot: typeof flags["cache-root"] === "string" ? flags["cache-root"] : undefined,
      });
      credential = stored.credential as { access_token: string };
      normalizedProviderUrl = stored.providerUrl;
    } catch (error) {
      if (error instanceof ConnectError) {
        // biome-ignore lint/style/useErrorCause: PdppUsageError's constructor (message, details) has no cause param; the ConnectError's message is folded into the thrown message instead.
        throw new PdppUsageError(error.message);
      }
      throw error;
    }

    const request = buildReadRequest(command, positionals.slice(1), flags, normalizedProviderUrl);
    const { body, requestId, status } = await fetchReadJson(request, credential.access_token, fetchImpl);
    validateReadPage(command, body, request, { requestId, status });
    const envelope = body as { has_more?: unknown; next_cursor?: unknown } | null;
    const usableCursor = typeof envelope?.next_cursor === "string" && envelope.next_cursor.trim() !== "";
    const partialWarning = extractEnvelopeWarnings(body).some((warning) => warning.code === "partial_results");
    const incomplete = partialWarning || (envelope?.has_more === true && !usableCursor);
    if (incomplete && flags["allow-partial"] !== true) {
      throw new PdppCliError("Returned rows are incomplete. Select a connection or use --allow-partial to accept them.", 7,
        { code: "incomplete_results", request_id: requestId, status });
    }
    // Decide clean or partial first: stdout carries rows only for a read that is whole or accepted as partial.
    const projected = projectOutput(body, flags);
    writeData(projected, format, out);
    if (flags.data === true && Array.isArray(projected)) {
      writeReadContinuation(body, err);
    }
    writeEnvelopeWarnings(body, err);
    if (incomplete && !partialWarning) {
      err.write("warning: incomplete_results: has_more without a usable next_cursor\n");
    }
    return 0;
  } catch (error) {
    if (!(error instanceof PdppCliError)) throw error;
    const details = (error.details ?? {}) as Record<string, unknown>;
    const http = error instanceof PdppHttpError ? error : null;
    const server = (http?.body as ReadErrorBody | null)?.error;
    const diagnostic = {
      code: server?.code ?? details.code ?? (error instanceof PdppUsageError ? "invalid_argument" : "http_error"),
      message: error.message,
      status: http?.status ?? details.status ?? null,
      param: server?.param ?? details.param ?? null,
      request_id: http?.requestId ?? details.request_id ?? null,
      retryable: details.code === "network_error" || http?.status === 429 || (http?.status ?? 0) >= 500,
      ...(server?.available_connections ? { available_connections: server.available_connections } : {}),
    };
    if (!flags.format || flags.format === "json") {
      err.write(`${JSON.stringify(diagnostic)}\n`);
    } else {
      const choices = diagnostic.available_connections ? ` Choices: ${JSON.stringify(diagnostic.available_connections)}` : "";
      const requestId = diagnostic.request_id ? ` (Request-Id: ${diagnostic.request_id})` : "";
      err.write(`${diagnostic.code}: ${error.message.replaceAll(/\s+/g, " ")}${choices}${requestId}\n`);
    }
    return error.exitCode;
  }
}

function validateReadPage(
  command: string,
  body: unknown,
  request: { url: string },
  response: { requestId: string | null; status: number }
): void {
  // Every list the server returns, search included, says object: "list". Lists other than records may leave out has_more.
  const envelope = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  if (!["query-records", "search", "streams"].includes(command) && envelope?.object !== "list") {
    return;
  }
  // A hybrid search has no next page to point to: has_more alone says that the limit cut it. The caller reports that.
  const cutWithoutCursor =
    new URL(request.url).pathname.endsWith("/v1/search/hybrid") &&
    envelope?.has_more === true &&
    envelope.next_cursor === undefined;
  let page = body;
  if (cutWithoutCursor) {
    page = { ...envelope, has_more: false };
  } else if (command !== "query-records" && envelope && !Object.hasOwn(envelope, "has_more")) {
    page = { ...envelope, has_more: envelope.next_cursor != null };
  }
  // The command reads one page. Its requested cursor is the only prior
  // continuation the command knows; malformed pages cannot be made partial.
  const cursor = new URL(request.url).searchParams.get("cursor");
  if (validateRecordsListPage(page, cursor).kind === "invalid") {
    throw new PdppCliError("Invalid list response", 7, {
      code: "incomplete_results",
      request_id: response.requestId,
      status: response.status,
    });
  }
}

/** `args` are the positional arguments after <provider-url>. */
function validateInvocation(command: string, args: string[], flags: ParsedFlags): void {
  const valid = [...COMMON_FLAGS, ...(COMMAND_FLAGS[command] ?? [])];
  for (const [flag, value] of Object.entries(flags)) {
    if (!valid.includes(flag)) {
      throw new PdppUsageError(`Unknown flag: --${flag}. Valid flags: ${valid.map((name) => `--${name}`).join(", ")}`,
        { param: flag });
    }
    // An empty value (`--connection-id=`) would be dropped from the request
    // and read with the server's default instead of the selection asked for.
    if ((value === true && !BOOLEAN_FLAGS.includes(flag)) || (typeof value === "string" && value.trim() === "")) {
      throw new PdppUsageError(`Missing value for --${flag}`, { param: flag });
    }
  }
  const surplus = args[COMMAND_ARGUMENTS[command] ?? 0];
  if (surplus !== undefined) {
    throw new PdppUsageError(`Unexpected argument: ${surplus}`);
  }
}

interface ReadRequest {
  method: string;
  url: string;
}

type QueryValue = string | number | boolean | string[] | undefined;
type QueryRecord = Record<string, QueryValue>;

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one request builder per read subcommand, dispatched by a flat if-chain on `command`; splitting would scatter each subcommand's query-param mapping across files for no reduction in real complexity.
export function buildReadRequest(
  command: string,
  positionals: string[],
  flags: ParsedFlags,
  providerUrl: string
): ReadRequest {
  validateInvocation(command, positionals, flags);
  const origin = normalizeProviderUrl(providerUrl);
  if (!origin) {
    throw new PdppUsageError(`Invalid provider URL: ${providerUrl}`);
  }

  if (command === "schema") {
    return {
      method: "GET",
      url: buildUrl(origin, "/v1/schema", pickQuery(flags, [...SOURCE_FLAGS, "stream", "view"])),
    };
  }

  if (command === "streams") {
    return {
      method: "GET",
      url: buildUrl(origin, "/v1/streams", pickQuery(flags, [...SOURCE_FLAGS, "connector-instance-id"])),
    };
  }

  if (command === "query-records") {
    const stream = requirePositional(positionals, 0, "stream");
    const query: QueryRecord = {
      ...pickQuery(flags, [
        ...SOURCE_FLAGS,
        "connector-instance-id",
        "cursor",
        "limit",
        "order",
        "sort",
        "count",
        "changes-since",
      ]),
      ...csvQuery(flags, "fields"),
      ...jsonFilterQuery(flags),
    };
    return { method: "GET", url: buildUrl(origin, `/v1/streams/${encodeURIComponent(stream)}/records`, query) };
  }

  if (command === "fetch") {
    const stream = requirePositional(positionals, 0, "stream");
    const recordId = requirePositional(positionals, 1, "record-id");
    const query: QueryRecord = {
      ...pickQuery(flags, [...SOURCE_FLAGS, "connector-instance-id"]),
      ...csvQuery(flags, "fields"),
    };
    return {
      method: "GET",
      url: buildUrl(origin, `/v1/streams/${encodeURIComponent(stream)}/records/${encodeURIComponent(recordId)}`, query),
    };
  }

  if (command === "field-window") {
    const stream = requirePositional(positionals, 0, "stream");
    const recordId = requirePositional(positionals, 1, "record-id");
    if (!flags.field) {
      throw new PdppUsageError("Missing required flag: --field");
    }
    const query = pickQuery(flags, [
      ...SOURCE_FLAGS,
      "field",
      "cursor",
      "offset-chars",
      "limit-chars",
      "q",
      "before-chars",
      "after-chars",
    ]);
    return {
      method: "GET",
      url: buildUrl(
        origin,
        `/v1/streams/${encodeURIComponent(stream)}/records/${encodeURIComponent(recordId)}/field-window`,
        query
      ),
    };
  }

  if (command === "search") {
    const queryText = requirePositional(positionals, 0, "query");
    const mode = flags.mode ? String(flags.mode) : undefined;
    const path = SEARCH_MODE_PATHS[mode ?? ""] ?? "/v1/search";
    const query: QueryRecord = {
      q: queryText,
      ...pickQuery(flags, ["connection-id", "connector-instance-id", "cursor", "limit"]),
      ...csvQuery(flags, "streams"),
    };
    return { method: "GET", url: buildUrl(origin, path, query) };
  }

  if (command === "aggregate") {
    const stream = requirePositional(positionals, 0, "stream");
    if (!flags.metric) {
      throw new PdppUsageError("Missing required flag: --metric");
    }
    if (flags["group-by"] && flags["group-by-time"]) {
      throw new PdppUsageError("Use only one of --group-by or --group-by-time.");
    }
    const query: QueryRecord = pickQuery(flags, [
      ...SOURCE_FLAGS,
      "connector-instance-id",
      "field",
      "granularity",
      "limit",
      "metric",
      "time-zone",
    ]);
    if (flags["group-by"]) {
      query.group_by = flags["group-by"];
    }
    if (flags["group-by-time"]) {
      query.group_by_time = flags["group-by-time"];
    }
    return { method: "GET", url: buildUrl(origin, `/v1/streams/${encodeURIComponent(stream)}/aggregate`, query) };
  }

  throw new PdppUsageError(`Unsupported read command: ${command}`);
}

interface ReadErrorBody {
  error?: { message?: string; code?: string; param?: string; available_connections?: unknown[] };
  error_description?: string;
  message?: string;
}

async function fetchReadJson(request: ReadRequest, token: string, fetchImpl: typeof fetch): Promise<{ body: unknown; requestId: string | null; status: number }> {
  let resp: Response;
  let text: string;
  try {
    resp = await fetchImpl(request.url, {
      method: request.method,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
      },
    });
    text = typeof resp.text === "function" ? await resp.text() : "";
  } catch (error) {
    // biome-ignore lint/style/useErrorCause: PdppCliError's constructor (message, details) has no cause param; the original error's message is interpolated into the thrown message instead.
    throw new PdppCliError(`Network request failed: ${(error as Error).message}`, 6, { code: "network_error" });
  }

  let parsed: unknown = null;
  let validJson = false;
  if (text) {
    try {
      parsed = JSON.parse(text);
      validJson = true;
    } catch {
      parsed = text;
    }
  }

  if (resp.status >= 400) {
    const errBody = parsed as ReadErrorBody | null;
    const message =
      errBody?.error_description ||
      errBody?.error?.message ||
      errBody?.message ||
      `HTTP ${resp.status} ${resp.statusText || ""}`.trim();
    throw new PdppHttpError(String(message), resp.status, parsed, {
      request_id: resp.headers?.get?.("Request-Id") ?? null,
    });
  }

  if (!validJson) {
    throw new PdppCliError("Invalid JSON read response", 7, {
      code: "incomplete_results",
      request_id: resp.headers?.get?.("Request-Id") ?? null,
      status: resp.status,
    });
  }
  return { body: parsed, requestId: resp.headers?.get?.("Request-Id") ?? null, status: resp.status };
}

function buildUrl(origin: string, path: string, query: QueryRecord = {}): string {
  const url = new URL(path, `${origin}/`);
  for (const [key, value] of Object.entries(query)) {
    appendQuery(url, key, value);
  }
  return url.toString();
}

function appendQuery(url: URL, key: string, value: QueryValue | string): void {
  if (value === undefined || value === null || (value === "" && !key.startsWith("filter["))) {
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      appendQuery(url, key, entry);
    }
    return;
  }
  url.searchParams.append(key, String(value));
}

function pickQuery(flags: ParsedFlags, names: string[]): QueryRecord {
  const query: QueryRecord = {};
  for (const name of names) {
    const value = flags[name];
    if (value === undefined || value === true) {
      continue;
    }
    query[name.replaceAll("-", "_")] = value;
  }
  return query;
}

function csvQuery(flags: ParsedFlags, name: string): QueryRecord {
  const raw = flags[name];
  if (typeof raw !== "string") {
    return {};
  }
  const entries = raw.split(",").map((entry) => entry.trim());
  const emptyIndex = entries.findIndex((entry) => entry === "");
  if (emptyIndex !== -1) {
    // An empty entry (`,`, `id,,text`, `id, `) is a selector the caller
    // asked for that would otherwise be dropped, widening the read to the
    // server default. Refuse it like an empty top-level flag value.
    throw new PdppUsageError(
      `Empty entry in --${name} at position ${emptyIndex + 1}: every comma-separated entry must name a ${name === "fields" ? "field" : "stream"}`,
      { param: name }
    );
  }
  return { [name]: entries };
}

function assertFilterLeaf(value: unknown, field: string, operator?: string): void {
  const where = operator === undefined ? `field "${field}"` : `field "${field}" operator "${operator}"`;
  if (Array.isArray(value)) {
    if (value.length === 0) {
      throw new PdppUsageError(`Empty value in --filter-json for ${where}: the list names no value`, {
        param: "filter-json",
      });
    }
    if (value.length > 1) {
      throw new PdppUsageError(`Repeated value in --filter-json for ${where}: use one scalar value per field and operator`, {
        param: "filter-json",
      });
    }
    value.forEach((entry, index) => {
      if (entry === null || typeof entry === "object") {
        throw new PdppUsageError(
          `Invalid value in --filter-json for ${where} at position ${index + 1}: use a scalar value`,
          { param: "filter-json" }
        );
      }
    });
    return;
  }
  if (value === null || typeof value === "object") {
    throw new PdppUsageError(`Invalid value in --filter-json for ${where}: use a scalar value`, {
      param: "filter-json",
    });
  }
}

function jsonFilterQuery(flags: ParsedFlags): QueryRecord {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: `ParsedFlags` types every key as `string | boolean`, but at runtime an absent flag reads back as `undefined` (see args.ts's `parseArgs`, which only ever assigns entries it saw); this check is load-bearing against real CLI input, not tautological against the type.
  if (flags.filter !== undefined && flags["filter-json"] !== undefined) {
    throw new PdppUsageError("Use only one of --filter or --filter-json.");
  }
  if (typeof flags.filter === "string") {
    return { filter: flags.filter };
  }
  // biome-ignore lint/suspicious/noUnnecessaryConditions: `ParsedFlags` types every key as `string | boolean`, but at runtime an absent flag reads back as `undefined`; this check is load-bearing against real CLI input, not tautological against the type.
  if (flags["filter-json"] === undefined) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(flags["filter-json"] as string);
  } catch (error) {
    // biome-ignore lint/style/useErrorCause: PdppUsageError's constructor (message, details) has no cause param; the original error's message is interpolated into the thrown message instead.
    throw new PdppUsageError(`--filter-json must be valid JSON: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PdppUsageError("--filter-json must be a JSON object.");
  }
  const fields = Object.entries(parsed as Record<string, unknown>);
  if (fields.length === 0) {
    throw new PdppUsageError("--filter-json must name at least one field: an empty object would read unfiltered.", {
      param: "filter-json",
    });
  }
  const query: QueryRecord = {};
  for (const [field, value] of fields) {
    if (field.trim() === "") {
      throw new PdppUsageError('Empty field name in --filter-json: every selector must name a field', {
        param: "filter-json",
      });
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const operators = Object.entries(value as Record<string, unknown>);
      if (operators.length === 0) {
        throw new PdppUsageError(
          `Empty value in --filter-json for field "${field}": the selector names no operator`,
          { param: "filter-json" }
        );
      }
      for (const [op, opValue] of operators) {
        if (op.trim() === "") {
          throw new PdppUsageError(
            `Empty operator in --filter-json for field "${field}": every selector must name an operator`,
            { param: "filter-json" }
          );
        }
        assertFilterLeaf(opValue, field, op);
        query[`filter[${field}][${op}]`] = opValue as QueryValue;
      }
    } else {
      assertFilterLeaf(value, field);
      query[`filter[${field}]`] = value as QueryValue;
    }
  }
  return query;
}

function writeReadContinuation(body: unknown, err: NonNullable<CommandIo["stderr"]>): void {
  const envelope = body as { next_cursor?: unknown; next_changes_since?: unknown };
  const cursor = envelope?.next_cursor;
  const token = envelope?.next_changes_since;
  if (typeof cursor === "string" && cursor.trim() !== "") {
    err.write(`more results available; pass --cursor ${JSON.stringify(cursor)} for the next page\n`);
  } else if (typeof token === "string" && token.trim() !== "") {
    err.write(`changes complete; pass --changes-since ${JSON.stringify(token)} for the next sync\n`);
  }
}

function projectOutput(body: unknown, flags: ParsedFlags): unknown {
  if (flags.data !== true) {
    return body;
  }
  const typed = body as { data?: unknown; records?: unknown };
  if (body && typeof body === "object" && Array.isArray(typed.data)) {
    return typed.data;
  }
  if (body && typeof body === "object" && Array.isArray(typed.records)) {
    return typed.records;
  }
  return body;
}
