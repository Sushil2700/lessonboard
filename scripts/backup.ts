import { backup } from '../apps/worker/src/backup.js';
import { pool } from '../apps/api/src/db.js';
try { const path = await backup(); console.log(`Encrypted backup written: ${path}`); }
finally { await pool.end(); }
