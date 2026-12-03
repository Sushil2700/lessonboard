import { and, eq, gt, inArray, isNull, lt, ne, notInArray, or, sql } from 'drizzle-orm';
import { addMonths, ageAt, DAY, isMinor, retentionDeadline } from '@lessonboard/shared/policy';
import { db } from '@lessonboard/api/db';
import { settings } from '@lessonboard/api/config';
import { autoCharges, bookings, checkouts, consents, invoices, dataRequests, deletionLog, emailOutbox, files, guardians, invites, objectDeletions, pairs, payments, registrations, sessions, threads, users, webhookEvents } from '@lessonboard/api/schema';
import { subjectRef } from '@lessonboard/api/legal';
import { storage } from '@lessonboard/api/storage';
import { queueEmail } from '@lessonboard/api/email';
import { pruneLogs } from '@lessonboard/api/logging';
import { lockTutor } from '@lessonboard/api/timetable';
import { forgetCard } from '@lessonboard/api/auto-pay';

export async function deleteLearningData(userId: string, now = new Date(), automatic = false) {
  return db.transaction(async tx => {
    const workspaces = await tx.select().from(pairs).where(eq(pairs.studentId, userId));
    for (const tutorId of [...new Set(workspaces.map(p => p.tutorId))].sort()) await lockTutor(tx, tutorId);
    const [user] = await tx.select().from(users).where(eq(users.id, userId)).for('update'); if (!user || user.role === 'tutor' || user.role === 'admin') return false;
    const due = retentionDeadline(user.createdAt, user.lastLoginAt, user.lastLessonAt, settings.DATA_RETENTION_MONTHS);
    if (automatic && due > now) return false; // A login between the daily scan and this lock keeps the account.
    const subjectPairs = await tx.select().from(pairs).where(eq(pairs.studentId, userId));
    const pairIds = subjectPairs.map(p => p.id);
    const [future] = await tx.select({ id: bookings.id }).from(bookings).where(and(inArray(bookings.pairId, pairIds), inArray(bookings.status, ['requested', 'awaiting_payment', 'confirmed']), gt(bookings.endAt, now))).limit(1);
    if (future) return false;
    if (user.role === 'parent') {
      const links = await tx.select().from(guardians).where(and(eq(guardians.parentId, userId), isNull(guardians.revokedAt)));
      if (automatic && links.length) return false;
      for (const link of links.sort((a, b) => a.studentId.localeCompare(b.studentId))) {
        const [child] = await tx.select().from(users).where(eq(users.id, link.studentId)).for('update');
        if (!child || !isMinor(child, settings.ADULT_AGE, now, settings.DEFAULT_TIMEZONE)) continue;
        const other = await tx.select({ id: guardians.id }).from(guardians).where(and(eq(guardians.studentId, child.id), ne(guardians.parentId, userId), isNull(guardians.revokedAt)));
        if (!other.length) return false;
      }
    }
    const privateThreads = await tx.select({ id: threads.id }).from(threads).where(eq(threads.parentId, userId));
    const ownedFiles = await tx.select({ key: files.storageKey }).from(files).where(or(inArray(files.pairId, pairIds), inArray(files.threadId, privateThreads.map(t => t.id))));
    const exports = await tx.select({ key: dataRequests.storageKey }).from(dataRequests).where(or(eq(dataRequests.userId, userId), eq(dataRequests.requestedBy, userId)));
    for (const item of [...ownedFiles, ...exports]) if (item.key) await tx.insert(objectDeletions).values({ storageKey: item.key }).onConflictDoNothing();
    // These rows would otherwise outlive their FK-linked owner with personal delivery details.
    await tx.delete(emailOutbox).where(eq(emailOutbox.toAddress, user.email));
    await tx.delete(invites).where(eq(invites.email, user.email));
    await tx.update(dataRequests).set({ status: 'deleted', storageKey: null }).where(or(eq(dataRequests.userId, userId), eq(dataRequests.requestedBy, userId)));
    await tx.delete(checkouts).where(and(or(eq(checkouts.payerId, userId), inArray(checkouts.bookingId, pairIds.length ? (await tx.select({ id: bookings.id }).from(bookings).where(inArray(bookings.pairId, pairIds))).map(b => b.id) : [])), inArray(checkouts.status, ['expired', 'complete'])));
    // The saved card is removed at Stripe, and finished charge attempts no longer need the payer's name and address.
    await forgetCard(tx, userId);
    await tx.delete(autoCharges).where(and(eq(autoCharges.payerId, userId), ne(autoCharges.status, 'pending')));
    // Unpaid invoices can no longer be paid once the workspace goes; the record itself is financial evidence and stays.
    await tx.update(invoices).set({ status: 'void', voidedAt: now }).where(and(inArray(invoices.pairId, pairIds), eq(invoices.status, 'open')));
    await tx.insert(deletionLog).values({ subjectRef: subjectRef(userId), deletedAt: now, scope: automatic ? 'retention' : 'requested' });
    await tx.delete(users).where(eq(users.id, userId)); return true;
  });
}

export async function retentionSweep(now = new Date()) {
  pruneLogs(now);
  for (const user of await db.select().from(users).where(notInArray(users.role, ['tutor', 'admin']))) {
    const links = await db.select().from(guardians).where(and(or(eq(guardians.studentId, user.id), eq(guardians.parentId, user.id)), isNull(guardians.revokedAt)));
    if (user.role === 'parent' && links.some(l => l.parentId === user.id)) continue;
    const due = retentionDeadline(user.createdAt, user.lastLoginAt, user.lastLessonAt, settings.DATA_RETENTION_MONTHS);
    const subjectPairs = await db.select({ id: pairs.id }).from(pairs).where(eq(pairs.studentId, user.id));
    const [future] = await db.select({ id: bookings.id }).from(bookings).where(and(inArray(bookings.pairId, subjectPairs.map(p => p.id)), inArray(bookings.status, ['requested', 'awaiting_payment', 'confirmed']), gt(bookings.endAt, now))).limit(1);
    if (future) continue;
    if (due.getTime() <= now.getTime() + settings.DELETION_WARNING_DAYS * DAY && !user.deletionWarnedAt) {
      await db.transaction(async tx => {
        const [current] = await tx.select().from(users).where(eq(users.id, user.id)).for('update'); if (!current || current.deletionWarnedAt || retentionDeadline(current.createdAt, current.lastLoginAt, current.lastLessonAt, settings.DATA_RETENTION_MONTHS).getTime() > now.getTime() + settings.DELETION_WARNING_DAYS * DAY) return;
        for (const recipient of [user.id, ...links.filter(l => l.studentId === user.id).map(l => l.parentId)]) await queueEmail(recipient, 'deletion_warning', { title: 'Your account will be deleted soon', body: `${recipient === user.id ? 'Your' : `${user.name}’s`} learning data is due for deletion on ${new Intl.DateTimeFormat('en-GB', { timeZone: settings.DEFAULT_TIMEZONE, day: 'numeric', month: 'long', year: 'numeric' }).format(due)}. Sign in before then to keep it for another ${settings.DATA_RETENTION_MONTHS} months.`, actionLabel: 'Keep my account', actionUrl: settings.APP_URL }, {}, tx);
        await tx.update(users).set({ deletionWarnedAt: now, deletionDueAt: due }).where(eq(users.id, user.id));
      });
    }
    // Always allow the full warning period, including after a long worker outage.
    if (due <= now && user.deletionWarnedAt && user.deletionWarnedAt.getTime() + settings.DELETION_WARNING_DAYS * DAY <= now.getTime()) await deleteLearningData(user.id, now, true);
  }
  const financialCutoff = addMonths(now, -settings.FINANCIAL_RETENTION_YEARS * 12);
  await db.delete(payments).where(lt(payments.paidAt, financialCutoff));
  await db.delete(invoices).where(and(lt(invoices.createdAt, financialCutoff), ne(invoices.status, 'open')));
  await db.delete(consents).where(lt(consents.acceptedAt, financialCutoff));
  const logCutoff = new Date(now.getTime() - settings.LOG_RETENTION_DAYS * DAY);
  await db.delete(sessions).where(lt(sessions.expiresAt, now));
  await db.delete(invites).where(lt(invites.expiresAt, logCutoff));
  await db.delete(registrations).where(lt(registrations.createdAt, new Date(now.getTime() - settings.REGISTRATION_TTL_DAYS * DAY)));
  await db.delete(webhookEvents).where(lt(webhookEvents.createdAt, logCutoff));
  await db.delete(emailOutbox).where(and(inArray(emailOutbox.status, ['sent', 'skipped', 'failed']), lt(emailOutbox.createdAt, logCutoff)));
  await db.delete(checkouts).where(and(inArray(checkouts.status, ['expired', 'complete']), lt(checkouts.createdAt, logCutoff)));
  await db.delete(autoCharges).where(and(ne(autoCharges.status, 'pending'), lt(autoCharges.createdAt, logCutoff)));
  for (const request of await db.select().from(dataRequests).where(and(eq(dataRequests.status, 'ready'), lt(dataRequests.expiresAt, now)))) await db.transaction(async tx => {
    if (request.storageKey) await tx.insert(objectDeletions).values({ storageKey: request.storageKey }).onConflictDoNothing();
    await tx.update(dataRequests).set({ status: 'expired', storageKey: null }).where(eq(dataRequests.id, request.id));
  });
}
export async function birthdayNotices(now = new Date()) {
  for (const student of await db.select().from(users).where(and(eq(users.role, 'student'), isNull(users.birthdayNotifiedAt)))) {
    if (!student.dateOfBirth || ageAt(student.dateOfBirth, now, settings.DEFAULT_TIMEZONE) < settings.ADULT_AGE) continue;
    await db.transaction(async tx => {
      const [current] = await tx.select().from(users).where(eq(users.id, student.id)).for('update'); if (!current || current.birthdayNotifiedAt) return;
      const parents = await tx.select().from(guardians).where(and(eq(guardians.studentId, student.id), isNull(guardians.revokedAt)));
      if (parents.length) for (const recipient of [student.id, ...parents.map(p => p.parentId)]) await queueEmail(recipient, 'adult_birthday', recipient === student.id
        ? { title: 'Happy birthday!', body: 'Your account is now an adult account. You can confirm and pay for your own lessons. Your parent stays linked until you remove them in Settings.', actionLabel: 'Review settings', actionUrl: `${settings.APP_URL}/settings` }
        : { title: `${student.name}’s account is now an adult account`, body: `${student.name} can now confirm and pay for their own lessons. You stay linked until they remove you in their settings.`, actionLabel: 'Open account', actionUrl: settings.APP_URL }, { dedupeKey: `birthday:${student.id}:${recipient}` }, tx);
      await tx.update(users).set({ birthdayNotifiedAt: now }).where(eq(users.id, student.id));
    });
  }
}
export async function deleteObjects() {
  await db.transaction(async tx => {
    const result = await tx.execute<{ locked: boolean }>(sql`select pg_try_advisory_xact_lock(903745) as locked`); if (!result.rows[0]?.locked) return;
    for (const item of await tx.select().from(objectDeletions).limit(100)) { await storage.delete(item.storageKey); await tx.delete(objectDeletions).where(eq(objectDeletions.storageKey, item.storageKey)); }
  });
}
