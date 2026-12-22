// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export type AccessHistoryBackend = "sqlite" | "postgres";

export function accessHistoryDurability(backend: AccessHistoryBackend) {
  return {
    backend,
    detected_restore_paths: [] as string[],
    statement: [
      "The server saves ended access and deletion requests before it confirms them.",
      backend === "sqlite"
        ? "These records are saved in the database on this server’s disk."
        : "These records are saved in the PostgreSQL database you configured.",
      backend === "sqlite"
        ? "If that disk or computer is lost, these records are lost unless you have a backup."
        : "If the database’s disk or host is lost, these records are lost unless your database setup has a surviving copy or backup. This server cannot verify that.",
      "The server does not notice when an older backup or older copy of the computer is restored.",
      "After such a restore, an app you removed can get access again, and a deletion you asked for can be forgotten.",
      "A one-time permission, a sign-in code, or an old renewal key that was already used can work again.",
      "After a restore, check your list of apps and end any access that should have ended. Ask apps again to delete data when needed.",
    ],
  };
}
