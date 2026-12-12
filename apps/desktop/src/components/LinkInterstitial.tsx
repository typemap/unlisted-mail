import { useState } from "react";
import { ArrowSquareOut, WarningCircle } from "@phosphor-icons/react";
import { useMail } from "../state/mail";
import { errorMessage } from "../ipc/client";
import { openExternal } from "../lib/files";
import { Button, Modal } from "./ui";

export interface LinkParts {
  scheme: string;
  userinfo: string;
  host: string;
  rest: string;
  idn: boolean;
  openable: boolean;
}

/** Splits a URL for display. `URL.hostname` is already punycode (xn--) for IDN hosts, which is what we show. */
export function parseLink(raw: string): LinkParts | null {
  try {
    const u = new URL(raw);
    const mail = u.protocol === "mailto:";
    const openable = ["http:", "https:", "mailto:"].includes(u.protocol);
    if (mail) return { scheme: "mailto:", userinfo: "", host: decodeURIComponent(u.pathname), rest: u.search, idn: false, openable };
    return {
      scheme: `${u.protocol}//`,
      userinfo: u.username || u.password ? `${u.username}${u.password ? `:${u.password}` : ""}@` : "",
      host: u.host,
      rest: `${u.pathname}${u.search}${u.hash}`,
      idn: u.hostname.split(".").some((l) => l.startsWith("xn--")),
      openable,
    };
  } catch {
    return null;
  }
}

export function LinkInterstitial({ url }: { url: string }) {
  const m = useMail();
  const [busy, setBusy] = useState(false);
  const p = parseLink(url);
  const close = () => m.requestLink(null);
  const open = async () => {
    setBusy(true);
    try {
      await openExternal(url);
      close();
    } catch (e) {
      m.toast(`Could not open the link: ${errorMessage(e)}`, "error");
      setBusy(false);
    }
  };
  return (
    <Modal title="Open link" onClose={close} width={520} labelledBy="link-title">
      <div className="p-5">
        <h2 id="link-title" className="text-lg font-semibold tracking-tight">
          Open this link in your browser?
        </h2>
        <p className="mt-1.5 text-sm text-fg-2">Links in mail can lead somewhere other than they say. Check the address before you go.</p>
        <p className="selectable mt-4 break-all rounded-[10px] border border-line bg-surface px-3.5 py-3 font-mono text-[12.5px] leading-relaxed text-fg-2" aria-label={`Link address: ${url}`}>
          {p ? (
            <>
              <span>{p.scheme}</span>
              {p.userinfo ? <span className="text-danger">{p.userinfo}</span> : null}
              <strong className="rounded bg-accent-subtle px-1 font-semibold text-fg">{p.host}</strong>
              <span>{p.rest}</span>
            </>
          ) : (
            url
          )}
        </p>
        {p?.idn ? (
          <p role="note" className="mt-3 flex gap-2 text-[13px] text-fg-2">
            <WarningCircle size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-[var(--sec-transport)]" />
            This address uses an international domain name, shown in its encoded form (xn--). Look-alike characters are a common phishing trick.
          </p>
        ) : null}
        {p?.userinfo ? (
          <p role="note" className="mt-3 flex gap-2 text-[13px] text-fg-2">
            <WarningCircle size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-danger" />
            The text before the @ is not the website. The real host is highlighted.
          </p>
        ) : null}
        {!p || !p.openable ? <p role="alert" className="mt-3 text-[13px] text-danger">This kind of link cannot be opened from mail.</p> : null}
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="ghost" onClick={close} data-autofocus>
            Cancel
          </Button>
          <Button variant="primary" icon={ArrowSquareOut} busy={busy} disabled={!p?.openable} onClick={() => void open()}>
            Open in browser
          </Button>
        </div>
      </div>
    </Modal>
  );
}
