// Brute-force limits on signing in (security finding NN-2, HQ T-0071).
//
// The password step and the 2FA step had no limit at all, and one ticket took any number of codes —
// a million TOTP codes are a few hours' work from one address. Now:
//   * failures are counted per user name and per address over a sliding 15 minutes; past the limit both
//     steps answer 429 with Retry-After, before the password is even compared;
//   * one ticket takes at most five codes, then the password step has to be passed again.
// In memory: the panel is one process, and a restart forgetting the counts costs an attacker a restart
// they cannot cause.
export const WINDOW_MS = 15 * 60 * 1000;
export const LIMITS = { perUser: 10, perIp: 30, codesPerTicket: 5 };

const fails = new Map();     // 'u:<name>' | 'ip:<addr>' -> [failure times]
const ticketUses = new Map(); // jti -> { n, exp }

const recent = (key, now) => (fails.get(key) || []).filter(t => now - t < WINDOW_MS);
const keys = ({ username, ip }) => [[`u:${String(username || '').toLowerCase()}`, LIMITS.perUser], [`ip:${ip || ''}`, LIMITS.perIp]];

/** Seconds to wait before this user or address may try again; 0 — go ahead. */
export function blockedFor(who, now = Date.now()) {
  let wait = 0;
  for (const [key, limit] of keys(who)) {
    const r = recent(key, now);
    if (r.length >= limit) wait = Math.max(wait, Math.ceil((r[r.length - limit] + WINDOW_MS - now) / 1000));
  }
  return wait;
}

export function failed(who, now = Date.now()) {
  for (const [key] of keys(who)) fails.set(key, [...recent(key, now), now]);
  if (fails.size > 10000) for (const [k] of fails) if (!recent(k, now).length) fails.delete(k);
}

/** A correct sign-in clears the user's count (the address keeps its own). */
export function succeeded(who) { fails.delete(keys(who)[0][0]); }

/** Counts one code against a ticket; true while the ticket still has attempts. */
export function ticketAttempt(jti, expSec, now = Date.now()) {
  for (const [k, v] of ticketUses) if (v.exp * 1000 < now) ticketUses.delete(k);
  const u = ticketUses.get(jti) || { n: 0, exp: expSec };
  u.n += 1;
  ticketUses.set(jti, u);
  return u.n <= LIMITS.codesPerTicket;
}

export function resetLoginGuard() { fails.clear(); ticketUses.clear(); }
