// One process runs the API, the whiteboard sync server and the background jobs.
import { prepareDatabase } from './apps/api/src/migrate.js';
import { pool } from './apps/api/src/db.js';
import { settings } from './apps/api/src/config.js';
import { startApi } from './apps/api/src/index.js';
import { startSync } from './apps/sync/src/index.js';
import { startWorker } from './apps/worker/src/index.js';

await prepareDatabase();
const stops = [await startApi(), await startSync(), await startWorker()];
const { rows: [admin] } = await pool.query('select 1 from users where role = $1 limit 1', ['admin']);
console.log(admin ? `Lessonboard is running at ${settings.APP_URL}` : `Lessonboard is running. Open ${settings.APP_URL} to create the administrator account.`);
let stopping = false;
const stop = async () => { if (stopping) return; stopping = true; for (const close of stops.reverse()) await close(); await pool.end(); process.exit(0); };
process.on('SIGTERM', stop); process.on('SIGINT', stop);
