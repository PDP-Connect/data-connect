// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ReachabilityError } from "./approvals.ts";

// One entry per service (provider). It holds the service's draft and its setup
// operation, so a console that reloads or restarts reads them from here instead
// of keeping its own copy. Only non-secret identifiers are stored.
export type ServiceSetup = {
  operationId: string;
  actionId: string;
  expectedConfigurationRevision: string;
  // The id the console chose when it asked for this setup. It lets a console tell a setup it started
  // from one that another tab or window started, whatever the order their answers come back in.
  attemptId?: string;
};
export type ServiceEntry = {
  providerId: string;
  providerLabel: string;
  draftId: string | null;
  usage: string | null;
  committed: boolean;
  setup: ServiceSetup | null;
  // Setup operations a console started for this service that the host still
  // holds and that this service does not use. Each needs cleaning up.
  cleanup: string[];
};

// The journal file exists but is not a journal this code can read. It is kept
// as it is; nothing writes over it until an owner looks at it.
export class SetupsJournalCorruptError extends Error {
  readonly code = "setups_journal_corrupt";
  constructor(detail: string) {
    super(`The saved setup list is unreadable (${detail}). It was left as it is.`);
  }
}

// The list of abandoned attempts cannot be read, or is full of live ids. Reserving nothing is the safe answer:
// the list is kept as it is, and the request fails instead of reserving a setup nobody could cancel.
export class AbandonedAttemptsError extends Error {
  readonly code: "setups_abandoned_unreadable" | "setups_abandoned_full";
  constructor(code: "setups_abandoned_unreadable" | "setups_abandoned_full", detail: string) {
    super(`The list of abandoned setup attempts cannot be used (${detail}). It was left as it is.`);
    this.code = code;
  }
}

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

// Keeps only known fields. Returns null for an entry that is not usable.
function parseEntry(value: unknown): ServiceEntry | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (!isText(raw.providerId) || !isText(raw.providerLabel)) return null;
  const rawSetup = raw.setup;
  let setup: ServiceSetup | null = null;
  if (rawSetup !== null && rawSetup !== undefined) {
    if (typeof rawSetup !== "object") return null;
    const item = rawSetup as Record<string, unknown>;
    if (!isText(item.operationId) || !isText(item.actionId) || !isText(item.expectedConfigurationRevision)) return null;
    setup = {
      operationId: item.operationId,
      actionId: item.actionId,
      expectedConfigurationRevision: item.expectedConfigurationRevision,
      ...(isText(item.attemptId) ? { attemptId: item.attemptId } : {}),
    };
  }
  if (raw.draftId !== null && raw.draftId !== undefined && !isText(raw.draftId)) return null;
  if (raw.usage !== null && raw.usage !== undefined && typeof raw.usage !== "string") return null;
  const cleanup = raw.cleanup === undefined ? [] : raw.cleanup;
  if (!Array.isArray(cleanup) || !cleanup.every(isText)) return null;
  return {
    providerId: raw.providerId,
    providerLabel: raw.providerLabel,
    draftId: (raw.draftId as string | null | undefined) ?? null,
    usage: (raw.usage as string | null | undefined) ?? null,
    committed: raw.committed === true,
    setup,
    cleanup: [...new Set(cleanup as string[])],
  };
}

// Writes the directory entry itself to disk, so a rename or a new directory
// survives a crash. Platforms that cannot open a directory skip it.
async function syncDirectory(path: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, "r");
  } catch (error) {
    if (["EISDIR", "EPERM", "EACCES", "ENOENT"].includes((error as { code?: string }).code ?? "")) return;
    throw error;
  }
  try {
    await handle.sync();
  } catch (error) {
    if (!["EISDIR", "EPERM", "EINVAL", "ENOTSUP"].includes((error as { code?: string }).code ?? "")) throw error;
  } finally {
    await handle.close();
  }
}

// How long a setup request may wait before it reserves a setup: for the provider lane, then for the provider's
// label. Past it the host refuses the request and reserves nothing (the /setups route enforces it). This is the
// bound that makes the retention below safe: an abandoned attempt's id only has to outlive the last request that
// could still reserve for it, and no request can reserve later than this after it arrived.
export const SETUP_RESERVATION_DEADLINE_MS = 2 * 60 * 1000;

// Attempt ids a console gave up on. A setup request that was still on its way to the host when the console
// abandoned it arrives later; if its id is here, no setup is reserved for it. Kept in their own file, in the same
// order of writes as the journal. Retention must be at least SETUP_RESERVATION_DEADLINE_MS plus the reservation
// step itself (one write to the journal); a day is more than a hundred times that, and a test holds the relation.
// An id is dropped only when it is older than that; when the list is full of live ids the host refuses a new abandon
// and the console keeps it pending, so no live id is ever evicted to make room.
export const ABANDONED_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const ABANDONED_LIMIT = 4096;
type AbandonedAttempt = { attemptId: string; at: number };

export class ReachabilitySetups {
  private readonly file: string;
  private readonly root: string;
  // Writes run one at a time, so check-then-write sequences stay atomic.
  private queue: Promise<unknown> = Promise.resolve();
  private readonly syncDirectory: (path: string) => Promise<void>;
  constructor(root: string, syncDir: (path: string) => Promise<void> = syncDirectory) {
    this.syncDirectory = syncDir;
    this.root = root;
    this.file = join(root, "services.json");
    this.abandonedFile = join(root, "abandoned-attempts.json");
  }
  private readonly abandonedFile: string;
  private async load(): Promise<ServiceEntry[]> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return [];
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new SetupsJournalCorruptError("not JSON");
    }
    if (!Array.isArray(value)) throw new SetupsJournalCorruptError("not a list");
    const entries: ServiceEntry[] = [];
    for (const item of value) {
      const entry = parseEntry(item);
      if (!entry) throw new SetupsJournalCorruptError("an entry is not valid");
      entries.push(entry);
    }
    return entries;
  }
  private save(entries: ServiceEntry[]): Promise<void> {
    return this.writeAtomic(this.file, entries);
  }
  private async writeAtomic(target: string, value: unknown): Promise<void> {
    const created = await mkdir(this.root, { mode: 0o700, recursive: true });
    // `created` is the first directory this call made. Its parent must record
    // it, or a crash can lose the whole directory and the file with it.
    if (created) await this.syncDirectory(dirname(created));
    const temporary = `${target}.${randomUUID()}.pending`;
    const file = await open(temporary, "w", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(value)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, target);
    await this.syncDirectory(this.root);
  }
  // Runs `work` after every earlier write has finished, so check-then-write sequences stay atomic.
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => undefined);
    return run;
  }
  // Runs `change` against the current entries and saves what it returns.
  private mutate<T>(change: (entries: ServiceEntry[]) => { entries: ServiceEntry[]; result: T }): Promise<T> {
    return this.enqueue(async () => {
      const { entries, result } = change(await this.load());
      await this.save(entries);
      return result;
    });
  }
  // The attempts a console gave up on that are still live, newest last. No file is no attempts. A file that
  // cannot be read or is not a list of attempts is an error, never "none": reserving past it could leave a setup
  // that nobody can cancel.
  private async loadAbandoned(): Promise<AbandonedAttempt[]> {
    let text: string;
    try {
      text = await readFile(this.abandonedFile, "utf8");
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return [];
      return this.abandonedUnreadable(`read failed: ${(error as { code?: string }).code ?? "unknown"}`);
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return this.abandonedUnreadable("not JSON");
    }
    if (!Array.isArray(value)) return this.abandonedUnreadable("not a list");
    const now = Date.now();
    const live: AbandonedAttempt[] = [];
    for (const item of value as Partial<AbandonedAttempt>[]) {
      if (!item || typeof item !== "object" || !isText(item.attemptId) || !Number.isFinite(item.at)) return this.abandonedUnreadable("an entry is not valid");
      if (now - item.at! < ABANDONED_MAX_AGE_MS) live.push({ attemptId: item.attemptId, at: item.at! });
    }
    return live;
  }
  private abandonedUnreadable(detail: string): never {
    console.error(`[reachability] the list of abandoned setup attempts is unreadable (${detail}); no setup is reserved until it is fixed`);
    throw new AbandonedAttemptsError("setups_abandoned_unreadable", detail);
  }
  async list(): Promise<ServiceEntry[]> {
    await this.queue;
    return this.load();
  }
  async get(providerId: string): Promise<ServiceEntry | null> {
    return (await this.list()).find((entry) => entry.providerId === providerId) ?? null;
  }
  // Replaces the service's draft. A setup in progress stays: it lives on its own.
  recordDraft(input: { providerId: string; providerLabel: string; draftId: string; usage: string | null }) {
    return this.mutate((entries) => {
      const prior = entries.find((entry) => entry.providerId === input.providerId);
      const next: ServiceEntry = {
        providerId: input.providerId,
        providerLabel: input.providerLabel,
        draftId: input.draftId,
        usage: input.usage ?? prior?.usage ?? null,
        committed: false,
        setup: prior?.setup ?? null,
        cleanup: prior?.cleanup ?? [],
      };
      return { entries: [...entries.filter((entry) => entry !== prior), next], result: next };
    });
  }
  // Starts the service's setup, or returns the one already recorded. Retries and
  // double clicks therefore share one operation id.
  reserveSetup(input: {
    providerId: string;
    providerLabel: string;
    draftId: string;
    usage: string | null;
    actionId: string;
    expectedConfigurationRevision: string;
    attemptId?: string | null;
    /** Epoch ms after which the request reserves nothing. Checked again inside the write, right before it commits. */
    notAfter?: number;
  }): Promise<{ entry: ServiceEntry | null; created: boolean; abandoned?: true }> {
    // This section waits behind other journal writes and reads files, so the deadline is read again where it matters.
    const refuseIfLate = () => {
      if (input.notAfter !== undefined && Date.now() > input.notAfter) throw new ReachabilityError("operation_in_progress");
    };
    return this.enqueue(async () => {
      refuseIfLate();
      // In the same ordered section as the reservation: an attempt the console gave up on reserves nothing.
      if (input.attemptId && (await this.loadAbandoned()).some((item) => item.attemptId === input.attemptId)) {
        return { entry: null, created: false, abandoned: true };
      }
      const entries = await this.load();
      const prior = entries.find((entry) => entry.providerId === input.providerId);
      if (prior?.setup) return { entry: prior, created: false };
      const next: ServiceEntry = {
        providerId: input.providerId,
        providerLabel: prior?.providerLabel ?? input.providerLabel,
        draftId: input.draftId,
        usage: input.usage ?? prior?.usage ?? null,
        committed: prior?.committed ?? false,
        cleanup: prior?.cleanup ?? [],
        setup: {
          operationId: randomUUID(),
          actionId: input.actionId,
          expectedConfigurationRevision: input.expectedConfigurationRevision,
          ...(input.attemptId ? { attemptId: input.attemptId } : {}),
        },
      };
      // Nothing awaits between this check and the start of the write: a late request commits nothing.
      refuseIfLate();
      await this.save([...entries.filter((entry) => entry !== prior), next]);
      return { entry: next, created: true };
    });
  }
  // A console gives up on a setup request. The attempt id is recorded, so a request still on its way reserves
  // nothing, and the setup this attempt already reserved, if any, is returned for the caller to cancel.
  abandonAttempt(input: { providerId: string; attemptId: string }): Promise<{ operationId: string | null }> {
    return this.enqueue(async () => {
      const abandoned = (await this.loadAbandoned()).filter((item) => item.attemptId !== input.attemptId);
      if (abandoned.length >= ABANDONED_LIMIT) throw new AbandonedAttemptsError("setups_abandoned_full", "every id is still live");
      abandoned.push({ attemptId: input.attemptId, at: Date.now() });
      await this.writeAtomic(this.abandonedFile, abandoned);
      const owned = (await this.load()).find((entry) => entry.providerId === input.providerId)?.setup;
      return { operationId: owned?.attemptId === input.attemptId ? owned.operationId : null };
    });
  }
  // Takes over a setup that an older console kept in the browser. The service's
  // current setup wins if it has one.
  adoptSetup(input: Omit<ServiceEntry, "cleanup"> & { setup: ServiceSetup }) {
    return this.mutate((entries) => {
      const prior = entries.find((entry) => entry.providerId === input.providerId);
      if (prior?.setup) {
        return { entries, result: { entry: prior, adopted: prior.setup.operationId === input.setup.operationId } };
      }
      const next: ServiceEntry = {
        ...input,
        draftId: prior?.draftId ?? input.draftId,
        committed: prior?.committed ?? false,
        cleanup: prior?.cleanup ?? [],
      };
      return { entries: [...entries.filter((entry) => entry !== prior), next], result: { entry: next, adopted: true } };
    });
  }
  // A second setup operation for a service that already has one. The host
  // still holds it, so the journal keeps its id until it is cleaned up.
  addCleanup(input: { providerId: string; providerLabel: string; operationId: string }) {
    return this.mutate((entries) => {
      const prior = entries.find((entry) => entry.providerId === input.providerId);
      const base: ServiceEntry = prior ?? {
        providerId: input.providerId,
        providerLabel: input.providerLabel,
        draftId: null,
        usage: null,
        committed: false,
        setup: null,
        cleanup: [],
      };
      const next = { ...base, cleanup: [...new Set([...base.cleanup, input.operationId])] };
      return { entries: [...entries.filter((entry) => entry !== prior), next], result: next };
    });
  }
  // Takes over a draft an older console kept in the browser, unless the
  // service already has one. Returns whether the journal now names it.
  adoptDraft(input: { providerId: string; providerLabel: string; draftId: string; usage: string | null }) {
    return this.mutate((entries) => {
      const prior = entries.find((entry) => entry.providerId === input.providerId);
      if (prior?.draftId) return { entries, result: { adopted: prior.draftId === input.draftId } };
      const next: ServiceEntry = {
        providerId: input.providerId,
        providerLabel: prior?.providerLabel ?? input.providerLabel,
        draftId: input.draftId,
        usage: input.usage ?? prior?.usage ?? null,
        committed: false,
        setup: prior?.setup ?? null,
        cleanup: prior?.cleanup ?? [],
      };
      return { entries: [...entries.filter((entry) => entry !== prior), next], result: { adopted: true } };
    });
  }
  markCommitted(draftId: string) {
    return this.mutate((entries) => ({
      entries: entries.map((entry) => (entry.draftId === draftId ? { ...entry, committed: true } : entry)),
      result: undefined,
    }));
  }
  // The draft is gone. The entry stays only while a setup still needs it.
  dropDraft(draftId: string) {
    return this.mutate((entries) => ({
      entries: entries.flatMap((entry) => {
        if (entry.draftId !== draftId) return [entry];
        return entry.setup || entry.cleanup.length ? [{ ...entry, draftId: null, committed: false }] : [];
      }),
      result: undefined,
    }));
  }
  // The setup has ended with nothing left to remove. It leaves the journal
  // whether it was the service's setup or a leftover one.
  dropSetup(operationId: string) {
    return this.mutate((entries) => ({
      entries: entries.flatMap((entry) => {
        const cleanup = entry.cleanup.filter((id) => id !== operationId);
        const next = { ...entry, cleanup, setup: entry.setup?.operationId === operationId ? null : entry.setup };
        return next.setup || next.draftId || next.cleanup.length ? [next] : [];
      }),
      result: undefined,
    }));
  }
}
