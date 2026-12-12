import { useId } from "react";
import { PasswordField } from "./AuthFields";
import { passwordStrength } from "./passwordStrength";

export function passwordsValid(password: string, confirm: string, minLength: number): boolean {
  return password.length >= minLength && password === confirm;
}

/** New password + confirmation with a strength meter. Strength is advisory; the length rule is enforced. */
export function PasswordPair({
  password,
  confirm,
  onPassword,
  onConfirm,
  minLength,
  readOnly,
  passwordLabel = "Password",
}: {
  password: string;
  confirm: string;
  onPassword: (v: string) => void;
  onConfirm: (v: string) => void;
  minLength: number;
  readOnly?: boolean;
  passwordLabel?: string;
}) {
  const meterId = useId();
  const mismatchId = useId();
  const s = passwordStrength(password, minLength);
  const mismatch = confirm.length > 0 && confirm !== password;
  const filled = (i: number) => i < s.score;
  return (
    <>
      <div className="flex flex-col gap-1.5">
        <PasswordField
          label={passwordLabel}
          name="new-password"
          autoComplete="new-password"
          required
          value={password}
          onChange={(e) => onPassword(e.target.value)}
          readOnly={readOnly}
          aria-describedby={meterId}
        />
        <div id={meterId} className="flex flex-col gap-1.5">
          <div className="flex gap-1" aria-hidden="true">
            {[0, 1, 2, 3].map((i) => (
              <span
                key={i}
                className={`h-1 flex-1 rounded-full transition-colors duration-150 ${
                  filled(i) ? (s.score <= 2 ? "bg-danger" : "bg-accent") : "bg-active"
                }`}
              />
            ))}
          </div>
          <p className="m-0 text-xs text-fg-3">
            At least {minLength} characters.
            {s.score > 0 && (
              <>
                {" "}
                Strength: <span className="text-fg-2">{s.label}</span>
              </>
            )}
          </p>
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        <PasswordField
          label="Confirm password"
          toggleLabel="Show confirmation"
          name="confirm-password"
          autoComplete="new-password"
          required
          value={confirm}
          onChange={(e) => onConfirm(e.target.value)}
          readOnly={readOnly}
          invalid={mismatch}
          aria-describedby={mismatch ? mismatchId : undefined}
        />
        <p id={mismatchId} aria-live="polite" className="m-0 min-h-4 text-xs text-danger empty:hidden">
          {mismatch ? "The passwords don't match." : ""}
        </p>
      </div>
    </>
  );
}
