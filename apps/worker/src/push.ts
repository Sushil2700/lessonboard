import webpush from 'web-push';
import { eq } from 'drizzle-orm';
import { db } from '@lessonboard/api/db';
import { pushOutbox, pushSubscriptions } from '@lessonboard/api/schema';
import { settings } from '@lessonboard/api/config';
webpush.setVapidDetails(`mailto:${settings.CONTACT_EMAIL}`, settings.VAPID_PUBLIC_KEY, settings.VAPID_PRIVATE_KEY);
export async function sendPush() {
  const messages = await db.select().from(pushOutbox).orderBy(pushOutbox.createdAt).limit(100);
  for (const message of messages) {
    let retry = false;
    for (const subscription of await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, message.userId))) {
      try { await webpush.sendNotification({ endpoint: subscription.endpoint, keys: subscription.keys }, JSON.stringify({ title: message.title, url: message.url, tag: message.id }), { TTL: 300, timeout: 10000 }); }
      catch (error) { const code = (error as { statusCode?: number }).statusCode; if (code === 410 || code === 404) await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, subscription.id)); else retry = true; }
    }
    if (!retry || Date.now() - message.createdAt.getTime() > 300_000) await db.delete(pushOutbox).where(eq(pushOutbox.id, message.id));
  }
}
