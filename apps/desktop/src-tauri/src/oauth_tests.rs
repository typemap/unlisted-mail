//! OAuth tests: pure units (PKCE, URLs, loopback parsing, token and ID token checks, XOAUTH2, refresh
//! scheduling) and the whole browser flow against a fake provider (authorization is "approved" by a test
//! task that plays the browser; the token endpoint is a local axum server). Real Google/Microsoft are not
//! contacted.

use super::*;
use crate::events::EventSink;
use crate::secrets::MemoryStore;
use crate::service::Mail;
use crate::store::Store;
use crate::types::{AccountStatus, AuthKind};
use crate::unlisted::api::ApiConfig;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::Router;

const RFC7636_VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const RFC7636_CHALLENGE: &str = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const CLIENT_ID: &str = "client-123.apps.test";

fn google_cfg(base: &str) -> ProviderConfig {
    let mut c = Registry::from_client_ids(&ClientIds {
        google_id: Some(CLIENT_ID.into()),
        google_secret: Some("shh".into()),
        microsoft_id: None,
    })
    .google
    .unwrap();
    c.auth_url = format!("{base}/auth");
    c.token_url = format!("{base}/token");
    // never talk to the real IMAP/SMTP servers from tests
    c.server.imap_host = "127.0.0.1".into();
    c.server.imap_port = 1;
    c.server.smtp_host = "127.0.0.1".into();
    c.server.smtp_port = 1;
    c
}

fn jwt(claims: serde_json::Value) -> String {
    let enc = |v: &[u8]| URL_SAFE_NO_PAD.encode(v);
    format!("{}.{}.{}", enc(br#"{"alg":"RS256"}"#), enc(claims.to_string().as_bytes()), enc(b"sig"))
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

fn good_claims(nonce: &str) -> serde_json::Value {
    serde_json::json!({
        "iss": "https://accounts.google.com", "aud": CLIENT_ID, "exp": now() + 3600,
        "nonce": nonce, "email": "Alice@Gmail.com", "email_verified": true
    })
}

// ---------------------------------------------------------------- units

#[test]
fn pkce_matches_rfc7636_vector_and_is_url_safe() {
    assert_eq!(challenge_for(RFC7636_VERIFIER), RFC7636_CHALLENGE);
    let p = Pkce::generate();
    assert_eq!(p.verifier.len(), 43);
    assert_eq!(p.challenge, challenge_for(&p.verifier));
    assert!(p.verifier.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
    assert_ne!(Pkce::generate().verifier, p.verifier);
    assert!(!format!("{p:?}").contains(&p.verifier));
}

#[test]
fn auth_url_has_every_required_parameter() {
    let cfg = google_cfg("https://example.test");
    let u = build_auth_url(&cfg, "http://127.0.0.1:5555/", "st", "no", "chal", Some("a@gmail.com")).unwrap();
    let url = url::Url::parse(&u).unwrap();
    assert_eq!(url.path(), "/auth");
    let q: HashMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(q["client_id"], CLIENT_ID);
    assert_eq!(q["redirect_uri"], "http://127.0.0.1:5555/");
    assert_eq!(q["response_type"], "code");
    assert_eq!(q["scope"], "https://mail.google.com/ openid email profile");
    assert_eq!(q["state"], "st");
    assert_eq!(q["nonce"], "no");
    assert_eq!(q["code_challenge"], "chal");
    assert_eq!(q["code_challenge_method"], "S256");
    assert_eq!(q["access_type"], "offline");
    assert_eq!(q["prompt"], "consent");
    assert_eq!(q["login_hint"], "a@gmail.com");
    assert!(!q.contains_key("client_secret") && !q.contains_key("code_verifier"));
    let no_hint = build_auth_url(&cfg, "http://127.0.0.1:1/", "s", "n", "c", None).unwrap();
    assert!(!no_hint.contains("login_hint"));
}

#[test]
fn compiled_registry_endpoints_and_microsoft_tenants() {
    let reg = Registry::from_client_ids(&ClientIds { google_id: Some("g".into()), google_secret: None, microsoft_id: Some("m".into()) });
    let g = reg.get(OAuthProvider::Google, None).unwrap();
    assert_eq!(g.auth_url, "https://accounts.google.com/o/oauth2/v2/auth");
    assert_eq!(g.token_url, "https://oauth2.googleapis.com/token");
    assert_eq!((g.server.imap_host.as_str(), g.server.imap_port), ("imap.gmail.com", 993));
    assert_eq!((g.server.smtp_host.as_str(), g.server.smtp_port, g.server.smtp_security), ("smtp.gmail.com", 465, Security::Tls));
    let consumer = reg.get(OAuthProvider::Microsoft, Some("me@hotmail.com")).unwrap();
    assert_eq!(consumer.token_url, "https://login.microsoftonline.com/consumers/oauth2/v2.0/token");
    let work = reg.get(OAuthProvider::Microsoft, Some("me@contoso.com")).unwrap();
    assert!(work.auth_url.contains("/common/"));
    assert!(consumer.scopes.contains("IMAP.AccessAsUser.All") && consumer.scopes.contains("offline_access"));
    assert_eq!((consumer.server.smtp_host.as_str(), consumer.server.smtp_port, consumer.server.smtp_security), ("smtp-mail.outlook.com", 587, Security::Starttls));
    assert!(consumer.issuer_ok("https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0"));
    assert!(!consumer.issuer_ok("https://evil.example/9188/v2.0"));
    let none = Registry::from_client_ids(&ClientIds::default());
    assert!(none.get(OAuthProvider::Google, None).is_none() && !none.available(OAuthProvider::Microsoft));
}

#[test]
fn provider_detection_by_domain() {
    assert_eq!(provider_for_email("a@gmail.com"), Some(OAuthProvider::Google));
    assert_eq!(provider_for_email("a@GoogleMail.com"), Some(OAuthProvider::Google));
    for d in ["outlook.com", "hotmail.com", "live.com", "msn.com"] {
        assert_eq!(provider_for_email(&format!("a@{d}")), Some(OAuthProvider::Microsoft), "{d}");
    }
    assert_eq!(provider_for_email("a@yahoo.com"), None);
    assert_eq!(provider_for_email("nope"), None);
}

const HOST: &str = "Host: 127.0.0.1:4000\r\n\r\n";

#[test]
fn callback_parsing() {
    let ok = format!("GET /?code=4%2Fabc&state=S1&scope=x HTTP/1.1\r\n{HOST}");
    assert_eq!(parse_callback(&ok, 4000, "S1"), Callback::Code("4/abc".into()));
    // wrong state is never trusted, with or without a code / error
    assert_eq!(parse_callback(&format!("GET /?code=c&state=nope HTTP/1.1\r\n{HOST}"), 4000, "S1"), Callback::Ignore(400));
    assert_eq!(parse_callback(&format!("GET /?code=c HTTP/1.1\r\n{HOST}"), 4000, "S1"), Callback::Ignore(400));
    assert_eq!(parse_callback(&format!("GET /?error=access_denied&state=nope HTTP/1.1\r\n{HOST}"), 4000, "S1"), Callback::Ignore(400));
    // user refusal
    assert_eq!(parse_callback(&format!("GET /?error=access_denied&state=S1 HTTP/1.1\r\n{HOST}"), 4000, "S1"), Callback::Error("access_denied".into()));
    // exact path only
    assert_eq!(parse_callback(&format!("GET /callback?code=c&state=S1 HTTP/1.1\r\n{HOST}"), 4000, "S1"), Callback::Ignore(404));
    assert_eq!(parse_callback(&format!("GET /x/?code=c&state=S1 HTTP/1.1\r\n{HOST}"), 4000, "S1"), Callback::Ignore(404));
    // method, host header (DNS rebinding), missing code
    assert_eq!(parse_callback(&format!("POST /?code=c&state=S1 HTTP/1.1\r\n{HOST}"), 4000, "S1"), Callback::Ignore(405));
    assert_eq!(parse_callback("GET /?code=c&state=S1 HTTP/1.1\r\nHost: evil.example:4000\r\n\r\n", 4000, "S1"), Callback::Ignore(400));
    assert_eq!(parse_callback("GET /?code=c&state=S1 HTTP/1.1\r\n\r\n", 4000, "S1"), Callback::Ignore(400));
    assert_eq!(parse_callback(&format!("GET /?state=S1 HTTP/1.1\r\n{HOST}"), 4000, "S1"), Callback::Ignore(400));
    assert_eq!(parse_callback("garbage", 4000, "S1"), Callback::Ignore(405));
}

#[test]
fn callback_errors_map_to_codes() {
    assert_eq!(callback_error("access_denied").code, ErrorCode::OauthDenied);
    assert_eq!(callback_error("server_error").code, ErrorCode::Server);
    assert!(!callback_error("<script>alert(1)</script>").message.contains("script"));
}

#[test]
fn token_response_parsing() {
    let t = parse_token_response(
        200,
        r#"{"access_token":"at","refresh_token":"rt","expires_in":3599,"id_token":"i.d.t","token_type":"Bearer"}"#,
        false,
    )
    .unwrap();
    assert_eq!((t.access_token.as_str(), t.refresh_token.as_deref()), ("at", Some("rt")));
    assert_eq!(t.expires_in, Duration::from_secs(3599));
    assert!(!format!("{t:?}").contains("at\"") && !format!("{t:?}").contains("rt"));
    let no_refresh = parse_token_response(200, r#"{"access_token":"at","expires_in":"120"}"#, true).unwrap();
    assert!(no_refresh.refresh_token.is_none());
    assert_eq!(no_refresh.expires_in, Duration::from_secs(120));
    // invalid_grant: auth failure on refresh, plain server error on code exchange
    let body = r#"{"error":"invalid_grant","error_description":"Token has been expired or revoked."}"#;
    assert_eq!(parse_token_response(400, body, true).unwrap_err().code, ErrorCode::AuthFailed);
    assert_eq!(parse_token_response(400, body, false).unwrap_err().code, ErrorCode::Server);
    assert_eq!(parse_token_response(401, r#"{"error":"invalid_client"}"#, false).unwrap_err().code, ErrorCode::Server);
    assert!(parse_token_response(200, "<html>", false).is_err());
    assert!(parse_token_response(200, r#"{"expires_in":5}"#, false).is_err());
    assert!(parse_token_response(500, r#"{}"#, false).is_err());
}

#[test]
fn id_token_claim_checks() {
    let cfg = google_cfg("https://example.test");
    let ok = |c: serde_json::Value| verify_id_token(&jwt(c), &cfg, "N", now());
    assert_eq!(ok(good_claims("N")).unwrap(), "alice@gmail.com");
    let with = |k: &str, v: serde_json::Value| {
        let mut c = good_claims("N");
        c[k] = v;
        c
    };
    assert!(ok(with("iss", "https://evil.example".into())).is_err(), "issuer");
    assert!(ok(with("iss", "accounts.google.com".into())).is_ok(), "bare google issuer is allowed");
    assert!(ok(with("aud", "other-client".into())).is_err(), "audience");
    assert!(ok(with("aud", serde_json::json!(["x", CLIENT_ID]))).is_ok(), "audience list");
    assert!(ok(with("exp", (now() - 5).into())).is_err(), "expired");
    assert!(ok(with("nonce", "other".into())).is_err(), "nonce");
    assert!(ok(with("email_verified", false.into())).is_err(), "unverified");
    assert!(ok(with("email_verified", "true".into())).is_ok(), "string true");
    assert!(ok(with("email", "not an address".into())).is_err());
    let mut no_nonce = good_claims("N");
    no_nonce.as_object_mut().unwrap().remove("nonce");
    assert!(ok(no_nonce).is_err());
    assert!(verify_id_token("a.b", &cfg, "N", now()).is_err());
    assert!(verify_id_token("a.!!!.c", &cfg, "N", now()).is_err());
    // Microsoft: tenant issuer, preferred_username fallback, no email_verified claim
    let ms = Registry::from_client_ids(&ClientIds { google_id: None, google_secret: None, microsoft_id: Some("ms-client".into()) }).microsoft.unwrap();
    let c = serde_json::json!({
        "iss": "https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0", "aud": "ms-client",
        "exp": now() + 60, "nonce": "N", "preferred_username": "Bob@Hotmail.com"
    });
    assert_eq!(verify_id_token(&jwt(c), &ms, "N", now()).unwrap(), "bob@hotmail.com");
}

#[test]
fn xoauth2_wire_format() {
    assert_eq!(xoauth2_string("a@gmail.com", "ya29.tok").unwrap(), "user=a@gmail.com\x01auth=Bearer ya29.tok\x01\x01");
    assert!(xoauth2_string("a@gmail.com", "bad\x01token").is_err());
    assert!(xoauth2_string("a@gmail.com", "").is_err());
    assert!(xoauth2_string("a\x01@gmail.com", "t").is_err());
    let b64 = xoauth2_base64("someuser@example.com", "tok").unwrap();
    assert_eq!(STANDARD.decode(b64).unwrap(), b"user=someuser@example.com\x01auth=Bearer tok\x01\x01");
    // IMAP authenticator: initial response first, then empty replies to the error challenge
    use async_imap::Authenticator;
    let mut a = crate::imap::XOAuth2::new("a@gmail.com", "tok").unwrap();
    assert_eq!(a.process(b""), "user=a@gmail.com\x01auth=Bearer tok\x01\x01");
    assert_eq!(a.process(b"{\"status\":\"401\"}"), "");
}

#[test]
fn refresh_scheduling_margin() {
    assert!(needs_refresh(Duration::ZERO));
    assert!(needs_refresh(Duration::from_secs(59)));
    assert!(needs_refresh(Duration::from_secs(60)));
    assert!(!needs_refresh(Duration::from_secs(61)));
}

// ---------------------------------------------------------------- fake provider

#[derive(Default)]
struct Fake {
    /// recorded by the "browser" from the authorization URL
    challenge: String,
    nonce: String,
    redirect: String,
    state: String,
    /// token endpoint behaviour
    email: String,
    revoked: bool,
    refresh_calls: u32,
    exchange_calls: u32,
    last_form: HashMap<String, String>,
    omit_refresh_token: bool,
}

type Shared = Arc<Mutex<Fake>>;

fn form_of(body: &str) -> HashMap<String, String> {
    url::form_urlencoded::parse(body.as_bytes()).into_owned().collect()
}

async fn token_endpoint(State(fake): State<Shared>, body: String) -> Response {
    let form = form_of(&body);
    let mut f = fake.lock().unwrap();
    f.last_form = form.clone();
    let json = |status: u16, v: serde_json::Value| (StatusCode::from_u16(status).unwrap(), [("content-type", "application/json")], v.to_string()).into_response();
    if form.get("client_id").map(String::as_str) != Some(CLIENT_ID) || form.get("client_secret").map(String::as_str) != Some("shh") {
        return json(401, serde_json::json!({"error":"invalid_client"}));
    }
    match form.get("grant_type").map(String::as_str) {
        Some("authorization_code") => {
            f.exchange_calls += 1;
            let verifier_ok = form.get("code_verifier").is_some_and(|v| challenge_for(v) == f.challenge);
            if form.get("code").map(String::as_str) != Some("the-code") || !verifier_ok || form.get("redirect_uri") != Some(&f.redirect) {
                return json(400, serde_json::json!({"error":"invalid_grant"}));
            }
            let mut v = serde_json::json!({
                "access_token": "at-first", "expires_in": 3599, "token_type": "Bearer",
                "id_token": jwt(serde_json::json!({
                    "iss": "https://accounts.google.com", "aud": CLIENT_ID, "exp": now() + 3600,
                    "nonce": f.nonce, "email": f.email, "email_verified": true
                }))
            });
            if !f.omit_refresh_token {
                v["refresh_token"] = "rt-1".into();
            }
            json(200, v)
        }
        Some("refresh_token") => {
            f.refresh_calls += 1;
            if f.revoked || form.get("refresh_token").map(String::as_str).is_none_or(|t| !t.starts_with("rt-")) {
                return json(400, serde_json::json!({"error":"invalid_grant","error_description":"Token has been expired or revoked."}));
            }
            json(200, serde_json::json!({"access_token": format!("at-refreshed-{}", f.refresh_calls), "expires_in": 3599}))
        }
        _ => json(400, serde_json::json!({"error":"unsupported_grant_type"})),
    }
}

async fn start_fake() -> (String, Shared) {
    let fake: Shared = Arc::new(Mutex::new(Fake { email: "alice@gmail.com".into(), ..Default::default() }));
    let app = Router::new().route("/token", post(token_endpoint)).with_state(fake.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base, fake)
}

#[derive(Clone, Copy, PartialEq)]
enum Browser {
    Approve,
    Deny,
    /// first a forged redirect (wrong state), a stray path, then the real one
    NoisyThenApprove,
    /// opens the URL but never comes back
    Silent,
    Fail,
}

/// An opener that plays the browser: it parses the authorization URL, then calls the loopback redirect.
fn browser(fake: Shared, mode: Browser, opened: Arc<Mutex<Vec<String>>>) -> BrowserOpener {
    Arc::new(move |u: &str| {
        opened.lock().unwrap().push(u.to_string());
        if mode == Browser::Fail {
            return Err(AppError::internal("could not open the system browser"));
        }
        let url = url::Url::parse(u).unwrap();
        let q: HashMap<_, _> = url.query_pairs().into_owned().collect();
        {
            let mut f = fake.lock().unwrap();
            f.challenge = q["code_challenge"].clone();
            f.nonce = q["nonce"].clone();
            f.redirect = q["redirect_uri"].clone();
            f.state = q["state"].clone();
        }
        let redirect = q["redirect_uri"].clone();
        let state = q["state"].clone();
        if mode == Browser::Silent {
            return Ok(());
        }
        tokio::spawn(async move {
            let c = reqwest::Client::new();
            if mode == Browser::NoisyThenApprove {
                let r = c.get(format!("{redirect}?code=evil&state=forged")).send().await.unwrap();
                assert_eq!(r.status(), 400);
                let r = c.get(format!("{redirect}other?code=evil&state={state}")).send().await.unwrap();
                assert_eq!(r.status(), 404);
            }
            let target = if mode == Browser::Deny {
                format!("{redirect}?error=access_denied&state={state}")
            } else {
                format!("{redirect}?code=the-code&state={state}&scope=x")
            };
            let r = c.get(target).send().await.unwrap();
            let ct = r.headers().get("content-type").unwrap().to_str().unwrap().to_string();
            let csp = r.headers().get("content-security-policy").unwrap().to_str().unwrap().to_string();
            let page = r.text().await.unwrap();
            assert!(ct.starts_with("text/html"));
            assert!(csp.contains("default-src 'none'"));
            assert!(!page.contains("http://") && !page.contains("https://") && !page.contains("<script") && !page.contains("<link"), "page must be self-contained");
            if mode == Browser::Deny {
                assert!(page.contains("not completed"));
            } else {
                assert!(page.contains("Signed in"));
            }
        });
        Ok(())
    })
}

fn registry_for(base: &str) -> Registry {
    Registry { google: Some(google_cfg(base)), microsoft: None }
}

struct H {
    mail: Arc<Mail>,
    secrets: Arc<MemoryStore>,
    fake: Shared,
    opened: Arc<Mutex<Vec<String>>>,
}

async fn harness(mode: Browser, timeout: Duration) -> H {
    let (base, fake) = start_fake().await;
    let opened = Arc::new(Mutex::new(Vec::new()));
    let rt = OAuthRuntime::with_timeout(registry_for(&base), browser(fake.clone(), mode, opened.clone()), timeout);
    let store = Arc::new(Store::open_in_memory([9; 32]).unwrap());
    let secrets = Arc::new(MemoryStore::default());
    let sink: EventSink = Arc::new(|_| {});
    let api = ApiConfig::from_env();
    let temp = std::env::temp_dir().join(format!("um-oauth-{}", uuid::Uuid::new_v4()));
    let mail = Mail::with_oauth(store, secrets.clone(), sink, temp, api, rt);
    H { mail, secrets, fake, opened }
}

// ---------------------------------------------------------------- flow tests

#[tokio::test]
async fn full_flow_adds_an_oauth_account() {
    let h = harness(Browser::NoisyThenApprove, FLOW_TIMEOUT).await;
    let acc = h.mail.add_oauth_account(OAuthProvider::Google, Some("typed@example.org"), Some("Alice")).await.unwrap();
    // the address comes from the identity token, not from the hint
    assert_eq!(acc.email, "alice@gmail.com");
    assert_eq!(acc.auth, AuthKind::Oauth);
    assert_eq!(acc.provider, Provider::Gmail);
    assert_eq!(acc.display_name, "Alice");
    // refresh token in the credential store, under its own key; no password entry
    assert_eq!(h.secrets.get(&refresh_key(&acc.id)).unwrap().as_deref(), Some("rt-1"));
    assert!(h.secrets.get(&crate::secrets::account_key(&acc.id)).unwrap().is_none());
    // PKCE + client credentials reached the token endpoint, verifier hashes to the challenge sent to the browser
    {
    let f = h.fake.lock().unwrap();
    assert_eq!(f.exchange_calls, 1);
    assert_eq!(f.last_form["grant_type"], "authorization_code");
    assert_eq!(challenge_for(&f.last_form["code_verifier"]), f.challenge);
    let url = h.opened.lock().unwrap()[0].clone();
    assert!(url.contains("code_challenge_method=S256") && url.contains("login_hint=typed%40example.org"));
    assert!(!url.contains(&f.last_form["code_verifier"]), "the verifier never appears in the authorization URL");
    }
    // it is listed with the OAuth marker, and the same address cannot be added twice
    let listed = h.mail.list_accounts().unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].auth, AuthKind::Oauth);
    let again = h.mail.add_oauth_account(OAuthProvider::Google, None, None).await.unwrap_err();
    assert_eq!(again.code, ErrorCode::InvalidInput);
    // the first access token was seeded: no refresh call was needed
    assert_eq!(h.fake.lock().unwrap().refresh_calls, 0);
    // password updates are refused for OAuth accounts
    let e = h.mail.update_account(&acc.id, None, Some("pw"), None, None).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidInput);
    // removal deletes the refresh token
    h.mail.remove_account(&acc.id).await.unwrap();
    assert!(h.secrets.get(&refresh_key(&acc.id)).unwrap().is_none());
}

#[tokio::test]
async fn consent_refused_is_oauth_denied_and_nothing_is_stored() {
    let h = harness(Browser::Deny, FLOW_TIMEOUT).await;
    let e = h.mail.add_oauth_account(OAuthProvider::Google, None, None).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::OauthDenied);
    assert!(h.mail.list_accounts().unwrap().is_empty());
    assert_eq!(h.fake.lock().unwrap().exchange_calls, 0);
}

#[tokio::test]
async fn no_client_id_is_oauth_unavailable() {
    let (_, fake) = start_fake().await;
    let opened = Arc::new(Mutex::new(Vec::new()));
    let rt = OAuthRuntime::new(Registry::default(), browser(fake, Browser::Approve, opened.clone()));
    let store = Arc::new(Store::open_in_memory([9; 32]).unwrap());
    let mail = Mail::with_oauth(store, Arc::new(MemoryStore::default()), Arc::new(|_| {}), std::env::temp_dir().join("um-oauth-x"), ApiConfig::from_env(), rt);
    let e = mail.add_oauth_account(OAuthProvider::Google, None, None).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::OauthUnavailable);
    assert!(opened.lock().unwrap().is_empty(), "the browser is not opened without a client id");
    let d = mail.discover_config("someone@gmail.com").await.unwrap();
    assert_eq!(d.oauth, None, "oauth is null when no client id is compiled in");
}

#[tokio::test]
async fn discover_config_offers_oauth_only_with_a_client_id() {
    let h = harness(Browser::Approve, FLOW_TIMEOUT).await;
    assert_eq!(h.mail.discover_config("a@gmail.com").await.unwrap().oauth, Some(OAuthProvider::Google));
    assert_eq!(h.mail.discover_config("a@googlemail.com").await.unwrap().oauth, Some(OAuthProvider::Google));
    // Microsoft has no client id in this registry
    assert_eq!(h.mail.discover_config("a@hotmail.com").await.unwrap().oauth, None);
    assert_eq!(h.mail.discover_config("a@yahoo.com").await.unwrap().oauth, None);
}

#[tokio::test]
async fn browser_that_cannot_open_fails_cleanly() {
    let h = harness(Browser::Fail, FLOW_TIMEOUT).await;
    let e = h.mail.add_oauth_account(OAuthProvider::Google, None, None).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::Internal);
}

#[tokio::test]
async fn timeout_and_cancel_are_oauth_cancelled() {
    let h = harness(Browser::Silent, Duration::from_millis(250)).await;
    let e = h.mail.add_oauth_account(OAuthProvider::Google, None, None).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::OauthCancelled);
    assert!(e.message.contains("timed out"));

    let h = Arc::new(harness(Browser::Silent, FLOW_TIMEOUT).await);
    let m = h.mail.clone();
    let pending = tokio::spawn(async move { m.add_oauth_account(OAuthProvider::Google, None, None).await });
    tokio::time::sleep(Duration::from_millis(200)).await;
    h.mail.cancel_oauth();
    let e = pending.await.unwrap().unwrap_err();
    assert_eq!(e.code, ErrorCode::OauthCancelled);
    // the cancel slot is free again, and a stray cancel is harmless
    h.mail.cancel_oauth();

    // a newer sign-in replaces an older one
    let m1 = h.mail.clone();
    let first = tokio::spawn(async move { m1.add_oauth_account(OAuthProvider::Google, None, None).await });
    tokio::time::sleep(Duration::from_millis(200)).await;
    let m2 = h.mail.clone();
    let second = tokio::spawn(async move { m2.add_oauth_account(OAuthProvider::Google, None, None).await });
    assert_eq!(first.await.unwrap().unwrap_err().code, ErrorCode::OauthCancelled);
    h.mail.cancel_oauth();
    assert_eq!(second.await.unwrap().unwrap_err().code, ErrorCode::OauthCancelled);
}

#[tokio::test]
async fn missing_refresh_token_is_an_error_not_a_half_account() {
    let h = harness(Browser::Approve, FLOW_TIMEOUT).await;
    h.fake.lock().unwrap().omit_refresh_token = true;
    let e = h.mail.add_oauth_account(OAuthProvider::Google, None, None).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::Server);
    assert!(h.mail.list_accounts().unwrap().is_empty());
}

#[tokio::test]
async fn token_manager_refreshes_proactively_and_on_demand() {
    let (base, fake) = start_fake().await;
    let secrets = Arc::new(MemoryStore::default());
    secrets.set(&refresh_key("acc"), "rt-1").unwrap();
    let tm = TokenManager::new(http_client().unwrap(), google_cfg(&base), secrets.clone(), "acc");

    // nothing cached: refresh
    assert_eq!(tm.access_token().await.unwrap(), "at-refreshed-1");
    // cached and far from expiry: reused
    assert_eq!(tm.access_token().await.unwrap(), "at-refreshed-1");
    assert_eq!(fake.lock().unwrap().refresh_calls, 1);
    // within the 60 s margin: refreshed before use
    tm.seed("almost-expired", Duration::from_secs(30)).await;
    assert_eq!(tm.access_token().await.unwrap(), "at-refreshed-2");
    // comfortably valid seed is used as is
    tm.seed("seeded", Duration::from_secs(3000)).await;
    assert_eq!(tm.access_token().await.unwrap(), "seeded");
    assert_eq!(fake.lock().unwrap().refresh_calls, 2);
    // the server rejected the token: force a refresh
    assert_eq!(tm.force_refresh().await.unwrap(), "at-refreshed-3");
    assert_eq!(fake.lock().unwrap().last_form["grant_type"], "refresh_token");

    // revoked: invalid_grant -> auth_failed (the account worker turns this into `auth_error`)
    fake.lock().unwrap().revoked = true;
    assert_eq!(tm.force_refresh().await.unwrap_err().code, ErrorCode::AuthFailed);

    // no refresh token stored -> auth_failed without calling the network
    let calls = fake.lock().unwrap().refresh_calls;
    let empty = TokenManager::new(http_client().unwrap(), google_cfg(&base), Arc::new(MemoryStore::default()), "none");
    assert_eq!(empty.access_token().await.unwrap_err().code, ErrorCode::AuthFailed);
    assert_eq!(fake.lock().unwrap().refresh_calls, calls);
}

#[tokio::test]
async fn rotated_refresh_tokens_are_stored() {
    // a provider that rotates refresh tokens (Microsoft): the newest one must replace the stored one
    let app = Router::new().route(
        "/token",
        post(|body: String| async move {
            let f = form_of(&body);
            let new = format!("{}-next", f["refresh_token"]);
            axum::Json(serde_json::json!({"access_token":"a","expires_in":3600,"refresh_token":new}))
        }),
    );
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    let secrets = Arc::new(MemoryStore::default());
    secrets.set(&refresh_key("a"), "rt-0").unwrap();
    let tm = TokenManager::new(http_client().unwrap(), google_cfg(&base), secrets.clone(), "a");
    tm.access_token().await.unwrap();
    assert_eq!(secrets.get(&refresh_key("a")).unwrap().as_deref(), Some("rt-0-next"));
}

#[tokio::test]
async fn reauth_requires_the_same_address() {
    let h = harness(Browser::Approve, FLOW_TIMEOUT).await;
    let acc = h.mail.add_oauth_account(OAuthProvider::Google, None, None).await.unwrap();
    h.secrets.set(&refresh_key(&acc.id), "rt-stale").unwrap();

    // the browser signs in as somebody else: clear error, stored token untouched
    h.fake.lock().unwrap().email = "mallory@gmail.com".into();
    let e = h.mail.reauth_oauth(&acc.id).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidInput);
    assert!(e.message.contains("alice@gmail.com"));
    assert_eq!(h.secrets.get(&refresh_key(&acc.id)).unwrap().as_deref(), Some("rt-stale"));
    // login_hint was the account address
    assert!(h.opened.lock().unwrap().last().unwrap().contains("login_hint=alice%40gmail.com"));

    // same address: new refresh token stored, account back to syncing
    h.fake.lock().unwrap().email = "Alice@Gmail.com".into();
    let again = h.mail.reauth_oauth(&acc.id).await.unwrap();
    assert_eq!(again.id, acc.id);
    assert_eq!(again.status, AccountStatus::Syncing);
    assert_eq!(h.secrets.get(&refresh_key(&acc.id)).unwrap().as_deref(), Some("rt-1"));

    // unknown account
    let e = h.mail.reauth_oauth("missing").await.unwrap_err();
    assert_eq!(e.code, ErrorCode::NotFound);
}

#[tokio::test]
async fn loopback_ignores_forged_requests_until_the_real_one() {
    let lb = Loopback::bind().await.unwrap();
    let port = lb.port;
    let (tx, rx) = oneshot::channel();
    let waiter = tokio::spawn(lb.wait_for_code("good-state", Duration::from_secs(5), rx));
    let c = reqwest::Client::new();
    let base = format!("http://127.0.0.1:{port}");
    assert_eq!(c.get(format!("{base}/?code=x&state=bad")).send().await.unwrap().status(), 400);
    assert_eq!(c.get(format!("{base}/favicon.ico")).send().await.unwrap().status(), 404);
    assert_eq!(c.post(format!("{base}/?code=x&state=good-state")).send().await.unwrap().status(), 405);
    // wrong Host header (DNS rebinding) is refused
    assert_eq!(c.get(format!("{base}/?code=x&state=good-state")).header("Host", "evil.example").send().await.unwrap().status(), 400);
    assert!(!waiter.is_finished());
    assert_eq!(c.get(format!("{base}/?code=real&state=good-state")).send().await.unwrap().status(), 200);
    assert_eq!(waiter.await.unwrap().unwrap(), "real");
    drop(tx);
}
