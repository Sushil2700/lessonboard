import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { bookingInWindow, dateInZone, localDateTime, overlaps } from '@lessonboard/shared/policy';
import { db, type Db } from './db.js';
import { availability, bookings } from './schema.js';
import { settings } from './config.js';
import { fail } from './access.js';

export const lockTutor = (database: Db, tutorId: string) => database.execute(sql`select pg_advisory_xact_lock(hashtextextended(${tutorId}, 0))`);
export async function isAvailable(tutorId: string, start: Date, duration: number, database: Db = db, except?: string) {
  const rules = await database.select().from(availability).where(eq(availability.tutorId, tutorId));
  const fits = rules.some(rule => {
    const date = dateInZone(start, rule.timezone), weekday = new Date(`${date}T12:00Z`).getUTCDay();
    if (weekday !== rule.weekday) return false;
    try {
      const begin = localDateTime(date, rule.startTime, rule.timezone), end = localDateTime(date, rule.endTime, rule.timezone), midnight = localDateTime(date, '00:00', rule.timezone);
      return start >= begin && start.getTime() + duration * 60_000 <= end.getTime() && (start.getTime() - midnight.getTime()) % (settings.SLOT_STEP_MIN * 60_000) === 0;
    } catch { return false; } // A skipped local hour during a clock change is unavailable.
  });
  if (!fits) return false;
  const occupied = await database.select({ startAt: bookings.startAt, durationMin: bookings.durationMin }).from(bookings).where(and(eq(bookings.tutorId, tutorId), inArray(bookings.status, ['awaiting_payment', 'confirmed']), except ? ne(bookings.id, except) : undefined));
  return !occupied.some(b => overlaps(start, duration, b.startAt, b.durationMin));
}
export async function requireSlot(tutorId: string, start: Date, duration: number, now: Date, database: Db = db, except?: string, recurring = false) {
  if (!settings.LESSON_LENGTHS_MIN.includes(duration)) fail(400, 'Choose an available lesson length');
  if (!bookingInWindow(start, now, settings, recurring)) fail(400, `Choose a time at least ${settings.MIN_BOOKING_NOTICE_MIN} minutes ahead and within ${recurring ? `${settings.RECURRING_HORIZON_WEEKS} weeks` : `${settings.BOOKING_WINDOW_MONTHS} calendar month`}`);
  if (!await isAvailable(tutorId, start, duration, database, except)) fail(409, 'That time is no longer available');
}
export async function availableSlots(tutorId: string, date: string, duration: number, now = new Date(), except?: string, recurring = false) {
  if (!settings.LESSON_LENGTHS_MIN.includes(duration)) return [];
  const [rules, occupied] = await slotData(tutorId, except);
  return slotsForDay(rules, occupied, date, duration, now, recurring);
}
async function slotData(tutorId: string, except?: string) {
  return Promise.all([
    db.select().from(availability).where(eq(availability.tutorId, tutorId)),
    db.select({ startAt: bookings.startAt, durationMin: bookings.durationMin }).from(bookings).where(and(eq(bookings.tutorId, tutorId), inArray(bookings.status, ['awaiting_payment', 'confirmed']), except ? ne(bookings.id, except) : undefined)),
  ]);
}
export async function availableDates(tutorId: string, month: string, duration: number, now = new Date(), except?: string, recurring = false) {
  if (!settings.LESSON_LENGTHS_MIN.includes(duration)) return [];
  const [rules, occupied] = await slotData(tutorId, except), days = new Date(`${month}-01T12:00Z`), result: string[] = [];
  while (days.toISOString().startsWith(month)) {
    const date = days.toISOString().slice(0, 10);
    if (slotsForDay(rules, occupied, date, duration, now, recurring).length) result.push(date);
    days.setUTCDate(days.getUTCDate() + 1);
  }
  return result;
}
function slotsForDay(rules: (typeof availability.$inferSelect)[], occupied: { startAt: Date; durationMin: number }[], date: string, duration: number, now: Date, recurring = false) {
  const next = new Date(`${date}T12:00Z`); next.setUTCDate(next.getUTCDate() + 1);
  const dayStart = localDateTime(date, '00:00', settings.DEFAULT_TIMEZONE), dayEnd = localDateTime(next.toISOString().slice(0, 10), '00:00', settings.DEFAULT_TIMEZONE), result = new Set<string>();
  for (const rule of rules) for (const localDate of new Set([dateInZone(dayStart, rule.timezone), dateInZone(new Date(dayEnd.getTime() - 1), rule.timezone)])) {
    if (new Date(`${localDate}T12:00Z`).getUTCDay() !== rule.weekday) continue;
    let start: Date, end: Date, midnight: Date; try { start = localDateTime(localDate, rule.startTime, rule.timezone); end = localDateTime(localDate, rule.endTime, rule.timezone); midnight = localDateTime(localDate, '00:00', rule.timezone); } catch { continue; }
    const step = settings.SLOT_STEP_MIN * 60_000, first = midnight.getTime() + Math.ceil((start.getTime() - midnight.getTime()) / step) * step;
    for (let time = first; time + duration * 60_000 <= end.getTime(); time += step) {
      const candidate = new Date(time);
      const insideWindow = bookingInWindow(candidate, now, settings, recurring);
      if (candidate >= dayStart && candidate < dayEnd && insideWindow && !occupied.some(b => overlaps(candidate, duration, b.startAt, b.durationMin))) result.add(candidate.toISOString());
    }
  }
  return [...result].sort();
}
