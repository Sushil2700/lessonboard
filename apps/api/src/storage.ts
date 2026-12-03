import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { settings } from './config.js';

export interface Storage { put(key: string, content: Buffer, mime: string): Promise<void>; get(key: string): Promise<Buffer>; delete(key: string): Promise<void> }
const root = resolve(settings.STORAGE_PATH);
const path = (key: string) => { const value = resolve(root, key); if (!value.startsWith(`${root}/`)) throw new Error('Invalid storage key'); return value; };
export const storage: Storage = {
  async put(key, content) { const file = path(key); await mkdir(dirname(file), { recursive: true }); await writeFile(file, content, { mode: 0o600 }); },
  async get(key) { return readFile(path(key)); },
  async delete(key) { await unlink(path(key)).catch(error => { if (error.code !== 'ENOENT') throw error; }); },
};
