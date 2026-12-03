import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { connectDatabase, pool } from '@lessonboard/api/db';
import { settings } from '@lessonboard/api/config';
import { storage, type Storage } from '@lessonboard/api/storage';
import { DAY } from '@lessonboard/shared/policy';
const exec = promisify(execFile), magic = Buffer.from('LBOARD1\n');
function postgresEnvironment(databaseUrl: string) {
  const url = new URL(databaseUrl);
  return { ...process.env, PGHOST: url.hostname, PGPORT: url.port || '5432', PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: decodeURIComponent(url.pathname.slice(1)), PGSSLMODE: url.searchParams.get('sslmode') ?? 'prefer' };
}
async function encrypt(source: string, target: string) {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', Buffer.from(settings.BACKUP_ENCRYPTION_KEY, 'hex'), iv);
  await writeFile(target, Buffer.concat([magic, iv, Buffer.alloc(16)]), { mode: 0o600 });
  await pipeline(createReadStream(source), cipher, createWriteStream(target, { flags: 'r+', start: magic.length + 28 }));
  const file = await open(target, 'r+'); try { await file.write(cipher.getAuthTag(), 0, 16, magic.length + 12); } finally { await file.close(); }
}
async function decrypt(source: string, target: string) {
  const file = await open(source, 'r'), header = Buffer.alloc(magic.length + 28); try { await file.read(header, 0, header.length, 0); } finally { await file.close(); }
  if (!header.subarray(0, magic.length).equals(magic)) throw new Error('Unknown backup format');
  const cipher = createDecipheriv('aes-256-gcm', Buffer.from(settings.BACKUP_ENCRYPTION_KEY, 'hex'), header.subarray(magic.length, magic.length + 12)); cipher.setAuthTag(header.subarray(magic.length + 12));
  await pipeline(createReadStream(source, { start: header.length }), cipher, createWriteStream(target, { mode: 0o600 }));
}
async function prune(directory: string, now: Date) { for (const name of await readdir(directory)) if (/^backup-\d{4}-.*\.enc(?:\.partial)?$/.test(name)) { const path = join(directory, name), info = await stat(path); if (info.mtimeMs < now.getTime() - settings.BACKUP_RETENTION_DAYS * DAY) await rm(path); } }

export async function backup(now = new Date()) {
  const directory = resolve(settings.BACKUP_PATH); await mkdir(directory, { recursive: true, mode: 0o700 });
  const client = await pool.connect(); let temporary = '', locked = false;
  const filename = `backup-${now.toISOString().replaceAll(':', '-')}.enc`, target = join(directory, filename);
  try {
    locked = (await client.query<{ locked: boolean }>('select pg_try_advisory_lock(903747) as locked')).rows[0]!.locked;
    if (!locked) throw new Error('Another backup is already running');
    // Remove plaintext staging left by a terminated process, after excluding concurrent backups.
    for (const name of await readdir(directory)) if (name.startsWith('.staging-') || /^backup-.*\.enc\.partial$/.test(name)) await rm(join(directory, name), { recursive: true, force: true });
    temporary = await mkdtemp(join(directory, '.staging-'));
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    // Object GC takes this same lock. Immutable uploads can continue during the snapshot.
    await client.query('select pg_advisory_xact_lock(903745)');
    const snapshot = (await client.query<{ snapshot: string }>('select pg_export_snapshot() as snapshot')).rows[0]!.snapshot;
    await exec('pg_dump', ['--format=custom', '--no-owner', `--snapshot=${snapshot}`, '--file', join(temporary, 'postgres.dump')], { env: postgresEnvironment(settings.DATABASE_URL) });
    const keys = await client.query<{ storage_key: string }>("select storage_key from files union select storage_key from data_requests where storage_key is not null and status = 'ready'");
    const objects: { key: string; sha256: string; bytes: number }[] = [];
    for (const { storage_key: key } of keys.rows) {
      const content = await storage.get(key), path = safePath(join(temporary, 'objects'), key); await mkdir(dirname(path), { recursive: true, mode: 0o700 }); await writeFile(path, content, { mode: 0o600 });
      objects.push({ key, sha256: createHash('sha256').update(content).digest('hex'), bytes: content.length });
    }
    await writeFile(join(temporary, 'manifest.json'), JSON.stringify({ version: 1, createdAt: now.toISOString(), objects }), { mode: 0o600 });
    await client.query('COMMIT');
    const archive = join(temporary, 'archive.tar.gz'); await exec('tar', ['-czf', archive, '-C', temporary, 'postgres.dump', 'manifest.json', ...(objects.length ? ['objects'] : [])]);
    await encrypt(archive, `${target}.partial`); await rename(`${target}.partial`, target);
    if (settings.BACKUP_DESTINATION) { const destination = resolve(settings.BACKUP_DESTINATION); if (destination === directory) throw new Error('Backup destination must differ from staging'); await mkdir(destination, { recursive: true, mode: 0o700 }); const copy = join(destination, filename); await copyFile(target, `${copy}.partial`); await rename(`${copy}.partial`, copy); await prune(destination, now); }
    await prune(directory, now); return target;
  } catch (error) { if (locked) { await client.query('ROLLBACK'); await rm(`${target}.partial`, { force: true }); } throw error; }
  finally { try { if (temporary) await rm(temporary, { recursive: true, force: true }); } finally { try { if (locked) await client.query('select pg_advisory_unlock(903747)'); } finally { client.release(); } } }
}
function safePath(root: string, key: string) { const path = resolve(root, key); if (!path.startsWith(`${resolve(root)}${sep}`)) throw new Error('Invalid object path'); return path; }
export async function restore(source: string, databaseUrl: string, destination: Storage = storage) {
  const database = connectDatabase(databaseUrl);
  try { const result = await database.query<{ count: number }>("select count(*)::int as count from information_schema.tables where table_schema not in ('pg_catalog','information_schema')"); if (result.rows[0]!.count) throw new Error('Restore requires an empty database'); } finally { await database.end(); }
  const temporary = await mkdtemp(join(tmpdir(), 'lessonboard-restore-'));
  try {
    const archive = join(temporary, 'backup.tar.gz'); await decrypt(source, archive);
    const listing = (await exec('tar', ['-tzf', archive])).stdout.trim().split('\n');
    for (const entry of listing) safePath(temporary, entry);
    await exec('tar', ['-xzf', archive, '-C', temporary, '--no-same-owner', '--no-same-permissions']);
    const manifest = JSON.parse(await readFile(join(temporary, 'manifest.json'), 'utf8')) as { version: number; objects: { key: string; sha256: string; bytes: number }[] };
    if (manifest.version !== 1) throw new Error('Unsupported backup manifest');
    // Verify every object before changing either restore destination.
    for (const item of manifest.objects) { const content = await readFile(safePath(join(temporary, 'objects'), item.key)); if (content.length !== item.bytes || createHash('sha256').update(content).digest('hex') !== item.sha256) throw new Error(`Backup object checksum failed: ${basename(item.key)}`); }
    await exec('pg_restore', ['--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction', '--dbname', new URL(databaseUrl).pathname.slice(1), join(temporary, 'postgres.dump')], { env: postgresEnvironment(databaseUrl) });
    for (const item of manifest.objects) await destination.put(item.key, await readFile(safePath(join(temporary, 'objects'), item.key)), 'application/octet-stream');
    return { files: manifest.objects.length };
  } finally { await rm(temporary, { recursive: true, force: true }); }
}
