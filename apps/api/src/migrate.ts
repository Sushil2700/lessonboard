import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { db, pool } from './db.js';
import { loadSavedSettings } from './config.js';
import { seedLegal } from './legal.js';

/** Applies migrations, loads the administrator's settings and publishes the bundled legal templates once. */
export async function prepareDatabase() {
  await migrate(db, { migrationsFolder: new URL('../migrations', import.meta.url).pathname });
  await loadSavedSettings(pool);
  await seedLegal();
}
if (import.meta.url === `file://${process.argv[1]}`) { await prepareDatabase(); await pool.end(); console.log('Database migrations applied.'); }
