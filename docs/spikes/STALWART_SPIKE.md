# Stalwart spike

Local only. Server: `stalwartlabs/stalwart:v1.2.4` (the current `v1` line; the design assumed 1.0.x, the newest published tag is 1.2.4 and is what is pinned). Sink: `axllent/mailpit:v1.35.0`. All evidence below was produced by `pnpm infra:spike` (`infrastructure/stalwart/spike.mjs`) and the SMTP tests, against a stack created from scratch by `pnpm infra:reset --yes && pnpm infra:up && pnpm infra:bootstrap`. Secrets are redacted (`<redacted:N>` is a length). Object ids differ per run.

Ground truth for the management API is the server's own schema (`GET /api/schema`, gzip JSON, redirects to a hashed URL). Management objects are JMAP methods under capability `urn:stalwart:jmap` (`x:<Object>/get|set|query`). Permissions are an enum of about 650 names (`sys<Object>{Get,Create,Update,Destroy,Query}`, `jmap*`, `imap*`, `emailSend`, `emailReceive`, `authenticate`, ...).

## Answers

| Question | Answer |
|---|---|
| Q-01 Can the provisioning key be scoped? | **Partly.** Create-only is expressible and enforced: domains (create/read/query) and accounts (create/read/query/aliases/quotas/password at creation), with expiry and source-IP allow-list. Credentials cannot be changed on existing accounts **only while `sysAccountUpdate` is withheld**, and `sysAccountUpdate` is also what toggling disable needs. There is no narrower permission, so "toggle disable without credential changes" is **not expressible**. |
| Per-mailbox credential at creation | A **password credential can be set at account creation** by the provisioning key. A per-account **API key cannot** be minted by it (`accountNotFound`/`forbidden`); only the account itself (with `sysApiKeyCreate`) or the admin can. |
| JMAP-only credential | A scoped **API key** is HTTP-bearer only: no SMTP AUTH (535) and no IMAP (NO) with it, and it can be limited to JMAP mail methods. A **password** can be kept off IMAP/POP/DAV by omitting those permissions, but SMTP submission cannot be separated from JMAP `EmailSubmission` (both need `emailSend`). |
| Q-02 Can a mailbox credential change its own at-rest settings? | **Yes if its role has `sysAccountSettingsUpdate` + `sysPublicKey*`** (the bootstrapped mailbox role has them deliberately, see "Trade-offs" below). Without them it cannot; the provisioning key can never touch another account's settings. |
| Q-03 At-rest format | **OpenPGP/MIME** (`multipart/encrypted`, `application/pgp-encrypted` + `encrypted.asc`). v4 X25519/Curve25519 keys from OpenPGP.js 6 are accepted; decrypts with OpenPGP.js. One active key per account. Rotation works: new mail uses the new key, old mail keeps the old one. Subject, From, To, Date, Message-ID and all Stalwart-added headers stay plaintext. |
| Q-06 Plaintext-derived data | For the **mailbox copy**: none. `preview` is empty, body/text search finds nothing, `SearchSnippet/get` returns nulls. **But** the pre-delivery copy of every inbound message stays in plaintext in the data store (write-ahead log, then SST/blob files) and was not removed by purge tasks. Details below. |
| Q-19 Spam training | With `allowSpamTraining:false` no training sample (message copy) is stored for the encrypted mailbox; the control mailbox gets one. Auto-learn paths (reply, address book, spam traps, DNSBL hits) were not exercised. |
| Can "encrypted at rest" be shown in the UI? | **Only with an accurate caveat.** The stored mailbox copy is really encrypted and derived data (preview, index, snippets, training samples) is absent. The server still sees plaintext on arrival and plaintext remnants of the received message persist in the store. Drafts (`$draft`) are stored in plaintext. A flat "encrypted at rest" badge without that wording would overstate it. |
| Q-11 Can `wrangler dev` trust the self-signed certificate? | **Yes**: `NODE_EXTRA_CA_CERTS=<dev cert>`; Miniflare adds it to workerd's outbound trust store. Health reports `stalwart: "ok"`. Without the variable it reports `"down"` (verification stays on). |
| Q-13 No egress | Verified by route configuration, Mailpit receipt, empty queue and log events. Network-level egress blocking was **not** done (see "Trade-offs" below). |

## Q-01: provisioning key

### Design that was built and tested

* Role `private-mail:provisioner` (58 permissions) on account `provisioner@alpha.test`, which has **no password**, only an API key credential.
* The key is created by the admin with `x:ApiKey/set` (note `accountId` = the provisioner's account id, not the admin's):

```json
{"accountId":"<provisionerId>","create":{"k":{"description":"Worker provisioning key ...","expiresAt":"2027-01-11T11:12:21Z",
 "allowedIps":{"172.18.0.1/32":true},
 "permissions":{"@type":"Replace","permissions":{"authenticate":true,"sysDomainGet":true,"sysDomainCreate":true,"sysDomainQuery":true,"sysAccountGet":true,"sysAccountCreate":true,"sysAccountQuery":true,"...mailbox permissions...":true}}}}}
-> {"created":{"k":{"id":"b","secret":"<redacted:42>"}}}      // the secret is returned once
```

* Used as `Authorization: Bearer API_...` (42 chars). `allowedIps` is the Docker network gateway (`172.18.0.1`), which is the source address Stalwart sees for requests arriving through published ports on this machine. The bootstrap reads it from `docker network inspect` and corrects the key if it changes.

### Why the key carries all mailbox permissions

Stalwart refuses to let a caller grant permissions it does not hold:

```
x:Account/set create (key with only sys* permissions)
-> notCreated.a: {"type":"forbidden","description":"You are not authorized to grant permissions: jmapQuotaGet, jmapEmailSubmissionDestroy, ... and 46 more"}
```

A `Replace` key is checked on its **effective** permissions, so the provisioning key must contain every permission of the roles it assigns. That is why the mailbox role is a small custom role (52 permissions: JMAP mail, submission, blob, push, quota, `emailSend`/`emailReceive`, `authenticate`, self-service at-rest key registration) and not Stalwart's default User role (about 270 permissions). The side effect is that the provisioning key can use those methods on **its own empty account**; it cannot reach any other account.

### What it can do (real calls with the real key)

```
x:Domain/set create spike-q01.test              -> OK  {"created":{"d":{"id":"g"}}}   (DKIM generated automatically, TXT records appear in dnsZoneFile)
x:Account/set create mailbox + Password credential + alias + quota
                                                -> OK  {"created":{"a":{"id":"h"}}}
x:Account/get on the new account                -> aliases, quotas visible; credentials: {"0":{"secret":"****",...}}  (server masks the secret)
login with the credential set at creation       -> works for JMAP
x:Domain/get, x:Account/query                   -> OK
```

Account creation request shape (credentials list is index-keyed; `Secondary credentials cannot be set directly`, i.e. API keys and app passwords cannot be created inside an Account create):

```json
{"@type":"User","name":"spike-a","domainId":"<id>","roles":{"@type":"Custom","roleIds":{"<mailboxRoleId>":true}},
 "credentials":{"0":{"@type":"Password","secret":"<redacted:43>"}},
 "aliases":{"0":{"name":"spike-a-alias","domainId":"<id>","enable":true}},"quotas":{"maxDiskQuota":52428800}}
```

### What it cannot do

```
x:Account/set update description / credentials / permissions(disable) / admin account   -> forbidden "not authorized to update objects of this type"
x:Account/set destroy; x:Domain/set destroy                                               -> forbidden
x:ApiKey/set for another account (spike-a or admin)                                       -> forbidden / accountNotFound
x:ApiKey/get own keys; x:AccountPassword/set on another account                           -> forbidden
x:PublicKey/set, x:AccountSettings/set on another account (at-rest settings)              -> accountNotFound
Email/query with accountId = alice                                                        -> accountNotFound
x:Role/get, x:MtaRoute/set, x:Certificate/get, x:NetworkListener/get, x:Action/set        -> forbidden
x:Account/get on the admin account: credentials masked ("secret":"****"), so no hash exfiltration
```

### Toggle-disable is not separable from credential changes

Variant key with `sysAccountUpdate` added (spike-only):

```
variant key: x:Account/set update {"credentials/0/secret": "<new>"} on a mailbox -> OK; the mailbox then logs in with the new password
variant key: x:Account/set update {"permissions":{"@type":"Merge","disabledPermissions":{"authenticate":true}}} -> OK
variant key: update the admin account -> notUpdated forbidden "not authorized to grant permissions ... and 626 more"
```

So `sysAccountUpdate` equals "may replace the credentials of any account whose permissions the key covers" (all mailbox accounts, never the admin). Because of that, the bootstrapped key does **not** have it.

### Expiry and source IP

```
key expiresAt = now+3s : immediately HTTP 200 ; after expiry HTTP 401
key allowedIps=[10.9.9.9/32], called from the docker gateway : HTTP 403
provisioning key (allowedIps = gateway), called from host    : HTTP 200
```

`allowedIps` fits the local setup. In production the Worker's egress addresses are not stable (Q-12 stays open): either route the Worker through a fixed-egress path or rely on key scope, expiry and rotation instead of the IP list.

### Consequence for the architecture

* F-01 as written ("may also toggle disable") cannot be met. The achievable scope is **create-only**: domains and accounts (with password, aliases, quotas, role), read access, no updates, no deletes. Enable/disable, credential reset and account deletion belong to the local admin CLI (admin credential on the operator's machine, never in the Worker).
* Per-mailbox credential: password set at creation (random 256-bit, stored wrapped by the Worker). The Worker never needs the provisioning key to read mail.

## Per-mailbox credential: JMAP-only?

Matrix, same account, admin switching the role between runs (password credential unless noted):

| Role | JMAP | IMAPS login | SMTP AUTH + send (587) | JMAP EmailSubmission |
|---|---|---|---|---|
| mailbox role (bootstrapped) | ok | not accepted | accepted | accepted |
| minus `emailSend` | ok | not accepted | **550 5.7.1 not authorized** | **forbidden** |
| minus `jmapEmailSubmission*` | ok | not accepted | accepted | forbidden |
| plus `imapAuthenticate`, `imap*` | ok | OK | accepted | accepted |

* IMAP/POP3/DAV are off simply by not granting those permissions (verified for IMAP).
* **SMTP submission cannot be separated from JMAP submission** with a password: both require `emailSend`. If the Worker's mailbox credential leaks, it can submit mail over port 587 as that mailbox. Mitigation in production: do not publish 587/465 to the internet unless needed, or restrict SASL by source with the `x:MtaStageAuth` `saslMechanisms`/`require` expressions (not tested).
* API key credential (admin- or self-minted), `Replace` with JMAP mail methods only:

```
JMAP session with key : HTTP 200      Email/query : ok      EmailSubmission/set : forbidden
SMTP AUTH on 587 with the key as password : 535 5.7.8 Authentication credentials invalid
IMAP LOGIN on 993 with the key as password : a1 NO [AUTHENTICATIONFAILED]
key without the 'authenticate' permission : HTTP 403
```

  So an API key is the only credential that is strictly HTTP/JMAP. The provisioning key cannot create one for a new account; the mailbox can mint its own when its role has `sysApiKeyCreate` (verified: `ok, key length 42; works for JMAP: yes`). The account password remains valid next to it. Option for the architecture: Worker creates the account with a random password, logs in once, mints its API key, stores only the key, and discards the password (the password still works on the server; it is simply unknown to everyone).

## Q-03 / Q-02: encryption at rest

Flow used (all by the mailbox's own credential; the provisioning key created the account):

```
x:PublicKey/set  {"create":{"k":{"key":"<armored OpenPGP public key>","description":"spike key 1"}}}   (description is required)
 -> {"created":{"k":{"expiresAt":null,"emailAddresses":{"spike-enc@beta.test":true},"id":"..."}}}
x:PublicKey/get -> {"kind":"openPgp","keyType":"OpenPGP v4: X25519","fingerprints":["DA65830A..."],"warnings":[],...}
x:AccountSettings/set {"update":{"singleton":{"encryptionAtRest":{"@type":"Enabled","publicKey":"<id>","headerProtection":"noConfidentiality","encryptOnAppend":true,"allowSpamTraining":false}}}}
```

Why it is the mailbox that does this: a mailbox cannot be created already encrypted. A key belongs to one account (`accountId` immutable) and the provisioning key cannot register keys for another account:

```
x:Account/set create with encryptionAtRest.publicKey = <key registered by the provisioner in its own account>
 -> notCreated: {"type":"invalidForeignKey","description":"PublicKey with id ... is not assigned to the same account as this object."}
```

**F-06 (receive stays disabled until a key is registered) is therefore not enforceable by the Worker** without `sysAccountUpdate`: there is a window between account creation and key registration in which a message would be stored in plaintext. The address is unknown to senders in that window; closing it needs an admin action or the Worker not exposing the address until the key is registered.

### Structure returned by JMAP for an encrypted message

```
Email/get (encrypted mailbox): size 3153, subject "spike subject visible" (plaintext), from/to (plaintext), preview "" ,
  hasAttachment true, keywords [$hasattachment,$junk],
  bodyStructure: multipart/encrypted
     ├─ application/pgp-encrypted (12 bytes, "Version: 1")
     └─ application/octet-stream name="encrypted.asc" disposition=inline (1039 bytes, ASCII-armored OpenPGP message)
  textBody: []        header Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary=...
Email/get (control mailbox, same message): size 1756, preview "Short body with the word ZXQC... inside.", bodyStructure text/plain
```

Raw RFC 822 of the encrypted message (blob download, `accept=message/rfc822`): plaintext headers `Delivered-To, X-Spam-Status, Received, Authentication-Results, Received-SPF, X-Spam-Result, X-Spam-Score, Return-Path, From, To, Subject, Message-ID, Date, MIME-Version, Content-Type`; the body is one PGP message. The marker word is absent from the raw bytes. OpenPGP.js decrypts it with the registered key; the plaintext is a protected-headers MIME entity (`HP-Outer:` copies of From/To/Subject/Message-ID/Date, `Content-Type: text/plain; hp="cipher"`). `headerProtection:"noConfidentiality"` keeps Subject readable to the server (the schema lists `none`, `noConfidentiality`, `baseline`, and states that Subject hiding is not available at rest).

### Rotation

```
register second key, x:AccountSettings/set publicKey=<key2>, deliver again
recipient key ids of stored messages: old mail [a4bf1728...] (key1), old mail [a4bf1728...] (key1), new mail [030b46a5...] (key2)
destroy key1's x:PublicKey object while old mail exists -> destroyed; old mail still returned, still multipart/encrypted
```

The old mail is not re-encrypted; the client must keep the retired private key (as designed in ARCHITECTURE.md section 8). Stalwart allows deleting the retired public-key object; nothing breaks, but the registered key then no longer lists the old fingerprint, which matters for F-02 fingerprint comparison (compare against the active key only).

### Writes through JMAP with `encryptOnAppend:true`

```
Email/import, no keyword            -> encrypted (multipart/encrypted)
Email/import, $draft                -> PLAINTEXT
Email/set create, $draft            -> PLAINTEXT
Email/set create, no $draft (Inbox) -> encrypted
```

Confirms F-05's premise: **anything carrying `$draft` is stored in plaintext**, regardless of settings. Drafts can only be protected by encrypting them client-side before `Email/set` (designed, not built yet). Q-16 (PGP-encrypted body under `$draft`) is untested.

## Q-06 / Q-19: derived data, encrypted mailbox vs control

Same messages (a short one and a ~12 KB one, each with a unique marker) delivered by SMTP to an encrypted mailbox and an unencrypted control mailbox.

(i) `preview`: encrypted `""` (both messages); control shows the text.
(ii) Index and snippets, measured after 6 s of indexing time:

```
                    text:marker  body:marker  subject
encrypted small         0            0          1
control   small         1            1          1
encrypted big           0            0          1
control   big           1            1          1
encrypted: body search for the word 'Short' -> 0
SearchSnippet/get encrypted -> {"emailId":"eaaaaab","subject":null,"preview":null}
SearchSnippet/get control   -> {"preview":"Short body with the word <mark>ZXQC...</mark> inside. "}
```

(`SearchSnippet/get` needs `jmapSearchSnippetGet`, which the mailbox role omits; the spike granted it temporarily.) Subject and addresses remain searchable, as designed.

(iii) Raw data volume (`docker run --rm -v private-mail_stalwart-data:/d:ro ... grep -rcaF <marker> /d`):

```
right after delivery (RocksDB write-ahead log): encrypted small -> 000048.log:1 ; control small -> 000048.log:2 ; encrypted big -> 000048.log:1 ; control big -> 000048.log:1
origin of the hit for the ENCRYPTED mailbox: the 1800 bytes before it contain no Delivered-To header, i.e. it is the pre-delivery
   copy as received/queued, not the stored mailbox copy (the control has that extra copy: 2 hits)
after server restart (flushed): encrypted small -> 000075.sst:1 ; encrypted big -> 000076.blob:1 (and the same files for control)
after purgeData + purgeBlob + purgeAccounts tasks and another restart: unchanged (one earlier manual run, with a second restart, no longer found it: compaction dependent)
docker logs: no marker
```

**The plaintext of every inbound message persists in the Stalwart store for an unbounded time**, even for an encrypted mailbox, in the record that carried the message through the delivery queue (deleted logically, not physically, until RocksDB compacts). The stored mailbox copy itself is ciphertext. A disk-level observer (or anyone with the volume) can read recent mail. Only disk or volume encryption below Stalwart, plus time, mitigates it.

(Q-19) Spam filter: `x:SpamClassifier` is a feature-hashing FTRL model (`FtrlFh`), so it stores no readable tokens; what can hold a message copy is a **training sample**. Marking one message `$notjunk` in each mailbox:

```
x:SpamTrainingSample after: [{"account":"control","isSpam":false,"subject":"spike subject visible","from":"ext@external.test"}]   // no sample for the ENCRYPTED account
```

`allowSpamTraining:false` on the account is honoured. Classification itself runs on the plaintext at reception (the X-Spam-* headers prove it). The automatic learners (`learnHamFromReply`, `learnHamFromCard`, `learnSpamFromTraps`, `learnSpamFromRblHits`) were not exercised. Also noted: `x:Encryption.gatewayEnable` is `false` by default (outbound encryption gateway off) and `harvestKeys` learns Autocrypt/S-MIME keys from authenticated external senders; keep both in mind for production.

### Can the UI say "encrypted at rest"?

Recommended wording for state 2 (not a claim of zero plaintext): "Stored encrypted for you (OpenPGP). The mail server received it in plaintext first. Subject, sender, recipients and dates are not encrypted. Drafts are encrypted by your device." Not acceptable: "the server cannot read your mail" or any wording implying nothing in plaintext exists on the server disk. The client currently does not show state 2 at all (see "Trade-offs" below).

## Q-11: TLS decision

Chosen: **HTTPS with a pinned dev self-signed certificate** (no plaintext auth anywhere).

* `openssl` (inside the Stalwart image) creates an ECDSA P-256 certificate, CN `mail.localhost`, SAN `DNS:mail.localhost, DNS:localhost, IP:127.0.0.1, IP:::1`, 825 days, in the `stalwart-etc` volume. Stalwart reads it through a `Certificate` object with `File` references. The public certificate is exported to `infrastructure/stalwart/.generated/mail.localhost.crt`.
* Node scripts and tests use it as `ca` (full verification). The Worker under `wrangler dev` uses `NODE_EXTRA_CA_CERTS`; evidence:

```
pnpm infra:worker (NODE_EXTRA_CA_CERTS set) : GET /api/v1/health -> {"status":"ok","checks":{"database":"ok","stalwart":"ok"}}
wrangler dev without it                    : GET /api/v1/health -> {"status":"down","checks":{"database":"ok","stalwart":"down"}}
```

* Stalwart 1.2.4 has one explicit plaintext-auth switch, `x:Imap.allowPlainTextAuth` (IMAP only, off by default and left off). For SMTP, SASL is offered only after TLS by default (`saslMechanisms` = `local_port != 25 && is_tls`, `require` auth = `local_port != 25`), and the HTTP listener on 8080 stays container-internal. `tests/security/stalwart-tls-guard.test.ts` checks live that `x:Imap.allowPlainTextAuth` is false and that EHLO before STARTTLS on 2587 and 2525 advertises no `AUTH`, and statically that nothing in the repo disables certificate verification, mentions a plaintext-auth setting, sets a recovery admin, publishes 8080, uses an unpinned image, or injects a CA other than in `infrastructure/infra.mjs` (F-13).
* The `STALWART_URL` the Worker reads is a plain environment binding; production must use a publicly trusted certificate and no `NODE_EXTRA_CA_CERTS`.

## Q-13: outbound containment

```
x:MtaOutboundStrategy route : {"match":{"0":{"if":"is_local_domain(rcpt_domain)","then":"'local'"}},"else":"'mailsink'"}
x:MtaRoute objects          : local (Local), mailsink (Relay -> mailsink:1025)          // the built-in "mx" route is deleted
SMTP 587 alice@alpha.test -> someone@example.com
Mailpit /api/v1/search subject:<probe> : [{"to":["someone@example.com"],"from":"alice@alpha.test"}]
Stalwart outbound queue length : 0
log: delivery.delivered ... hostname = "mailsink", to = "someone@example.com", code = 250
log: MX lookup / null-MX / DNS-delivery events in the last 2 minutes : 0
local mailboxes: neither alice nor bob received it (smtp.test (c))
unauthenticated relay to victim@example.com : 587 and 25 both reject (smtp.test (d))
```

**Incident during development (disclosed):** the first time `x:MtaOutboundStrategy` was changed, Stalwart kept using its previous in-memory configuration. A message to `someone@example.com` went down the default MX path: the server made one DNS MX lookup for `example.com` (null MX, RFC 7505, so delivery was impossible) and bounced it. No SMTP connection to any remote host took place. Cause: registry edits are stored immediately but only applied after the `ReloadSettings` action (`x:Action/set {"create":{"a":{"@type":"ReloadSettings"}}}`). Fixes now in the bootstrap: outbound containment is applied **before** anything else, a settings reload follows every change, and the MX route object is deleted so that no route with MX resolution exists even if the strategy were wrong. A deliberate negative control (pointing the strategy at a missing route to see the failure) was **not** run, to avoid any chance of real egress.

Not done: a network-level egress block. A Docker `internal: true` network disables published ports, so the only way to combine "no internet" with published loopback ports is a small port-forwarding container on both networks (Stalwart then sees that container's address instead of the real client). Stalwart also initiates non-mail connections by itself (GitHub for spam rules, ASN data and the WebUI bundle; DNS).

## Other observations

* Q-05: `Received:` for a local SMTP submission shows `unknown [172.18.0.1]` (the Docker gateway), not the real client.
* Inbound mail from an unauthenticated synthetic sender lands in Junk (`$junk`, score 13.10: bare-IP HELO, no SPF/DKIM, no rDNS). The tests query all mailboxes. Real flows from the Worker go through submission, not this path.
* First-run setup: `x:Bootstrap/set` on the container-internal 8080 listener with the temporary administrator whose password is printed in the log while the server is unconfigured; the response contains the generated admin secret once (`admin@alpha.test`). The server must then be restarted. `STALWART_RECOVERY_ADMIN` is not needed and was not used; when it is set it stays valid after configuration (observed), which is why compose must not contain it.
* Listener and certificate changes need a restart; most other registry objects need the `ReloadSettings` action.
* API key secrets and password hashes are masked (`****`) on every read, including for the admin account.

## Trade-offs and what was chosen

* Provisioning key (F-01 / F-06): chosen: a create-only provisioning key; disable/enable, credential reset and deletion are done with the admin CLI. The alternative, `sysAccountUpdate` on the Worker key, would let it replace any mailbox credential. Related: the mailbox role includes self-service at-rest key registration (`sysPublicKey*`, `sysAccountSettings{Get,Update}`), because nobody else can register a key for a new account; the window before registration cannot be closed by the Worker.
* "Encrypted at rest" indicator (F-05): because plaintext remnants of received mail persist in the Stalwart store, the client does not show state 2 at all; mail without OpenPGP is shown as "Transport only". Production mitigation: an encrypted volume below Stalwart.
* Per-mailbox credential: password only (SMTP submission with that credential stays possible) or a JMAP-only API key. Chosen: the API key (see the addendum).
* Egress: routing-only containment (current). A forwarding container would add a network-level egress block.

## Addendum: per-mailbox API keys
- Assigning a pre-existing role that contains permissions the caller lacks is refused (`forbidden`). The provisioner therefore needs `sysApiKeyCreate` to mint the per-mailbox keys.
- Minted mailbox keys (Replace mode, mail permissions incl. `emailSend`/`jmapEmailSubmission*`, no `sysApiKey*`): JMAP OK; SMTP AUTH on 587 refused (EAUTH); IMAP LOGIN refused; `x:ApiKey/set` forbidden.
- Provisioning key: cannot mint keys for other accounts (tested). Self-minting on its own account: not tested, assumed possible (an accepted consequence of granting `sysApiKeyCreate`).
