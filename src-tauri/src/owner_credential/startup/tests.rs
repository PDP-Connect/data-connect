// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

use super::*;
use std::panic::{catch_unwind, AssertUnwindSafe};
use tempfile::tempdir;

#[derive(Default)]
struct FakeKeychain {
    items: HashMap<String, Vec<u8>>,
    replace_combined_write: Option<Vec<u8>>,
    reads: Vec<String>,
    unavailable: bool,
    denied_read: Option<&'static str>,
    deny_writes: bool,
    deletes: Vec<String>,
    mutations: usize,
    interrupt_after: Option<usize>,
    denied_delete: Option<&'static str>,
    obstruct_cleanup_record: Option<PathBuf>,
}

impl FakeKeychain {
    fn with_legacy_items() -> Self {
        Self {
            items: LEGACY_ITEMS
                .into_iter()
                .zip(["owner-password", "database-key", "credential-key"])
                .map(|(username, value)| (username.into(), value.as_bytes().to_vec()))
                .collect(),
            ..Self::default()
        }
    }

    fn mutation(&mut self) {
        self.mutations += 1;
        assert_ne!(
            self.interrupt_after,
            Some(self.mutations),
            "simulated interruption"
        );
    }

    fn load_startup(&mut self, directory: &Path) -> Result<StartupSecrets, DatabaseKeyError> {
        load_with_keychain(
            &directory.join(OWNER_CREDENTIAL_FILE),
            &directory.join("pdpp.sqlite"),
            self,
        )
    }

    fn update_owner(&mut self, directory: &Path, password: &str) -> Result<(), String> {
        with_keychain_item(
            &directory.join(OWNER_CREDENTIAL_FILE),
            OWNER_KEYRING_USERNAME,
            self,
            |item| item.save(password),
        )?
    }
}

impl StartupKeychain for FakeKeychain {
    fn load(&mut self, username: &str) -> Result<Option<Vec<u8>>, KeychainReadError> {
        self.reads.push(username.into());
        if self.unavailable {
            return Err(KeychainReadError::BackendUnavailable(
                "keychain unavailable".into(),
            ));
        }
        if self.denied_read == Some(username) {
            return Err(KeychainReadError::Failed("keychain read denied".into()));
        }
        Ok(self.items.get(username).cloned())
    }

    fn save(&mut self, username: &str, value: &str) -> Result<(), String> {
        assert!(
            !self.unavailable,
            "must not write after a keychain read error"
        );
        if self.deny_writes {
            return Err("keychain write denied".into());
        }
        let value = if username == STARTUP_ITEM {
            self.replace_combined_write
                .take()
                .unwrap_or_else(|| value.as_bytes().to_vec())
        } else {
            value.as_bytes().to_vec()
        };
        self.items.insert(username.into(), value);
        self.mutation();
        Ok(())
    }

    fn delete(&mut self, username: &str) -> Result<(), String> {
        self.deletes.push(username.into());
        if self.denied_delete == Some(username) {
            return Err("legacy delete denied".into());
        }
        self.items.remove(username);
        self.mutation();
        if username == LEGACY_ITEMS[2] {
            if let Some(path) = self.obstruct_cleanup_record.take() {
                fs::rename(&path, path.with_extension("backup")).unwrap();
                fs::create_dir(path).unwrap();
            }
        }
        Ok(())
    }

    fn schedule_legacy_cleanup(&mut self, pending: &Path) {
        cleanup_legacy_items(pending, self);
    }
}

fn assert_legacy_secrets(secrets: &StartupSecrets) {
    assert_eq!(secrets.owner, "owner-password");
    assert_eq!(secrets.database_key, "database-key");
    assert_eq!(secrets.credential_key, "credential-key");
}

#[test]
fn fresh_install_reads_one_item_on_warm_start() {
    let dir = tempdir().unwrap();
    let mut keychain = FakeKeychain::default();
    let first = keychain.load_startup(dir.path()).unwrap();
    keychain.reads.clear();
    let second = keychain.load_startup(dir.path()).unwrap();
    assert!(first == second);
    assert_eq!(keychain.reads, [STARTUP_ITEM]);
}

#[test]
fn migrates_and_verifies_the_legacy_items() {
    let dir = tempdir().unwrap();
    let mut keychain = FakeKeychain::with_legacy_items();
    assert_legacy_secrets(&keychain.load_startup(dir.path()).unwrap());
    assert_eq!(
        keychain.reads,
        [
            STARTUP_ITEM,
            LEGACY_ITEMS[0],
            LEGACY_ITEMS[1],
            LEGACY_ITEMS[2],
            STARTUP_ITEM
        ]
    );
    assert_eq!(keychain.items.len(), 4);
    assert!(keychain.items.contains_key(STARTUP_ITEM));
    assert!(keychain.deletes.is_empty());
}

#[test]
fn resumes_after_the_combined_write_and_each_legacy_delete() {
    for after in [1, 3, 4, 5] {
        let dir = tempdir().unwrap();
        let mut keychain = FakeKeychain {
            interrupt_after: Some(after),
            ..FakeKeychain::with_legacy_items()
        };
        let interrupted = catch_unwind(AssertUnwindSafe(|| {
            keychain.load_startup(dir.path()).unwrap();
            keychain
                .update_owner(dir.path(), "updated-password")
                .unwrap();
        }));
        assert!(
            interrupted.is_err(),
            "expected interruption after mutation {after}"
        );

        keychain.interrupt_after = None;
        keychain.reads.clear();
        let deletes = keychain.deletes.len();
        let secrets = keychain.load_startup(dir.path()).unwrap();
        let expected_owner = if after == 1 {
            "owner-password"
        } else {
            "updated-password"
        };
        assert!(secrets.owner == expected_owner);
        assert_eq!(keychain.reads, [STARTUP_ITEM]);
        assert_eq!(keychain.deletes.len(), deletes);
        keychain.update_owner(dir.path(), "later-password").unwrap();
        assert_eq!(keychain.items.len(), 1);
        assert!(keychain.items.contains_key(STARTUP_ITEM));
    }
}

#[test]
fn corrupt_combined_item_recovers_from_complete_legacy_items() {
    for corrupt in [
        &b"\xff"[..],
        b"invalid JSON",
        b"{}",
        br#"{"version":1,"owner":"","database_key":"db","credential_key":"key"}"#,
        br#"{"version":2,"owner":"owner","database_key":"db","credential_key":"key"}"#,
    ] {
        let dir = tempdir().unwrap();
        let mut keychain = FakeKeychain::with_legacy_items();
        keychain.items.insert(STARTUP_ITEM.into(), corrupt.to_vec());
        assert_legacy_secrets(&keychain.load_startup(dir.path()).unwrap());
        assert_eq!(keychain.items.len(), 4);
        assert!(keychain.deletes.is_empty());
        assert_legacy_secrets(&keychain.load_startup(dir.path()).unwrap());
    }
}

#[test]
fn corrupt_migration_record_is_repaired_when_combined_and_legacy_agree() {
    let dir = tempdir().unwrap();
    let pending = dir.path().join(MIGRATION_FILE);
    let mut keychain = FakeKeychain::with_legacy_items();
    let original = keychain.load_startup(dir.path()).unwrap();
    fs::write(&pending, b"not json").unwrap();
    let mutations = keychain.mutations;

    assert!(keychain.load_startup(dir.path()).unwrap() == original);
    assert!(matches!(
        read_migration_record(&pending).unwrap(),
        MigrationRecord::Verified
    ));
    assert_eq!(keychain.mutations, mutations);
    assert!(keychain.deletes.is_empty());
}

#[test]
fn corrupt_migration_record_cannot_resolve_disagreeing_secrets() {
    let dir = tempdir().unwrap();
    let pending = dir.path().join(MIGRATION_FILE);
    let mut keychain = FakeKeychain {
        replace_combined_write: Some(
            br#"{"version":1,"owner":"unverified","database_key":"database-key","credential_key":"credential-key"}"#.to_vec(),
        ),
        ..FakeKeychain::with_legacy_items()
    };
    assert_legacy_secrets(&keychain.load_startup(dir.path()).unwrap());
    fs::write(&pending, b"not json").unwrap();
    let mutations = keychain.mutations;

    assert!(matches!(
        keychain.load_startup(dir.path()),
        Err(DatabaseKeyError::StartupSecrets(_))
    ));
    assert_eq!(keychain.mutations, mutations);
}

#[test]
fn corrupt_combined_item_with_partial_legacy_fails_closed() {
    let dir = tempdir().unwrap();
    let mut keychain = FakeKeychain::with_legacy_items();
    keychain.items.remove(LEGACY_ITEMS[1]);
    keychain.items.insert(STARTUP_ITEM.into(), b"{}".to_vec());

    assert!(keychain.load_startup(dir.path()).is_err());
    assert_eq!(keychain.mutations, 0);
}

#[test]
fn denied_combined_read_creates_no_replacement_owner_credential() {
    let dir = tempdir().unwrap();
    let mut keychain = FakeKeychain::with_legacy_items();
    keychain.load_startup(dir.path()).unwrap();
    keychain.denied_read = Some(STARTUP_ITEM);
    fs::write(dir.path().join("pdpp.sqlite"), b"encrypted database").unwrap();

    assert!(keychain.load_startup(dir.path()).is_err());
    assert!(
        !dir.path().join(OWNER_CREDENTIAL_FILE).exists(),
        "a denied read created a replacement owner credential"
    );
}

#[test]
fn denied_legacy_read_creates_no_secrets_before_reporting_the_error() {
    let dir = tempdir().unwrap();
    let mut keychain = FakeKeychain::with_legacy_items();
    keychain.items.remove(LEGACY_ITEMS[0]);
    keychain.denied_read = Some(LEGACY_ITEMS[1]);

    let result = keychain.load_startup(dir.path());
    assert_eq!(
        keychain.mutations, 0,
        "startup wrote a secret before checking the unreadable source"
    );
    assert!(result.is_err());
    assert!(!dir.path().join(DATABASE_ENCRYPTION_KEY_FILE).exists());
}

/// What the keychain of a computer looks like after its entries are lost: the
/// database is there, and the keychain answers "no entry" to every read.
fn install_with_a_lost_keychain_entry(directory: &Path) -> FakeKeychain {
    let mut keychain = FakeKeychain::with_legacy_items();
    keychain.load_startup(directory).unwrap();
    keychain.update_owner(directory, "my-password").unwrap();
    assert!(matches!(
        read_migration_record(&directory.join(MIGRATION_FILE)).unwrap(),
        MigrationRecord::Cleaned
    ));
    fs::write(directory.join("pdpp.sqlite"), b"encrypted database").unwrap();
    keychain.items.clear();
    keychain
}

#[test]
fn a_lost_keychain_entry_asks_for_the_recovery_code_and_the_code_restores_it() {
    let dir = tempdir().unwrap();
    let mut keychain = install_with_a_lost_keychain_entry(dir.path());

    // The second start is the person closing the page and opening the app again.
    for _ in 0..2 {
        assert!(matches!(
            keychain.load_startup(dir.path()),
            Err(DatabaseKeyError::Missing(_))
        ));
    }
    assert!(!dir.path().join(DATABASE_ENCRYPTION_KEY_FILE).exists());
    assert!(!keychain.items.contains_key(DATABASE_ENCRYPTION_KEYRING_USERNAME));

    // What the recovery import stores once the code has opened the database.
    let credential_path = dir.path().join(CREDENTIAL_ENCRYPTION_KEY_FILE);
    with_keychain_item(
        &credential_path,
        CREDENTIAL_ENCRYPTION_KEYRING_USERNAME,
        &mut keychain,
        |item| save_credential_encryption_key_with_store(&credential_path, item, "kit-credential"),
    )
    .unwrap()
    .unwrap();
    let database_key_path = dir.path().join(DATABASE_ENCRYPTION_KEY_FILE);
    with_keychain_item(
        &database_key_path,
        DATABASE_ENCRYPTION_KEYRING_USERNAME,
        &mut keychain,
        |item| save_database_encryption_key_with_store(&database_key_path, item, "kit-database"),
    )
    .unwrap()
    .unwrap();

    for _ in 0..2 {
        let secrets = keychain.load_startup(dir.path()).unwrap();
        assert_eq!(secrets.database_key, "kit-database");
        assert_eq!(secrets.credential_key, "kit-credential");
    }
    assert!(keychain.items.contains_key(STARTUP_ITEM));
}

#[test]
fn a_lost_keychain_entry_without_a_database_starts_new() {
    let dir = tempdir().unwrap();
    let mut keychain = install_with_a_lost_keychain_entry(dir.path());
    fs::remove_file(dir.path().join("pdpp.sqlite")).unwrap();

    let first = keychain.load_startup(dir.path()).unwrap();
    assert_ne!(first.database_key, "database-key");
    assert!(keychain.load_startup(dir.path()).unwrap() == first);
}

/// Anything but a clear "no entry" may still hide the real keys.
#[test]
fn an_unreadable_or_changed_keychain_entry_is_never_treated_as_lost() {
    type Fault = fn(&mut FakeKeychain);
    let faults: [(&str, Fault); 5] = [
        ("unavailable", |keychain| keychain.unavailable = true),
        ("read refused", |keychain| keychain.denied_read = Some(STARTUP_ITEM)),
        ("older item unreadable", |keychain| {
            keychain.denied_read = Some(LEGACY_ITEMS[1]);
        }),
        ("changed", |keychain| {
            keychain.items.insert(STARTUP_ITEM.into(), b"{}".to_vec());
        }),
        ("only an older item", |keychain| {
            keychain.items.insert(LEGACY_ITEMS[0].into(), b"old-password".to_vec());
        }),
    ];
    for (name, fault) in faults {
        let dir = tempdir().unwrap();
        let mut keychain = install_with_a_lost_keychain_entry(dir.path());
        fault(&mut keychain);
        let (items, mutations) = (keychain.items.clone(), keychain.mutations);

        assert!(
            matches!(keychain.load_startup(dir.path()), Err(DatabaseKeyError::StartupSecrets(_))),
            "{name}"
        );
        assert!(keychain.items == items && keychain.mutations == mutations, "{name}");
        assert!(dir.path().join(MIGRATION_FILE).exists(), "{name}");
        assert!(!dir.path().join(OWNER_CREDENTIAL_FILE).exists(), "{name}");
    }
}

#[test]
fn a_missing_committed_item_with_an_older_one_left_reports_a_recovery_window_error() {
    let dir = tempdir().unwrap();
    let mut keychain = FakeKeychain::with_legacy_items();
    for marker in [VERIFIED_MIGRATION, CLEANED_MIGRATION] {
        fs::write(
            dir.path().join(MIGRATION_FILE),
            serde_json::to_vec(marker).unwrap(),
        )
        .unwrap();

        let error = keychain
            .load_startup(dir.path())
            .err()
            .expect("missing item");
        assert!(
            matches!(error, DatabaseKeyError::StartupSecrets(_)),
            "startup classified the migration failure as a tray-only error"
        );
    }
    assert_eq!(keychain.mutations, 0);
}

#[test]
fn denied_cleanup_does_not_retry_on_launch() {
    let dir = tempdir().unwrap();
    let mut keychain = FakeKeychain {
        denied_delete: Some(LEGACY_ITEMS[0]),
        ..FakeKeychain::with_legacy_items()
    };
    assert_legacy_secrets(&keychain.load_startup(dir.path()).unwrap());
    assert!(keychain.deletes.is_empty());
    keychain
        .update_owner(dir.path(), "updated-password")
        .unwrap();
    assert_eq!(keychain.deletes, [LEGACY_ITEMS[0]]);

    assert!(keychain.load_startup(dir.path()).unwrap().owner == "updated-password");
    assert_eq!(keychain.deletes.len(), 1, "launch retried a denied cleanup");
    keychain.denied_delete = None;
    assert!(keychain.load_startup(dir.path()).unwrap().owner == "updated-password");
    assert_eq!(
        keychain.deletes.len(),
        1,
        "launch retried after permissions changed"
    );
    keychain.update_owner(dir.path(), "later-password").unwrap();
    assert_eq!(keychain.items.len(), 1);
    assert!(matches!(
        read_migration_record(&dir.path().join(MIGRATION_FILE)).unwrap(),
        MigrationRecord::Cleaned
    ));
}

#[test]
fn unavailable_keychain_starts_with_existing_fallback_files() {
    let dir = tempdir().unwrap();
    write_legacy_fallback_files(dir.path());
    let mut keychain = FakeKeychain {
        unavailable: true,
        ..Default::default()
    };

    assert_legacy_secrets(&keychain.load_startup(dir.path()).unwrap());
    assert_eq!(keychain.reads, [STARTUP_ITEM]);
    assert_eq!(keychain.mutations, 0);
    assert!(keychain.deletes.is_empty());
    assert!(!dir.path().join(MIGRATION_FILE).exists());
}

#[test]
fn locked_keychain_fails_closed_with_existing_fallback_files() {
    let dir = tempdir().unwrap();
    write_legacy_fallback_files(dir.path());
    let mut keychain = FakeKeychain {
        denied_read: Some(STARTUP_ITEM),
        ..Default::default()
    };

    assert!(matches!(
        keychain.load_startup(dir.path()),
        Err(DatabaseKeyError::StartupSecrets(_))
    ));
    assert_eq!(keychain.reads, [STARTUP_ITEM]);
    assert_eq!(keychain.mutations, 0);
    assert!(keychain.deletes.is_empty());
}

#[test]
fn unavailable_keychain_creates_only_missing_fallback_files() {
    let dir = tempdir().unwrap();
    write_legacy_fallback_files(dir.path());
    let owner_path = dir.path().join(OWNER_CREDENTIAL_FILE);
    fs::remove_file(&owner_path).unwrap();
    let mut keychain = FakeKeychain {
        unavailable: true,
        ..Default::default()
    };

    let secrets = keychain.load_startup(dir.path()).unwrap();
    assert!(!secrets.owner.is_empty());
    assert_eq!(fs::read_to_string(owner_path).unwrap(), secrets.owner);
    assert_eq!(secrets.database_key, "database-key");
    assert_eq!(secrets.credential_key, "credential-key");
    assert_eq!(keychain.reads, [STARTUP_ITEM]);
    assert_eq!(keychain.mutations, 0);
    assert!(keychain.deletes.is_empty());
}

#[test]
fn unavailable_keychain_fails_closed_when_a_marker_records_keychain_use() {
    for (marker, value) in [
        (MIGRATION_FILE, "\"verified\""),
        (CREDENTIAL_KEY_IN_KEYCHAIN_MARKER_FILE, ""),
    ] {
        let dir = tempdir().unwrap();
        write_legacy_fallback_files(dir.path());
        fs::write(dir.path().join(marker), value).unwrap();
        let mut keychain = FakeKeychain {
            unavailable: true,
            ..Default::default()
        };

        assert!(matches!(
            keychain.load_startup(dir.path()),
            Err(DatabaseKeyError::StartupSecrets(_))
        ));
        assert_eq!(keychain.mutations, 0);
        assert!(keychain.deletes.is_empty());
    }
}

fn write_legacy_fallback_files(directory: &Path) {
    for (file, value) in [
        (OWNER_CREDENTIAL_FILE, "owner-password"),
        (DATABASE_ENCRYPTION_KEY_FILE, "database-key"),
        (CREDENTIAL_ENCRYPTION_KEY_FILE, "credential-key"),
    ] {
        fs::write(directory.join(file), value).unwrap();
    }
}

#[cfg(target_os = "linux")]
#[test]
fn linux_keychain_classifies_only_explicit_backend_absence() {
    let address: zbus::Address = "unix:path=/missing/test-bus".parse().unwrap();
    for (kind, unavailable) in [
        (std::io::ErrorKind::NotFound, true),
        (std::io::ErrorKind::PermissionDenied, false),
    ] {
        let cause = zbus::Error::Connection(std::io::Error::from(kind).into(), address.clone());
        let error = keyring::Error::PlatformFailure(Box::new(secret_service::Error::Zbus(cause)));
        assert_eq!(keychain_backend_unavailable(&error), unavailable);
    }

    let call = zbus::Message::method_call("/org/freedesktop/secrets", "OpenSession")
        .unwrap()
        .build(&())
        .unwrap();
    let service_unknown = "org.freedesktop.DBus.Error.ServiceUnknown";
    for (name, sender, unavailable) in [
        (service_unknown, "org.freedesktop.DBus", true),
        (service_unknown, ":1.2", false),
        (
            "org.freedesktop.DBus.Error.AccessDenied",
            "org.freedesktop.DBus",
            false,
        ),
    ] {
        let reply = zbus::Message::error(&call.header(), name)
            .unwrap()
            .sender(sender)
            .unwrap()
            .build(&())
            .unwrap();
        let cause = secret_service::Error::Zbus(reply.into());
        let error = keyring::Error::PlatformFailure(Box::new(cause));
        assert_eq!(keychain_backend_unavailable(&error), unavailable);
    }

    for cause in [
        secret_service::Error::Unavailable,
        secret_service::Error::Locked,
    ] {
        let error = keyring::Error::PlatformFailure(Box::new(cause));
        assert!(!keychain_backend_unavailable(&error));
    }
}

#[test]
fn denied_keychain_writes_keep_the_file_fallback_after_confirming_absence() {
    let dir = tempdir().unwrap();
    let mut keychain = FakeKeychain {
        deny_writes: true,
        ..Default::default()
    };
    let first = keychain.load_startup(dir.path()).unwrap();
    assert_eq!(
        fs::read_to_string(dir.path().join(OWNER_CREDENTIAL_FILE)).unwrap(),
        first.owner
    );
    assert_eq!(
        fs::read_to_string(dir.path().join(DATABASE_ENCRYPTION_KEY_FILE)).unwrap(),
        first.database_key
    );
    assert_eq!(
        fs::read_to_string(dir.path().join(CREDENTIAL_ENCRYPTION_KEY_FILE)).unwrap(),
        first.credential_key
    );
    assert!(first == keychain.load_startup(dir.path()).unwrap());
    assert_eq!(keychain.mutations, 0);
}

#[test]
fn mismatched_readback_keeps_legacy_items_and_retries_on_restart() {
    let dir = tempdir().unwrap();
    let mut keychain = FakeKeychain {
        replace_combined_write: Some(
            br#"{"version":1,"owner":"changed","database_key":"database-key","credential_key":"credential-key"}"#.to_vec()
        ),
        ..FakeKeychain::with_legacy_items()
    };
    assert_legacy_secrets(&keychain.load_startup(dir.path()).unwrap());
    assert_eq!(keychain.mutations, 1, "only the combined write may occur");
    assert!(LEGACY_ITEMS
        .iter()
        .all(|username| keychain.items.contains_key(*username)));

    assert_legacy_secrets(&keychain.load_startup(dir.path()).unwrap());
    keychain
        .update_owner(dir.path(), "updated-password")
        .unwrap();
    assert_eq!(keychain.items.len(), 1);
}

#[test]
fn failed_legacy_delete_does_not_block_startup_or_later_updates() {
    for username in LEGACY_ITEMS {
        let dir = tempdir().unwrap();
        let mut keychain = FakeKeychain {
            denied_delete: Some(username),
            ..FakeKeychain::with_legacy_items()
        };
        assert_legacy_secrets(&keychain.load_startup(dir.path()).unwrap());
        let pending = dir.path().join(MIGRATION_FILE);
        assert!(pending.is_file());

        keychain
            .update_owner(dir.path(), "updated-password")
            .unwrap();
        let updated = keychain.load_startup(dir.path()).unwrap();
        assert!(updated.owner == "updated-password");
        assert!(keychain.items.contains_key(username));

        keychain.denied_delete = None;
        assert!(keychain.load_startup(dir.path()).unwrap() == updated);
        assert!(keychain.items.contains_key(username));
    }
}

#[test]
fn failed_cleanup_record_write_does_not_block_startup() {
    let dir = tempdir().unwrap();
    let pending = dir.path().join(MIGRATION_FILE);
    let mut keychain = FakeKeychain {
        obstruct_cleanup_record: Some(pending.clone()),
        ..FakeKeychain::with_legacy_items()
    };
    assert_legacy_secrets(&keychain.load_startup(dir.path()).unwrap());
    keychain
        .update_owner(dir.path(), "updated-password")
        .unwrap();
    assert!(pending.is_dir());

    fs::remove_dir(&pending).unwrap();
    fs::rename(pending.with_extension("backup"), &pending).unwrap();
    assert!(keychain.load_startup(dir.path()).unwrap().owner == "updated-password");
    assert_eq!(keychain.deletes, LEGACY_ITEMS);
}

#[test]
fn resurrected_digest_cannot_restore_a_password_from_retained_legacy_items() {
    let dir = tempdir().unwrap();
    let pending = dir.path().join(MIGRATION_FILE);
    let mut keychain = FakeKeychain {
        denied_delete: Some(LEGACY_ITEMS[0]),
        ..FakeKeychain::with_legacy_items()
    };
    let original = keychain.load_startup(dir.path()).unwrap();
    let old_digest = digest(original.serialize().unwrap().as_bytes());
    keychain
        .update_owner(dir.path(), "rotated-password")
        .unwrap();
    assert_eq!(
        keychain.items.get(OWNER_KEYRING_USERNAME).unwrap(),
        b"owner-password"
    );
    fs::write(&pending, serde_json::to_vec(&old_digest).unwrap()).unwrap();
    keychain.reads.clear();
    let mutations = keychain.mutations;

    let updated = keychain.load_startup(dir.path()).unwrap();
    assert_eq!(updated.owner, "rotated-password");
    assert_eq!(keychain.reads, [STARTUP_ITEM]);
    assert_eq!(keychain.mutations, mutations);
}

#[test]
fn resurrected_legacy_digest_does_not_reject_an_updated_combined_item() {
    let dir = tempdir().unwrap();
    let pending = dir.path().join(MIGRATION_FILE);
    let mut keychain = FakeKeychain::with_legacy_items();
    let original = keychain.load_startup(dir.path()).unwrap();
    let old_record = hex::encode(Sha256::digest(original.serialize().unwrap().as_bytes()));
    let owner_path = dir.path().join(OWNER_CREDENTIAL_FILE);
    with_keychain_item(&owner_path, OWNER_KEYRING_USERNAME, &mut keychain, |item| {
        item.save("updated-password")
    })
    .unwrap()
    .unwrap();
    fs::write(&pending, serde_json::to_vec(&old_record).unwrap()).unwrap();

    let updated = keychain.load_startup(dir.path()).unwrap();
    assert!(updated.owner == "updated-password");
    assert!(updated.database_key == original.database_key);
    assert!(updated.credential_key == original.credential_key);
    assert!(matches!(
        read_migration_record(&pending).unwrap(),
        MigrationRecord::Verified
    ));
}

#[test]
fn unverified_update_keeps_the_legacy_items() {
    let dir = tempdir().unwrap();
    let mut keychain = FakeKeychain::with_legacy_items();
    keychain.load_startup(dir.path()).unwrap();
    keychain.replace_combined_write = Some(b"{}".to_vec());

    keychain
        .update_owner(dir.path(), "updated-password")
        .unwrap();
    assert!(keychain.deletes.is_empty());
    assert_eq!(keychain.items.len(), 4);
    assert!(matches!(
        keychain.load_startup(dir.path()),
        Err(DatabaseKeyError::StartupSecrets(_))
    ));
}

#[test]
fn verified_migration_does_not_fall_back_to_legacy_after_an_update() {
    let dir = tempdir().unwrap();
    let mut keychain = FakeKeychain {
        denied_delete: Some(LEGACY_ITEMS[0]),
        ..FakeKeychain::with_legacy_items()
    };
    assert_legacy_secrets(&keychain.load_startup(dir.path()).unwrap());
    let owner_path = dir.path().join(OWNER_CREDENTIAL_FILE);
    with_keychain_item(&owner_path, OWNER_KEYRING_USERNAME, &mut keychain, |item| {
        item.save("updated-password")
    })
    .unwrap()
    .unwrap();
    let verified_mutations = keychain.mutations;
    keychain.items.insert(STARTUP_ITEM.into(), b"{}".to_vec());

    assert!(keychain.load_startup(dir.path()).is_err());
    assert_eq!(keychain.mutations, verified_mutations);
}

#[test]
fn resurrected_verified_record_keeps_warm_start_to_one_read_without_cleanup() {
    let dir = tempdir().unwrap();
    let pending = dir.path().join(MIGRATION_FILE);
    let mut keychain = FakeKeychain::with_legacy_items();
    keychain.load_startup(dir.path()).unwrap();
    let record = fs::read(&pending).unwrap();
    keychain.update_owner(dir.path(), "first-update").unwrap();
    assert_eq!(keychain.deletes, LEGACY_ITEMS);

    let owner_path = dir.path().join(OWNER_CREDENTIAL_FILE);
    with_keychain_item(&owner_path, OWNER_KEYRING_USERNAME, &mut keychain, |item| {
        item.save("updated-password")
    })
    .unwrap()
    .unwrap();
    fs::write(&pending, record).unwrap();
    keychain.reads.clear();

    assert!(keychain.load_startup(dir.path()).unwrap().owner == "updated-password");
    assert_eq!(keychain.reads, [STARTUP_ITEM]);
    assert_eq!(keychain.deletes, LEGACY_ITEMS);
}

#[test]
fn interrupted_fresh_install_keeps_every_secret_already_written() {
    for after in 1..=3 {
        let dir = tempdir().unwrap();
        let mut keychain = FakeKeychain {
            interrupt_after: Some(after),
            ..FakeKeychain::default()
        };
        let interrupted = catch_unwind(AssertUnwindSafe(|| keychain.load_startup(dir.path())));
        assert!(
            interrupted.is_err(),
            "expected interruption after mutation {after}"
        );
        let written = keychain.items.clone();

        keychain.interrupt_after = None;
        let secrets = keychain.load_startup(dir.path()).unwrap();
        assert_eq!(keychain.items.len(), 4);
        assert!(keychain.items.contains_key(STARTUP_ITEM));
        for (username, secret) in LEGACY_ITEMS.into_iter().zip([
            secrets.owner,
            secrets.database_key,
            secrets.credential_key,
        ]) {
            if let Some(expected) = written.get(username) {
                assert_eq!(secret.as_bytes(), expected);
            }
        }
    }
}

#[test]
fn password_and_recovery_writes_update_the_combined_item() {
    let dir = tempdir().unwrap();
    let mut keychain = FakeKeychain::with_legacy_items();
    keychain.load_startup(dir.path()).unwrap();

    let owner_path = dir.path().join(OWNER_CREDENTIAL_FILE);
    with_keychain_item(&owner_path, OWNER_KEYRING_USERNAME, &mut keychain, |item| {
        save_owner_credential_with_store(&owner_path, item, "changed-password")
    })
    .unwrap()
    .unwrap();
    let updated = keychain.load_startup(dir.path()).unwrap();
    assert_eq!(updated.owner, "changed-password");
    assert_eq!(updated.database_key, "database-key");
    assert_eq!(updated.credential_key, "credential-key");

    let database_key_path = dir.path().join(DATABASE_ENCRYPTION_KEY_FILE);
    with_keychain_item(
        &database_key_path,
        DATABASE_ENCRYPTION_KEYRING_USERNAME,
        &mut keychain,
        |item| save_database_encryption_key_with_store(&database_key_path, item, "recovered-db"),
    )
    .unwrap()
    .unwrap();
    let credential_key_path = dir.path().join(CREDENTIAL_ENCRYPTION_KEY_FILE);
    with_keychain_item(
        &credential_key_path,
        CREDENTIAL_ENCRYPTION_KEYRING_USERNAME,
        &mut keychain,
        |item| {
            save_credential_encryption_key_with_store(&credential_key_path, item, "recovered-cred")
        },
    )
    .unwrap()
    .unwrap();
    let recovered = keychain.load_startup(dir.path()).unwrap();
    assert_eq!(recovered.owner, "changed-password");
    assert_eq!(recovered.database_key, "recovered-db");
    assert_eq!(recovered.credential_key, "recovered-cred");
    assert_eq!(keychain.items.len(), 1);
}

#[test]
fn unavailable_keychain_does_not_replace_a_missing_encrypted_database_key() {
    let dir = tempdir().unwrap();
    fs::write(dir.path().join(OWNER_CREDENTIAL_FILE), "owner-password").unwrap();
    fs::write(dir.path().join("pdpp.sqlite"), b"encrypted database").unwrap();
    let mut keychain = FakeKeychain {
        unavailable: true,
        ..Default::default()
    };
    let error = keychain
        .load_startup(dir.path())
        .err()
        .expect("missing key");
    assert!(matches!(error, DatabaseKeyError::Missing(_)));
    assert!(!dir.path().join(DATABASE_ENCRYPTION_KEY_FILE).exists());
    assert!(!dir.path().join(CREDENTIAL_ENCRYPTION_KEY_FILE).exists());
}
