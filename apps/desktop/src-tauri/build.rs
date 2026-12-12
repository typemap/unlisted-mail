//! Build script: Tauri codegen plus the OAuth client ids.
//!
//! Client ids come from the gitignored `oauth-clients.local.json`
//! (`{ "google": { "clientId", "clientSecret" }, "microsoft": { "clientId" } }`, every field optional)
//! and are exported to the crate as compile-time env vars. They are never written anywhere else.

use std::path::Path;

const OAUTH_FILE: &str = "oauth-clients.local.json";

fn field(root: &serde_json::Value, provider: &str, name: &str) -> Option<String> {
    let v = root.get(provider)?.get(name)?.as_str()?.trim();
    if v.is_empty() {
        return None;
    }
    // Reject anything that could break the `cargo:` directive line.
    if v.chars().any(|c| c.is_control()) {
        println!("cargo:warning={OAUTH_FILE}: ignoring {provider}.{name} (contains control characters)");
        return None;
    }
    Some(v.to_string())
}

fn main() {
    println!("cargo:rerun-if-changed={OAUTH_FILE}");
    if Path::new(OAUTH_FILE).exists() {
        match std::fs::read_to_string(OAUTH_FILE).map_err(|e| e.to_string()).and_then(|t| serde_json::from_str::<serde_json::Value>(&t).map_err(|e| e.to_string())) {
            Ok(root) => {
                for (provider, name, var) in [
                    ("google", "clientId", "UM_OAUTH_GOOGLE_CLIENT_ID"),
                    ("google", "clientSecret", "UM_OAUTH_GOOGLE_CLIENT_SECRET"),
                    ("microsoft", "clientId", "UM_OAUTH_MS_CLIENT_ID"),
                ] {
                    if let Some(v) = field(&root, provider, name) {
                        println!("cargo:rustc-env={var}={v}");
                    }
                }
            }
            Err(e) => println!("cargo:warning={OAUTH_FILE} is not valid JSON, OAuth sign-in is disabled: {e}"),
        }
    }
    tauri_build::build()
}
