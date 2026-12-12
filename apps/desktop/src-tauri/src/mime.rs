//! MIME parsing (mail-parser) and building (mail-builder).

use crate::error::{AppError, AppResult};
use crate::types::{Address, Draft};
use mail_builder::headers::address::Address as BAddress;
use mail_builder::headers::message_id::MessageId as BMessageId;
use mail_builder::MessageBuilder;
use mail_parser::{HeaderValue, MessageParser, MimeHeaders, PartType};

#[derive(Debug, Clone, Default)]
pub struct ParsedHeaders {
    pub from: Vec<Address>,
    pub to: Vec<Address>,
    pub cc: Vec<Address>,
    pub bcc: Vec<Address>,
    pub reply_to: Vec<Address>,
    pub subject: String,
    /// Unix timestamp (seconds).
    pub date: Option<i64>,
    pub message_id: Option<String>,
    pub in_reply_to: Option<String>,
    pub references: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct ParsedAttachment {
    /// Ordinal among `Message::attachments()`; stable for a given raw message.
    pub index: usize,
    pub filename: String,
    pub mime_type: String,
    pub size: usize,
    pub inline: bool,
    pub content_id: Option<String>,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone, Default)]
pub struct ParsedBody {
    pub text: Option<String>,
    pub html: Option<String>,
    pub attachments: Vec<ParsedAttachment>,
}

fn addrs(a: Option<&mail_parser::Address>) -> Vec<Address> {
    a.map(|a| {
        a.iter()
            .filter_map(|x| {
                let email = x.address()?.trim().to_string();
                if email.is_empty() {
                    return None;
                }
                Some(Address { name: x.name().map(|n| n.trim().to_string()).filter(|n| !n.is_empty()), email })
            })
            .collect()
    })
    .unwrap_or_default()
}

fn id_list(h: &HeaderValue) -> Vec<String> {
    match h {
        HeaderValue::Text(t) => vec![t.to_string()],
        HeaderValue::TextList(l) => l.iter().map(|s| s.to_string()).collect(),
        _ => vec![],
    }
}

pub fn parse_headers(raw: &[u8]) -> ParsedHeaders {
    let Some(m) = MessageParser::default().parse_headers(raw) else {
        return ParsedHeaders::default();
    };
    ParsedHeaders {
        from: addrs(m.from()),
        to: addrs(m.to()),
        cc: addrs(m.cc()),
        bcc: addrs(m.bcc()),
        reply_to: addrs(m.reply_to()),
        subject: m.subject().unwrap_or("").trim().to_string(),
        date: m.date().map(|d| d.to_timestamp()),
        message_id: m.message_id().map(str::to_string),
        in_reply_to: id_list(m.in_reply_to()).into_iter().next(),
        references: id_list(m.references()),
    }
}

pub fn parse_body(raw: &[u8]) -> AppResult<ParsedBody> {
    let m = MessageParser::default().parse(raw).ok_or_else(|| AppError::server("unparseable message"))?;
    let text = m.body_text(0).map(|t| t.to_string()).filter(|t| !t.trim().is_empty());
    let html = m.body_html(0).map(|t| t.to_string()).filter(|t| !t.trim().is_empty());
    let mut attachments = Vec::new();
    for (i, part) in m.attachments().enumerate() {
        let data: Vec<u8> = match &part.body {
            PartType::Text(t) | PartType::Html(t) => t.as_bytes().to_vec(),
            PartType::Binary(b) | PartType::InlineBinary(b) => b.to_vec(),
            PartType::Message(inner) => inner.raw_message().to_vec(),
            PartType::Multipart(_) => continue,
        };
        let ct = part.content_type();
        let mime_type = ct
            .map(|c| format!("{}/{}", c.ctype(), c.subtype().unwrap_or("octet-stream")))
            .unwrap_or_else(|| "application/octet-stream".into())
            .to_ascii_lowercase();
        let disp_inline = part.content_disposition().is_some_and(|d| d.ctype().eq_ignore_ascii_case("inline"));
        let content_id = part.content_id().map(|c| c.trim().trim_matches(['<', '>']).to_ascii_lowercase());
        let filename = part
            .attachment_name()
            .map(str::to_string)
            .unwrap_or_else(|| format!("attachment-{}", i + 1));
        attachments.push(ParsedAttachment {
            index: i,
            filename,
            mime_type,
            size: data.len(),
            inline: (disp_inline || content_id.is_some()) && part.attachment_name().is_none() || (content_id.is_some() && disp_inline),
            content_id,
            data,
        });
    }
    Ok(ParsedBody { text, html, attachments })
}

pub fn make_snippet(text: &str) -> String {
    let collapsed: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.chars().take(180).collect()
}

// ---- building ----

fn check_header_text(label: &str, s: &str) -> AppResult<()> {
    if s.chars().any(|c| c.is_control()) {
        return Err(AppError::invalid(format!("{label} contains control characters")));
    }
    Ok(())
}

pub fn check_address(a: &Address) -> AppResult<()> {
    check_header_text("address", &a.email)?;
    if let Some(n) = &a.name {
        check_header_text("display name", n)?;
    }
    let e = a.email.trim();
    let ok = e.matches('@').count() == 1
        && !e.starts_with('@')
        && !e.ends_with('@')
        && !e.contains(char::is_whitespace)
        && !e.contains(['<', '>', ',', ';', '"']);
    if !ok {
        return Err(AppError::invalid(format!("invalid email address: {e}")));
    }
    Ok(())
}

fn baddr(list: &[Address]) -> BAddress<'static> {
    BAddress::new_list(
        list.iter()
            .map(|a| BAddress::new_address(a.name.clone().filter(|n| !n.trim().is_empty()), a.email.trim().to_string()))
            .collect(),
    )
}

pub struct BuildInput<'a> {
    pub draft: &'a Draft,
    pub from: Address,
    pub message_id: String,
    pub in_reply_to: Option<String>,
    pub references: Vec<String>,
    /// (filename, mime type, bytes)
    pub attachments: Vec<(String, String, Vec<u8>)>,
    pub include_bcc: bool,
    pub is_draft: bool,
}

pub fn build_message(inp: &BuildInput) -> AppResult<Vec<u8>> {
    let d = inp.draft;
    check_header_text("subject", &d.subject)?;
    check_address(&inp.from)?;
    for a in d.to.iter().chain(&d.cc).chain(&d.bcc) {
        check_address(a)?;
    }
    let mut b = MessageBuilder::new()
        .from(BAddress::new_address(inp.from.name.clone(), inp.from.email.clone()))
        .subject(d.subject.clone())
        .message_id(inp.message_id.trim_matches(['<', '>']).to_string())
        .date(chrono::Utc::now().timestamp() as u64);
    if !d.to.is_empty() {
        b = b.to(baddr(&d.to));
    }
    if !d.cc.is_empty() {
        b = b.cc(baddr(&d.cc));
    }
    if inp.include_bcc && !d.bcc.is_empty() {
        b = b.bcc(baddr(&d.bcc));
    }
    if let Some(r) = &inp.in_reply_to {
        b = b.in_reply_to(BMessageId::new(r.trim_matches(['<', '>']).to_string()));
    }
    if !inp.references.is_empty() {
        b = b.references(BMessageId::from(
            inp.references.iter().map(|r| r.trim_matches(['<', '>']).to_string()).collect::<Vec<_>>(),
        ));
    }
    b = b.header("X-Mailer", mail_builder::headers::raw::Raw::new("unlisted Mail"));
    b = b.text_body(d.text.clone());
    if let Some(h) = d.html.as_ref().filter(|h| !h.trim().is_empty()) {
        b = b.html_body(h.clone());
    }
    for (name, mime, data) in &inp.attachments {
        check_header_text("attachment name", name)?;
        b = b.attachment(mime.clone(), name.clone(), data.clone());
    }
    let _ = inp.is_draft;
    b.write_to_vec().map_err(|e| AppError::internal(format!("mime build: {e}")))
}

pub fn guess_mime(filename: &str) -> &'static str {
    let ext = filename.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "txt" | "log" => "text/plain",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "zip" => "application/zip",
        "json" => "application/json",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn addr(n: Option<&str>, e: &str) -> Address {
        Address { name: n.map(str::to_string), email: e.to_string() }
    }

    fn draft() -> Draft {
        Draft {
            id: None,
            account_id: "a".into(),
            to: vec![addr(Some("Bob B"), "bob@example.org")],
            cc: vec![addr(None, "cc@example.org")],
            bcc: vec![addr(None, "hidden@example.org")],
            subject: "Héllo wörld".into(),
            html: Some("<p>hi <b>there</b></p>".into()),
            text: "hi there".into(),
            in_reply_to: None,
            forward_of: None,
            attachments: vec![],
        }
    }

    fn build(include_bcc: bool) -> Vec<u8> {
        build_message(&BuildInput {
            draft: &draft(),
            from: addr(Some("Alice"), "alice@example.com"),
            message_id: "<abc@example.com>".into(),
            in_reply_to: Some("<parent@example.org>".into()),
            references: vec!["<root@example.org>".into(), "<parent@example.org>".into()],
            attachments: vec![("note.txt".into(), "text/plain".into(), b"attached!".to_vec())],
            include_bcc,
            is_draft: false,
        })
        .unwrap()
    }

    #[test]
    fn build_then_parse_round_trip() {
        let raw = build(true);
        let h = parse_headers(&raw);
        assert_eq!(h.subject, "Héllo wörld");
        assert_eq!(h.from[0].email, "alice@example.com");
        assert_eq!(h.to[0].name.as_deref(), Some("Bob B"));
        assert_eq!(h.bcc[0].email, "hidden@example.org");
        assert_eq!(h.message_id.as_deref(), Some("abc@example.com"));
        assert_eq!(h.in_reply_to.as_deref(), Some("parent@example.org"));
        assert_eq!(h.references, vec!["root@example.org", "parent@example.org"]);
        let body = parse_body(&raw).unwrap();
        assert_eq!(body.text.as_deref().map(str::trim), Some("hi there"));
        assert!(body.html.unwrap().contains("<b>there</b>"));
        assert_eq!(body.attachments.len(), 1);
        assert_eq!(body.attachments[0].filename, "note.txt");
        assert_eq!(body.attachments[0].data, b"attached!");
    }

    #[test]
    fn bcc_is_omitted_when_not_requested() {
        let raw = build(false);
        assert!(!String::from_utf8_lossy(&raw).to_ascii_lowercase().contains("hidden@example.org"));
    }

    #[test]
    fn header_injection_rejected() {
        let mut d = draft();
        d.subject = "x\r\nBcc: evil@example.org".into();
        let r = build_message(&BuildInput {
            draft: &d, from: addr(None, "a@b.c"), message_id: "x@y".into(), in_reply_to: None,
            references: vec![], attachments: vec![], include_bcc: true, is_draft: false,
        });
        assert!(r.is_err());
        assert!(check_address(&addr(None, "a@b.c\r\nBcc: x@y.z")).is_err());
        assert!(check_address(&addr(None, "not-an-address")).is_err());
        assert!(check_address(&addr(None, "ok@example.org")).is_ok());
    }

    #[test]
    fn parses_inline_cid_image_and_flags_inline() {
        let raw = b"From: a@b.c\r\nTo: d@e.f\r\nSubject: s\r\nMIME-Version: 1.0\r\nContent-Type: multipart/related; boundary=B\r\n\r\n--B\r\nContent-Type: text/html\r\n\r\n<img src=\"cid:pic1\">\r\n--B\r\nContent-Type: image/png\r\nContent-ID: <PIC1>\r\nContent-Disposition: inline\r\nContent-Transfer-Encoding: base64\r\n\r\nAQID\r\n--B--\r\n";
        let b = parse_body(raw).unwrap();
        assert_eq!(b.attachments.len(), 1);
        assert!(b.attachments[0].inline);
        assert_eq!(b.attachments[0].content_id.as_deref(), Some("pic1"));
        assert_eq!(b.attachments[0].data, vec![1, 2, 3]);
    }

    #[test]
    fn snippet_collapses_whitespace_and_truncates() {
        assert_eq!(make_snippet("a \n\n b\t c"), "a b c");
        assert_eq!(make_snippet(&"x".repeat(500)).len(), 180);
    }
}

/// Subject without reply/forward prefixes, lowercase, whitespace collapsed (thread fallback).
pub fn normalize_subject(s: &str) -> String {
    let mut cur = s.trim().to_string();
    loop {
        let lower = cur.to_ascii_lowercase();
        let stripped = ["re:", "fwd:", "fw:", "aw:", "sv:", "r:", "i:"]
            .iter()
            .find_map(|p| lower.strip_prefix(p).map(|_| cur[p.len()..].trim_start().to_string()));
        match stripped {
            Some(n) => cur = n,
            None => break,
        }
    }
    cur.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// True when the subject starts with a reply/forward prefix.
pub fn is_reply_subject(s: &str) -> bool {
    normalize_subject(s) != s.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

#[cfg(test)]
mod subject_tests {
    use super::*;
    #[test]
    fn normalizes_subjects() {
        assert_eq!(normalize_subject("RE: Re:  Fwd: Hello   World"), "hello world");
        assert_eq!(normalize_subject("Hello"), "hello");
        assert!(is_reply_subject("Re: x"));
        assert!(!is_reply_subject("Real news"));
    }
}
