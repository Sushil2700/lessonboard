import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { settings } from './config.js';
import { DAY } from '@lessonboard/shared/policy';
type Service = 'api' | 'sync' | 'worker';
export function logStream(service: Service) {
  if (settings.NODE_ENV !== 'production') return process.stdout;
  mkdirSync(settings.LOG_PATH, { recursive: true, mode: 0o700 });
  return { write(line: string) { appendFileSync(join(settings.LOG_PATH, `${service}-${new Date().toISOString().slice(0, 10)}.log`), line, { mode: 0o600 }); } };
}
export function log(service: Service, message: string, fields: Record<string, unknown> = {}) {
  logStream(service).write(`${JSON.stringify({ time: new Date().toISOString(), service, message, ...fields })}\n`);
}
export function pruneLogs(now = new Date()) {
  mkdirSync(settings.LOG_PATH, { recursive: true, mode: 0o700 });
  for (const file of readdirSync(settings.LOG_PATH)) {
    const date = /^(?:api|sync|worker)-(\d{4}-\d{2}-\d{2})\.log$/.exec(file)?.[1];
    if (date && new Date(date).getTime() <= now.getTime() - settings.LOG_RETENTION_DAYS * DAY) {
      try { unlinkSync(join(settings.LOG_PATH, file)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }
}
