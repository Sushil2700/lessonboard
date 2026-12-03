// Development and browser tests: sample accounts with a random password saved to .local/demo-accounts.json.
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
const { pool } = await import('../apps/api/src/db.js');
const { passwordHash } = await import('../apps/api/src/auth.js');
const { prepareDatabase } = await import('../apps/api/src/migrate.js');
const { createSampleAccounts } = await import('../apps/api/src/demo.js');
await prepareDatabase();
const password = randomBytes(15).toString('base64url'), inserted = await createSampleAccounts(await passwordHash(password));
mkdirSync('.local', { recursive: true });
writeFileSync('.local/demo-accounts.json', JSON.stringify({ password, accounts: inserted.map(({ id, email, role }) => ({ id, email, role })) }, null, 2), { mode: 0o600 });
await pool.end(); console.log('Demo accounts created. Credentials are in .local/demo-accounts.json.');
