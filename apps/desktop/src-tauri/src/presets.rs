//! Provider presets (no network). Hosts below are public, documented provider endpoints.

use crate::types::{AccountType, ConfigSource, DiscoveredConfig, Provider, Security, ServerConfig};

pub fn domain_of(email: &str) -> Option<String> {
    let (local, domain) = email.trim().rsplit_once('@')?;
    if local.is_empty() || domain.is_empty() || !domain.contains('.') {
        return None;
    }
    if !domain.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-') {
        return None;
    }
    Some(domain.to_ascii_lowercase())
}

pub fn provider_for_domain(domain: &str) -> Provider {
    match domain {
        "gmail.com" | "googlemail.com" => Provider::Gmail,
        "outlook.com" | "hotmail.com" | "live.com" | "msn.com" | "outlook.it" | "hotmail.it" => Provider::Outlook,
        d if d == "yahoo.com" || d.starts_with("yahoo.") || d == "ymail.com" => Provider::Yahoo,
        "icloud.com" | "me.com" | "mac.com" => Provider::Icloud,
        "fastmail.com" | "fastmail.fm" | "messagingengine.com" => Provider::Fastmail,
        d if crate::unlisted::is_unlisted_domain(d) => Provider::Unlisted,
        _ => Provider::Custom,
    }
}

fn cfg(imap: &str, smtp: &str, smtp_port: u16, smtp_sec: Security, user: &str) -> ServerConfig {
    ServerConfig {
        imap_host: imap.into(),
        imap_port: 993,
        imap_security: Security::Tls,
        smtp_host: smtp.into(),
        smtp_port,
        smtp_security: smtp_sec,
        username: user.into(),
    }
}

pub fn preset(email: &str) -> Option<DiscoveredConfig> {
    let domain = domain_of(email)?;
    let provider = provider_for_domain(&domain);
    let (config, note) = match provider {
        Provider::Gmail => (
            cfg("imap.gmail.com", "smtp.gmail.com", 465, Security::Tls, email),
            Some("Gmail needs an app password (2-Step Verification must be on); your normal password will not work."),
        ),
        Provider::Outlook => (
            cfg("outlook.office365.com", "smtp-mail.outlook.com", 587, Security::Starttls, email),
            Some("Outlook.com needs an app password; basic-auth sign-in with the account password is not accepted."),
        ),
        Provider::Yahoo => (
            cfg("imap.mail.yahoo.com", "smtp.mail.yahoo.com", 465, Security::Tls, email),
            Some("Yahoo needs an app password generated in the account security settings."),
        ),
        Provider::Icloud => (
            cfg("imap.mail.me.com", "smtp.mail.me.com", 587, Security::Starttls, email),
            Some("iCloud needs an app-specific password generated at appleid.apple.com."),
        ),
        Provider::Fastmail => (
            cfg("imap.fastmail.com", "smtp.fastmail.com", 465, Security::Tls, email),
            Some("Fastmail needs an app password with IMAP and SMTP access."),
        ),
        Provider::Unlisted => (
            // unlisted accounts use the HTTPS API, not IMAP/SMTP: the config is intentionally empty.
            ServerConfig {
                imap_host: String::new(),
                imap_port: 993,
                imap_security: Security::Tls,
                smtp_host: String::new(),
                smtp_port: 465,
                smtp_security: Security::Tls,
                username: email.into(),
            },
            Some("Sign in with your unlisted password."),
        ),
        Provider::Custom => return None,
    };
    let account_type = if provider == Provider::Unlisted { AccountType::Unlisted } else { AccountType::Imap };
    Some(DiscoveredConfig { account_type, config, source: ConfigSource::Preset, note: note.map(str::to_string), oauth: None })
}

pub fn is_gmail(provider: Provider) -> bool {
    provider == Provider::Gmail
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn domain_parsing() {
        assert_eq!(domain_of("Me@Example.COM").as_deref(), Some("example.com"));
        assert_eq!(domain_of("nope"), None);
        assert_eq!(domain_of("a@b"), None);
        assert_eq!(domain_of("a@b c.com"), None);
    }

    #[test]
    fn presets_cover_providers() {
        for (e, p) in [
            ("a@gmail.com", Provider::Gmail),
            ("a@googlemail.com", Provider::Gmail),
            ("a@hotmail.com", Provider::Outlook),
            ("a@live.com", Provider::Outlook),
            ("a@yahoo.co.uk", Provider::Yahoo),
            ("a@me.com", Provider::Icloud),
            ("a@fastmail.com", Provider::Fastmail),
            ("a@unlistd.xyz", Provider::Unlisted),
            ("a@doxer.vip", Provider::Unlisted),
            ("a@e-girl.wtf", Provider::Unlisted),
        ] {
            assert_eq!(provider_for_domain(&domain_of(e).unwrap()), p, "{e}");
            assert!(preset(e).is_some(), "{e}");
        }
        assert!(preset("a@example.org").is_none());
        assert!(preset("a@sub.doxer.vip").is_none(), "no subdomains");
        assert_eq!(preset("a@popstar.bio").unwrap().account_type, AccountType::Unlisted);
    }

    #[test]
    fn gmail_note_mentions_app_password_and_unlisted_uses_the_api() {
        let g = preset("a@gmail.com").unwrap();
        assert!(g.note.unwrap().contains("app password"));
        assert_eq!(g.account_type, AccountType::Imap);
        let u = preset("a@unlistd.xyz").unwrap();
        assert_eq!(u.account_type, AccountType::Unlisted);
        assert_eq!(u.source, ConfigSource::Preset);
        assert!(u.config.imap_host.is_empty() && u.config.smtp_host.is_empty());
        assert_eq!(u.note.as_deref(), Some("Sign in with your unlisted password."));
    }
}
