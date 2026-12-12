//! unlisted accounts over the HTTPS API: sign-in with the API session cookie, JMAP sync through the
//! gateway, send through the API's EmailSubmission path. See docs/DESKTOP.md "Contract amendments (v1.2)".

pub mod api;
pub mod jmap;
pub mod ops;
pub mod sync;

/// Domain whose addresses are unlisted accounts.
pub const DOMAIN: &str = "unlistd.xyz";

pub fn is_unlisted_address(email: &str) -> bool {
    crate::presets::domain_of(email).is_some_and(|d| d == DOMAIN)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn address_check() {
        assert!(is_unlisted_address("Bob@Unlistd.XYZ"));
        assert!(!is_unlisted_address("bob@evil-unlistd.xyz"));
        assert!(!is_unlisted_address("bob@sub.unlistd.xyz"));
        assert!(!is_unlisted_address("nope"));
    }
}
