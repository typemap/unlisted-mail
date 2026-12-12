export type Strength = { score: 0 | 1 | 2 | 3 | 4; label: string };

const LABELS = ["", "Too short", "Weak", "Good", "Strong"] as const;

/**
 * A cheap, honest indicator, not an entropy proof: length dominates, then character variety and repetition.
 * The server has the final say (weak_password).
 */
export function passwordStrength(password: string, minLength: number): Strength {
  if (password.length === 0) return { score: 0, label: LABELS[0] };
  if (password.length < minLength) return { score: 1, label: LABELS[1] };
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(password)).length;
  const unique = new Set(password).size;
  let score: 2 | 3 | 4 = 2;
  if (unique >= 8 && (password.length >= 16 || classes >= 3)) score = 3;
  if (unique >= 10 && (password.length >= 20 || (password.length >= 16 && classes >= 3))) score = 4;
  return { score, label: LABELS[score] };
}
