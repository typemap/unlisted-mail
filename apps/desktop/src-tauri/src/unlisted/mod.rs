//! unlisted accounts over the HTTPS API: sign-in with the API session cookie, JMAP sync through the
//! gateway, send through the API's EmailSubmission path. See docs/DESKTOP.md "Contract amendments (v1.2)".

pub mod api;
pub mod jmap;
pub mod ops;
pub mod sync;

/// Domains whose addresses are unlisted accounts (the first is the default registration domain).
/// Keep in sync with the server list (REGISTRATION_DOMAINS). Matching is exact: no subdomains.
pub const DOMAINS: &[&str] = &[
    "unlistd.xyz",
    "bloodwall.fun",
    "crimeteam.co",
    "cuturself.lol",
    "doxer.vip",
    "e-girl.wtf",
    "feds.ceo",
    "larper.vip",
    "popstar.bio",
];

/// True when `domain` (already lowercase) is one of the unlisted domains.
pub fn is_unlisted_domain(domain: &str) -> bool {
    DOMAINS.contains(&domain)
}

pub fn is_unlisted_address(email: &str) -> bool {
    crate::presets::domain_of(email).is_some_and(|d| is_unlisted_domain(&d))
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

    #[test]
    fn every_listed_domain_counts_and_nothing_else() {
        for d in DOMAINS {
            assert!(is_unlisted_address(&format!("a@{d}")), "{d}");
            assert!(is_unlisted_address(&format!("A@{}", d.to_uppercase())), "{d} upper-case");
            assert!(!is_unlisted_address(&format!("a@sub.{d}")), "sub.{d}");
            assert!(!is_unlisted_address(&format!("a@x{d}")), "x{d}");
            assert!(!is_unlisted_address(&format!("a@{d}.evil.com")), "{d}.evil.com");
        }
        assert_eq!(DOMAINS.len(), 9);
        assert!(!is_unlisted_address("a@example.net"));
        assert!(!is_unlisted_address("a@gmail.com"));
    }
}
