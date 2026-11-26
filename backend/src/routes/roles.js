import { Router } from 'express';
import { Role } from '../models/Role.js';
import { User } from '../models/User.js';
import { requireAuth, requirePerm, within, myFunctionIds, functionsWithin } from '../middleware/auth.js';
import { PERMISSIONS, PERMISSION_KEYS } from '../permissions.js';

export const rolesRouter = Router();
rolesRouter.use(requireAuth);

// Any authenticated user may read the permission catalog (needed for UI).
rolesRouter.get('/permissions/catalog', (_req, res) => res.json(PERMISSIONS));

rolesRouter.use(requirePerm('roles.manage'));

rolesRouter.get('/', async (_req, res) => res.json(await Role.find().sort({ name: 1 })));

function sanitizePerms(perms) {
  if (!Array.isArray(perms)) return [];
  return perms.filter(p => PERMISSION_KEYS.includes(p));
}

// roles.manage must not be a way up either (NN-3, HQ T-0071). Its holder could write every permission of
// the catalog into any role — their own included — and so hold them all, and through the agent root on the
// servers. Now, unless you are the superadmin, a role holds only permissions you have yourself, and you
// cannot change or delete a role that is yours or that is already wider than you.
const superadmin = (req) => req.user.roleType === 'superadmin';
async function beyondMe(req, perms, functionIds) {
  if (superadmin(req)) return null;
  if (!within(perms, req.perms)) return `This role would hold permissions you do not have: ${perms.filter(p => !(req.perms || []).includes(p)).join(', ')}`;
  if (functionIds !== undefined && !functionsWithin(functionIds, await myFunctionIds(req.user))) return 'This role would run functions your role does not';
  return null;
}
async function untouchable(req, role) {
  if (superadmin(req)) return null;
  if (req.user.roleId && String(req.user.roleId) === String(role._id ?? role.id)) return 'You cannot change your own role';
  if (!within(role.permissions, req.perms)) return 'This role has permissions you do not have';
  if (!functionsWithin(role.functionIds, await myFunctionIds(req.user))) return 'This role runs functions your role does not';
  return null;
}

rolesRouter.post('/', async (req, res) => {
  const { name, description = '', permissions = [], functionIds = [] } = req.body || {};
  if (!name || typeof name !== 'string') return res.status(400).json({ error: 'name required' });
  const beyond = await beyondMe(req, sanitizePerms(permissions), functionIds);
  if (beyond) return res.status(403).json({ error: beyond });
  if (await Role.findOne({ name: String(name) })) return res.status(409).json({ error: 'role name already exists' });
  const role = await Role.create({ name, description, permissions: sanitizePerms(permissions), functionIds });
  res.status(201).json(role);
});

rolesRouter.put('/:id', async (req, res) => {
  const role = await Role.findById(req.params.id);
  if (!role) return res.status(404).json({ error: 'Not found' });
  const refused = await untouchable(req, role);
  if (refused) return res.status(403).json({ error: refused });
  const { name, description, permissions, functionIds } = req.body || {};
  if (permissions !== undefined || functionIds !== undefined) {
    const beyond = await beyondMe(req, sanitizePerms(permissions ?? role.permissions), functionIds);
    if (beyond) return res.status(403).json({ error: beyond });
  }
  if (name !== undefined && typeof name !== 'string') return res.status(400).json({ error: 'name must be a string' });
  if (name) role.name = name;
  if (description !== undefined) role.description = description;
  if (permissions !== undefined) role.permissions = sanitizePerms(permissions);
  if (functionIds !== undefined) role.functionIds = functionIds;
  await role.save();
  res.json(role);
});

rolesRouter.delete('/:id', async (req, res) => {
  const existing = await Role.findById(req.params.id);
  if (existing) {
    const refused = await untouchable(req, existing);
    if (refused) return res.status(403).json({ error: refused });
  }
  const inUse = await User.countDocuments({ roleId: req.params.id });
  if (inUse > 0) return res.status(409).json({ error: `Role is assigned to ${inUse} user(s)` });
  const role = await Role.findByIdAndDelete(req.params.id);
  if (!role) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
});
