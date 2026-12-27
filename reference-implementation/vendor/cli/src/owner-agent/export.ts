// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `pdpp owner-agent export --to <new folder>`: every record and every attached file of every connection, as files other
 * programs can open. It uses the owner's own credential, because an app's grant shows only what that app may see.
 *
 * It calls itself complete only when the server's own count agrees with what was written, for every kind that the server
 * can count; the output names a kind that it cannot. Whatever could not be read is named, the rest is still written, and the exit code is 7.
 */
import { validateRecordsListPage } from "../ref/list-envelope.ts";
import { extractEnvelopeWarnings } from "../ref/output.ts";
import { OwnerAgentError } from "./errors.ts";
import { ExportFolder, type WrittenFile } from "./export-folder.ts";
import { getOwnerAgentAccessToken, type OwnerAgentCredentialRecord } from "./lifecycle.ts";

const PAGE = 100;
/** How often a kind is read when records change while it is read, and how often a request is sent. */
const TRIES = 4;
const LONGEST_WAIT_MS = 60_000;
/** The server lists no more connections than this and does not say when it leaves some out (LIST_LIMIT in its store). */
const MOST_CONNECTIONS = 500;

interface Connection {
  connection_id?: unknown;
  connector_key?: unknown;
  display_name?: unknown;
  source_binding?: { kind?: unknown } | null;
  status?: unknown;
}
/** What a setup that was given up leaves behind. The server lists it and refuses to read it; the export names it. */
const ABANDONED_SETUP_KINDS: unknown[] = ["browser_enrollment_shell", "static_secret_draft", "manual_upload_draft"];
interface AttachedFile {
  link: string;
  mimeType: string | null;
  sizeBytes: number | null;
}
interface KindContents extends Partial<WrittenFile> {
  kind: string;
  /** Null: the server did not say how many it holds. */
  on_server: number | null;
  records: number;
}
interface SourceContents {
  connection_id: string;
  connector: string;
  files: (WrittenFile & { blob_id: string })[];
  kinds: KindContents[];
  name: string;
  status: string;
}
export interface Problem {
  message: string;
  what: string;
}
export interface ExportContents {
  complete: boolean;
  ended_at: string;
  format: 1;
  /** Setups that were given up. The server does not let them be read, and today it stores no records for them. */
  given_up: { connection_id: string; name: string }[];
  problems: Problem[];
  sources: SourceContents[];
  started_at: string;
}
interface Page {
  next: string | null;
  records: Record<string, unknown>[];
}
interface ExportArgs {
  fetchFn: typeof fetch;
  onProgress?: (line: string) => void;
  record: OwnerAgentCredentialRecord & { resource?: string };
  sleep?: (ms: number) => Promise<void>;
  to: string;
}

/** The credential no longer works: nothing else can be read either. */
class Refused extends Error {}

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value : null);

export async function exportEverything(args: ExportArgs): Promise<{ contents: ExportContents; folder: string }> {
  const { record, onProgress } = args;
  const token = getOwnerAgentAccessToken(record);
  const origin = text(record.resource);
  if (!(token && origin)) {
    throw new OwnerAgentError("credential_invalid", "The stored credential is not complete; run `pdpp owner-agent onboard` again.");
  }
  const server = new Server(origin, token, args.fetchFn, args.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))));
  // Ask before a folder is made: a credential that does not work leaves nothing behind.
  const { connections, cutOff, givenUp } = await server.connections();
  const folder = await ExportFolder.create(args.to).catch((error: NodeJS.ErrnoException) => {
    throw new OwnerAgentError(
      "folder_unusable",
      error.code === "EEXIST"
        ? `${args.to} exists already. Name a new folder: an export never writes into one that is there.`
        : `Cannot make the folder ${args.to}: ${error.message}`,
      73
    );
  });

  const contents: ExportContents = {
    complete: false,
    ended_at: "",
    format: 1,
    given_up: givenUp.map((row) => ({
      connection_id: text(row.connection_id) as string,
      name: text(row.display_name) ?? text(row.connector_key) ?? "unknown",
    })),
    problems: [],
    sources: [],
    started_at: new Date().toISOString(),
  };
  if (cutOff) {
    contents.problems.push({
      message: `The server lists no more than ${MOST_CONNECTIONS} connections. There may be more, and they are not in this export.`,
      what: "Connections",
    });
  }
  const attempt = async (what: string, work: () => Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (error) {
      if (error instanceof Refused) throw error;
      contents.problems.push({ message: (error as Error).message, what });
    }
  };

  try {
    for (const connection of connections) {
      const id = text(connection.connection_id) as string;
      const connector = text(connection.connector_key) ?? "unknown";
      const source: SourceContents = {
        connection_id: id,
        connector,
        files: [],
        kinds: [],
        name: text(connection.display_name) ?? connector,
        status: text(connection.status) ?? "unknown",
      };
      contents.sources.push(source);
      await attempt(source.name, async () => {
        const kinds = await server.kinds(id);
        let place: string | null = null;
        const placeOf = async () => (place ??= await folder.folder("", source.name, id));
        const attached = new Map<string, AttachedFile>();
        for (const kind of kinds) {
          await attempt(`${source.name}: ${kind}`, async () => {
            const result = await writeKind(server, folder, placeOf, id, kind, attached);
            source.kinds.push(result);
            onProgress?.(`${source.name}: ${result.records} ${kind}`);
          });
        }
        if (attached.size === 0) return;
        const files = await folder.folder(await placeOf(), "files", "files");
        for (const [blobId, file] of attached) {
          await attempt(`${source.name}: file ${blobId}`, async () => {
            source.files.push({ blob_id: blobId, ...(await writeAttached(server, folder, files, blobId, file)) });
          });
        }
        onProgress?.(`${source.name}: ${source.files.length} of ${attached.size} attached files`);
      });
    }
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    contents.problems.push({ message: error.message, what: "Everything after this point" });
  }
  contents.complete = contents.problems.length === 0;
  contents.ended_at = new Date().toISOString();
  await folder.finish(contents, contents.complete);
  return { contents, folder: folder.path };
}

/**
 * Reads one kind to its end and compares with the server's own count, asked for afterwards. Records may come or change
 * while it is read; then the numbers differ or a record comes twice, and the kind is read again.
 */
async function writeKind(
  server: Server,
  folder: ExportFolder,
  placeOf: () => Promise<string>,
  connection: string,
  kind: string,
  attached: Map<string, AttachedFile>
): Promise<KindContents> {
  // A kind without records gets no file. The first page tells.
  const first = await server.page(connection, kind, null);
  let onServer: number | null = null;
  let records = 0;
  if (first.records.length === 0 && first.next === null) {
    onServer = await server.count(connection, kind);
    if (onServer === null || onServer === 0) return { kind, on_server: onServer, records };
  }
  let tries = 0;
  const written = await folder.file(await placeOf(), kind, kind, ".jsonl", async (append) => {
    tries += 1;
    const seen = new Set<string>();
    const cursors = new Set<string>();
    let twice = false;
    let cursor: string | null = null;
    records = 0;
    do {
      const page: Page = tries === 1 && cursor === null ? first : await server.page(connection, kind, cursor);
      for (const record of page.records) {
        const key = JSON.stringify(record.id);
        twice ||= seen.has(key);
        seen.add(key);
        noteAttached(record, attached);
      }
      if (page.records.length > 0) await append(`${page.records.map((record) => JSON.stringify(record)).join("\n")}\n`);
      records += page.records.length;
      cursor = page.next;
      if (cursor !== null) {
        if (cursors.has(cursor)) throw new Error("The server sent the same page twice, so the end was never reached.");
        cursors.add(cursor);
      }
    } while (cursor !== null);
    onServer = await server.count(connection, kind);
    if (!twice && (onServer === null || onServer === records)) return true;
    if (tries < TRIES) return false;
    throw new Error(
      twice
        ? `Records kept changing while they were read (${TRIES} times). Export again when no sync is running.`
        : `The server says it holds ${onServer} records, but ${records} could be read (${TRIES} times).`
    );
  });
  return { kind, on_server: onServer, records, ...written };
}

/** The server puts the address of an attached file into `blob_ref` of the record's data, and nowhere else. */
function noteAttached(record: Record<string, unknown>, attached: Map<string, AttachedFile>): void {
  const ref = (record.data as { blob_ref?: Record<string, unknown> } | null)?.blob_ref;
  const id = text(ref?.blob_id);
  const link = text(ref?.fetch_url);
  if (!(ref && id && link)) return;
  attached.set(id, {
    link,
    mimeType: text(ref.mime_type),
    sizeBytes: typeof ref.size_bytes === "number" ? ref.size_bytes : null,
  });
}

async function writeAttached(server: Server, folder: ExportFolder, place: string, id: string, file: AttachedFile): Promise<WrittenFile> {
  const extension = /^[a-z]+\/([a-z0-9]{1,8})$/.exec(file.mimeType?.toLowerCase() ?? "")?.[1];
  let tries = 0;
  return folder.file(place, id, id, extension ? `.${extension}` : ".bin", async (append, written) => {
    tries += 1;
    let fault: string;
    try {
      const response = await server.get(file.link);
      if (!response.body) throw new Error("The server sent no content.");
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) await append(chunk);
      const { bytes, sha256 } = written();
      // The id of a stored file is made from its content.
      const expected = /^blob_sha256_([0-9a-f]{64})$/.exec(id)?.[1];
      if ((file.sizeBytes === null || file.sizeBytes === bytes) && (!expected || expected === sha256)) return true;
      fault = "What arrived is not the file the server described.";
    } catch (error) {
      if (error instanceof Refused || error instanceof ServerSaid) throw error;
      fault = (error as Error).message;
    }
    if (tries < TRIES) return false;
    throw new Error(fault);
  });
}

/** An answer that asking again does not change. */
class ServerSaid extends Error {}

class Server {
  readonly #origin: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(origin: string, token: string, fetchFn: typeof fetch, sleep: (ms: number) => Promise<void>) {
    this.#origin = new URL(origin).origin;
    this.#token = token;
    this.#fetch = fetchFn;
    this.#sleep = sleep;
  }

  async connections(): Promise<{ connections: Connection[]; cutOff: boolean; givenUp: Connection[] }> {
    let body: { data?: unknown };
    try {
      body = (await this.#json("/v1/owner/connections")) as { data?: unknown };
    } catch (error) {
      throw new OwnerAgentError("export_failed", (error as Error).message, error instanceof Refused ? 4 : 69);
    }
    if (!(Array.isArray(body?.data) && body.data.every((row: Connection | null) => text(row?.connection_id)))) {
      throw new OwnerAgentError("export_failed", "The server's list of connections cannot be read.");
    }
    const rows = body.data as Connection[];
    const isGivenUp = (row: Connection) => row.status === "revoked" && ABANDONED_SETUP_KINDS.includes(row.source_binding?.kind);
    return {
      connections: rows.filter((row) => !isGivenUp(row)),
      givenUp: rows.filter(isGivenUp),
      // Counted before the filter: a given-up setup takes a place in the server's list too.
      cutOff: rows.length >= MOST_CONNECTIONS,
    };
  }

  async kinds(connection: string): Promise<string[]> {
    const { rows, next } = await this.#list(`/v1/streams?${new URLSearchParams({ connection_id: connection })}`, null);
    const names = rows.map((row) => text(row.name));
    if (next !== null || names.includes(null)) throw new Error("The server's list of kinds cannot be read to its end.");
    return names as string[];
  }

  async page(connection: string, kind: string, cursor: string | null): Promise<Page> {
    const query = new URLSearchParams({ connection_id: connection, limit: String(PAGE), ...(cursor === null ? {} : { cursor }) });
    const { rows, next } = await this.#list(`/v1/streams/${encodeURIComponent(kind)}/records?${query}`, cursor);
    return { next, records: rows };
  }

  async count(connection: string, kind: string): Promise<number | null> {
    const query = new URLSearchParams({ connection_id: connection, count: "exact", limit: "1" });
    const body = (await this.#json(`/v1/streams/${encodeURIComponent(kind)}/records?${query}`)) as {
      meta?: { count?: { kind?: unknown; value?: unknown } };
    };
    const count = body?.meta?.count;
    return count?.kind === "exact" && typeof count.value === "number" ? count.value : null;
  }

  /** A successful answer. Waits and asks again when the server is busy, restarts or cannot be reached. */
  async get(path: string): Promise<Response> {
    const url = new URL(path, this.#origin);
    // The credential goes to this server only, whatever address a record holds.
    if (url.origin !== this.#origin) throw new ServerSaid("The file is not on this server.");
    for (let tries = 1; ; tries += 1) {
      let fault: string;
      let wait = 1000 * 2 ** (tries - 1);
      try {
        const response = await this.#fetch(url.href, {
          headers: { Accept: "*/*", Authorization: `Bearer ${this.#token}` },
          redirect: "error",
        });
        if (response.ok) return response;
        const said = await response.text().catch(() => "");
        fault = `The server answered ${response.status}${reasonOf(said)}.`;
        if (response.status === 401) throw new Refused("The server no longer accepts this credential. Run `pdpp owner-agent status`.");
        if (response.status !== 429 && response.status < 500) throw new ServerSaid(fault);
        const asked = Number(response.headers.get("retry-after"));
        if (asked > 0) wait = Math.min(asked * 1000, LONGEST_WAIT_MS);
      } catch (error) {
        if (error instanceof Refused || error instanceof ServerSaid) throw error;
        // Only the code: the message of a header that cannot be sent repeats the credential.
        const code = text((error as { cause?: { code?: unknown } }).cause?.code);
        fault = `The server cannot be reached${code ? ` (${code})` : ""}.`;
      }
      if (tries === TRIES) throw new ServerSaid(fault);
      await this.#sleep(wait);
    }
  }

  async #json(path: string): Promise<unknown> {
    for (let tries = 1; ; tries += 1) {
      const response = await this.get(path);
      try {
        return await response.json();
      } catch {
        if (tries === TRIES) throw new Error("The server's answer broke off or is not JSON.");
        await this.#sleep(1000 * 2 ** (tries - 1));
      }
    }
  }

  async #list(path: string, cursor: string | null): Promise<{ next: string | null; rows: Record<string, unknown>[] }> {
    const body = await this.#json(path);
    const page = validateRecordsListPage(body, cursor);
    if (page.kind === "invalid") throw new Error("The server's list cannot be read.");
    if (extractEnvelopeWarnings(body).some((warning) => warning.code === "partial_results")) {
      throw new Error("The server says that it left records out.");
    }
    return { next: page.nextCursor ?? null, rows: page.data as Record<string, unknown>[] };
  }
}

function reasonOf(body: string): string {
  try {
    const message = text((JSON.parse(body) as { error?: { message?: unknown } }).error?.message);
    return message ? ` (${message.replace(/\.$/, "")})` : "";
  } catch {
    return "";
  }
}

export function formatExport({ contents, folder }: { contents: ExportContents; folder: string }): string {
  const lines: string[] = [];
  let records = 0;
  let files = 0;
  for (const source of contents.sources) {
    lines.push(`${source.name} (${source.connector})`);
    for (const kind of source.kinds) {
      records += kind.records;
      lines.push(
        `  ${kind.kind}: ${kind.records} ${kind.on_server === null ? "written; the server does not say how many it holds" : `of ${kind.on_server}`}`
      );
    }
    files += source.files.length;
    if (source.files.length > 0) lines.push(`  attached files: ${source.files.length}`);
    if (source.kinds.length === 0) lines.push("  nothing written");
  }
  lines.push("", `${records} records and ${files} attached files from ${contents.sources.length} connections, in ${folder}`);
  if (contents.given_up.length > 0) {
    lines.push(`Not read, because their setup was given up: ${contents.given_up.map((setup) => setup.name).join(", ")}`);
  }
  if (contents.complete) {
    lines.push("Complete: every record of every kind that the server lists was written. Kinds that a source no longer has are not listed.");
  } else {
    lines.push("NOT COMPLETE. Missing:");
    for (const problem of contents.problems) lines.push(`  ${problem.what}: ${problem.message}`);
  }
  return `${lines.join("\n")}\n`;
}
