import nodemailer from 'nodemailer';
import { and, eq, gte, isNull, lte, ne, sql } from 'drizzle-orm';
import { db } from '@lessonboard/api/db';
import { emailOutbox, emailPreferences, messages } from '@lessonboard/api/schema';
import { settings } from '@lessonboard/api/config';
import { displayName } from '@lessonboard/shared/settings';
import { HOUR } from '@lessonboard/shared/policy';
import { bulkCategories, renderEmail } from '@lessonboard/api/email';

export interface EmailSender { send(message: { id: string; to: string; subject: string; text: string; html: string }): Promise<void> }
// Rebuilt when the administrator changes the SMTP settings.
let transport: { key: string; mailer: ReturnType<typeof nodemailer.createTransport> } | undefined;
const mailer = () => {
  const key = JSON.stringify([settings.SMTP_HOST, settings.SMTP_PORT, settings.SMTP_SECURE, settings.SMTP_USER, settings.SMTP_PASS]);
  if (transport?.key !== key) { transport?.mailer.close(); transport = { key, mailer: nodemailer.createTransport({ host: settings.SMTP_HOST, port: settings.SMTP_PORT, secure: settings.SMTP_SECURE, requireTLS: !settings.SMTP_SECURE, auth: settings.SMTP_USER ? { user: settings.SMTP_USER, pass: settings.SMTP_PASS } : undefined, connectionTimeout: 10000, socketTimeout: 20000 }) }; }
  return transport.mailer;
};
/** The provider's code and SMTP reply, kept for the administrator email log. */
const failure = (error: unknown) => { const e = error as { code?: string; responseCode?: number; response?: string; message?: string };
  return [[e.code ?? 'SEND_FAILED', e.responseCode].filter(Boolean).join(' '), e.response ?? e.message].filter(Boolean).join(': ').slice(0, 1000); };
export const sender: EmailSender = { async send(message) {
  if (settings.EMAIL_TRANSPORT === 'capture') return; // Kept in the administrator's email log; nothing leaves the server.
  await mailer().sendMail({ from: { name: displayName(settings), address: settings.MAIL_FROM }, replyTo: settings.MAIL_REPLY_TO, to: message.to, subject: message.subject, text: message.text, html: message.html, messageId: `<${message.id}@${settings.MAIL_FROM.split('@')[1]}>` });
} };
export async function sendOutbox(emailSender = sender, now = new Date()) {
  // The advisory lock serializes throttle accounting across multiple workers.
  await db.transaction(async tx => {
    const locked = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(903744) as locked`); if (!locked.rows[0]?.locked) return;
    const [sent] = await tx.select({ count: sql<number>`count(*)::int` }).from(emailOutbox).where(gte(emailOutbox.sentAt, new Date(now.getTime() - HOUR)));
    const remaining = settings.MAIL_MAX_PER_HOUR - (sent?.count ?? 0); if (remaining <= 0) return;
    // Administrator bulk mail waits behind everything else so receipts, bookings and consent links are not delayed.
    const pending = await tx.select().from(emailOutbox).where(and(eq(emailOutbox.status, 'pending'), lte(emailOutbox.nextAttemptAt, now))).orderBy(sql`${emailOutbox.category} in (${sql.join(bulkCategories.map(c => sql`${c}`), sql`, `)})`, emailOutbox.createdAt).limit(remaining).for('update', { skipLocked: true });
    for (const mail of pending) {
      if (mail.userId && ['reminder', 'digest'].includes(mail.category)) {
        const [preference] = await tx.select().from(emailPreferences).where(and(eq(emailPreferences.userId, mail.userId), eq(emailPreferences.category, mail.category)));
        if (preference?.enabled === false) { await tx.update(emailOutbox).set({ status: 'skipped' }).where(eq(emailOutbox.id, mail.id)); continue; }
      }
      if (mail.category === 'digest' && mail.data.threadId && mail.userId) {
        const [message] = await tx.select({ id: messages.id }).from(messages).where(and(eq(messages.threadId, mail.data.threadId), isNull(messages.readAt), ne(messages.senderId, mail.userId))).limit(1);
        if (!message) { await tx.update(emailOutbox).set({ status: 'skipped' }).where(eq(emailOutbox.id, mail.id)); continue; }
      }
      const { subject, text, html } = renderEmail(mail.data);
      try {
        await emailSender.send({ id: mail.id, to: mail.toAddress, subject, text, html });
        await tx.update(emailOutbox).set({ status: 'sent', sentAt: now, attempts: mail.attempts + 1, lastError: null }).where(eq(emailOutbox.id, mail.id));
      } catch (error) {
        const attempts = mail.attempts + 1;
        await tx.update(emailOutbox).set({ status: attempts >= settings.EMAIL_MAX_ATTEMPTS ? 'failed' : 'pending', attempts, nextAttemptAt: new Date(now.getTime() + 2 ** attempts * 60_000), lastError: failure(error) }).where(eq(emailOutbox.id, mail.id));
      }
    }
  });
}
