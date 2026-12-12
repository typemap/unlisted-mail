import { forwardRef, useId } from "react";
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from "react";
import { CircleNotch, WarningCircle, Info } from "@phosphor-icons/react";

type Variant = "primary" | "secondary" | "ghost" | "danger";

const VARIANT: Record<Variant, string> = {
  primary:
    "bg-accent text-accent-fg font-semibold hover:bg-accent-hover border border-transparent shadow-[0_0_0_0_var(--accent-glow)] hover:shadow-[0_0_24px_0_var(--accent-glow)] disabled:bg-active disabled:text-fg-off disabled:shadow-none",
  secondary: "border border-line-strong text-fg hover:border-accent/60 hover:bg-hover disabled:text-fg-off disabled:border-line",
  ghost: "border border-transparent text-fg-2 hover:bg-hover hover:text-fg disabled:text-fg-off",
  danger:
    "border border-line-strong text-danger hover:bg-hover disabled:text-fg-off disabled:border-line",
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  /** Shows a spinner and blocks activation without removing the button from the tab order. */
  busy?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "secondary", busy = false, className = "", children, onClick, type = "button", ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      aria-busy={busy || undefined}
      onClick={busy ? (e) => e.preventDefault() : onClick}
      className={`inline-flex h-9 items-center justify-center gap-2 rounded-[10px] px-4 text-sm font-medium transition-[background-color,border-color,color,box-shadow,transform] duration-200 ease-out active:translate-y-px disabled:cursor-not-allowed ${VARIANT[variant]} ${className}`}
      {...rest}
    >
      {busy && <CircleNotch size={14} weight="bold" aria-hidden="true" className="animate-spin" />}
      {children}
    </button>
  );
});

export interface FieldProps extends InputHTMLAttributes<HTMLInputElement> {
  label: string;
  hint?: ReactNode;
  invalid?: boolean;
}

export const Field = forwardRef<HTMLInputElement, FieldProps>(function Field(
  { label, hint, invalid, className = "", id, ...rest },
  ref,
) {
  const auto = useId();
  const fid = id ?? auto;
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={fid} className="text-xs font-medium text-fg-2">
        {label}
      </label>
      <input
        ref={ref}
        id={fid}
        aria-invalid={invalid || undefined}
        aria-describedby={hint ? `${fid}-hint` : undefined}
        className={`h-10 w-full rounded-[10px] border bg-app px-3 text-sm text-fg transition-colors duration-150 placeholder:text-fg-off hover:border-fg-off focus-visible:border-ring disabled:text-fg-off ${
          invalid ? "border-danger" : "border-line-strong/70"
        } ${className}`}
        {...rest}
      />
      {hint && (
        <p id={`${fid}-hint`} className="m-0 text-xs text-fg-3">
          {hint}
        </p>
      )}
    </div>
  );
});

/**
 * Inline message. Errors use role="alert" (announced immediately); info uses role="status".
 * Put it in the DOM only when it has something to say, so screen readers announce the change.
 */
export function Notice({
  tone = "error",
  children,
  className = "",
}: {
  tone?: "error" | "info";
  children: ReactNode;
  className?: string;
}) {
  const Icon = tone === "error" ? WarningCircle : Info;
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={`flex items-start gap-2 rounded-[10px] border px-3 py-2.5 text-xs ${
        tone === "error" ? "border-danger/50 text-danger" : "border-line-strong text-fg-2"
      } ${className}`}
    >
      <Icon size={14} weight="bold" aria-hidden="true" className="mt-px shrink-0" />
      <div className="min-w-0">{children}</div>
    </div>
  );
}

export function Spinner({ label }: { label: string }) {
  return (
    <p role="status" className="m-0 flex items-center gap-2 text-xs text-fg-3">
      <CircleNotch size={14} weight="bold" aria-hidden="true" className="animate-spin" />
      {label}
    </p>
  );
}
