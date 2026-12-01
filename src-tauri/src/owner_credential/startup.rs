// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

use super::*;
use sha2::{Digest, Sha256};

const STARTUP_ITEM: &str = "start-secrets-v1";
const MIGRATION_FILE: &str = "start-secrets-v1.pending";
const LEGACY_ITEMS: [&str; 3] = [
    OWNER_KEYRING_USERNAME,
    DATABASE_ENCRYPTION_KEYRING_USERNAME,
    CREDENTIAL_ENCRYPTION_KEYRING_USERNAME,
];

// Password changes, recovery, and bootstrap share one read-modify-write boundary.
static STARTUP_KEYCHAIN_LOCK: Mutex<()> = Mutex::new(());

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
}

pub(super) struct SystemStartupKeychain;

impl StartupKeychain for SystemStartupKeychain {
    fn load(&mut self, username: &str) -> Result<Option<Vec<u8>>, String> {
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
}

enum Storage {
    Combined(StartupSecrets),
    Legacy { healthy: bool },
    Unavailable(String),
}

pub(super) struct SecretItem<'a, K> {
    keychain: &'a mut K,
    storage: &'a mut Storage,
    username: &'static str,
}

impl<K: StartupKeychain> CredentialStore for SecretItem<'_, K> {
    fn load(&mut self) -> Result<Option<String>, String> {
        match self.storage {
            Storage::Combined(secrets) => Ok(Some(secrets.field(self.username).clone())),
            Storage::Unavailable(error) => Err(error.clone()),
            Storage::Legacy { healthy } => {
                let result = self.keychain.load(self.username).and_then(|item| {
                    item.map(|value| {
                        String::from_utf8(value).map_err(|_| {
                            "could not read OS keychain: Password data is not valid UTF-8".into()
                        })
                    })
                    .transpose()
                });
                *healthy &= result.is_ok();
                result
            }
        }
    }

    fn save(&mut self, credential: &str) -> Result<(), String> {
        match self.storage {
            Storage::Combined(secrets) => {
                *secrets.field(self.username) = credential.to_string();
                self.keychain.save(STARTUP_ITEM, &secrets.serialize()?)
            }
            Storage::Unavailable(error) => Err(error.clone()),
            Storage::Legacy { healthy } => {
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

fn with_keychain_item<T, K: StartupKeychain>(
    path: &Path,
    username: &'static str,
    keychain: &mut K,
    use_item: impl FnOnce(&mut SecretItem<'_, K>) -> T,
) -> Result<T, String> {
    let mut storage = open_storage(&path.with_file_name(MIGRATION_FILE), keychain)?;
    Ok(use_item(&mut SecretItem {
        keychain,
        storage: &mut storage,
        username,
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
    let mut storage = open_storage(&pending, keychain).map_err(DatabaseKeyError::Other)?;
    if let Storage::Combined(secrets) = storage {
        mark_credential_key_in_keychain(&credential_path);
        return Ok(secrets);
    }

    let mut item = SecretItem {
        keychain,
        storage: &mut storage,
        username: OWNER_KEYRING_USERNAME,
    };
    let owner = load_or_create_owner_credential_with_store(owner_path, &mut item)
        .map_err(DatabaseKeyError::Other)?;
    item.username = DATABASE_ENCRYPTION_KEYRING_USERNAME;
    let database_key = load_or_create_database_encryption_key_with_store(
        &owner_path.with_file_name(DATABASE_ENCRYPTION_KEY_FILE),
        database_path,
        &mut item,
    )?;
    item.username = CREDENTIAL_ENCRYPTION_KEYRING_USERNAME;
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
    if let Storage::Legacy { healthy: true } = storage {
        if migrate(&pending, &secrets, keychain).map_err(DatabaseKeyError::Other)? {
            mark_credential_key_in_keychain(&credential_path);
        }
    }
    Ok(secrets)
}

fn open_storage(pending: &Path, keychain: &mut impl StartupKeychain) -> Result<Storage, String> {
    match keychain.load(STARTUP_ITEM) {
        Ok(Some(value)) => {
            let secrets = StartupSecrets::parse(&value)?;
            finish_migration(pending, &value, keychain)?;
            Ok(Storage::Combined(secrets))
        }
        Ok(None) => Ok(Storage::Legacy { healthy: true }),
        Err(error) => Ok(Storage::Unavailable(error)),
    }
}

fn migrate(
    pending: &Path,
    secrets: &StartupSecrets,
    keychain: &mut impl StartupKeychain,
) -> Result<bool, String> {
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
        &hex::encode(Sha256::digest(value.as_bytes())),
        "Could not record startup keychain migration",
    )?;
    if let Err(error) = keychain.save(STARTUP_ITEM, &value) {
        log::warn!("Could not write combined startup secrets to the OS keychain: {error}");
        return Ok(false);
    }
    match open_storage(pending, keychain)? {
        Storage::Combined(_) => Ok(true),
        Storage::Legacy { .. } => {
            Err("Startup secrets are missing after the OS keychain write".into())
        }
        Storage::Unavailable(error) => Err(format!(
            "Could not verify startup secrets in the OS keychain: {error}"
        )),
    }
}

fn finish_migration(
    pending: &Path,
    value: &[u8],
    keychain: &mut impl StartupKeychain,
) -> Result<(), String> {
    let recorded: String = match fs::read(pending) {
        Ok(content) => serde_json::from_slice(&content)
            .map_err(|_| "Invalid startup keychain migration record".to_string())?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(format!(
                "Could not read startup keychain migration record: {error}"
            ))
        }
    };
    if recorded != hex::encode(Sha256::digest(value)) {
        return Err("Startup secrets did not match the verified migration value".into());
    }
    for username in LEGACY_ITEMS {
        keychain.delete(username)?;
    }
    fs::remove_file(pending)
        .map_err(|error| format!("Could not clear startup keychain migration record: {error}"))
}

#[cfg(test)]
mod tests;
