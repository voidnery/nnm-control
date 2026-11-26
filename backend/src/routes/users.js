import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { User } from '../models/User.js';
import { Role } from '../models/Role.js';
import { requireAuth, requirePerm, resolvePermissions, within, myFunctionIds, functionsWithin } from '../middleware/auth.js';
import { logEvent } from '../services/audit.js';

export const usersRouter = Router();
usersRouter.use(requireAuth, requirePerm('users.manage'));

const pub = (u) => ({
  id: u.id, username: u.username, roleType: u.roleType,
  roleId: u.roleId, active: u.active, createdAt: u.createdAt,
  twoFactorEnabled: Boolean(u.twoFactor?.enabled),
});

// users.manage must not be a way up (security finding NN-3, HQ T-0071). It used to let its holder set the
// password and reset the 2FA of an admin — and sign in as them — and give themself any role. Now, unless
// you are the superadmin:
//   * admins (and the superadmin) are out of reach — their password, role, state, 2FA, deletion;
//   * so is anyone whose permissions go beyond yours;
//   * a role you assign may hold only permissions you have yourself;
//   * your own role and state are not yours to change here.
async function outOfReach(req, target) {
  if (req.user.roleType === 'superadmin') return null;
  if (['admin', 'superadmin'].includes(target.roleType)) return 'Only the superadmin can change an admin account';
  if (!within(await resolvePermissions(target), req.perms || [])) return 'This user has permissions you do not have';
  if (!functionsWithin(await myFunctionIds(target), await myFunctionIds(req.user) ?? null)) return 'This user runs functions you do not';
  return null;
}
async function roleBeyond(req, roleId) {
  if (req.user.roleType === 'superadmin') return null;
  const role = await Role.findById(roleId).lean();
  if (!role) return 'valid roleId required for custom role';
  if (!within(role.permissions, req.perms || [])) return 'This role has permissions you do not have';
  return functionsWithin(role.functionIds, await myFunctionIds(req.user)) ? null : 'This role runs functions your role does not';
}

usersRouter.get('/', async (_req, res) => {
  const users = await User.find().sort({ createdAt: 1 });
  res.json(users.map(pub));
});

usersRouter.post('/', async (req, res) => {
  const { username, password, roleType, roleId } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'username and password required' });
  if (!['admin', 'custom'].includes(roleType)) return res.status(400).json({ error: 'roleType must be admin or custom' });
  // Only superadmin may create admins.
  if (roleType === 'admin' && req.user.roleType !== 'superadmin') {
    return res.status(403).json({ error: 'Only superadmin can create admins' });
  }
  if (roleType === 'custom') {
    if (!roleId || !(await Role.findById(roleId))) return res.status(400).json({ error: 'valid roleId required for custom role' });
    const beyond = await roleBeyond(req, roleId);
    if (beyond) return res.status(403).json({ error: beyond });
  }
  if (typeof username !== 'string' || typeof password !== 'string') return res.status(400).json({ error: 'username and password must be strings' });
  if (await User.findOne({ username: String(username) })) return res.status(409).json({ error: 'username already exists' });
  const user = await User.create({
    username,
    passwordHash: await bcrypt.hash(password, 10),
    roleType,
    roleId: roleType === 'custom' ? roleId : null,
  });
  res.status(201).json(pub(user));
});

usersRouter.put('/:id', async (req, res) => {
  const target = await User.findById(req.params.id);
  if (!target) return res.status(404).json({ error: 'Not found' });
  // The superadmin account can only be modified by the superadmin themself,
  // and its role can never change.
  if (target.roleType === 'superadmin' && req.user.id !== target.id) {
    return res.status(403).json({ error: 'Superadmin account is protected' });
  }
  const { password, roleType, roleId, active } = req.body || {};
  const refused = await outOfReach(req, target);
  if (refused) return res.status(403).json({ error: refused });
  const self = String(req.user.id) === String(target.id);
  if (self && req.user.roleType !== 'superadmin' && (roleType !== undefined || roleId !== undefined || active !== undefined)) {
    return res.status(403).json({ error: 'You cannot change your own role or state' });
  }
  const newRole = roleType === 'custom' ? (roleId || target.roleId) : (roleId !== undefined && target.roleType === 'custom' ? roleId : null);
  if (newRole) {
    const beyond = await roleBeyond(req, newRole);
    if (beyond) return res.status(403).json({ error: beyond });
  }
  if (target.roleType !== 'superadmin') {
    if (roleType && ['admin', 'custom'].includes(roleType)) {
      if (roleType === 'admin' && req.user.roleType !== 'superadmin') {
        return res.status(403).json({ error: 'Only superadmin can grant admin' });
      }
      target.roleType = roleType;
      target.roleId = roleType === 'custom' ? (roleId || target.roleId) : null;
    } else if (roleId !== undefined && target.roleType === 'custom') {
      target.roleId = roleId;
    }
    if (active !== undefined) target.active = Boolean(active);
  }
  if (password) target.passwordHash = await bcrypt.hash(password, 10);
  await target.save();
  res.json(pub(target));
});

// Admin: reset (disable) another user's 2FA — recovery when they lose their
// device and backup codes. Cannot target the superadmin unless you are them.
usersRouter.post('/:id/reset-2fa', async (req, res) => {
  const target = await User.findById(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (target.roleType === 'superadmin' && req.user.roleType !== 'superadmin') {
    return res.status(403).json({ error: 'Only the superadmin can reset the superadmin account' });
  }
  const refused = await outOfReach(req, target);
  if (refused) return res.status(403).json({ error: refused });
  target.twoFactor = { enabled: false, secret: '', pendingSecret: '', backupCodes: [] };
  target.markModified('twoFactor');
  await target.save();
  logEvent({ req, action: 'users:reset_2fa', target: target.username, outcome: 'ok', status: 200 });
  res.json({ ok: true });
});

usersRouter.delete('/:id', async (req, res) => {
  const target = await User.findById(req.params.id);
  if (!target) return res.status(404).json({ error: 'Not found' });
  if (target.roleType === 'superadmin') return res.status(403).json({ error: 'Superadmin cannot be deleted' });
  if (target.roleType === 'admin' && req.user.roleType !== 'superadmin') {
    return res.status(403).json({ error: 'Only superadmin can delete admins' });
  }
  const refused = await outOfReach(req, target);
  if (refused) return res.status(403).json({ error: refused });
  await target.deleteOne();
  res.json({ ok: true });
});
