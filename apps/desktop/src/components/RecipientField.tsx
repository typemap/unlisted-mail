import { useId, useRef, useState } from "react";
import { X } from "@phosphor-icons/react";
import type { Address } from "../ipc/types";
import { isValidEmail, parseAddress, sameEmail, splitAddresses } from "../lib/address";

export function RecipientField({
  label,
  value,
  onChange,
  autoFocus,
}: {
  label: string;
  value: Address[];
  onChange: (v: Address[]) => void;
  autoFocus?: boolean;
}) {
  const [text, setText] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const errId = `${id}-err`;
  const invalid = value.filter((a) => !isValidEmail(a.email));

  const commit = (raw: string) => {
    const parts = splitAddresses(raw);
    if (parts.length === 0) return;
    const next = [...value];
    for (const p of parts) {
      const a = parseAddress(p);
      if (a.email && !next.some((n) => sameEmail(n, a))) next.push(a);
    }
    onChange(next);
    setText("");
  };

  return (
    <div className="flex min-h-10 items-start gap-2 border-b border-line px-4 py-1.5">
      <label htmlFor={id} className="w-9 shrink-0 pt-[7px] font-mono text-[11px] text-fg-3">
        {label}
      </label>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5" onClick={() => input.current?.focus()}>
        {value.map((a, i) => {
          const bad = !isValidEmail(a.email);
          return (
            <span
              key={`${a.email}-${i}`}
              className={`inline-flex h-7 max-w-full items-center gap-1 rounded-full border pl-2.5 pr-1 text-[13px] ${bad ? "border-danger/60 bg-danger/10 text-danger" : "border-line-strong bg-raised text-fg"}`}
              title={bad ? `"${a.email}" is not a valid email address` : a.email}
            >
              <span className="truncate">{a.name || a.email}</span>
              {bad ? <span className="sr-only"> (invalid address)</span> : null}
              <button
                type="button"
                aria-label={`Remove ${a.email}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onChange(value.filter((_, j) => j !== i));
                  input.current?.focus();
                }}
                className="grid h-5 w-5 place-items-center rounded-full text-fg-3 hover:bg-hover hover:text-fg"
              >
                <X size={11} aria-hidden="true" />
              </button>
            </span>
          );
        })}
        <input
          ref={input}
          id={id}
          type="text"
          value={text}
          autoFocus={autoFocus ?? false}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={invalid.length > 0}
          aria-describedby={invalid.length > 0 ? errId : undefined}
          onChange={(e) => {
            const v = e.target.value;
            // A trailing separator commits what came before it.
            if (/[,;]\s*$/.test(v)) commit(v);
            else setText(v);
          }}
          onKeyDown={(e) => {
            if ((e.key === "Enter" || e.key === "Tab") && text.trim()) {
              e.preventDefault();
              commit(text);
            } else if (e.key === " " && isValidEmail(text.trim())) {
              e.preventDefault();
              commit(text);
            } else if (e.key === "Backspace" && !text && value.length) {
              onChange(value.slice(0, -1));
            }
          }}
          onBlur={() => text.trim() && commit(text)}
          onPaste={(e) => {
            const t = e.clipboardData.getData("text/plain");
            if (/[,;\n]/.test(t)) {
              e.preventDefault();
              commit(text + t);
            }
          }}
          className="h-7 min-w-[120px] flex-1 bg-transparent text-sm text-fg outline-none"
        />
      </div>
      {invalid.length > 0 ? (
        <span id={errId} role="alert" className="pt-[7px] text-xs text-danger">
          {invalid.length === 1 ? "Invalid address" : `${invalid.length} invalid addresses`}
        </span>
      ) : null}
    </div>
  );
}
