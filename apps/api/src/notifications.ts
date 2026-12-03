import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Db } from './db.js';
import { bookings, guardians, pairs, pushOutbox, users } from './schema.js';
import { queueEmail } from './email.js';
import { settings } from './config.js';
export async function bookingNotice(database: Db, booking: { id: string; pairId: string }, title: string, body: string, dedupeKey?: string) {
  const [pair] = await database.select().from(pairs).where(eq(pairs.id, booking.pairId)); if (!pair) return;
  const parents = await database.select({ id: guardians.parentId }).from(guardians).where(and(eq(guardians.studentId, pair.studentId), isNull(guardians.revokedAt)));
  const recipients = [...new Set([pair.tutorId, pair.studentId, ...parents.map(p => p.id)])];
  // Each email names the lesson in the recipient's own timezone and says who it is with.
  const [lesson] = await database.select({ startAt: bookings.startAt, durationMin: bookings.durationMin }).from(bookings).where(eq(bookings.id, booking.id));
  const people = await database.select({ id: users.id, name: users.name, timezone: users.timezone }).from(users).where(inArray(users.id, recipients));
  const nameOf = (id: string) => people.find(p => p.id === id)?.name ?? '';
  for (const userId of recipients) {
    const timezone = people.find(p => p.id === userId)?.timezone || settings.DEFAULT_TIMEZONE, other = userId === pair.tutorId ? nameOf(pair.studentId) : nameOf(pair.tutorId);
    const when = lesson && new Intl.DateTimeFormat('en-GB', { timeZone: timezone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' }).format(lesson.startAt);
    const note = lesson ? `Lesson: ${when} · ${lesson.durationMin} minutes${other ? ` · with ${other}` : ''}` : undefined;
    await queueEmail(userId, 'booking_update', { title, body, actionLabel: 'View lesson', actionUrl: `${settings.APP_URL}/bookings/${booking.id}`, note }, { category: 'booking', dedupeKey: dedupeKey ? `${dedupeKey}:${userId}` : undefined }, database);
  }
  await database.insert(pushOutbox).values(recipients.map(userId => ({ userId, title, url: `/bookings/${booking.id}` })));
  await database.execute(sql`select pg_notify('app_events', ${JSON.stringify({ kind: 'booking', pairId: pair.id, users: recipients })})`);
}
