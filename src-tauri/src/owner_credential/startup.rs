// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

use super::*;
use sha2::{Digest, Sha256};

const STARTUP_ITEM: &str = "start-secrets-v1";
const MIGRATION_FILE: &str = "start-secrets-v1.pending";
const VERIFIED_MIGRATION: &str = "verified";
const CLEANED_MIGRATION: &str = "cleaned";
const LEGACY_ITEMS: [&str; 3] = [
    OWNER_KEYRING_USERNAME,
    DATABASE_ENCRYPTION_KEYRING_USERNAME,
    CREDENTIAL_ENCRYPTION_KEYRING_USERNAME,
];

// Password changes, recovery, and bootstrap share one read-modify-write boundary.
static STARTUP_KEYCHAIN_LOCK: Mutex<()> = Mutex::new(());
static LEGACY_CLEANUP_LOCK: Mutex<()> = Mutex::new(());

#[derive(PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct StartupSecrets {
    version: u8,
    pub(crate) owner: String,
    pub(crate) database_key: String,
    pub(crate) credential_key: String,
}

impl StartupSecrets {
    fn parse(value: &[u8]) -> Result<Self, String> {
        let invalid = || "Invalid startup secrets in the OS keychain.".to_string();
        let secrets: Self = serde_json::from_slice(value).map_err(|_| invalid())?;
        if secrets.version != 1
            || [
                &secrets.owner,
                &secrets.database_key,
                &secrets.credential_key,
            ]
            .iter()
            .any(|value| value.trim().is_empty())
        {
            return Err(invalid());
        }
        Ok(secrets)
    }

    fn serialize(&self) -> Result<String, String> {
        serde_json::to_string(self).map_err(|_| "Could not encode startup secrets".to_string())
    }

    fn field(&mut self, username: &str) -> &mut String {
        match username {
            OWNER_KEYRING_USERNAME => &mut self.owner,
            DATABASE_ENCRYPTION_KEYRING_USERNAME => &mut self.database_key,
            CREDENTIAL_ENCRYPTION_KEYRING_USERNAME => &mut self.credential_key,
            _ => unreachable!("only startup usernames have a bundled field"),
        }
    }
}

trait StartupKeychain {
    fn load(&mut self, username: &str) -> Result<Option<Vec<u8>>, String>;
    fn save(&mut self, username: &str, value: &str) -> Result<(), String>;
    fn delete(&mut self, username: &str) -> Result<(), String>;
    fn schedule_legacy_cleanup(&mut self, pending: &Path);
}

pub(super) struct SystemStartupKeychain;

impl StartupKeychain for SystemStartupKeychain {
    fn load(&mut self, username: &str) -> Result<Option<Vec<u8>>, String> {
        // App-bound tests have an empty synthetic keychain. Writes still use
        // SystemKeyring's test guard and fall back to isolated app-data files.
        if cfg!(test) {
            return Ok(None);
        }
        let mut entry = SystemKeyring::new(username);
        if username == STARTUP_ITEM {
            // Read raw JSON bytes so malformed encoding fails closed.
            entry.read(keyring::Entry::get_secret)
        } else {
            entry
                .load()
                .map(|password| password.map(String::into_bytes))
        }
    }

    fn save(&mut self, username: &str, value: &str) -> Result<(), String> {
        let mut entry = SystemKeyring::new(username);
        if username == STARTUP_ITEM {
            entry.write(|entry| entry.set_secret(value.as_bytes()))
        } else {
            entry.save(value)
        }
    }

    fn delete(&mut self, username: &str) -> Result<(), String> {
        match SystemKeyring::new(username).entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(format!(
                "Could not delete legacy keychain item {username}: {error}"
            )),
        }
    }

    fn schedule_legacy_cleanup(&mut self, pending: &Path) {
        let pending = pending.to_path_buf();
        tauri::async_runtime::spawn_blocking(move || {
            // Only a later keychain update requests cleanup. Keep its lock
            // free while the OS handles deletions or asks for permission.
            let Ok(_lock) = LEGACY_CLEANUP_LOCK.try_lock() else {
                return;
            };
            cleanup_legacy_items(&pending, &mut SystemStartupKeychain);
        });
    }
}

#[derive(PartialEq, Eq)]
enum Migration {
    None,
    Verified,
    NotDurable,
}

enum Storage {
    Combined {
        secrets: StartupSecrets,
        migration: Migration,
    },
    Legacy {
        healthy: bool,
        recovered: Option<StartupSecrets>,
    },
}

pub(super) struct SecretItem<'a, K> {
    keychain: &'a mut K,
    storage: &'a mut Storage,
    pending: &'a Path,
    username: &'static str,
    cached_legacy: Option<Option<String>>,
}

impl<K: StartupKeychain> CredentialStore for SecretItem<'_, K> {
    fn load(&mut self) -> Result<Option<String>, String> {
        match self.storage {
            Storage::Combined { secrets, .. } => Ok(Some(secrets.field(self.username).clone())),
            Storage::Legacy { .. } => match &self.cached_legacy {
                Some(value) => Ok(value.clone()),
                None => read_legacy_item(self.keychain, self.username),
            },
        }
    }

    fn save(&mut self, credential: &str) -> Result<(), String> {
        match self.storage {
            Storage::Combined { secrets, migration } => {
                *secrets.field(self.username) = credential.to_string();
                let value = secrets.serialize()?;
                self.keychain.save(STARTUP_ITEM, &value)?;
                if *migration == Migration::Verified {
                    match verify_combined_item(self.keychain, &value) {
                        Ok(()) => self.keychain.schedule_legacy_cleanup(self.pending),
                        Err(error) => log::warn!("Legacy keychain cleanup deferred: {error}"),
                    }
                }
                Ok(())
            }
            Storage::Legacy { healthy, .. } => {
                let result = self.keychain.save(self.username, credential);
                *healthy &= result.is_ok();
                result
            }
        }
    }
}

pub(super) fn with_item<T>(
    path: &Path,
    username: &'static str,
    use_item: impl FnOnce(&mut SecretItem<'_, SystemStartupKeychain>) -> T,
) -> Result<T, String> {
    let _lock = STARTUP_KEYCHAIN_LOCK.lock().expect("startup keychain lock");
    with_keychain_item(path, username, &mut SystemStartupKeychain, use_item)
}

// A load-or-create caller must know whether the legacy entry exists before
// it decides whether to use a fallback file or generate a credential.
pub(super) fn with_readable_item<T>(
    path: &Path,
    username: &'static str,
    use_item: impl FnOnce(&mut SecretItem<'_, SystemStartupKeychain>) -> T,
) -> Result<T, String> {
    with_item(path, username, |item| {
        if matches!(item.storage, Storage::Legacy { .. }) {
            item.cached_legacy = Some(item.load()?);
        }
        Ok(use_item(item))
    })?
}

fn with_keychain_item<T, K: StartupKeychain>(
    path: &Path,
    username: &'static str,
    keychain: &mut K,
    use_item: impl FnOnce(&mut SecretItem<'_, K>) -> T,
) -> Result<T, String> {
    let pending = path.with_file_name(MIGRATION_FILE);
    let mut storage = match open_storage(&pending, keychain)? {
        Storage::Combined {
            migration: Migration::NotDurable,
            ..
        } => return Err("Could not commit startup keychain migration".into()),
        storage => storage,
    };
    Ok(use_item(&mut SecretItem {
        keychain,
        storage: &mut storage,
        pending: &pending,
        username,
        cached_legacy: None,
    }))
}

pub(crate) fn load_startup_secrets(
    owner_path: &Path,
    database_path: &Path,
) -> Result<StartupSecrets, DatabaseKeyError> {
    let _lock = STARTUP_KEYCHAIN_LOCK.lock().expect("startup keychain lock");
    load_with_keychain(owner_path, database_path, &mut SystemStartupKeychain)
}

fn load_with_keychain(
    owner_path: &Path,
    database_path: &Path,
    keychain: &mut impl StartupKeychain,
) -> Result<StartupSecrets, DatabaseKeyError> {
    let pending = owner_path.with_file_name(MIGRATION_FILE);
    let credential_path = owner_path.with_file_name(CREDENTIAL_ENCRYPTION_KEY_FILE);
    let mut storage =
        match open_storage(&pending, keychain).map_err(DatabaseKeyError::StartupSecrets)? {
            Storage::Combined { secrets, .. } => {
                mark_credential_key_in_keychain(&credential_path);
                return Ok(secrets);
            }
            Storage::Legacy {
                recovered: Some(secrets),
                ..
            } => {
                migrate_for_startup(&pending, &credential_path, &secrets, keychain);
                mark_credential_key_in_keychain(&credential_path);
                return Ok(secrets);
            }
            storage => storage,
        };

    // Read every legacy source before any loader can create a secret.
    let [owner, database_key, credential_key] =
        read_legacy_items(keychain).map_err(DatabaseKeyError::StartupSecrets)?;
    let mut item = SecretItem {
        keychain,
        storage: &mut storage,
        pending: &pending,
        username: OWNER_KEYRING_USERNAME,
        cached_legacy: Some(owner),
    };
    let owner = load_or_create_owner_credential_with_store(owner_path, &mut item)
        .map_err(DatabaseKeyError::Other)?;
    item.username = DATABASE_ENCRYPTION_KEYRING_USERNAME;
    item.cached_legacy = Some(database_key);
    let database_key = load_or_create_database_encryption_key_with_store(
        &owner_path.with_file_name(DATABASE_ENCRYPTION_KEY_FILE),
        database_path,
        &mut item,
    )?;
    item.username = CREDENTIAL_ENCRYPTION_KEYRING_USERNAME;
    item.cached_legacy = Some(credential_key);
    let credential_key = load_or_create_credential_encryption_key_with_store(
        &credential_path,
        database_path,
        &mut item,
    )
    .map_err(DatabaseKeyError::Other)?;
    let secrets = StartupSecrets {
        version: 1,
        owner,
        database_key,
        credential_key,
    };
    if let Storage::Legacy { healthy: true, .. } = storage {
        migrate_for_startup(&pending, &credential_path, &secrets, keychain);
    }
    Ok(secrets)
}

fn open_storage(pending: &Path, keychain: &mut impl StartupKeychain) -> Result<Storage, String> {
    let value = keychain.load(STARTUP_ITEM)?;
    let record = read_migration_record(pending)?;
    let parsed = value.as_deref().map(StartupSecrets::parse).transpose();

    match (parsed, record.as_deref()) {
        (Ok(None), None) => Ok(Storage::Legacy {
            healthy: true,
            recovered: None,
        }),
        (Ok(Some(secrets)), None | Some(CLEANED_MIGRATION)) => Ok(Storage::Combined {
            secrets,
            migration: Migration::None,
        }),
        (Ok(Some(secrets)), Some(VERIFIED_MIGRATION)) => Ok(Storage::Combined {
            secrets,
            migration: sync_verified_migration(pending),
        }),
        (invalid, Some(VERIFIED_MIGRATION | CLEANED_MIGRATION)) => Err(invalid
            .err()
            .unwrap_or_else(|| "Verified startup secrets are missing from the OS keychain".into())),
        (Ok(Some(secrets)), Some(expected))
            if value
                .as_ref()
                .is_some_and(|value| digest(value) == expected) =>
        {
            Ok(Storage::Combined {
                secrets,
                migration: record_verified_migration(pending),
            })
        }
        (result, _) => match (result, read_legacy_items(keychain)?) {
            (_, [Some(owner), Some(database_key), Some(credential_key)]) => Ok(Storage::Legacy {
                healthy: true,
                recovered: Some(StartupSecrets {
                    version: 1,
                    owner,
                    database_key,
                    credential_key,
                }),
            }),
            // The previous format removed its digest only after all legacy
            // entries were deleted. Finish recording cleanup if it reappears.
            (Ok(Some(secrets)), [None, None, None]) => {
                record_cleaned_migration(pending);
                Ok(Storage::Combined {
                    secrets,
                    migration: Migration::None,
                })
            }
            (Err(error), _) => Err(error),
            _ => Err(
                "Could not verify startup secrets and the legacy keychain items are incomplete"
                    .into(),
            ),
        },
    }
}

fn read_migration_record(pending: &Path) -> Result<Option<String>, String> {
    match fs::read(pending) {
        Ok(content) => {
            let invalid = || "Invalid startup keychain migration record".to_string();
            let record: String = serde_json::from_slice(&content).map_err(|_| invalid())?;
            if matches!(record.as_str(), VERIFIED_MIGRATION | CLEANED_MIGRATION)
                || (record.len() == 64 && record.bytes().all(|byte| byte.is_ascii_hexdigit()))
            {
                Ok(Some(record))
            } else {
                Err(invalid())
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!(
            "Could not read startup keychain migration record: {error}"
        )),
    }
}

fn read_legacy_items(keychain: &mut impl StartupKeychain) -> Result<[Option<String>; 3], String> {
    let mut items = [None, None, None];
    for (slot, username) in items.iter_mut().zip(LEGACY_ITEMS) {
        *slot = read_legacy_item(keychain, username)?;
    }
    Ok(items)
}

fn read_legacy_item(
    keychain: &mut impl StartupKeychain,
    username: &str,
) -> Result<Option<String>, String> {
    let Some(value) = keychain.load(username)? else {
        return Ok(None);
    };
    let secret = String::from_utf8(value)
        .map_err(|_| "A legacy startup keychain item is not valid UTF-8")?;
    if secret.trim().is_empty() {
        return Err("A legacy startup keychain item is empty".into());
    }
    Ok(Some(secret))
}

fn digest(value: &[u8]) -> String {
    hex::encode(Sha256::digest(value))
}

fn migrate_for_startup(
    pending: &Path,
    credential_path: &Path,
    secrets: &StartupSecrets,
    keychain: &mut impl StartupKeychain,
) {
    match migrate(pending, secrets, keychain) {
        Ok(()) => mark_credential_key_in_keychain(credential_path),
        Err(error) => log::warn!("Could not migrate startup secrets to one keychain item: {error}"),
    }
}

fn migrate(
    pending: &Path,
    secrets: &StartupSecrets,
    keychain: &mut impl StartupKeychain,
) -> Result<(), String> {
    let value = secrets.serialize()?;
    if let Some(parent) = pending.parent() {
        fs::create_dir_all(parent).map_err(|error| {
            format!("Could not create startup keychain migration directory: {error}")
        })?;
    }
    // Persist the expected digest before writing the keychain item so a
    // restart can verify it with a single read, even if no deletes ran.
    crate::atomic_write::write_json_atomically(
        pending,
        &digest(value.as_bytes()),
        "Could not record startup keychain migration",
    )?;
    keychain.save(STARTUP_ITEM, &value)?;
    verify_combined_item(keychain, &value)?;
    record_verified_migration(pending);
    Ok(())
}

fn verify_combined_item(keychain: &mut impl StartupKeychain, expected: &str) -> Result<(), String> {
    if keychain.load(STARTUP_ITEM)?.as_deref() != Some(expected.as_bytes()) {
        return Err("Startup secrets did not match the verified migration value".into());
    }
    Ok(())
}

fn record_verified_migration(pending: &Path) -> Migration {
    // Replace the digest before deleting any old item or allowing updates.
    // The verified record also remains valid if a later cleanup is interrupted.
    if let Err(error) = crate::atomic_write::write_json_atomically(
        pending,
        &VERIFIED_MIGRATION,
        "Could not commit startup keychain migration",
    ) {
        log::warn!("{error}");
        return Migration::NotDurable;
    }
    Migration::Verified
}

fn sync_verified_migration(_pending: &Path) -> Migration {
    // The verified record may be visible even if its original directory sync
    // failed. Make it durable before relying on it for deletion or updates.
    #[cfg(unix)]
    if let Err(error) = fs::File::open(_pending.parent().expect("migration record parent"))
        .and_then(|directory| directory.sync_all())
    {
        log::warn!("Could not sync startup keychain migration directory: {error}");
        return Migration::NotDurable;
    }
    Migration::Verified
}

fn cleanup_legacy_items(pending: &Path, keychain: &mut impl StartupKeychain) {
    // Another scheduled cleanup may have completed already.
    match read_migration_record(pending) {
        Ok(Some(record)) if record == VERIFIED_MIGRATION => {}
        Ok(_) => return,
        Err(error) => {
            log::warn!("{error}");
            return;
        }
    }
    for username in LEGACY_ITEMS {
        if let Err(error) = keychain.delete(username) {
            log::warn!("{error}");
            return;
        }
    }
    record_cleaned_migration(pending);
}

fn record_cleaned_migration(pending: &Path) {
    // Keep the authority marker after cleanup so a missing combined item
    // cannot make startup fall back to legacy loading and create new secrets.
    if let Err(error) = crate::atomic_write::write_json_atomically(
        pending,
        &CLEANED_MIGRATION,
        "Could not record startup keychain cleanup",
    ) {
        log::warn!("{error}");
    }
}

#[cfg(test)]
mod tests;
