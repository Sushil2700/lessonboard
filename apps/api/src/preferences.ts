import type { FastifyInstance } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { preferenceSchema, pushSchema } from '@lessonboard/shared';
import { db } from './db.js';
import { emailPreferences, pushSubscriptions } from './schema.js';
import { fail } from './access.js';
export async function preferenceRoutes(app: FastifyInstance) {
  app.get('/api/preferences', async req => {
    const rows = await db.select().from(emailPreferences).where(eq(emailPreferences.userId, req.user.id));
    return { reminder: rows.find(r => r.category === 'reminder')?.enabled ?? true, digest: rows.find(r => r.category === 'digest')?.enabled ?? true };
  });
  app.put('/api/preferences', async req => { const input = preferenceSchema.parse(req.body); await db.transaction(async tx => { for (const [category, enabled] of Object.entries(input)) await tx.insert(emailPreferences).values({ userId: req.user.id, category, enabled }).onConflictDoUpdate({ target: [emailPreferences.userId, emailPreferences.category], set: { enabled } }); }); return { ok: true }; });
  app.post('/api/push', async req => {
    const input = pushSchema.parse(req.body);
    // Restrict destinations to browser push services, preventing arbitrary server-side requests.
    const host = new URL(input.endpoint).hostname;
    if (!['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com'].includes(host) && !host.endsWith('.notify.windows.com')) fail(400, 'Unsupported browser push service');
    await db.insert(pushSubscriptions).values({ userId: req.user.id, ...input }).onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: { userId: req.user.id, keys: input.keys } }); return { ok: true };
  });
  app.delete('/api/push', async req => { const { endpoint } = z.object({ endpoint: z.url() }).parse(req.body); await db.delete(pushSubscriptions).where(and(eq(pushSubscriptions.userId, req.user.id), eq(pushSubscriptions.endpoint, endpoint))); return { ok: true }; });
}
