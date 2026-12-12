//! HTML sanitization (ammonia) plus remote-content rewriting.
//!
//! Guarantees on the output:
//! - no scripts, styles blocks, forms, iframes, objects, event-handler attributes, `<base>`, `<meta>`;
//! - `<a href>` limited to http, https, mailto, tel; links get `rel="noopener noreferrer"`;
//! - remote `img src`, `srcset`, `background` and CSS `url()` are replaced with a placeholder (and
//!   counted) unless `allow_remote` is set;
//! - `cid:` images are resolved to `data:` URLs from the message's own inline attachments.

use ammonia::{Builder, UrlRelative};
use once_cell::sync::Lazy;
use regex::Regex;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;

/// Transparent 1x1 GIF used in place of blocked images.
pub const BLOCKED_PLACEHOLDER: &str =
    "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

static CSS_URL: Lazy<Regex> =
    Lazy::new(|| Regex::new(r#"(?i)url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)"#).unwrap());
static CSS_DANGEROUS: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)@import[^;]*;?|expression\s*\([^)]*\)|behaviou?r\s*:[^;]*;?|-moz-binding\s*:[^;]*;?").unwrap()
});

#[derive(Debug, Clone, Default)]
pub struct SanitizeOptions {
    pub allow_remote: bool,
    /// Content-ID (without angle brackets, lowercase) -> (mime type, bytes).
    pub cid_images: HashMap<String, (String, Vec<u8>)>,
}

#[derive(Debug, Clone)]
pub struct Sanitized {
    pub html: String,
    pub remote_blocked: u32,
}

const SAFE_IMAGE_TYPES: [&str; 6] = ["png", "jpeg", "jpg", "gif", "webp", "bmp"];

fn is_safe_data_image(v: &str) -> bool {
    let lower = v.trim().to_ascii_lowercase();
    lower
        .strip_prefix("data:image/")
        .and_then(|rest| rest.split([';', ',']).next())
        .is_some_and(|t| SAFE_IMAGE_TYPES.contains(&t))
}

fn is_remote(v: &str) -> bool {
    let l = v.trim().to_ascii_lowercase();
    l.starts_with("http://") || l.starts_with("https://") || l.starts_with("//") || l.starts_with("ftp:")
}

fn clean_css(value: &str, allow_remote: bool, blocked: &AtomicU32) -> String {
    let no_danger = CSS_DANGEROUS.replace_all(value, "");
    CSS_URL
        .replace_all(&no_danger, |caps: &regex::Captures| {
            let url = caps.get(1).or(caps.get(2)).or(caps.get(3)).map_or("", |m| m.as_str()).trim();
            if is_safe_data_image(url) {
                caps[0].to_string()
            } else if is_remote(url) {
                if allow_remote && !url.starts_with("ftp:") {
                    caps[0].to_string()
                } else {
                    blocked.fetch_add(1, Ordering::Relaxed);
                    "none".to_string()
                }
            } else {
                "none".to_string()
            }
        })
        .into_owned()
}

fn data_url(mime: &str, bytes: &[u8]) -> Option<String> {
    use base64::Engine;
    let sub = mime.to_ascii_lowercase();
    let sub = sub.strip_prefix("image/")?;
    if !SAFE_IMAGE_TYPES.contains(&sub) {
        return None; // e.g. image/svg+xml is never inlined
    }
    Some(format!("data:image/{sub};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
}

pub fn sanitize_html(input: &str, opts: &SanitizeOptions) -> Sanitized {
    let blocked = Arc::new(AtomicU32::new(0));
    let allow_remote = opts.allow_remote;
    let cids: Arc<HashMap<String, String>> = Arc::new(
        opts.cid_images
            .iter()
            .filter_map(|(k, (mime, bytes))| data_url(mime, bytes).map(|u| (k.to_ascii_lowercase(), u)))
            .collect(),
    );

    let b2 = blocked.clone();
    let mut builder = Builder::default();
    builder
        .add_generic_attributes(["style", "dir", "align", "bgcolor"])
        .add_tag_attributes("img", ["srcset"])
        .add_tag_attributes("table", ["background", "style"])
        .add_tag_attributes("td", ["background"])
        .add_tag_attributes("th", ["background"])
        .add_tag_attributes("font", ["color", "size", "face"])
        .set_tag_attribute_value("a", "target", "_blank")
        .add_tags(["center", "font", "section", "article", "header", "footer", "figure", "figcaption", "small", "mark", "s"])
        .url_schemes(HashSet::from(["http", "https", "mailto", "tel", "data", "cid"]))
        .url_relative(UrlRelative::PassThrough)
        .link_rel(Some("noopener noreferrer"))
        .attribute_filter(move |element, attr, value| -> Option<Cow<'_, str>> {
            match (element, attr) {
                ("img", "src") => {
                    let v = value.trim();
                    let lower = v.to_ascii_lowercase();
                    if let Some(cid) = lower.strip_prefix("cid:") {
                        let key = cid.trim().trim_matches(['<', '>']);
                        return Some(Cow::Owned(
                            cids.get(key).cloned().unwrap_or_else(|| BLOCKED_PLACEHOLDER.to_string()),
                        ));
                    }
                    if lower.starts_with("data:") {
                        return is_safe_data_image(v).then(|| Cow::Owned(v.to_string()));
                    }
                    if is_remote(v) {
                        if allow_remote && !lower.starts_with("ftp:") {
                            let fixed = if let Some(rest) = v.strip_prefix("//") { format!("https://{rest}") } else { v.to_string() };
                            return Some(Cow::Owned(fixed));
                        }
                        b2.fetch_add(1, Ordering::Relaxed);
                        return Some(Cow::Borrowed(BLOCKED_PLACEHOLDER));
                    }
                    None
                }
                ("img", "srcset") => {
                    if allow_remote && !value.to_ascii_lowercase().contains("data:") {
                        Some(Cow::Borrowed(value))
                    } else {
                        if !value.trim().is_empty() {
                            b2.fetch_add(1, Ordering::Relaxed);
                        }
                        None
                    }
                }
                (_, "background") => {
                    if is_remote(value) {
                        if allow_remote {
                            return Some(Cow::Borrowed(value));
                        }
                        b2.fetch_add(1, Ordering::Relaxed);
                    }
                    None
                }
                (_, "style") => Some(Cow::Owned(clean_css(value, allow_remote, &b2))),
                ("a", "href") => {
                    let l = value.trim().to_ascii_lowercase();
                    (l.starts_with("http://") || l.starts_with("https://") || l.starts_with("mailto:") || l.starts_with("tel:"))
                        .then_some(Cow::Borrowed(value))
                }
                _ => Some(Cow::Borrowed(value)),
            }
        });
    let html = builder.clean(input).to_string();
    Sanitized { html, remote_blocked: blocked.load(Ordering::Relaxed) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(html: &str) -> Sanitized {
        sanitize_html(html, &SanitizeOptions::default())
    }

    #[test]
    fn strips_scripts_forms_handlers_and_embeds() {
        let out = s(r#"<p onclick="x()">hi</p><script>alert(1)</script><form action="//evil"><input name=a></form>
            <iframe src="https://evil"></iframe><object data="x"></object><embed src="x"><style>p{color:red}</style>
            <base href="https://evil/"><meta http-equiv="refresh" content="0;url=https://evil"><link rel="stylesheet" href="https://evil/x.css">"#)
        .html;
        for bad in ["script", "onclick", "<form", "<input", "iframe", "object", "embed", "<style", "<base", "<meta", "<link", "alert", "evil"] {
            assert!(!out.contains(bad), "{bad} survived: {out}");
        }
        assert!(out.contains("hi"));
    }

    #[test]
    fn blocks_and_counts_remote_images() {
        let r = s(r#"<img src="https://t.example/p.gif" width=1><img src="http://t.example/a.png"><img src="//t.example/b.png">"#);
        assert_eq!(r.remote_blocked, 3);
        assert!(!r.html.contains("t.example"));
        assert!(r.html.contains("data:image/gif"));
    }

    #[test]
    fn blocks_srcset_background_and_css_urls() {
        let r = s(r#"<img srcset="https://a/x.png 1x, https://a/y.png 2x"><table background="https://a/bg.png"><tr><td style="background:url('https://a/c.png') no-repeat;color:red">x</td></tr></table>
            <div style="background-image:url(https://a/d.png)">y</div>"#);
        assert_eq!(r.remote_blocked, 4, "{}", r.html);
        assert!(!r.html.contains("https://a/"));
        assert!(r.html.contains("color:red"));
    }

    #[test]
    fn allow_remote_keeps_https_images_only_for_this_call() {
        let r = sanitize_html(r#"<img src="https://t.example/p.png">"#, &SanitizeOptions { allow_remote: true, ..Default::default() });
        assert_eq!(r.remote_blocked, 0);
        assert!(r.html.contains("https://t.example/p.png"));
    }

    #[test]
    fn cid_images_become_data_urls_and_unknown_cids_are_blocked() {
        let mut opts = SanitizeOptions::default();
        opts.cid_images.insert("logo@x".into(), ("image/png".into(), vec![1, 2, 3]));
        let r = sanitize_html(r#"<img src="cid:logo@x"><img src="cid:other">"#, &opts);
        assert!(r.html.contains("data:image/png;base64,AQID"));
        assert!(r.html.contains(BLOCKED_PLACEHOLDER));
        assert_eq!(r.remote_blocked, 0);
    }

    #[test]
    fn svg_cid_is_never_inlined() {
        let mut opts = SanitizeOptions::default();
        opts.cid_images.insert("a".into(), ("image/svg+xml".into(), b"<svg onload=x>".to_vec()));
        let r = sanitize_html(r#"<img src="cid:a">"#, &opts);
        assert!(!r.html.contains("svg"));
    }

    #[test]
    fn dangerous_links_removed_and_rel_added() {
        let r = s(r#"<a href="javascript:alert(1)">a</a><a href="data:text/html,x">b</a><a href="https://ok.example/">c</a><a href="mailto:a@b.c">d</a>"#).html;
        assert!(!r.contains("javascript"));
        assert!(!r.contains("data:text"));
        assert!(r.contains(r#"href="https://ok.example/""#));
        assert!(r.contains("noopener noreferrer"));
        assert!(r.contains(r#"target="_blank""#), "{r}");
        assert!(r.contains("mailto:a@b.c"));
    }

    #[test]
    fn css_expressions_and_imports_removed() {
        let r = s(r#"<p style="width:expression(alert(1));color:blue;behavior:url(x.htc)">x</p>"#).html;
        assert!(!r.contains("expression"));
        assert!(!r.contains("behavior"));
        assert!(r.contains("blue"));
    }

    #[test]
    fn unsafe_data_image_dropped() {
        let r = s(r#"<img src="data:text/html;base64,PHNjcmlwdD4=">"#).html;
        assert!(!r.contains("data:text"));
    }
}
