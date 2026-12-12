import { JmapError, uploadBlob } from "../jmap/client";
import type { JmapClient } from "../jmap/client";
import { emailDestroy, saveDraftCall, sendCalls } from "../jmap/builders";
import type { DraftContent } from "../jmap/builders";
import type { Id, UploadResult } from "../jmap/types";
import type { Identity } from "../model";
import type { MailDetail } from "../detail";
import { htmlToText, sanitizeComposerHtml } from "../sanitize";
import { MAX_RECIPIENTS, htmlToPlain, plainToHtml, toAddress } from "./model";
import type { ComposeInit, Recipient } from "./model";

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const DRAFT_MARKER_KEY = "pm.composer.draft";

export interface Attachment {
  id: string;
  name: string;
  type: string;
  size: number;
  /** Mailbox (account) the blob lives in. */
  accountId: Id;
  blobId: Id | null;
  /** 0..1 while uploading. */
  progress: number;
  status: "uploading" | "ready" | "error";
  error?: string;
  /** Kept so a mailbox change can upload again. Absent for attachments carried over by a forward. */
  file?: File;
}

export interface ComposerState {
  accountId: Id;
  identityId: Id;
  to: Recipient[];
  cc: Recipient[];
  bcc: Recipient[];
  subject: string;
  mode: "rich" | "plain";
  /** HTML in rich mode, text in plain mode. */
  body: string;
  attachments: Attachment[];
  draftId: Id | null;
  save: "clean" | "dirty" | "saving" | "saved" | "error";
  saveError: string | null;
  send: "idle" | "sending" | "sent" | "error";
  sendError: string | null;
  info: string | null;
}

export interface ComposerDeps {
  jmap: JmapClient;
  identities: () => readonly Identity[];
  folderId: (accountId: Id, role: string) => Id | null;
  upload?: (accountId: Id, file: File, onProgress: (f: number) => void, signal: AbortSignal) => Promise<UploadResult>;
  debounceMs?: number;
  uuid?: () => string;
  /** Receives the saved draft pointer so a reload can reopen it (ids only, no content). */
  marker?: { set: (v: { accountId: Id; draftId: Id } | null) => void };
  onSent?: (accountId: Id) => void;
  onDraftChanged?: (accountId: Id) => void;
}

const emptyBody = (s: ComposerState): boolean =>
  s.mode === "plain" ? s.body.trim() === "" : htmlToText(s.body).trim() === "" && !/<img/i.test(s.body);

export class ComposerSession {
  private s: ComposerState;
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private saving: Promise<void> | null = null;
  private resave = false;
  private sendLock = false;
  private idemKey: string;
  private aborters = new Map<string, AbortController>();
  private disposed = false;

  constructor(
    init: ComposeInit,
    private readonly deps: ComposerDeps,
    resume?: { draftId: Id },
  ) {
    this.idemKey = (deps.uuid ?? (() => crypto.randomUUID()))();
    this.s = {
      accountId: init.accountId,
      identityId: init.identityId,
      to: init.to,
      cc: init.cc,
      bcc: init.bcc,
      subject: init.subject,
      mode: init.mode,
      body: init.body,
      attachments: init.forwardedAttachments.map((a, i) => ({
        id: `fw${i}`,
        name: a.name,
        type: a.type,
        size: a.size,
        accountId: a.accountId,
        blobId: a.blobId,
        progress: 1,
        status: "ready",
      })),
      draftId: resume?.draftId ?? null,
      save: resume ? "saved" : "clean",
      saveError: null,
      send: "idle",
      sendError: null,
      info: null,
    };
    this.inReplyTo = init.inReplyTo;
    this.references = init.references;
  }

  private inReplyTo: string[] | null;
  private references: string[] | null;

  /** Draft restored from the server keeps its threading headers. */
  static fromDraft(d: MailDetail, deps: ComposerDeps, identities: readonly Identity[]): ComposerSession {
    const own = identities.filter((i) => i.accountId === d.summary.accountId);
    const from = d.summary.from?.email.toLowerCase();
    const identity = own.find((i) => i.email.toLowerCase() === from) ?? own[0] ?? identities[0];
    const rec = (a: { name: string | null; email: string }): Recipient => ({ name: a.name, email: a.email, valid: true, raw: a.email });
    const init: ComposeInit = {
      accountId: d.summary.accountId,
      identityId: identity?.id ?? "",
      to: d.summary.to.map(rec),
      cc: d.cc.map(rec),
      bcc: d.bcc.map(rec),
      subject: d.summary.subject,
      mode: d.html !== null ? "rich" : "plain",
      body: d.html !== null ? sanitizeComposerHtml(d.html) : d.text,
      inReplyTo: d.inReplyTo.length ? d.inReplyTo : null,
      references: d.references.length ? d.references : null,
      forwardedAttachments: d.attachments
        .filter((a) => a.disposition !== "inline")
        .map((a) => ({ blobId: a.blobId, name: a.name, type: a.type, size: a.size, accountId: d.summary.accountId })),
    };
    return new ComposerSession(init, deps, { draftId: d.summary.id });
  }

  // ---------------------------------------------------------------------------------------------- state

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getState = (): ComposerState => this.s;

  private set(patch: Partial<ComposerState>): void {
    this.s = { ...this.s, ...patch };
    for (const l of this.listeners) l();
  }

  /** Any edit marks the draft dirty and schedules the debounced save. */
  update(patch: Partial<Pick<ComposerState, "to" | "cc" | "bcc" | "subject" | "body" | "mode" | "identityId">>): void {
    if (this.s.send === "sending" || this.s.send === "sent") return;
    const next: Partial<ComposerState> = { ...patch, save: "dirty", sendError: null };
    if (patch.identityId && patch.identityId !== this.s.identityId) {
      const ident = this.deps.identities().find((i) => i.id === patch.identityId);
      if (ident && ident.accountId !== this.s.accountId) {
        this.changeAccount(ident.accountId, next);
        return;
      }
    }
    this.set(next);
    this.schedule();
  }

  private changeAccount(accountId: Id, next: Partial<ComposerState>): void {
    const old = this.s;
    const oldDraft = old.draftId;
    const kept: Attachment[] = [];
    let dropped = 0;
    for (const a of old.attachments) {
      if (a.file) kept.push({ ...a, accountId, blobId: null, progress: 0, status: "uploading" });
      else dropped++;
    }
    this.set({
      ...next,
      accountId,
      draftId: null,
      attachments: kept,
      info: dropped ? "Attachments carried over from the original message belong to the other mailbox and were removed." : null,
    });
    for (const a of kept) if (a.file) void this.startUpload(a.id, a.file);
    if (oldDraft) void this.destroyDraft(old.accountId, oldDraft);
    this.schedule();
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.deps.debounceMs ?? 1500);
  }

  // ---------------------------------------------------------------------------------------------- attachments

  addFiles(files: Iterable<File>): void {
    for (const file of files) {
      const id = `u${Math.random().toString(36).slice(2, 9)}`;
      if (file.size > MAX_UPLOAD_BYTES) {
        this.set({
          attachments: [
            ...this.s.attachments,
            { id, name: file.name, type: file.type, size: file.size, accountId: this.s.accountId, blobId: null, progress: 0, status: "error", error: "Larger than the 25 MiB limit" },
          ],
        });
        continue;
      }
      const a: Attachment = { id, name: file.name, type: file.type || "application/octet-stream", size: file.size, accountId: this.s.accountId, blobId: null, progress: 0, status: "uploading", file };
      this.set({ attachments: [...this.s.attachments, a], save: "dirty" });
      void this.startUpload(id, file);
    }
  }

  private async startUpload(id: string, file: File): Promise<void> {
    const ctl = new AbortController();
    this.aborters.set(id, ctl);
    const accountId = this.s.attachments.find((a) => a.id === id)?.accountId ?? this.s.accountId;
    const patch = (p: Partial<Attachment>) => this.set({ attachments: this.s.attachments.map((a) => (a.id === id ? { ...a, ...p } : a)) });
    try {
      const up = this.deps.upload ?? ((acc, f, onP, sig) => uploadBlob(acc, f, onP, sig));
      const res = await up(accountId, file, (f) => patch({ progress: f }), ctl.signal);
      patch({ blobId: res.blobId, progress: 1, status: "ready" });
      this.set({ save: "dirty" });
      this.schedule();
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      patch({ status: "error", error: e instanceof Error ? e.message : "Upload failed" });
    } finally {
      this.aborters.delete(id);
    }
  }

  retryAttachment(id: string): void {
    const a = this.s.attachments.find((x) => x.id === id);
    if (!a?.file) return;
    this.set({ attachments: this.s.attachments.map((x) => (x.id === id ? { ...x, status: "uploading", progress: 0 } : x)) });
    void this.startUpload(id, a.file);
  }

  removeAttachment(id: string): void {
    this.aborters.get(id)?.abort();
    this.set({ attachments: this.s.attachments.filter((a) => a.id !== id), save: "dirty" });
    this.schedule();
  }

  // ---------------------------------------------------------------------------------------------- content

  private content(): DraftContent | null {
    const ident = this.deps.identities().find((i) => i.id === this.s.identityId);
    if (!ident) return null;
    const ok = (l: Recipient[]) => l.filter((r) => r.valid).map(toAddress);
    const rich = this.s.mode === "rich";
    const html = rich ? sanitizeComposerHtml(this.s.body) : null;
    return {
      from: { name: ident.name || null, email: ident.email },
      to: ok(this.s.to),
      cc: ok(this.s.cc),
      bcc: ok(this.s.bcc),
      subject: this.s.subject,
      text: rich ? htmlToPlain(html ?? "") : this.s.body,
      html: html === null ? null : `<!doctype html><html><body>${html}</body></html>`,
      attachments: this.s.attachments
        .filter((a) => a.status === "ready" && a.blobId)
        .map((a) => ({ blobId: a.blobId as string, type: a.type, name: a.name, size: a.size })),
      inReplyTo: this.inReplyTo,
      references: this.references,
    };
  }

  isEmpty(): boolean {
    const s = this.s;
    return !s.draftId && s.subject.trim() === "" && emptyBody(s) && s.to.length + s.cc.length + s.bcc.length === 0 && s.attachments.length === 0;
  }

  // ---------------------------------------------------------------------------------------------- autosave

  /** Saves now (used by the debounce, by closing the composer and before sending). */
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.disposed || this.s.send === "sending" || this.s.send === "sent") return;
    if (this.saving) {
      this.resave = true;
      return this.saving;
    }
    if (this.s.save !== "dirty" && this.s.save !== "error") return;
    if (this.isEmpty()) return;
    this.saving = this.saveOnce().finally(() => {
      this.saving = null;
      if (this.resave) {
        this.resave = false;
        void this.flush();
      }
    });
    return this.saving;
  }

  private async saveOnce(): Promise<void> {
    const content = this.content();
    const drafts = this.deps.folderId(this.s.accountId, "drafts");
    if (!content || !drafts) {
      this.set({ save: "error", saveError: drafts ? "No sender identity is available" : "This mailbox has no Drafts folder" });
      return;
    }
    const accountId = this.s.accountId;
    const previous = this.s.draftId;
    const snapshot = this.s;
    this.set({ save: "saving", saveError: null });
    try {
      const res = await this.deps.jmap.request([saveDraftCall(accountId, "save", content, drafts, previous)]);
      const r = res.get<{ created?: Record<string, { id: Id }> | null; notCreated?: Record<string, unknown> | null }>("save", "Email/set");
      const id = r.created?.["d"]?.id;
      if (!id) throw new JmapError("method", "notCreated", "The server did not save the draft");
      // Edits that arrived while saving keep the state dirty so the next pass saves them too.
      const changed = this.s !== snapshot && this.s.save === "dirty";
      this.set({ draftId: id, save: changed ? "dirty" : "saved" });
      this.deps.marker?.set({ accountId, draftId: id });
      this.deps.onDraftChanged?.(accountId);
      if (changed) this.resave = true;
    } catch (e) {
      let text = e instanceof Error ? e.message : "Could not save the draft";
      if (e instanceof JmapError && e.status === 429) {
        const w = waitText(e.retryAfter);
        text = `too many requests, saving will work again ${w ?? "in a moment"}`;
      }
      this.set({ save: "error", saveError: text });
    }
  }

  // ---------------------------------------------------------------------------------------------- send

  /** Validation messages in the order the user should fix them; empty = can send. */
  problems(): string[] {
    const s = this.s;
    const out: string[] = [];
    const all = [...s.to, ...s.cc, ...s.bcc];
    if (all.length === 0) out.push("Add at least one recipient.");
    const bad = all.filter((r) => !r.valid);
    if (bad.length) out.push(`${bad.length === 1 ? "This address is not valid" : "These addresses are not valid"}: ${bad.map((r) => r.raw).join(", ")}`);
    // The envelope lists each address once, so that is what the server counts.
    const distinct = new Set(all.filter((r) => r.valid).map((r) => r.email.trim().toLowerCase())).size;
    if (distinct > MAX_RECIPIENTS) {
      out.push(`A message can have at most ${MAX_RECIPIENTS} recipients (To, Cc and Bcc together). Remove ${distinct - MAX_RECIPIENTS}.`);
    }
    if (s.attachments.some((a) => a.status === "uploading")) out.push("Wait for attachments to finish uploading.");
    if (s.attachments.some((a) => a.status === "error")) out.push("Remove or retry the attachments that failed.");
    if (!this.deps.identities().some((i) => i.id === s.identityId)) out.push("Choose a sender.");
    return out;
  }

  /**
   * Sends. Returns true only after EmailSubmission/set succeeded. A second call while one is in flight, or after
   * success, returns false without touching the network (duplicate-send guard).
   */
  async send(): Promise<boolean> {
    if (this.sendLock || this.s.send === "sent") return false;
    const problems = this.problems();
    if (problems.length) {
      this.set({ send: "error", sendError: problems[0] ?? "Cannot send" });
      return false;
    }
    this.sendLock = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.set({ send: "sending", sendError: null });
    try {
      if (this.saving) await this.saving.catch(() => undefined);
      const content = this.content();
      const ident = this.deps.identities().find((i) => i.id === this.s.identityId);
      const accountId = this.s.accountId;
      const drafts = this.deps.folderId(accountId, "drafts");
      const sent = this.deps.folderId(accountId, "sent");
      if (!content || !ident || !drafts || !sent) {
        throw new JmapError("request", "no_folder", !sent ? "This mailbox has no Sent folder" : "This mailbox has no Drafts folder");
      }
      const res = await this.deps.jmap.request(
        sendCalls({ accountId, content, identityId: ident.id, draftsMailboxId: drafts, sentMailboxId: sent, idempotencyKey: this.idemKey }),
      );
      const created = res.get<{ created?: Record<string, { id: Id }> | null; notCreated?: Record<string, { type?: string; description?: string }> | null }>("send-e", "Email/set");
      const emailId = created.created?.["m"]?.id;
      if (!emailId) {
        const t = created.notCreated?.["m"];
        throw new JmapError("method", t?.type ?? "notCreated", t?.description ?? "The server did not accept the message");
      }
      let submitted = false;
      try {
        const sub = res.get<{ created?: Record<string, unknown> | null; notCreated?: Record<string, { type?: string; description?: string }> | null }>("send-s", "EmailSubmission/set");
        if (sub.created?.["s"]) submitted = true;
        else {
          const t = sub.notCreated?.["s"];
          throw new JmapError("method", t?.type ?? "notCreated", t?.description ?? "The mail server did not accept the message");
        }
      } finally {
        if (!submitted) void this.destroyDraft(accountId, emailId); // the copy created for sending must not linger as a second draft
      }
      // Success: the server accepted the submission. Only now is the message "sent".
      this.set({ send: "sent", save: "clean" });
      const old = this.s.draftId;
      if (old) void this.destroyDraft(accountId, old);
      this.deps.marker?.set(null);
      this.deps.onSent?.(accountId);
      return true;
    } catch (e) {
      if (e instanceof JmapError && e.code === "duplicate_submission") {
        // 409: this key was already submitted (an earlier attempt whose answer we never saw). The guard runs before
        // anything is forwarded, so this request created nothing: the message is already on its way.
        this.set({ send: "sent", save: "clean" });
        const old = this.s.draftId;
        if (old) void this.destroyDraft(this.s.accountId, old);
        this.deps.marker?.set(null);
        this.deps.onSent?.(this.s.accountId);
        return true;
      }
      const network = e instanceof JmapError && (e.kind === "network" || e.kind === "server");
      // An answer that was never received may still have been processed: keep the key so the Worker's dedupe
      // rejects a second submission. A definite refusal gets a fresh key.
      if (!network) this.idemKey = (this.deps.uuid ?? (() => crypto.randomUUID()))();
      this.set({ send: "error", sendError: sendErrorText(e) });
      // A refusal must not cost the user their text: make sure it is (re)saved as a draft.
      if (!network && !this.s.draftId) {
        this.set({ save: "dirty" });
        this.schedule();
      }
      this.sendLock = false;
      return false;
    }
  }

  private async destroyDraft(accountId: Id, id: Id): Promise<void> {
    try {
      await this.deps.jmap.request([emailDestroy(accountId, "x", [id])]);
      this.deps.onDraftChanged?.(accountId);
    } catch {
      /* best effort: a stale draft is visible in Drafts and can be deleted there */
    }
  }

  /** Deletes the saved draft and stops everything. */
  async discard(): Promise<void> {
    this.dispose();
    const { accountId, draftId } = this.s;
    this.deps.marker?.set(null);
    if (draftId) await this.destroyDraft(accountId, draftId);
  }

  /** Stops timers and uploads. Does not delete anything. */
  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const c of this.aborters.values()) c.abort();
    this.aborters.clear();
  }

  /** Close with save: pending edits are written first. */
  async close(): Promise<void> {
    if (this.s.send !== "sent") await this.flush();
    this.dispose();
  }

  /** Switch editor mode keeping the content. */
  setMode(mode: "rich" | "plain"): void {
    if (mode === this.s.mode) return;
    const body = mode === "plain" ? htmlToPlain(this.s.body) : plainToHtml(this.s.body);
    this.update({ mode, body });
  }
}

/** "in 30 seconds", "in about 12 minutes", "in about 5 hours". Null when the server gave no Retry-After. */
export function waitText(seconds: number | null): string | null {
  if (seconds === null) return null;
  if (seconds < 90) return `in ${Math.max(1, seconds)} second${seconds === 1 ? "" : "s"}`;
  if (seconds < 5400) return `in about ${Math.round(seconds / 60)} minutes`;
  const h = Math.round(seconds / 3600);
  return `in about ${h} hour${h === 1 ? "" : "s"}`;
}

export function sendErrorText(e: unknown): string {
  if (e instanceof JmapError) {
    if (e.kind === "network") return "Could not reach the server. The message was not sent. Check your connection and try again.";
    // Visible From not one of the user's addresses: 200 with notCreated.<key>.type = forbiddenFrom. Nothing was sent.
    if (e.code === "forbiddenFrom") return "This address is not authorized as a sender. Choose another sender; the message was not sent and your draft is kept.";
    // Envelope mailFrom mismatch (403) is the same refusal at the request level.
    if (e.code === "sender_not_allowed") return "This address is not authorized as a sender. The message was not sent.";
    if (e.code === "too_many_recipients") return `Too many recipients: at most ${MAX_RECIPIENTS} per message (To, Cc and Bcc together). Remove some and send again.`;
    if (e.code === "send_budget_exceeded") {
      const w = waitText(e.retryAfter);
      return `Daily sending limit reached for this mailbox. The message was not sent and your draft is kept.${w ? ` You can send again ${w}.` : ""}`;
    }
    if (e.code === "rate_limited" || e.status === 429) {
      const w = waitText(e.retryAfter);
      return `Too many requests in a short time. The message was not sent.${w ? ` Try again ${w}.` : " Try again in a moment."}`;
    }
    // Both are client bugs by contract (the builders never emit them): say so instead of blaming the user.
    if (e.code === "header_property_forbidden" || e.code === "duplicate_creation_id") return "The message could not be prepared for sending (internal error). It was not sent; your draft is kept.";
    if (e.code === "no_folder") return e.message;
    if (e.kind === "server") return "The server could not confirm the message. It may or may not have been sent: check Sent before trying again.";
    return `The mail server did not accept the message (${e.message}). It was not sent.`;
  }
  return "The message was not sent.";
}
