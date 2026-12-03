import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { zipSync, strToU8 } from 'fflate';
import * as Y from 'yjs';
import { HOUR } from '@lessonboard/shared/policy';
import { db } from '@lessonboard/api/db';
import { settings } from '@lessonboard/api/config';
import { boards, bookings, calculators, consents, savedCards, dataRequests, files, guardians, invoiceItems, invoices, lessonReports, messages, pairs, payments, threads, users, yjsDocuments } from '@lessonboard/api/schema';
import { storage } from '@lessonboard/api/storage';
import { dataAccess } from '@lessonboard/api/data-rights';
import { safeUser } from '@lessonboard/api/auth';
import { cancelBooking } from '@lessonboard/api/booking-service';
import { queueAddress, queueEmail } from '@lessonboard/api/email';
import { deleteLearningData } from './retention.js';
import { boardPng } from './board-export.js';
const json = (value: unknown) => strToU8(JSON.stringify(value, null, 2));
export async function exportSubject(userId: string) {
  const [subject] = await db.select().from(users).where(eq(users.id, userId)); if (!subject) throw new Error('Account no longer exists');
  const workspaces = await db.select().from(pairs).where(or(eq(pairs.studentId, userId), eq(pairs.tutorId, userId)));
  const pairIds = workspaces.map(p => p.id);
  const conversations = await db.select().from(threads).where(or(and(inArray(threads.pairId, pairIds), subject.role === 'tutor' ? sql`true` : eq(threads.kind, 'student_tutor')), eq(threads.parentId, userId)));
  const attachments = await db.select().from(files).where(or(and(inArray(files.pairId, pairIds), isNull(files.threadId)), inArray(files.threadId, conversations.map(t => t.id))));
  const bookingRows = await db.select().from(bookings).where(inArray(bookings.pairId, pairIds));
  const archive: Record<string, Uint8Array> = {
    'README.txt': strToU8(`${settings.TRADING_NAME || settings.BUSINESS_NAME} data export\nBoard JSON preserves the exact editable data. PNG files are bounded-size previews. Original documents are included under files/. Private conversations with another parent are excluded.\n`),
    'account.json': json(safeUser(subject)), 'bookings.json': json(bookingRows.map(({ stripeCheckoutId: _stripe, ...row }) => row)),
    'lesson-reports.json': json(await db.select().from(lessonReports).where(inArray(lessonReports.bookingId, bookingRows.map(booking => booking.id)))),
    'messages.json': json(await db.select().from(messages).where(inArray(messages.threadId, conversations.map(t => t.id)))), 'threads.json': json(conversations),
    'parent-links.json': json(await db.select().from(guardians).where(or(eq(guardians.studentId, userId), eq(guardians.parentId, userId)))),
    'consents.json': json(await db.select().from(consents).where(or(eq(consents.userId, userId), eq(consents.onBehalfOf, userId)))),
    'payments.json': json((await db.select().from(payments).where(or(inArray(payments.bookingId, bookingRows.map(b => b.id)), eq(payments.payerEmail, subject.email)))).map(({ payerName: _name, payerEmail: _email, stripePaymentIntent: _stripe, ...row }) => row)),
  };
  // The card number never reaches this server; the export shows what is held about the card saved at Stripe.
  archive['saved-card.json'] = json((await db.select({ brand: savedCards.brand, last4: savedCards.last4, expMonth: savedCards.expMonth, expYear: savedCards.expYear, consentedAt: savedCards.consentedAt }).from(savedCards).where(eq(savedCards.userId, userId)))[0] ?? null);
  const invoiceRows = await db.select().from(invoices).where(inArray(invoices.pairId, pairIds));
  archive['invoices.json'] = json({ invoices: invoiceRows.map(({ termsAcceptedAt: _terms, ...row }) => row), items: await db.select().from(invoiceItems).where(inArray(invoiceItems.invoiceId, invoiceRows.map(i => i.id))) });
  for (const row of await db.select().from(calculators).where(inArray(calculators.pairId, pairIds))) {
    const doc = new Y.Doc(); Y.applyUpdate(doc, row.state);
    archive[`calculators/${row.pairId}.json`] = json({ expression: doc.getText('expression').toString(), settings: doc.getMap('calculator').toJSON(), history: doc.getArray('history').toJSON() }); doc.destroy();
  }
  for (const board of await db.select().from(boards).where(inArray(boards.pairId, pairIds))) {
    const [row] = await db.select().from(yjsDocuments).where(eq(yjsDocuments.name, board.id));
    const doc = new Y.Doc(); if (row) Y.applyUpdate(doc, row.state);
    const elements = [...doc.getMap('elements').values()], code = doc.getText('code').toString();
    archive[`boards/${board.id}.json`] = json({ board, elements, code, meta: doc.getMap('meta').toJSON() });
    archive[`boards/${board.id}.png`] = await boardPng(elements, attachments, board.kind === 'code' ? code : undefined); doc.destroy();
  }
  for (const file of attachments) archive[`files/${file.id}-${file.name.replace(/[^\p{L}\p{N}_. -]/gu, '_')}`] = await storage.get(file.storageKey);
  return Buffer.from(zipSync(archive, { level: 6 }));
}
export async function processDataRequests(now = new Date()) {
  // A session advisory lock avoids holding one database transaction across ZIP rendering/storage calls.
  const { pool } = await import('@lessonboard/api/db'); const connection = await pool.connect();
  try {
    const locked = await connection.query<{ locked: boolean }>('select pg_try_advisory_lock(903746) as locked'); if (!locked.rows[0]?.locked) return;
    for (const request of await db.select().from(dataRequests).where(inArray(dataRequests.status, ['pending', 'processing']))) {
      if (!request.userId || !request.requestedBy) { await db.update(dataRequests).set({ status: 'deleted' }).where(eq(dataRequests.id, request.id)); continue; }
      const [actor] = await db.select().from(users).where(eq(users.id, request.requestedBy)); if (!actor) continue;
      try { await dataAccess(safeUser(actor), request.userId); } catch { await db.update(dataRequests).set({ status: 'cancelled' }).where(eq(dataRequests.id, request.id)); continue; }
      await db.update(dataRequests).set({ status: 'processing' }).where(eq(dataRequests.id, request.id));
      if (request.kind === 'export') {
        const zip = await exportSubject(request.userId), storageKey = `exports/${request.id}.zip`;
        await storage.put(storageKey, zip, 'application/zip');
        await db.transaction(async tx => { await tx.update(dataRequests).set({ status: 'ready', storageKey, expiresAt: new Date(now.getTime() + settings.EXPORT_TTL_HOURS * HOUR) }).where(eq(dataRequests.id, request.id)); await queueEmail(actor.id, 'data_ready', { title: 'Your data is ready', body: 'Your data download is ready. It includes your account details, messages, whiteboard snapshots and uploaded files.', actionLabel: 'Download data', actionUrl: `${settings.APP_URL}/settings?download=${request.id}`, note: `Available for ${settings.EXPORT_TTL_HOURS} hours. You’ll need to sign in.` }, { dedupeKey: `export:${request.id}` }, tx); });
      } else {
        const subjectPairs = await db.select({ id: pairs.id }).from(pairs).where(eq(pairs.studentId, request.userId));
        for (const booking of await db.select().from(bookings).where(and(inArray(bookings.pairId, subjectPairs.map(p => p.id)), inArray(bookings.status, ['requested', 'awaiting_payment', 'confirmed'])))) await cancelBooking(safeUser(actor), booking.id, 'Account deletion requested', false, request.createdAt);
        if (await deleteLearningData(request.userId, now)) await queueAddress(actor.email, 'data_deleted', { title: 'Your data has been deleted', name: actor.name, body: 'The requested account and learning data have been deleted.', note: `Minimal payment and consent records are kept for ${settings.FINANCIAL_RETENTION_YEARS} years, as the law requires. Backup copies are removed within ${settings.BACKUP_RETENTION_DAYS} days.` });
        else if (actor.role === 'parent' && actor.id === request.userId) await db.transaction(async tx => {
          await tx.update(dataRequests).set({ status: 'cancelled' }).where(eq(dataRequests.id, request.id));
          await queueEmail(actor.id, 'data_deletion_paused', { title: 'Account deletion paused', body: 'A child’s account still needs your parent account, so we couldn’t finish deleting it.\n\nLink another parent, or request deletion of the child’s account first, then request your account deletion again.', actionLabel: 'Open settings', actionUrl: `${settings.APP_URL}/settings` }, {}, tx);
        });
      }
    }
  } finally { await connection.query('select pg_advisory_unlock(903746)'); connection.release(); }
}
