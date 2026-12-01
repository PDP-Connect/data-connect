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
    mutations: usize,
    interrupt_after: Option<usize>,
    denied_delete: Option<&'static str>,
    obstruct_record_removal: Option<PathBuf>,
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
}

impl StartupKeychain for FakeKeychain {
    fn load(&mut self, username: &str) -> Result<Option<Vec<u8>>, String> {
        self.reads.push(username.into());
        if self.unavailable {
            return Err("keychain unavailable".into());
        }
        Ok(self.items.get(username).cloned())
    }

    fn save(&mut self, username: &str, value: &str) -> Result<(), String> {
        assert!(
            !self.unavailable,
            "must not write after a keychain read error"
        );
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
        if self.denied_delete == Some(username) {
            return Err("legacy delete denied".into());
        }
        self.items.remove(username);
        self.mutation();
        if username == LEGACY_ITEMS[2] {
            if let Some(path) = self.obstruct_record_removal.take() {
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
    assert_eq!(keychain.items.len(), 1);
    assert!(keychain.items.contains_key(STARTUP_ITEM));
}

#[test]
fn resumes_after_the_combined_write_and_each_legacy_delete() {
    for after in 1..=4 {
        let dir = tempdir().unwrap();
        let mut keychain = FakeKeychain {
            interrupt_after: Some(after),
            ..FakeKeychain::with_legacy_items()
        };
        let interrupted = catch_unwind(AssertUnwindSafe(|| keychain.load_startup(dir.path())));
        assert!(
            interrupted.is_err(),
            "expected interruption after mutation {after}"
        );

        keychain.interrupt_after = None;
        keychain.reads.clear();
        assert_legacy_secrets(&keychain.load_startup(dir.path()).unwrap());
        assert_eq!(keychain.reads, [STARTUP_ITEM]);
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
        assert_eq!(keychain.items.len(), 1);
        assert_legacy_secrets(&keychain.load_startup(dir.path()).unwrap());
    }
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
fn unavailable_keychain_keeps_the_file_fallback() {
    let dir = tempdir().unwrap();
    let mut keychain = FakeKeychain {
        unavailable: true,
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
        assert_legacy_secrets(&keychain.load_startup(dir.path()).unwrap());
        let pending = dir.path().join(MIGRATION_FILE);
        assert!(pending.is_file());

        let owner_path = dir.path().join(OWNER_CREDENTIAL_FILE);
        with_keychain_item(&owner_path, OWNER_KEYRING_USERNAME, &mut keychain, |item| {
            item.save("updated-password")
        })
        .unwrap()
        .unwrap();
        let updated = keychain.load_startup(dir.path()).unwrap();
        assert!(updated.owner == "updated-password");
        assert!(keychain.items.contains_key(username));

        keychain.denied_delete = None;
        let cleaned = keychain.load_startup(dir.path()).unwrap();
        assert!(cleaned == updated);
        assert_eq!(keychain.items.len(), 1);
        assert!(!pending.exists());
    }
}

#[test]
fn failed_record_removal_does_not_block_startup() {
    let dir = tempdir().unwrap();
    let pending = dir.path().join(MIGRATION_FILE);
    let mut keychain = FakeKeychain {
        obstruct_record_removal: Some(pending.clone()),
        ..FakeKeychain::with_legacy_items()
    };
    assert_legacy_secrets(&keychain.load_startup(dir.path()).unwrap());
    assert!(pending.is_dir());

    fs::remove_dir(&pending).unwrap();
    fs::rename(pending.with_extension("backup"), &pending).unwrap();
    assert_legacy_secrets(&keychain.load_startup(dir.path()).unwrap());
    assert!(!pending.exists());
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
fn resurrected_verified_record_keeps_warm_start_to_one_read() {
    let dir = tempdir().unwrap();
    let pending = dir.path().join(MIGRATION_FILE);
    let mut keychain = FakeKeychain {
        denied_delete: Some(LEGACY_ITEMS[0]),
        ..FakeKeychain::with_legacy_items()
    };
    keychain.load_startup(dir.path()).unwrap();
    let record = fs::read(&pending).unwrap();
    keychain.denied_delete = None;
    keychain.load_startup(dir.path()).unwrap();
    assert!(!pending.exists());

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
    assert!(!pending.exists());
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
        assert_eq!(keychain.items.len(), 1);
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
}
