// Signing in and managing users (security findings NN-1, NN-2, NN-3 — HQ T-0071). Real HTTP through the
// real routers; the database models are in-memory stand-ins.
import assert from 'node:assert/strict';
import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { config } from '../src/config.js';
import { User } from '../src/models/User.js';
import { Role } from '../src/models/Role.js';
import { AuditLog } from '../src/models/AuditLog.js';
import { totpAt } from '../src/services/totp.js';
import { signSession, signTicket, verifySession, verifyTicket } from '../src/services/sessionTokens.js';
import { resetLoginGuard, LIMITS } from '../src/services/loginGuard.js';

let failures = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (e) { console.log(`  ✗ ${name}: ${e.message}`); failures++; }
};

// ---- stand-ins ----
const SECRET = 'JBSWY3DPEHPK3PXP';
const hash = await bcrypt.hash('right-password', 4);
const users = new Map();
const mk = (id, over = {}) => {
  const u = {
    id, _id: id, username: id, roleType: 'custom', roleId: null, active: true, passwordHash: hash,
    twoFactor: { enabled: false, secret: '', backupCodes: [], lastStep: -1 },
    markModified() {}, async save() { return this; }, async deleteOne() { users.delete(id); }, ...over,
  };
  users.set(id, u);
  return u;
};
mk('boss', { roleType: 'superadmin' });
mk('admin', { roleType: 'admin', twoFactor: { enabled: true, secret: SECRET, backupCodes: [], lastStep: -1 } });
mk('mgr', { roleId: 'r-mgr' });
mk('viewer', { roleId: 'r-view' });
mk('wide', { roleId: 'r-wide' });
const ROLES = {
  'r-mgr': { _id: 'r-mgr', permissions: ['users.manage', 'servers.view'] },
  'r-view': { _id: 'r-view', permissions: ['servers.view'] },
  'r-wide': { _id: 'r-wide', permissions: ['servers.view', 'servers.manage'] },
};
User.findOne = async (q) => [...users.values()].find(u => typeof q.username === 'string' && u.username === q.username) || null;
User.findById = async (id) => users.get(String(id)) || null;
User.create = async (d) => mk(d.username, d);
// The conditional write claimStep() relies on, with a yield in between as a database has.
User.updateOne = async (q, u) => {
  await new Promise(r => setImmediate(r));
  const doc = users.get(String(q._id));
  const step = u.$set['twoFactor.lastStep'];
  if (!doc || !((doc.twoFactor.lastStep ?? -1) < step)) return { modifiedCount: 0 };
  doc.twoFactor.lastStep = step;
  return { modifiedCount: 1 };
};
// Roles: plain objects for users.js (lean) and documents with save() for roles.js.
const roleDoc = (r) => (r ? Object.assign(r, { id: r._id, async save() { ROLES[r._id] = this; return this; } }) : null);
const ROLE_STORE = {
  install() {
    Role.findById = (id) => ({ lean: async () => ROLES[id] || null, then: (r, j) => Promise.resolve(roleDoc(ROLES[id])).then(r, j) });
    Role.findOne = async (q) => (typeof q.name === 'string' ? Object.values(ROLES).find(r => r.name === q.name) || null : null);
    Role.create = async (d) => { const id = `r-${Object.keys(ROLES).length + 1}`; ROLES[id] = { _id: id, ...d }; return roleDoc(ROLES[id]); };
    Role.findByIdAndDelete = async (id) => { const r = ROLES[id]; delete ROLES[id]; return r || null; };
    User.countDocuments = async () => 0;
  },
};
AuditLog.create = async () => ({});
ROLE_STORE.install();

const { authRouter } = await import('../src/routes/auth.js');
const { usersRouter } = await import('../src/routes/users.js');
const { rolesRouter } = await import('../src/routes/roles.js');
const { v1Router } = await import('../src/api/v1.js');
const app = express();
app.set('trust proxy', false);
app.use(express.json());
app.use('/api/auth', authRouter);
app.use('/api/users', usersRouter);
app.use('/api/roles', rolesRouter);
app.use('/api/v1', v1Router);
const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${srv.address().port}/api`;
const call = async (method, path, { token, body } = {}) => {
  const res = await fetch(base + path, {
    method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, json, headers: res.headers };
};
const session = (id) => signSession(users.get(id));
const codeAt = (offsetSteps = 0) => totpAt(SECRET, Date.now() / 1000 + offsetSteps * 30);

console.log('\nNN-1 — A 2FA TICKET IS NOT A SESSION:');

await check('the ticket from the password step is refused on a protected route (401)', async () => {
  resetLoginGuard();
  const r = await call('POST', '/auth/login', { body: { username: 'admin', password: 'right-password' } });
  assert.equal(r.json.twoFactorRequired, true);
  assert.equal((await call('GET', '/auth/me', { token: r.json.ticket })).status, 401);
  assert.equal((await call('GET', '/users', { token: r.json.ticket })).status, 401);
});

await check('the session after 2FA is accepted (200)', async () => {
  resetLoginGuard();
  users.get('admin').twoFactor.lastStep = -1;
  const t = (await call('POST', '/auth/login', { body: { username: 'admin', password: 'right-password' } })).json.ticket;
  const r = await call('POST', '/auth/login/2fa', { body: { ticket: t, code: codeAt() } });
  assert.equal(r.status, 200);
  const me = await call('GET', '/auth/me', { token: r.json.token });
  assert.equal(me.status, 200);
  assert.equal(me.json.username, 'admin');
});

await check('an expired ticket is refused at the 2FA step (401)', async () => {
  const old = jwt.sign({ sub: 'admin', typ: '2fa', jti: 'x', exp: Math.floor(Date.now() / 1000) - 10 }, 'k', { audience: 'nnm-2fa-ticket' });
  assert.equal((await call('POST', '/auth/login/2fa', { body: { ticket: old, code: codeAt() } })).status, 401);
  // A real ticket, read six minutes on: expired.
  const real = signTicket(users.get('admin'));
  const now = Math.floor(Date.now() / 1000);
  assert.equal(verifyTicket(real, { clockTimestamp: now + 60 }).typ, '2fa');
  assert.throws(() => verifyTicket(real, { clockTimestamp: now + 360 }), /expired/);
});

await check('the ticket is refused by the external API too (/api/v1 → 401)', async () => {
  resetLoginGuard();
  const t = (await call('POST', '/auth/login', { body: { username: 'admin', password: 'right-password' } })).json.ticket;
  const r = await call('GET', '/v1/servers', { token: t });
  assert.equal(r.status, 401);
});

await check('the old ticket shape (same secret, {twofa:true}) and a session without typ are not sessions', async () => {
  const oldTicket = jwt.sign({ sub: 'admin', twofa: true }, config.jwtSecret, { expiresIn: '5m' });
  const oldSession = jwt.sign({ sub: 'admin', username: 'admin' }, config.jwtSecret, { expiresIn: '5m' });
  assert.equal((await call('GET', '/auth/me', { token: oldTicket })).status, 401);
  assert.equal((await call('GET', '/auth/me', { token: oldSession })).status, 401);
});

await check('a session is no ticket, a ticket is no session — by type, audience and key', () => {
  const s = session('admin');
  const t = signTicket(users.get('admin'));
  assert.equal(verifySession(s).typ, 'session');
  assert.equal(verifyTicket(t).typ, '2fa');
  assert.throws(() => verifySession(t));
  assert.throws(() => verifyTicket(s));
  // Even with the audience check forgotten, the ticket is not signed with the session secret.
  assert.throws(() => jwt.verify(t, config.jwtSecret));
});

console.log('\nNN-2 — LIMITS ON SIGNING IN:');

await check('a Mongo operator as the user name is refused, not looked up', async () => {
  resetLoginGuard();
  const r = await call('POST', '/auth/login', { body: { username: { $regex: '^a' }, password: 'x' } });
  assert.equal(r.status, 400);
});

await check(`after ${LIMITS.perUser} wrong passwords the name is blocked — even with the right one — with Retry-After`, async () => {
  resetLoginGuard();
  for (let i = 0; i < LIMITS.perUser; i++) {
    assert.equal((await call('POST', '/auth/login', { body: { username: 'viewer', password: 'wrong' } })).status, 401);
  }
  const r = await call('POST', '/auth/login', { body: { username: 'viewer', password: 'right-password' } });
  assert.equal(r.status, 429);
  assert.equal(r.json.code, 'too_many_attempts');
  assert.ok(Number(r.headers.get('retry-after')) > 0);
  resetLoginGuard();
  assert.equal((await call('POST', '/auth/login', { body: { username: 'viewer', password: 'right-password' } })).status, 200);
});

await check(`one ticket takes ${LIMITS.codesPerTicket} codes, then the password again`, async () => {
  resetLoginGuard();
  const t = (await call('POST', '/auth/login', { body: { username: 'admin', password: 'right-password' } })).json.ticket;
  for (let i = 0; i < LIMITS.codesPerTicket; i++) {
    assert.equal((await call('POST', '/auth/login/2fa', { body: { ticket: t, code: '000000' } })).status, 401);
  }
  const r = await call('POST', '/auth/login/2fa', { body: { ticket: t, code: codeAt() } });
  assert.equal(r.status, 401);
  assert.equal(r.json.code, 'ticket_used_up');
});

await check('the same code sent twice at the same moment signs in once', async () => {
  resetLoginGuard();
  users.get('admin').twoFactor.lastStep = -1;
  const code = codeAt();
  const t1 = (await call('POST', '/auth/login', { body: { username: 'admin', password: 'right-password' } })).json.ticket;
  const t2 = (await call('POST', '/auth/login', { body: { username: 'admin', password: 'right-password' } })).json.ticket;
  const r = await Promise.all([t1, t2].map(t => call('POST', '/auth/login/2fa', { body: { ticket: t, code } })));
  assert.deepEqual(r.map(x => x.status).sort(), [200, 401]);
});

await check('a TOTP code is good once', async () => {
  resetLoginGuard();
  users.get('admin').twoFactor.lastStep = -1;
  const code = codeAt();
  const t1 = (await call('POST', '/auth/login', { body: { username: 'admin', password: 'right-password' } })).json.ticket;
  assert.equal((await call('POST', '/auth/login/2fa', { body: { ticket: t1, code } })).status, 200);
  const t2 = (await call('POST', '/auth/login', { body: { username: 'admin', password: 'right-password' } })).json.ticket;
  assert.equal((await call('POST', '/auth/login/2fa', { body: { ticket: t2, code } })).status, 401, 'replayed');
});

console.log('\nNN-3 — users.manage IS NOT A WAY UP:');
resetLoginGuard();
const mgr = session('mgr');

await check('a manager cannot set the password of an admin, reset their 2FA or delete them', async () => {
  assert.equal((await call('PUT', '/users/admin', { token: mgr, body: { password: 'taken-over' } })).status, 403);
  assert.equal((await call('POST', '/users/admin/reset-2fa', { token: mgr })).status, 403);
  assert.equal((await call('DELETE', '/users/admin', { token: mgr })).status, 403);
  assert.equal(users.get('admin').passwordHash, hash);
  assert.equal(users.get('admin').twoFactor.enabled, true);
});

await check('nor touch a user whose permissions go beyond theirs', async () => {
  assert.equal((await call('PUT', '/users/wide', { token: mgr, body: { password: 'x12345678' } })).status, 403);
});

await check('nor give anyone — themself included — a role wider than their own', async () => {
  assert.equal((await call('PUT', '/users/viewer', { token: mgr, body: { roleType: 'custom', roleId: 'r-wide' } })).status, 403);
  assert.equal((await call('POST', '/users', { token: mgr, body: { username: 'new', password: 'p', roleType: 'custom', roleId: 'r-wide' } })).status, 403);
  assert.equal((await call('PUT', '/users/mgr', { token: mgr, body: { roleId: 'r-view' } })).status, 403, 'own role');
  assert.equal(users.get('viewer').roleId, 'r-view');
});

await check('within their reach it still works', async () => {
  assert.equal((await call('PUT', '/users/viewer', { token: mgr, body: { password: 'new-password' } })).status, 200);
  assert.equal((await call('POST', '/users', { token: mgr, body: { username: 'new2', password: 'p', roleType: 'custom', roleId: 'r-view' } })).status, 201);
});

await check('the superadmin keeps full control', async () => {
  assert.equal((await call('PUT', '/users/admin', { token: session('boss'), body: { active: true } })).status, 200);
  assert.equal((await call('PUT', '/users/viewer', { token: session('boss'), body: { roleType: 'custom', roleId: 'r-wide' } })).status, 200);
});

console.log('\nNN-3 — roles.manage IS NOT A WAY UP:');
ROLES['r-roles'] = { _id: 'r-roles', name: 'roles', permissions: ['roles.manage', 'servers.view'] };
mk('roler', { roleId: 'r-roles' });
const roler = session('roler');

await check('a role manager cannot write a permission they lack into a role — new or existing', async () => {
  const c = await call('POST', '/roles', { token: roler, body: { name: 'sneaky', permissions: ['servers.view', 'users.manage'] } });
  assert.equal(c.status, 403);
  assert.match(c.json.error, /users\.manage/);
  assert.equal((await call('PUT', '/roles/r-view', { token: roler, body: { permissions: ['servers.view', 'servers.manage'] } })).status, 403);
  assert.deepEqual(ROLES['r-view'].permissions, ['servers.view']);
});

await check('nor change or delete their own role, or a role wider than them', async () => {
  assert.equal((await call('PUT', '/roles/r-roles', { token: roler, body: { permissions: ['roles.manage', 'servers.view'] } })).status, 403);
  assert.equal((await call('DELETE', '/roles/r-roles', { token: roler })).status, 403);
  assert.equal((await call('PUT', '/roles/r-wide', { token: roler, body: { description: 'x' } })).status, 403);
  assert.equal((await call('DELETE', '/roles/r-wide', { token: roler })).status, 403);
});

await check('within their permissions it works; a name is a string, not a query', async () => {
  assert.equal((await call('POST', '/roles', { token: roler, body: { name: 'viewers-2', permissions: ['servers.view'] } })).status, 201);
  assert.equal((await call('PUT', '/roles/r-view', { token: roler, body: { description: 'read only' } })).status, 200);
  assert.equal((await call('POST', '/roles', { token: roler, body: { name: { $ne: '' }, permissions: [] } })).status, 400);
});

console.log('\nNN-3 — FUNCTIONS GO WITH THE ROLE, AND ONLY AS FAR AS ONE\'S OWN:');
ROLES['r-fn'] = { _id: 'r-fn', name: 'runner', permissions: ['servers.view'], functionIds: ['f1', 'f2'] };
mk('runner', { roleId: 'r-fn' });

await check('a role manager cannot put functions their own role does not run into a role', async () => {
  assert.equal((await call('POST', '/roles', { token: roler, body: { name: 'all-fns', permissions: ['servers.view'], functionIds: ['f1'] } })).status, 403);
  assert.equal((await call('PUT', '/roles/r-view', { token: roler, body: { functionIds: ['f2'] } })).status, 403);
  assert.equal((await call('PUT', '/roles/r-fn', { token: roler, body: { description: 'x' } })).status, 403, 'a role running more than them');
  ROLES['r-roles'].functionIds = ['f1'];
  assert.equal((await call('POST', '/roles', { token: roler, body: { name: 'one-fn', permissions: ['servers.view'], functionIds: ['f1'] } })).status, 201);
  ROLES['r-roles'].functionIds = [];
});

await check('a user manager cannot hand such a role out, nor reach a user who runs more', async () => {
  assert.equal((await call('PUT', '/users/viewer', { token: mgr, body: { roleType: 'custom', roleId: 'r-fn' } })).status, 403);
  assert.equal((await call('POST', '/users', { token: mgr, body: { username: 'puppet', password: 'p', roleType: 'custom', roleId: 'r-fn' } })).status, 403);
  assert.equal((await call('PUT', '/users/runner', { token: mgr, body: { password: 'x12345678' } })).status, 403);
});

await check('the superadmin still writes any role', async () => {
  assert.equal((await call('PUT', '/roles/r-view', { token: session('boss'), body: { permissions: ['servers.view', 'servers.manage'] } })).status, 200);
});

srv.close();
console.log(failures ? `\n${failures} auth security check(s) failed` : '\nall auth security checks passed');
process.exit(failures ? 1 : 0);
