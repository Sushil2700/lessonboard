import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { legalAcceptSchema } from '@lessonboard/shared';
import { db, type Db } from './db.js';
import { consents, legalDocuments, users } from './schema.js';
import { settings } from './config.js';
import { displayName } from '@lessonboard/shared/settings';
import { fail } from './access.js';
import { queueEmail } from './email.js';

export const subjectRef = (userId: string) => createHash('sha256').update(`${settings.SESSION_SECRET}:${userId}`).digest('hex');
export async function currentLegal(database: Db = db) {
  const rows = await database.select().from(legalDocuments).orderBy(desc(legalDocuments.publishedAt));
  return ['terms', 'privacy'].flatMap(kind => { const row = rows.find(r => r.kind === kind); return row ? [row] : []; });
}
export async function needsConsent(userId: string, database: Db = db) {
  const documents = await currentLegal(database);
  if (documents.length !== 2) return true;
  const accepted = await database.select({ id: consents.documentId }).from(consents).where(eq(consents.userId, userId));
  return documents.some(d => !accepted.some(a => a.id === d.id));
}
export async function acceptLegal(userId: string, ip: string, onBehalfOf: string | null = null, versions?: Record<string, string>, database: Db = db, acceptedAt?: Date) {
  const documents = await currentLegal(database);
  if (documents.length !== 2) fail(503, 'The tutor needs to publish the terms and privacy policy');
  if (versions && documents.some(d => versions[d.kind] !== d.version)) fail(409, 'The terms have changed. Please review the current version.');
  for (const document of documents) {
    const [exists] = await database.select({ id: consents.id }).from(consents).where(and(eq(consents.userId, userId), eq(consents.documentId, document.id)));
    if (!exists || onBehalfOf) await database.insert(consents).values({ userId, documentId: document.id, ip, onBehalfOf, subjectRef: subjectRef(onBehalfOf ?? userId), ...(acceptedAt ? { acceptedAt } : {}) });
  }
  return documents;
}
// The postal address is shown only to signed-in users; the public copy points to the contact address instead.
export function renderLegal(content: string, signedIn = true) {
  return content.replace(/\{\{([A-Z_]+)\}\}/g, (_match, key: keyof typeof settings) => {
    const value = key === 'BUSINESS_NAME' ? settings.BUSINESS_NAME || displayName(settings) : settings[key]; if (value === undefined) throw new Error(`Unknown legal setting ${key}`);
    // Legal pages are public: never let a placeholder publish a credential or connection string.
    if (/SECRET|PASS|KEY|TOKEN|_URL$/.test(key)) throw new Error(`Legal text cannot include the setting ${key}`);
    if (key === 'BUSINESS_ADDRESS' && !signedIn) return `an address given to registered users, or on request from ${settings.CONTACT_EMAIL}`;
    const text = Array.isArray(value) ? value.join(', ') : String(value);
    return text;
  });
}
/** Publishes a new version of the terms or privacy notice; everyone accepts it again at their next sign-in. */
export async function publishDocument(kind: 'terms' | 'privacy', contentMd: string, database: Db = db) {
  renderLegal(contentMd);
  const [latest] = await database.select({ version: legalDocuments.version }).from(legalDocuments).where(eq(legalDocuments.kind, kind)).orderBy(desc(legalDocuments.publishedAt)).limit(1);
  const version = String((Number(latest?.version) || 0) + 1);
  await database.insert(legalDocuments).values({ kind, version, publishedAt: new Date(), contentMd });
  for (const user of await database.select({ id: users.id }).from(users)) await queueEmail(user.id, 'terms_updated', { title: kind === 'terms' ? 'We’ve updated our terms' : 'We’ve updated our privacy policy', body: `Our ${kind === 'terms' ? 'terms' : 'privacy policy'} has changed. You’ll be asked to review and accept it when you next sign in.`, actionUrl: `${settings.APP_URL}/legal/${kind}`, actionLabel: 'Review changes' }, { dedupeKey: `legal:${kind}:${version}:${user.id}` }, database);
  return version;
}
/** The bundled templates, published once so a new installation can be tried straight away. */
export async function seedLegal() {
  for (const kind of ['terms', 'privacy'] as const) {
    if ((await currentLegal()).some(d => d.kind === kind)) continue;
    const text = await readFile(new URL(`../../../content/legal/${kind}.md`, import.meta.url), 'utf8');
    await publishDocument(kind, text);
  }
}
export async function legalRoutes(app: FastifyInstance) {
  app.get('/api/legal/current', async () => (await currentLegal()).map(d => ({ id: d.id, kind: d.kind, version: d.version, publishedAt: d.publishedAt })));
  app.get('/api/legal/:kind', async req => {
    const kind = (req.params as { kind: string }).kind;
    if (kind === 'cookies') return { kind, version: '1', content: 'We use a secure session cookie to keep you signed in. It is necessary to provide the service. We do not use analytics or advertising cookies. Your theme and drawing-tool choices are stored on this device.' };
    const document = (await currentLegal()).find(d => d.kind === kind); if (!document) return fail(404, 'Document not found');
    return { ...document, content: renderLegal(document.contentMd, !!req.user) };
  });
  app.post('/api/legal/accept', async req => { const body = legalAcceptSchema.parse(req.body); await acceptLegal(req.user.id, req.ip, null, body.versions); return { ok: true }; });
}
