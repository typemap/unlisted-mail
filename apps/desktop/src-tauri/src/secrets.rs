//! Secret storage. Production uses Windows Credential Manager through `keyring`; nothing secret is
//! ever written to files or to the database. Secrets are never logged.

use crate::error::{AppError, AppResult};
use std::collections::HashMap;
use std::sync::Mutex;

pub const SERVICE: &str = "xyz.unlistd.mail";

pub trait SecretStore: Send + Sync {
    fn get(&self, key: &str) -> AppResult<Option<String>>;
    fn set(&self, key: &str, value: &str) -> AppResult<()>;
    fn delete(&self, key: &str) -> AppResult<()>;
}

pub fn account_key(account_id: &str) -> String {
    format!("account:{account_id}")
}
pub const DB_KEY: &str = "db-key";

pub struct KeyringStore;

fn map_err(e: keyring::Error) -> AppError {
    // keyring errors do not contain the secret value.
    AppError::storage(format!("credential store: {e}"))
}

impl SecretStore for KeyringStore {
    fn get(&self, key: &str) -> AppResult<Option<String>> {
        let entry = keyring::Entry::new(SERVICE, key).map_err(map_err)?;
        match entry.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(map_err(e)),
        }
    }
    fn set(&self, key: &str, value: &str) -> AppResult<()> {
        keyring::Entry::new(SERVICE, key)
            .map_err(map_err)?
            .set_password(value)
            .map_err(map_err)
    }
    fn delete(&self, key: &str) -> AppResult<()> {
        match keyring::Entry::new(SERVICE, key).map_err(map_err)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(map_err(e)),
        }
    }
}

#[derive(Default)]
pub struct MemoryStore(Mutex<HashMap<String, String>>);

impl SecretStore for MemoryStore {
    fn get(&self, key: &str) -> AppResult<Option<String>> {
        Ok(self.0.lock().unwrap().get(key).cloned())
    }
    fn set(&self, key: &str, value: &str) -> AppResult<()> {
        self.0.lock().unwrap().insert(key.to_string(), value.to_string());
        Ok(())
    }
    fn delete(&self, key: &str) -> AppResult<()> {
        self.0.lock().unwrap().remove(key);
        Ok(())
    }
}

/// Return the 32-byte database key from the secret store, creating it on first run.
pub fn load_or_create_db_key(store: &dyn SecretStore) -> AppResult<[u8; 32]> {
    if let Some(hexed) = store.get(DB_KEY)? {
        let bytes = hex::decode(hexed.trim())
            .map_err(|_| AppError::storage("stored database key is corrupt"))?;
        return bytes
            .try_into()
            .map_err(|_| AppError::storage("stored database key has the wrong length"));
    }
    use rand::RngCore;
    let mut key = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut key);
    store.set(DB_KEY, &hex::encode(key))?;
    Ok(key)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn db_key_is_stable_across_loads() {
        let s = MemoryStore::default();
        let a = load_or_create_db_key(&s).unwrap();
        let b = load_or_create_db_key(&s).unwrap();
        assert_eq!(a, b);
    }
    #[test]
    fn corrupt_key_is_an_error() {
        let s = MemoryStore::default();
        s.set(DB_KEY, "zz").unwrap();
        assert!(load_or_create_db_key(&s).is_err());
    }
}
