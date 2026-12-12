import { forwardRef, useId, useState } from "react";
import type { InputHTMLAttributes, ReactNode } from "react";
import { Eye, EyeSlash } from "@phosphor-icons/react";

export interface AuthFieldProps extends InputHTMLAttributes<HTMLInputElement> {
  label: string;
  invalid?: boolean;
  /** Attached box on the right inside the same group, e.g. the mail domain. */
  suffix?: ReactNode;
  /** Free slot on the right of the input (e.g. the show-password toggle). */
  trailing?: ReactNode;
}

export const groupClass = (invalid: boolean | undefined) =>
  `flex h-10 w-full items-stretch overflow-hidden rounded-[10px] border bg-app text-sm transition-colors duration-150 hover:border-fg-off has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-1 has-[input:focus-visible]:outline-ring has-[select:focus-visible]:outline-2 has-[select:focus-visible]:outline-offset-1 has-[select:focus-visible]:outline-ring ${
    invalid ? "border-danger" : "border-line-strong/70"
  }`;

/** Labelled input in a 40px filled group. The group draws the focus ring, so the input's own outline is off. */
export const AuthField = forwardRef<HTMLInputElement, AuthFieldProps>(function AuthField(
  { label, invalid, suffix, trailing, className = "", id, ...rest },
  ref,
) {
  const auto = useId();
  const fid = id ?? auto;
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={fid} className="text-[0.8125rem] font-medium text-fg-2">
        {label}
      </label>
      <div className={groupClass(invalid)}>
        <input
          ref={ref}
          id={fid}
          aria-invalid={invalid || undefined}
          className={`h-full min-w-0 flex-1 bg-transparent px-3 text-sm text-fg outline-none! placeholder:text-fg-off ${className}`}
          {...rest}
        />
        {trailing}
        {suffix && (
          <span
            className={`flex items-center border-l border-line-strong/70 bg-hover text-fg-3 ${
              typeof suffix === "string" ? "select-none px-3" : ""
            }`}
          >
            {suffix}
          </span>
        )}
      </div>
    </div>
  );
});

/** Password input with an eye toggle. The toggle is a real button with aria-pressed. */
export const PasswordField = forwardRef<HTMLInputElement, Omit<AuthFieldProps, "type" | "trailing"> & { toggleLabel?: string }>(
  function PasswordField({ toggleLabel = "Show password", ...rest }, ref) {
    const [shown, setShown] = useState(false);
    const Icon = shown ? EyeSlash : Eye;
    return (
      <AuthField
        ref={ref}
        type={shown ? "text" : "password"}
        trailing={
          <button
            type="button"
            aria-label={toggleLabel}
            aria-pressed={shown}
            onClick={() => setShown((s) => !s)}
            className="grid w-10 shrink-0 place-items-center text-fg-3 hover:text-fg"
          >
            <Icon size={16} aria-hidden="true" />
          </button>
        }
        {...rest}
      />
    );
  },
);
