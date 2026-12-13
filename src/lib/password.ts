export const USERNAME_RE = /^[a-z_][a-z0-9_.-]{1,31}$/;
export const USERNAME_HINT = '2–32 lowercase letters, digits, . _ or -';

export function passwordProblem(pw: string): string | null {
  if (pw.length < 10) return 'At least 10 characters';
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(pw)).length;
  if (classes < 2) return 'Mix at least two of: lowercase, uppercase, digits, symbols';
  return null;
}

export function passwordScore(pw: string): number {
  let s = 0;
  if (pw.length >= 10) s++;
  if (pw.length >= 14) s++;
  if (/[A-Z]/.test(pw) && /[a-z]/.test(pw)) s++;
  if (/\d/.test(pw)) s++;
  if (/[^A-Za-z0-9]/.test(pw)) s++;
  return passwordProblem(pw) ? Math.min(1, s) : Math.max(2, Math.min(4, s));
}

export const SCORE_LABEL = ['Too weak', 'Weak', 'Fair', 'Strong', 'Excellent'];
