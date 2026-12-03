import type { Booking, Policy, User } from './index.js';
import type { Settings } from './settings.js';
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export function addMonths(date: Date, count: number) {
  const result = new Date(date), day = result.getUTCDate();
  result.setUTCDate(1); result.setUTCMonth(result.getUTCMonth() + count);
  const last = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, last)); return result;
}
export function ageAt(dob: string, now = new Date(), timezone = 'UTC') {
  const today = dateInZone(now, timezone);
  return Number(today.slice(0, 4)) - Number(dob.slice(0, 4)) - (today.slice(5) < dob.slice(5) ? 1 : 0);
}
export const isMinor = (user: Pick<User, 'role' | 'dateOfBirth'>, adultAge: number, now = new Date(), timezone = 'UTC') => user.role === 'student' && !!user.dateOfBirth && ageAt(user.dateOfBirth, now, timezone) < adultAge;
export function snapshot(s: Settings): Policy {
  return { cancelCutoffHours: s.CANCEL_CUTOFF_HOURS, lateRescheduleHours: s.LATE_RESCHEDULE_HOURS, rescheduleCutoffHours: s.RESCHEDULE_CUTOFF_HOURS, declineGraceHours: s.DECLINE_GRACE_HOURS, unpaidExpiryHours: s.UNPAID_EXPIRY_HOURS, coolingOffDays: s.COOLING_OFF_DAYS };
}
export function policyForOffer(policy: Policy, start: Date, now: Date): Policy {
  // An offer made inside the normal payment window must remain payable until its start.
  return now.getTime() >= start.getTime() - policy.unpaidExpiryHours * HOUR ? { ...policy, unpaidExpiryHours: 0 } : policy;
}
/**
 * When a saved card pays an unpaid offer: `leadHours` before its payment deadline. A short-notice offer has no
 * deadline before its start, so it is never paid automatically: the payer has had no time to decline it.
 */
export function autoPayAt(booking: { startAt: string | Date; policySnapshot: Policy }, leadHours: number) {
  const expiry = booking.policySnapshot.unpaidExpiryHours;
  return expiry > 0 ? new Date(new Date(booking.startAt).getTime() - (expiry + leadHours) * HOUR) : null;
}
export function cancellation(booking: Pick<Booking, 'startAt' | 'policySnapshot' | 'graceUntil'>, actor: 'tutor' | 'payer', now: Date, statutory = false) {
  if (actor === 'tutor') return { refund: true, reason: statutory ? 'statutory' : 'tutor_cancel' } as const;
  const early = new Date(booking.startAt).getTime() - now.getTime() >= booking.policySnapshot.cancelCutoffHours * HOUR;
  const grace = booking.graceUntil !== null && now.getTime() <= new Date(booking.graceUntil).getTime();
  return { refund: early || grace, reason: 'policy' } as const;
}
export function rescheduleRule(booking: Pick<Booking, 'startAt' | 'policySnapshot'>, now: Date) {
  const hours = (new Date(booking.startAt).getTime() - now.getTime()) / HOUR;
  return { allowed: hours >= booking.policySnapshot.rescheduleCutoffHours, late: hours < booking.policySnapshot.lateRescheduleHours, hours };
}
export function declineGrace(policy: Policy, hoursAtRequest: number, decidedAt: Date) {
  return hoursAtRequest >= policy.lateRescheduleHours ? new Date(decidedAt.getTime() + policy.declineGraceHours * HOUR) : null;
}
export function joinAllowed(booking: Pick<Booking, 'startAt' | 'durationMin' | 'status'>, s: Pick<Settings, 'LESSON_JOIN_EARLY_MIN' | 'LESSON_JOIN_LATE_MIN' | 'LESSON_AUTO_END_MIN'>, now: Date) {
  const start = new Date(booking.startAt).getTime();
  return booking.status === 'confirmed' && now.getTime() >= start - s.LESSON_JOIN_EARLY_MIN * 60_000 && now.getTime() < start + (booking.durationMin + Math.min(s.LESSON_JOIN_LATE_MIN, s.LESSON_AUTO_END_MIN)) * 60_000;
}
export function bookingInWindow(start: Date, now: Date, s: Pick<Settings, 'BOOKING_WINDOW_MONTHS' | 'MIN_BOOKING_NOTICE_MIN' | 'RECURRING_HORIZON_WEEKS'>, recurring = false) {
  const end = recurring ? new Date(now.getTime() + s.RECURRING_HORIZON_WEEKS * 7 * DAY) : addMonths(now, s.BOOKING_WINDOW_MONTHS);
  return start.getTime() >= now.getTime() + s.MIN_BOOKING_NOTICE_MIN * 60_000 && start <= end;
}
export const overlaps = (a: Date, durationA: number, b: Date, durationB: number) => a.getTime() < b.getTime() + durationB * 60_000 && b.getTime() < a.getTime() + durationA * 60_000;
export function retentionDeadline(createdAt: Date, lastLogin: Date | null, lastLesson: Date | null, months: number) {
  return addMonths(new Date(Math.max(createdAt.getTime(), lastLogin?.getTime() ?? 0, lastLesson?.getTime() ?? 0)), months);
}

/** Convert a tutor-local date/time to UTC; nonexistent DST times are rejected. */
export function localDateTime(date: string, time: string, timezone: string) {
  const desired = new Date(`${date}T${time}:00Z`);
  let utc = desired.getTime();
  const formatter = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  for (let i = 0; i < 3; i++) {
    const displayed = formatter.format(new Date(utc)).replace(' ', 'T');
    const error = desired.getTime() - new Date(`${displayed}Z`).getTime();
    if (!error) return new Date(utc);
    utc += error;
  }
  throw new Error('This local time does not exist because the clocks change');
}
export const dateInZone = (date: Date, timezone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
export function recurringStart(first: Date, week: number, timezone: string) {
  const date = new Date(`${dateInZone(first, timezone)}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + week * 7);
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(first);
  return localDateTime(date.toISOString().slice(0, 10), time, timezone);
}
