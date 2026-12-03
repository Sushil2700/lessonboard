import { restore } from '../apps/worker/src/backup.js';
import { pool } from '../apps/api/src/db.js';
const source = process.argv[2];
if (!source || !process.env.RESTORE_DATABASE_URL) throw new Error('Usage: RESTORE_DATABASE_URL=<empty database> pnpm restore <backup.enc>. Configure a separate empty storage destination in the environment.');
try {
  const result = await restore(source, process.env.RESTORE_DATABASE_URL); console.log(`Restored database and ${result.files} objects. Keep the application stopped until verification is complete.`);
} finally { await pool.end(); }
