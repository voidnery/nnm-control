import { verifySession } from '../services/sessionTokens.js';
import { User } from '../models/User.js';
import { Role } from '../models/Role.js';

// Resolves the effective permission set for a user document.
export async function resolvePermissions(user) {
  if (user.roleType === 'superadmin' || user.roleType === 'admin') return ['*'];
  if (user.roleType === 'custom' && user.roleId) {
    const role = await Role.findById(user.roleId).lean();
    return role ? role.permissions : [];
  }
  return [];
}

// Whether every permission of `perms` is among `mine` — the measure of what a user may hand out or reach
// (routes/users.js, routes/roles.js; NN-3).
export const within = (perms, mine) => (mine || []).includes('*') || (perms || []).every(p => (mine || []).includes(p));

export function hasPerm(perms, key) {
  return perms.includes('*') || perms.includes(key);
}

// JWT auth: expects "Authorization: Bearer <token>" holding a full session — never a 2FA ticket
// (services/sessionTokens.js, NN-1).
export async function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'No token' });
    const payload = verifySession(token);
    const user = await User.findById(payload.sub);
    if (!user || !user.active) return res.status(401).json({ error: 'User inactive or missing' });
    req.user = user;
    req.perms = await resolvePermissions(user);
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

export function requirePerm(key) {
  return (req, res, next) => {
    if (!req.perms || !hasPerm(req.perms, key)) {
      return res.status(403).json({ error: `Missing permission: ${key}` });
    }
    next();
  };
}
