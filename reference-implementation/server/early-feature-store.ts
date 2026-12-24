// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { appConfigPath } from "./app-config-store.ts";
import { refuseRealHomeInTests } from "./real-home-guard.ts";

export const EARLY_FEATURES = ["chat", "developmentSources", "deviceSources"] as const;
export type EarlyFeature = typeof EARLY_FEATURES[number];
export type EarlyFlags = Record<EarlyFeature, boolean>;
type SavedFlags = Partial<EarlyFlags>;

// Chat keeps a server that set PDPP_ENABLE_CHAT=1 on; every other early feature starts off.
export function earlyFlags(saved: SavedFlags, chatDefault = process.env.PDPP_ENABLE_CHAT === "1"): EarlyFlags {
  return {chat: saved.chat ?? chatDefault, developmentSources: saved.developmentSources ?? false, deviceSources: saved.deviceSources ?? false};
}

export function parseEarlyFeatureChange(input: unknown): { feature: EarlyFeature; enabled: boolean } | null {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return null;
  const change = input as Record<string, unknown>;
  const feature = EARLY_FEATURES.find(name => name === change.feature);
  if (Object.keys(change).length !== 2 || !feature || typeof change.enabled !== "boolean") return null;
  return {feature, enabled: change.enabled};
}

const FILE = "early-features.json";

/** Where earlier versions kept the choices. It is only read, and only while the data directory has none. */
function earlierPath(): string {
  return join(dirname(appConfigPath()), FILE);
}

// A server's home folder goes with its container; its data directory is what an upgrade keeps.
export function earlyFeaturePath(): string {
  return refuseRealHomeInTests(process.env.PDPP_DATA_DIR ? join(process.env.PDPP_DATA_DIR, FILE) : earlierPath());
}

/** What the file holds; undefined when there is no file. */
async function readChoices(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function createEarlyFeatureStore(chosen?: string) {
  let queue: Promise<unknown> = Promise.resolve();

  async function loadSaved(): Promise<SavedFlags> {
    const value = chosen ? await readChoices(chosen) : await readChoices(earlyFeaturePath()) ?? await readChoices(earlierPath());
    if (value === undefined) return {};
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid early-feature settings");
    const stored = value as Record<string, unknown>;
    const saved: SavedFlags = {};
    for (const k of EARLY_FEATURES) {
      if (typeof stored[k] === "boolean") saved[k] = stored[k];
    }
    return saved;
  }

  function save(change: { feature: EarlyFeature; enabled: boolean }): Promise<EarlyFlags> {
    const next = queue.then(async () => {
      const previous = await loadSaved();
      const path = chosen ?? earlyFeaturePath();
      const updated = { ...previous, [change.feature]: change.enabled };
      await mkdir(dirname(path), { recursive: true });
      const temporary = path + "." + randomUUID() + ".tmp";
      try {
        await writeFile(temporary, JSON.stringify(updated) + "\n", {flag:"wx", mode:0o600});
        await rename(temporary, path);
      } finally {
        await rm(temporary, {force:true});
      }
      return earlyFlags(updated);
    });
    queue = next.catch(() => undefined);
    return next;
  }
  return {read: async () => earlyFlags(await loadSaved()), save};
}
