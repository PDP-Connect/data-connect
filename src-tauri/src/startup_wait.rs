// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

//! How long to wait for the reference server to start, given the size of its database.
//!
//! On start-up the server may build the lookups that make opening one record fast. A small store takes a second or two.
//! A store of more than one million records builds them once, before the server listens, because that is the one
//! moment a long build cannot block a save. Measured: 8 million records took about 45 seconds for one index, in a
//! database file of about 2.6 GiB; 3 million took about 20 seconds in about 2.1 GiB. This module lengthens a start-up
//! wait in proportion to the database file so the app keeps showing "Starting" instead of giving up, killing the
//! server mid-build and starting it again.

use std::path::Path;
use std::time::Duration;

/// Extra seconds to wait per GiB of database file: about seven times the slowest rate measured (17 s per GiB).
const EXTRA_SECONDS_PER_GIB: u64 = 120;
/// The most a database adds to a wait.
const MAX_EXTRA: Duration = Duration::from_secs(30 * 60);
const GIB: u64 = 1 << 30;

/// `base` plus time in proportion to the size of the database file, up to `MAX_EXTRA`.
pub(crate) fn startup_wait_for_database_bytes(base: Duration, database_bytes: u64) -> Duration {
    let extra = (database_bytes as u128 * EXTRA_SECONDS_PER_GIB as u128 / GIB as u128) as u64;
    base + Duration::from_secs(extra).min(MAX_EXTRA)
}

/// As `startup_wait_for_database_bytes`, reading the size of the file at `database_path`. A missing path, an
/// in-memory database or an unreadable file adds nothing.
pub(crate) fn startup_wait_for_database(base: Duration, database_path: Option<&Path>) -> Duration {
    let bytes = database_path
        .and_then(|path| std::fs::metadata(path).ok())
        .map(|metadata| metadata.len())
        .unwrap_or(0);
    startup_wait_for_database_bytes(base, bytes)
}

/// The longest note the app will show: it is one sentence.
const MAX_NOTE_CHARS: usize = 200;

/// The sentence the server leaves next to its database file while it prepares a large store before it listens (it
/// cannot answer a health check then), or `None` when it is not doing that. The server writes the words; the app only
/// shows them, so they live in one place (`reference-implementation/server/preparing-records-marker.ts`).
pub(crate) fn preparing_records_note(database_path: &Path) -> Option<String> {
    let mut note_path = database_path.as_os_str().to_owned();
    note_path.push(".preparing-records");
    let note = std::fs::read_to_string(Path::new(&note_path)).ok()?;
    let note = note.trim();
    (!note.is_empty()).then(|| note.chars().take(MAX_NOTE_CHARS).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: Duration = Duration::from_secs(45);

    #[test]
    fn a_small_database_keeps_the_base_wait() {
        assert_eq!(startup_wait_for_database_bytes(BASE, 0), BASE);
        assert_eq!(startup_wait_for_database_bytes(BASE, 5 * 1024 * 1024), BASE);
    }

    #[test]
    fn the_wait_covers_the_measured_large_builds_with_margin() {
        // 8 million records: about 2.6 GiB, about 45 s for one index. The wait must be several times that.
        let eight_million = startup_wait_for_database_bytes(BASE, (2.6 * GIB as f64) as u64);
        assert!(eight_million >= Duration::from_secs(45 + 45 * 5), "{eight_million:?}");
        // 3 million records: about 2.1 GiB, about 20 s.
        let three_million = startup_wait_for_database_bytes(BASE, (2.1 * GIB as f64) as u64);
        assert!(three_million >= Duration::from_secs(45 + 20 * 5), "{three_million:?}");
    }

    #[test]
    fn the_wait_grows_with_the_file_and_stops_growing() {
        assert!(
            startup_wait_for_database_bytes(BASE, 2 * GIB) > startup_wait_for_database_bytes(BASE, GIB)
        );
        assert_eq!(startup_wait_for_database_bytes(BASE, 1000 * GIB), BASE + MAX_EXTRA);
    }

    #[test]
    fn a_missing_or_memory_database_adds_nothing() {
        assert_eq!(startup_wait_for_database(BASE, None), BASE);
        assert_eq!(startup_wait_for_database(BASE, Some(Path::new(":memory:"))), BASE);
        assert_eq!(startup_wait_for_database(BASE, Some(Path::new("/nonexistent/pdpp.sqlite"))), BASE);
    }

    const SERVER_NOTE_SOURCE: &str =
        include_str!("../../reference-implementation/server/preparing-records-marker.ts");
    const PREPARING_SENTENCE: &str = "Preparing your records. This happens once and can take a minute.";

    #[test]
    fn the_sentence_the_owner_reads_is_the_one_the_server_writes() {
        // The server owns the words; this pins them on this side too, so changing one without the other fails.
        assert!(SERVER_NOTE_SOURCE.contains(PREPARING_SENTENCE));
    }

    #[test]
    fn the_note_is_shown_only_while_the_server_has_left_one() {
        let dir = std::env::temp_dir().join(format!("pdpp-preparing-note-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let database = dir.join("pdpp.sqlite");
        assert_eq!(preparing_records_note(&database), None);
        let note = dir.join("pdpp.sqlite.preparing-records");
        std::fs::write(&note, format!("{PREPARING_SENTENCE}\n")).unwrap();
        assert_eq!(preparing_records_note(&database).as_deref(), Some(PREPARING_SENTENCE));
        std::fs::write(&note, "  \n").unwrap();
        assert_eq!(preparing_records_note(&database), None);
        std::fs::write(&note, "x".repeat(1000)).unwrap();
        assert_eq!(preparing_records_note(&database).unwrap().chars().count(), MAX_NOTE_CHARS);
        std::fs::remove_file(&note).unwrap();
        std::fs::remove_dir(&dir).unwrap();
    }
}
