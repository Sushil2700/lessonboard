import { existsSync } from 'node:fs';
import { loadSettings, settingKeys, type Settings } from '@lessonboard/shared/settings';
import { setCurrency } from '@lessonboard/shared';

// A local .env (development) first, then the generated secrets file it or Docker Compose points to; earlier values win.
if (existsSync('.env')) process.loadEnvFile('.env');
if (process.env.SECRETS_FILE && existsSync(process.env.SECRETS_FILE)) process.loadEnvFile(process.env.SECRETS_FILE);
// Behind the bundled proxy: HTTPS on the configured domain, otherwise this computer's published port.
if (!process.env.APP_URL && process.env.HTTP_PORT) process.env.APP_URL = process.env.DOMAIN ? `https://${process.env.DOMAIN}` : `http://localhost:${process.env.HTTP_PORT}`;
/** One shared object: saved changes are assigned into it, so every module sees them without a restart. */
export const settings: Settings = loadSettings(process.env);
const apply = (next: Settings) => { Object.assign(settings, next); setCurrency(settings.CURRENCY); };
apply(settings);

type Query = { query<T>(text: string, values?: unknown[]): Promise<{ rows: T[] }> };
const saved = async (database: Query) => Object.fromEntries((await database.query<{ key: string; value: unknown }>('select key, value from app_settings')).rows
  .filter(row => (settingKeys as string[]).includes(row.key)).map(row => [row.key, row.value]));
export async function loadSavedSettings(database: Query) { apply(loadSettings(process.env, await saved(database))); }
/** Validates the complete result before storing anything, then applies it everywhere at once. */
export async function saveSettings(database: Query, changes: Record<string, unknown>) {
  const next = loadSettings(process.env, { ...await saved(database), ...changes });
  for (const key of Object.keys(changes).filter(key => (settingKeys as string[]).includes(key)))
    await database.query('insert into app_settings (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value, updated_at = now()', [key, JSON.stringify(next[key as keyof Settings])]);
  apply(next);
}
