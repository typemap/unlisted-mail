import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { DURATION, EASE_OUT } from "@pm/ui";
import { Check, Copy, DownloadSimple } from "@phosphor-icons/react";
import { Button, Field, Notice } from "../components/ui";

/** Two distinct positions (0-based, ascending) to re-type. */
function pickChecks(count: number): [number, number] {
  const r = new Uint32Array(2);
  crypto.getRandomValues(r);
  const a = r[0]! % count;
  let b = r[1]! % (count - 1);
  if (b >= a) b += 1;
  return a < b ? [a, b] : [b, a];
}

export function phraseText(words: string[], address?: string): string {
  const lines = words.map((w, i) => `${String(i + 1).padStart(2, " ")}. ${w}`);
  return [
    "Recovery phrase",
    ...(address ? [`Account: ${address}`] : []),
    "",
    ...lines,
    "",
    "Keep this safe and private. It is the only way to recover your account if you forget your password.",
    "Anyone who has it can take over the account. It cannot be shown again.",
    "",
  ].join("\n");
}

/**
 * Shows the 12 recovery words once. Continue unlocks only after the user confirms they saved the phrase
 * and re-types two random words, so a skipped copy is caught before the phrase is gone for good.
 */
export function RecoveryPhraseStep({
  words,
  address,
  heading = "Save your recovery phrase",
  intro,
  continueLabel = "Continue",
  onContinue,
}: {
  words: string[];
  address?: string;
  heading?: string;
  intro: string;
  continueLabel?: string;
  onContinue: () => void;
}) {
  const [saved, setSaved] = useState(false);
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  const [answers, setAnswers] = useState<[string, string]>(["", ""]);
  const [touched, setTouched] = useState<[boolean, boolean]>([false, false]);
  const checks = useMemo(() => pickChecks(words.length), [words]);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const firstCheck = useRef<HTMLInputElement>(null);

  useEffect(() => headingRef.current?.focus(), []);
  useEffect(() => {
    if (saved) firstCheck.current?.focus();
  }, [saved]);
  useEffect(() => {
    if (copy !== "copied") return;
    const id = window.setTimeout(() => setCopy("idle"), 2500);
    return () => window.clearTimeout(id);
  }, [copy]);

  const norm = (s: string) => s.trim().toLowerCase();
  const correct = checks.map((idx, n) => norm(answers[n]!) === norm(words[idx]!));
  const verified = saved && correct.every(Boolean);

  async function onCopy() {
    try {
      await navigator.clipboard.writeText(words.join(" "));
      setCopy("copied");
    } catch {
      setCopy("failed");
    }
  }

  function onDownload() {
    const url = URL.createObjectURL(new Blob([phraseText(words, address)], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "recovery-phrase.txt";
    document.body.append(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // Leaving now would lose the phrase for good.
  useEffect(() => {
    if (verified) return;
    const on = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", on);
    return () => window.removeEventListener("beforeunload", on);
  }, [verified]);

  return (
    <div>
      <h1 ref={headingRef} tabIndex={-1} className="m-0 mb-2 text-[1.75rem] font-semibold leading-tight tracking-[-0.02em] text-fg outline-none">
        {heading}
      </h1>
      <p className="m-0 mb-4 text-xs text-fg-3">{intro}</p>

      <ol
        aria-label="Recovery phrase, 12 words"
        className="m-0 mb-3 grid list-none grid-cols-2 gap-x-4 gap-y-1.5 rounded-md border border-line-strong/70 bg-surface p-3 sm:grid-cols-3"
      >
        {words.map((w, i) => (
          <li key={i} className="flex items-baseline gap-2 font-mono text-sm text-fg">
            <span className="w-5 shrink-0 text-right text-xs tabular-nums text-fg-3">{i + 1}</span>
            <span className="select-all">{w}</span>
          </li>
        ))}
      </ol>

      <div className="mb-3 flex flex-wrap gap-2">
        <Button onClick={() => void onCopy()}>
          {copy === "copied" ? (
            <Check size={14} weight="bold" aria-hidden="true" />
          ) : (
            <Copy size={14} weight="bold" aria-hidden="true" />
          )}
          {copy === "copied" ? "Copied" : "Copy"}
        </Button>
        <Button onClick={onDownload}>
          <DownloadSimple size={14} weight="bold" aria-hidden="true" />
          Download .txt
        </Button>
      </div>
      <p aria-live="polite" className="m-0 mb-3 text-xs text-danger empty:hidden">
        {copy === "failed" ? "Couldn't copy. Select the words and copy them by hand." : ""}
      </p>

      <Notice tone="info" className="mb-4">
        Shown only once. If you lose it and forget your password, the account can't be recovered.
      </Notice>

      <label className="mb-4 flex cursor-pointer items-start gap-2.5 text-sm text-fg">
        <input
          type="checkbox"
          checked={saved}
          onChange={(e) => setSaved(e.target.checked)}
          className="mt-0.5 size-4 shrink-0 accent-[var(--accent)]"
        />
        <span>I saved my recovery phrase somewhere safe</span>
      </label>

      <AnimatePresence initial={false}>
        {saved && (
          <motion.div
            key="verify"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: DURATION.base, ease: EASE_OUT }}
            className="mb-4"
          >
            <p className="m-0 mb-3 text-xs text-fg-3">
              To be sure, type the words at positions {checks[0]! + 1} and {checks[1]! + 1}.
            </p>
            <div className="grid grid-cols-2 gap-3">
              {checks.map((idx, n) => (
                <Field
                  key={idx}
                  ref={n === 0 ? firstCheck : undefined}
                  label={`Word ${idx + 1}`}
                  name={`check-${idx + 1}`}
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  className="font-mono"
                  value={answers[n]!}
                  onChange={(e) =>
                    setAnswers((a) => (n === 0 ? [e.target.value, a[1]] : [a[0], e.target.value]))
                  }
                  onBlur={() => setTouched((t) => (n === 0 ? [true, t[1]] : [t[0], true]))}
                  invalid={touched[n]! && answers[n]!.length > 0 && !correct[n]}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && verified) onContinue();
                  }}
                />
              ))}
            </div>
            <p aria-live="polite" className="m-0 mt-2 text-xs text-danger empty:hidden">
              {touched.some(Boolean) && answers.some((a, n) => a.length > 0 && !correct[n])
                ? "These don't match your phrase. Check the numbers."
                : ""}
            </p>
          </motion.div>
        )}
      </AnimatePresence>

      <Button variant="primary" className="h-10! w-full rounded-[10px]!" disabled={!verified} onClick={onContinue}>
        {continueLabel}
      </Button>
    </div>
  );
}
