import { useEffect, useRef, useState } from "react";
import { MagnifyingGlass, X } from "@phosphor-icons/react";
import { useMail } from "../state/mail";
import type { MailboxRef } from "../ipc/types";

export const SEARCH_ID = "search-input";
export function focusSearch(): void {
  const el = document.getElementById(SEARCH_ID) as HTMLInputElement | null;
  el?.focus();
  el?.select();
}

export function SearchBox() {
  const m = useMail();
  const [text, setText] = useState("");
  const [wide, setWide] = useState(false);
  const lastBox = useRef<MailboxRef>({ kind: "unified", role: "inbox" });
  const timer = useRef<number | undefined>(undefined);
  const view = m.view;

  if (view.kind === "mailbox") lastBox.current = view.mailbox;

  // Leaving search by choosing a mailbox clears the box.
  useEffect(() => {
    if (view.kind === "mailbox") setText("");
    if (view.kind === "mailbox") setWide(false);
  }, [view]);

  const folderAccount = (): string | undefined => {
    const b = lastBox.current;
    return b.kind === "folder" ? m.folderById(b.folderId)?.accountId : undefined;
  };
  const scopeAccount = wide ? undefined : folderAccount();
  const scopeEmail = scopeAccount ? m.accountById(scopeAccount)?.email : undefined;

  const run = (q: string, account: string | undefined) => {
    window.clearTimeout(timer.current);
    const t = q.trim();
    if (!t) {
      if (m.view.kind === "search") m.setView({ kind: "mailbox", mailbox: lastBox.current });
      return;
    }
    timer.current = window.setTimeout(() => m.setView({ kind: "search", query: t, ...(account ? { accountId: account } : {}) }), 220);
  };

  useEffect(() => () => window.clearTimeout(timer.current), []);

  const clear = () => {
    window.clearTimeout(timer.current);
    setText("");
    setWide(false);
    if (m.view.kind === "search") m.setView({ kind: "mailbox", mailbox: lastBox.current });
  };

  return (
    <div className="px-3 pb-2">
      <div role="search" className="flex h-9 items-center gap-2 rounded-full border border-line bg-surface px-3 transition-colors focus-within:border-line-strong">
        <MagnifyingGlass size={15} aria-hidden="true" className="shrink-0 text-fg-3" />
        <input
          id={SEARCH_ID}
          type="search"
          value={text}
          placeholder="Search mail"
          aria-label="Search mail"
          aria-keyshortcuts="Control+K /"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setText(e.target.value);
            run(e.target.value, scopeAccount);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              clear();
              (e.target as HTMLInputElement).blur();
            } else if (e.key === "Enter") {
              window.clearTimeout(timer.current);
              const t = text.trim();
              if (t) m.setView({ kind: "search", query: t, ...(scopeAccount ? { accountId: scopeAccount } : {}) });
            }
          }}
          className="min-w-0 flex-1 appearance-none bg-transparent text-sm text-fg outline-none placeholder:text-fg-3 [&::-webkit-search-cancel-button]:hidden"
        />
        {text ? (
          <button type="button" aria-label="Clear search" onClick={clear} className="grid h-5 w-5 place-items-center rounded-full text-fg-3 hover:text-fg">
            <X size={12} aria-hidden="true" />
          </button>
        ) : (
          <kbd className="font-mono text-[11px] text-fg-3" aria-hidden="true">
            /
          </kbd>
        )}
      </div>
      {scopeEmail && text ? (
        <p className="mt-1.5 px-1 text-xs text-fg-3">
          Searching {scopeEmail} ·{" "}
          <button
            type="button"
            className="text-accent underline-offset-2 hover:underline"
            onClick={() => {
              setWide(true);
              run(text, undefined);
            }}
          >
            search all accounts
          </button>
        </p>
      ) : null}
    </div>
  );
}
