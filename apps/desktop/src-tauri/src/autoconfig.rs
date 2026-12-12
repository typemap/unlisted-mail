//! Mail server discovery: presets -> `autoconfig.<domain>` / well-known -> Mozilla ISPDB -> guess.
//! Only the domain (not the full address) is sent to remote autoconfig servers.

use crate::error::{AppError, AppResult};
use crate::presets;
use crate::types::{AccountType, ConfigSource, DiscoveredConfig, Security, ServerConfig};
use std::time::Duration;

const MAX_BODY: usize = 256 * 1024;

/// Parse a Mozilla autoconfig `clientConfig` XML document.
pub fn parse_autoconfig(xml: &str, email: &str) -> AppResult<ServerConfig> {
    let doc = roxmltree::Document::parse_with_options(
        xml,
        roxmltree::ParsingOptions { allow_dtd: false, ..Default::default() },
    )
    .map_err(|e| AppError::invalid(format!("autoconfig XML: {e}")))?;
    let (local, domain) = email.rsplit_once('@').unwrap_or((email, ""));

    let expand = |s: &str| -> String {
        s.replace("%EMAILADDRESS%", email)
            .replace("%EMAILLOCALPART%", local)
            .replace("%EMAILDOMAIN%", domain)
            .replace("%MAILDOMAIN%", domain)
    };
    let text_of = |n: roxmltree::Node, tag: &str| -> Option<String> {
        n.children().find(|c| c.has_tag_name(tag)).and_then(|c| c.text()).map(|t| t.trim().to_string())
    };
    let security = |s: Option<String>| -> Option<Security> {
        match s.as_deref().map(str::to_ascii_uppercase).as_deref() {
            Some("SSL") | Some("TLS") => Some(Security::Tls),
            Some("STARTTLS") => Some(Security::Starttls),
            _ => None, // plaintext is not supported
        }
    };

    struct Server {
        host: String,
        port: u16,
        sec: Security,
        user: String,
    }
    let pick = |ty: &str| -> Option<Server> {
        let mut best: Option<Server> = None;
        for n in doc.descendants().filter(|n| {
            (n.has_tag_name("incomingServer") || n.has_tag_name("outgoingServer"))
                && n.attribute("type") == Some(ty)
        }) {
            let (Some(host), Some(port), Some(sec)) = (
                text_of(n, "hostname"),
                text_of(n, "port").and_then(|p| p.parse::<u16>().ok()),
                security(text_of(n, "socketType")),
            ) else {
                continue;
            };
            let user = text_of(n, "username").map(|u| expand(&u)).unwrap_or_else(|| email.to_string());
            let cand = Server { host: expand(&host), port, sec, user };
            // Prefer implicit TLS over STARTTLS.
            if best.is_none() || (cand.sec == Security::Tls && best.as_ref().unwrap().sec != Security::Tls) {
                best = Some(cand);
            }
        }
        best
    };
    let imap = pick("imap").ok_or_else(|| AppError::not_found("autoconfig has no usable IMAP server"))?;
    let smtp = pick("smtp").ok_or_else(|| AppError::not_found("autoconfig has no usable SMTP server"))?;
    Ok(ServerConfig {
        imap_host: imap.host,
        imap_port: imap.port,
        imap_security: imap.sec,
        smtp_host: smtp.host,
        smtp_port: smtp.port,
        smtp_security: smtp.sec,
        username: imap.user,
    })
}

fn client() -> AppResult<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(6))
        .redirect(reqwest::redirect::Policy::limited(3))
        .https_only(true)
        .user_agent("unlisted-mail-autoconfig")
        .build()
        .map_err(|e| AppError::network(format!("http client: {e}")))
}

async fn fetch_xml(c: &reqwest::Client, url: &str) -> Option<String> {
    let resp = c.get(url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    if resp.content_length().is_some_and(|l| l as usize > MAX_BODY) {
        return None;
    }
    let bytes = resp.bytes().await.ok()?;
    if bytes.len() > MAX_BODY {
        return None;
    }
    String::from_utf8(bytes.to_vec()).ok()
}

pub fn guess(email: &str, domain: &str) -> DiscoveredConfig {
    DiscoveredConfig {
        account_type: AccountType::Imap,
        config: ServerConfig {
            imap_host: format!("imap.{domain}"),
            imap_port: 993,
            imap_security: Security::Tls,
            smtp_host: format!("smtp.{domain}"),
            smtp_port: 465,
            smtp_security: Security::Tls,
            username: email.to_string(),
        },
        source: ConfigSource::Guess,
        note: Some("Settings were guessed; verify host names with your provider.".into()),
        oauth: None,
    }
}

pub async fn discover(email: &str) -> AppResult<DiscoveredConfig> {
    let email = email.trim();
    let domain = presets::domain_of(email).ok_or_else(|| AppError::invalid("invalid email address"))?;
    if let Some(p) = presets::preset(email) {
        return Ok(p);
    }
    let c = client()?;
    let urls = [
        (format!("https://autoconfig.{domain}/mail/config-v1.1.xml"), ConfigSource::Autoconfig),
        (format!("https://{domain}/.well-known/autoconfig/mail/config-v1.1.xml"), ConfigSource::Autoconfig),
        (format!("https://autoconfig.thunderbird.net/v1.1/{domain}"), ConfigSource::Ispdb),
    ];
    for (url, source) in urls {
        if let Some(xml) = fetch_xml(&c, &url).await {
            if let Ok(config) = parse_autoconfig(&xml, email) {
                return Ok(DiscoveredConfig { account_type: AccountType::Imap, config, source, note: None, oauth: None });
            }
        }
    }
    Ok(guess(email, &domain))
}

#[cfg(test)]
mod tests {
    use super::*;

    const XML: &str = r#"<?xml version="1.0"?>
<clientConfig version="1.1"><emailProvider id="example.org">
 <incomingServer type="imap"><hostname>imap.example.org</hostname><port>143</port><socketType>STARTTLS</socketType><username>%EMAILLOCALPART%</username></incomingServer>
 <incomingServer type="imap"><hostname>imaps.example.org</hostname><port>993</port><socketType>SSL</socketType><username>%EMAILADDRESS%</username></incomingServer>
 <incomingServer type="pop3"><hostname>pop.example.org</hostname><port>995</port><socketType>SSL</socketType></incomingServer>
 <outgoingServer type="smtp"><hostname>smtp.example.org</hostname><port>587</port><socketType>STARTTLS</socketType><username>%EMAILADDRESS%</username></outgoingServer>
</emailProvider></clientConfig>"#;

    #[test]
    fn parses_and_prefers_implicit_tls() {
        let c = parse_autoconfig(XML, "bob@example.org").unwrap();
        assert_eq!(c.imap_host, "imaps.example.org");
        assert_eq!(c.imap_port, 993);
        assert_eq!(c.imap_security, Security::Tls);
        assert_eq!(c.smtp_port, 587);
        assert_eq!(c.smtp_security, Security::Starttls);
        assert_eq!(c.username, "bob@example.org");
    }

    #[test]
    fn local_part_placeholder_expands() {
        let xml = XML.replace("imaps.example.org", "x.example.org").replace("<username>%EMAILADDRESS%</username></incomingServer>\n <incomingServer type=\"pop3\">", "<username>%EMAILLOCALPART%</username></incomingServer>\n <incomingServer type=\"pop3\">");
        let c = parse_autoconfig(&xml, "bob@example.org").unwrap();
        assert_eq!(c.username, "bob");
    }

    #[test]
    fn rejects_plaintext_only_and_garbage() {
        let plain = XML.replace("SSL", "plain").replace("STARTTLS", "plain");
        assert!(parse_autoconfig(&plain, "a@example.org").is_err());
        assert!(parse_autoconfig("<nope", "a@example.org").is_err());
    }

    #[test]
    fn dtd_is_refused() {
        let evil = "<?xml version=\"1.0\"?><!DOCTYPE x [<!ENTITY a \"b\">]><clientConfig/>";
        assert!(parse_autoconfig(evil, "a@example.org").is_err());
    }

    #[test]
    fn guess_uses_domain() {
        let g = guess("a@example.org", "example.org");
        assert_eq!(g.config.imap_host, "imap.example.org");
        assert_eq!(g.source, ConfigSource::Guess);
    }
}
