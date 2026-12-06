import type { Role } from '@/services/accessService';

/**
 * Sessions of the `checkin` role end every day at 12:00 AM UTC+3 (21:00 UTC): a kiosk left
 * signed in must sign in again each day.
 */
export const CHECKIN_SESSION_RESET_UTC_OFFSET_MINUTES = 3 * 60;

const DAY_MS = 24 * 60 * 60 * 1000;
const OFFSET_MS = CHECKIN_SESSION_RESET_UTC_OFFSET_MINUTES * 60 * 1000;

/** The last daily reset of check-in sessions at or before `now`. */
export function lastCheckinSessionReset(now: Date = new Date()): Date {
  const local = new Date(now.getTime() + OFFSET_MS);
  const localMidnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  return new Date(localMidnight - OFFSET_MS);
}

/** The next daily reset of check-in sessions after `now`. */
export function nextCheckinSessionReset(now: Date = new Date()): Date {
  return new Date(lastCheckinSessionReset(now).getTime() + DAY_MS);
}

/** Whether sessions of `role` end at the daily reset. */
export function hasDailySessionReset(role: Role | string): boolean {
  return role === 'checkin';
}

/**
 * The time the session of a user of `role` ends at the latest, or `null` when the role has no
 * daily reset. A token can still expire earlier (`JWT_EXPIRES_IN`).
 */
export function sessionResetAt(role: Role | string, now: Date = new Date()): Date | null {
  return hasDailySessionReset(role) ? nextCheckinSessionReset(now) : null;
}

/**
 * Whether a token issued at `issuedAtSeconds` (the JWT `iat` claim) is still valid for `role`:
 * a token of a role with a daily reset is no longer valid after the reset that followed it.
 */
export function isSessionCurrent(
  role: Role | string,
  issuedAtSeconds: number | undefined,
  now: Date = new Date()
): boolean {
  if (!hasDailySessionReset(role)) return true;
  if (issuedAtSeconds === undefined) return false;
  return issuedAtSeconds * 1000 >= lastCheckinSessionReset(now).getTime();
}
