// Central config from environment. No dotenv: env comes from docker compose.
export const config = {
  port: Number(process.env.PORT || 4000),
  mongoUri: process.env.MONGO_URI || 'mongodb://mongo:27017/nnm_control',
  // The fallback is for tests only: index.js refuses to start without a real secret (jwtSecretProblem).
  jwtSecret: process.env.JWT_SECRET || 'dev_secret_change_me',
  jwtTtl: process.env.JWT_TTL || '12h',
  // One-time token printed by the installer (apt postinst). Required to claim
  // the superadmin account on first open — prevents a race where a random
  // visitor who opens the domain first becomes superadmin.
  setupToken: process.env.SETUP_TOKEN || '',
  zabbixToken: process.env.ZABBIX_TOKEN || '',
  hostFs: process.env.HOST_FS || '/', // read-only host root mount for disk stats
};

// NN-7 (1.32.2): sessions and 2FA tickets are signed with this secret, so a missing or guessable one is a
// way in. The service does not start without one of 32+ characters; the package generates it on install
// and, for older installs, on upgrade (packaging/*/postinst, fix_short_jwt_secret).
export function jwtSecretProblem(env = process.env) {
  const s = env.JWT_SECRET || '';
  if (!s) return 'JWT_SECRET is not set';
  if (s.length < 32) return `JWT_SECRET is ${s.length} characters long, at least 32 are required`;
  return null;
}
