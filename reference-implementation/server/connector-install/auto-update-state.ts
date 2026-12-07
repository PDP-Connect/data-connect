// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Durable state of automatic connector updates, one JSON file in the data directory (the same place
 * the file install store and the catalog high-water mark live). It holds the owner's switch, and per
 * connector: the previous-install history row that rollback reuses, where an update stands in the
 * auto-update state machine, the update held for the owner, and the version skipped after a rollback.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConnectorInstallRecord } from "./index.ts";
import type { UpdateHoldReason } from "./update-classifier.ts";

export type AutoUpdatePhase =
  /** An update installed on its own; waiting for the first sync after it. */
  | "verifying-first-sync"
  /** DataConnect went back to the previous version; waiting for the first sync after that. */
  | "verifying-rollback-sync";

export interface HeldUpdate {
  readonly at: string;
  readonly digest: string;
  readonly kinds: readonly string[];
  readonly reason: UpdateHoldReason;
  readonly version: string | null;
}

export interface ConnectorAutoUpdateState {
  /** The update whose automatic install failed (not one postponed by a held lock). It is not tried again by a later round, and Settings says so until an install of that version or a newer one succeeds. */
  failedAttempt?: { readonly at: string; readonly digest: string; readonly version: string | null } | undefined;
  /** The update held for the owner: the one the classifier would not install on its own. */
  held?: HeldUpdate | undefined;
  /** A first sync failed after an update and rollback itself failed: that update may be the cause. */
  maybeCause?: { readonly at: string; readonly digest: string } | undefined;
  phase?: {
    readonly name: AutoUpdatePhase;
    /** ISO time the update installed (first-sync phase) or the rollback finished (rollback phase). */
    readonly since: string;
    /** The update's digest: the one installed (first sync) or the one rolled back from (rollback sync). */
    readonly digest: string;
    /** First-sync phase only: the sync before the update succeeded, so a failure is the update's. */
    readonly previousSucceeded?: boolean;
    /** The ISO time the update installed, kept through the rollback phase for the sentence. */
    readonly updatedAt: string;
    /** The update's version string. */
    readonly version: string | null;
  } | undefined;
  /** The previous-install history row: the install an automatic update replaced. Rollback restores it. */
  previous?: ConnectorInstallRecord | undefined;
  /** The version never offered or installed again: the update's first sync failed where the version before it worked. */
  skipped?: { readonly at: string; readonly digest: string; readonly version: string | null } | undefined;
  /** ISO time of the last install of this connector, manual or automatic. */
  updatedAt?: string | undefined;
  /** The version string installed at `updatedAt`. */
  updatedVersion?: string | null | undefined;
}

export interface AutoUpdateFile {
  /** Unset means on. */
  autoInstall?: boolean;
  connectors: Record<string, ConnectorAutoUpdateState>;
}

export interface AutoUpdateStateStore {
  connector: (connectorId: string) => ConnectorAutoUpdateState;
  enabled: () => boolean;
  read: () => AutoUpdateFile;
  setEnabled: (enabled: boolean) => void;
  /** Replace one connector's state; `undefined` removes it. */
  write: (connectorId: string, state: ConnectorAutoUpdateState | undefined) => void;
}

export function createAutoUpdateStateStore(dataDir: string): AutoUpdateStateStore {
  const path = join(dataDir, "connector-auto-update-state.json");
  const read = (): AutoUpdateFile => {
    if (!existsSync(path)) return { connectors: {} };
    try {
      const value: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const file = value as Partial<AutoUpdateFile>;
        return {
          ...(typeof file.autoInstall === "boolean" ? { autoInstall: file.autoInstall } : {}),
          connectors: file.connectors && typeof file.connectors === "object" ? file.connectors : {},
        };
      }
    } catch {
      // An unreadable file is the same as no history: updates stay on their default and nothing is rolled back.
    }
    return { connectors: {} };
  };
  const save = (file: AutoUpdateFile): void => {
    mkdirSync(dataDir, { recursive: true });
    const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, path);
  };
  return {
    connector: (connectorId) => read().connectors[connectorId] ?? {},
    enabled: () => read().autoInstall !== false,
    read,
    setEnabled(enabled) {
      save({ ...read(), autoInstall: enabled });
    },
    write(connectorId, state) {
      const file = read();
      const { [connectorId]: _removed, ...rest } = file.connectors;
      save({ ...file, connectors: state === undefined ? rest : { ...rest, [connectorId]: state } });
    },
  };
}
