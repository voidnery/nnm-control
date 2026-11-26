// Session tokens and 2FA tickets — two different things that must never be mistaken for each other
// (security finding NN-1, HQ T-0071).
//
// Until 1.32.2 the ticket handed out after a correct password was a JWT `{sub, twofa}` signed with the
// same secret as sessions, and requireAuth checked only the signature: the ticket WAS a session, and
// the second factor protected nothing. Now:
//   * a session carries `typ: 'session'` and the audience `nnm-session`, and requireAuth accepts nothing
//     else — not a ticket, not an older token without `typ`, not any other JWT the secret ever signed;
//   * a ticket carries `typ: '2fa'`, its own audience, a `jti` (attempts are counted per ticket), lives
//     five minutes, and is signed with a key derived from the secret for this purpose only, so even a
//     check that forgot the audience could not take one for the other.
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';

export const SESSION_AUD = 'nnm-session';
export const TICKET_AUD = 'nnm-2fa-ticket';
export const TICKET_TTL_SEC = 300;

const ticketKey = () => crypto.createHmac('sha256', String(config.jwtSecret)).update('nnm-control 2fa ticket v1').digest();

export function signSession(user) {
  return jwt.sign({ sub: String(user.id), username: user.username, typ: 'session' }, config.jwtSecret,
    { expiresIn: config.jwtTtl, audience: SESSION_AUD });
}

/** The payload of a full session, or a throw — for a ticket, an expired token or anything else. */
export function verifySession(token) {
  const p = jwt.verify(token, config.jwtSecret, { audience: SESSION_AUD });
  if (p.typ !== 'session' || p.twofa) throw new Error('not a session token');
  return p;
}

export function signTicket(user) {
  return jwt.sign({ sub: String(user.id), typ: '2fa', jti: crypto.randomUUID() }, ticketKey(),
    { expiresIn: TICKET_TTL_SEC, audience: TICKET_AUD });
}

/** The payload of a 2FA ticket, or a throw — for a session, an expired ticket or anything else. */
export function verifyTicket(token, { clockTimestamp } = {}) {
  const p = jwt.verify(token, ticketKey(), { audience: TICKET_AUD, clockTimestamp });
  if (p.typ !== '2fa' || !p.jti) throw new Error('not a 2FA ticket');
  return p;
}
