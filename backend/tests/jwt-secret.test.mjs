// The signing secret (security finding NN-7, HQ T-0071): the service refuses to run on a missing or short
// JWT_SECRET, and an upgrade of an older install that had one never makes the encrypted fields unreadable —
// the package generates a new secret and keeps the old one as FIELD_SECRET.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { jwtSecretProblem } from '../src/config.js';

let failures = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (e) { console.log(`  ✗ ${name}: ${e.message}`); failures++; }
};
const repo = (p) => new URL(`../../${p}`, import.meta.url);
const text = (p) => readFileSync(repo(p), 'utf8').replace(/\r\n/g, '\n');
const POSTINSTS = ['packaging/debian/postinst', 'packaging/eterix/debian/postinst'];
const HEX64 = /^[0-9a-f]{64}$/;

console.log('\nTHE SERVICE:');

await check('no secret, or one under 32 characters, is a reason not to start', () => {
  assert.match(jwtSecretProblem({}), /not set/);
  assert.match(jwtSecretProblem({ JWT_SECRET: 'short' }), /5 characters/);
  assert.equal(jwtSecretProblem({ JWT_SECRET: 'x'.repeat(32) }), null);
});

await check('index.js checks it before anything else and exits', () => {
  const src = text('backend/src/index.js');
  const check = src.indexOf('jwtSecretProblem()');
  assert.ok(check > 0 && check < src.indexOf('await connectDb()'));
  assert.match(src.slice(check, check + 400), /process\.exit\(1\)/);
});

await check('the fields stay readable with the old secret kept as FIELD_SECRET', () => {
  const node = (env, code) => spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, JWT_SECRET: '', FIELD_SECRET: '', ...env }, cwd: new URL('..', import.meta.url), encoding: 'utf8',
  });
  const enc = node({ JWT_SECRET: 'old-short' }, "import { encryptField } from './src/services/fieldCrypto.js'; process.stdout.write(encryptField('wms-key'))");
  assert.equal(enc.status, 0, enc.stderr);
  const dec = node({ JWT_SECRET: 'a'.repeat(64), FIELD_SECRET: 'old-short' },
    `import { decryptField } from './src/services/fieldCrypto.js'; process.stdout.write(String(decryptField(${JSON.stringify(enc.stdout)})))`);
  assert.equal(dec.stdout, 'wms-key', dec.stderr);
  for (const f of ['docker-compose.yml', 'packaging/eterix/compose.yml']) assert.match(text(f), /- FIELD_SECRET=\$\{FIELD_SECRET:-\}/, f);
});

console.log('\nTHE PACKAGE (fix_short_jwt_secret, run as the postinst runs it):');

const sh = spawnSync('sh', ['-c', 'echo ok'], { encoding: 'utf8' });
const fnOf = (file) => {
  const m = text(file).match(/^fix_short_jwt_secret\(\) \{\n[\s\S]*?\n\}\n/m);
  assert.ok(m, `${file}: no fix_short_jwt_secret`);
  return m[0];
};
// Runs the function on an env file holding `content`, as an upgrade from `prev` (empty — a fresh install).
const run = (file, content, prev) => {
  const dir = mkdtempSync(join(tmpdir(), 'nnm-secret-'));
  const env = join(dir, 'nnm-control.env').replace(/\\/g, '/');
  try {
    writeFileSync(env, content);
    const r = spawnSync('sh', ['-c', `${fnOf(file)}\nfix_short_jwt_secret "$1" "$2"`, 'sh', env, prev], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return Object.fromEntries(readFileSync(env, 'utf8').split('\n').filter(Boolean).map(l => [l.split('=')[0], l.slice(l.indexOf('=') + 1)]));
  } finally { rmSync(dir, { recursive: true, force: true }); }
};

for (const file of POSTINSTS) {
  await check(`${file}: calls it before generating the secret, with the previous version`, () => {
    assert.match(text(file), /fix_short_jwt_secret "\$ENVF?(_FILE)?" "\$\{2:-\}"\n\s*ensure_secret JWT_SECRET 32/);
  });
  if (sh.status !== 0) { console.log('  - no sh here: the runs are left to Linux'); continue; }
  await check(`${file}: a good secret is left alone; a fresh install is left to ensure_secret`, () => {
    const good = `JWT_SECRET=${'ab'.repeat(32)}\nZABBIX_TOKEN=z\n`;
    assert.deepEqual(run(file, good, '1:1.32.1'), { JWT_SECRET: 'ab'.repeat(32), ZABBIX_TOKEN: 'z' });
    assert.deepEqual(run(file, 'APP_PORT=8090\n', ''), { APP_PORT: '8090' });
  });
  await check(`${file}: an upgrade without a secret keeps the fallback the fields were keyed with`, () => {
    const e = run(file, 'APP_PORT=8090\n', '1:1.31.0');
    assert.equal(e.FIELD_SECRET, 'dev_secret_change_me');
    assert.equal(e.JWT_SECRET, undefined, 'removed, so ensure_secret generates it');
  });
  await check(`${file}: an upgrade with a short secret keeps it as FIELD_SECRET, once`, () => {
    assert.deepEqual(run(file, 'JWT_SECRET=abc\n', '1:1.32.1'), { FIELD_SECRET: 'abc' });
    assert.deepEqual(run(file, 'FIELD_SECRET=first\nJWT_SECRET=abc\n', '1:1.32.1'), { FIELD_SECRET: 'first' });
  });
}

if (sh.status === 0) {
  await check('legacy package end to end: the upgrade leaves a 64-hex JWT_SECRET and the old key', () => {
    const src = text('packaging/debian/postinst');
    const ensure = src.match(/^ensure_secret\(\) \{\n[\s\S]*?\n\}\n/m)[0];
    const dir = mkdtempSync(join(tmpdir(), 'nnm-secret-'));
    const env = join(dir, 'e.env').replace(/\\/g, '/');
    try {
      writeFileSync(env, 'JWT_SECRET=short\n');
      const r = spawnSync('sh', ['-c', `ENV_FILE="$1"\n${fnOf('packaging/debian/postinst')}\n${ensure}\nfix_short_jwt_secret "$ENV_FILE" "$2"\nensure_secret JWT_SECRET 32`, 'sh', env, '1:1.32.1'], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      const out = readFileSync(env, 'utf8');
      assert.match(out, /^FIELD_SECRET=short$/m);
      assert.match(out.match(/^JWT_SECRET=(.*)$/m)[1], HEX64);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

console.log(failures ? `\n${failures} secret check(s) failed` : '\nall secret checks passed');
process.exit(failures ? 1 : 0);
