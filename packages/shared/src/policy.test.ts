import { describe, expect, it } from 'vitest';
import { addMonths, ageAt, bookingInWindow, cancellation, DAY, declineGrace, HOUR, joinAllowed, localDateTime, overlaps, policyForOffer, recurringStart, rescheduleRule, retentionDeadline } from './policy';
import type { Policy } from './index';
const now = new Date('2026-10-09T12:00:00Z');
const policy: Policy = { cancelCutoffHours: 23, lateRescheduleHours: 24, rescheduleCutoffHours: 6, declineGraceHours: 2, unpaidExpiryHours: 24, coolingOffDays: 14 };
const booking = (hours: number, graceUntil: string | null = null) => ({ startAt: new Date(now.getTime() + hours * HOUR).toISOString(), policySnapshot: policy, graceUntil });
describe('cancellation and rescheduling contract boundaries', () => {
  it.each([[23, true], [23.001, true], [22.999, false], [0, false], [-1, false]])('payer cancelling %s hours ahead: refund %s', (hours, refund) => expect(cancellation(booking(hours), 'payer', now).refund).toBe(refund));
  it.each([-10, 0, 22, 30])('tutor cancellation always refunds at %s hours', hours => expect(cancellation(booking(hours), 'tutor', now).refund).toBe(true));
  it('records statutory tutor overrides distinctly', () => expect(cancellation(booking(1), 'tutor', now, true).reason).toBe('statutory'));
  it.each([[24, true, false], [23.999, true, true], [6, true, true], [5.999, false, true]])('%s-hour reschedule permission and warning', (hours, allowed, late) => expect(rescheduleRule(booking(hours), now)).toMatchObject({ allowed, late }));
  it('early decline gives two hours of grace even inside the cancellation cutoff', () => {
    const grace = declineGrace(policy, 24, now)!;
    expect(grace.getTime()).toBe(now.getTime() + 2 * HOUR);
    expect(cancellation(booking(5, grace.toISOString()), 'payer', grace).refund).toBe(true);
    expect(cancellation(booking(5, grace.toISOString()), 'payer', new Date(grace.getTime() + 1)).refund).toBe(false);
  });
  it('late declines do not create grace', () => expect(declineGrace(policy, 23.999, now)).toBeNull());
  it('uses the saved policy rather than changed defaults', () => expect(cancellation({ ...booking(5), policySnapshot: { ...policy, cancelCutoffHours: 4 } }, 'payer', now).refund).toBe(true));
});
describe('calendar booking horizons and recurring lessons', () => {
  const s = { BOOKING_WINDOW_MONTHS: 1, MIN_BOOKING_NOTICE_MIN: 5, RECURRING_HORIZON_WEEKS: 20 };
  it('allows one calendar month, not a fixed 30-day approximation', () => {
    expect(bookingInWindow(new Date('2026-11-09T12:00:00Z'), now, s)).toBe(true);
    expect(bookingInWindow(new Date('2026-11-09T12:00:00.001Z'), now, s)).toBe(false);
  });
  it('only recurring bookings can extend to twenty weeks', () => {
    const ahead = new Date(now.getTime() + 20 * 7 * DAY);
    expect(bookingInWindow(ahead, now, s)).toBe(false);
    expect(bookingInWindow(ahead, now, s, true)).toBe(true);
    expect(bookingInWindow(new Date(ahead.getTime() + 1), now, s, true)).toBe(false);
  });
  it('allows exactly five minutes of notice and rejects even a millisecond less', () => {
    expect(bookingInWindow(new Date(now.getTime() + 5 * 60_000), now, s)).toBe(true);
    expect(bookingInWindow(new Date(now.getTime() + 5 * 60_000 - 1), now, s)).toBe(false);
    expect(bookingInWindow(now, now, s)).toBe(false);
    expect(bookingInWindow(new Date(now.getTime() + 24 * HOUR), now, s)).toBe(true);
  });
  it('lets short-notice offers be paid until the start without changing other saved policies', () => {
    expect(policyForOffer(policy, new Date(now.getTime() + 5 * 60_000), now)).toEqual({ ...policy, unpaidExpiryHours: 0 });
    expect(policyForOffer(policy, new Date(now.getTime() + 24 * HOUR), now).unpaidExpiryHours).toBe(0);
    expect(policyForOffer(policy, new Date(now.getTime() + 24 * HOUR + 1), now).unpaidExpiryHours).toBe(24);
    expect(policy.unpaidExpiryHours).toBe(24);
  });
  it('clamps end-of-month dates', () => expect(addMonths(new Date('2027-01-31T12:00:00Z'), 1).toISOString()).toBe('2027-02-28T12:00:00.000Z'));
  it('recurring wall-clock time stays fixed across the UK clock change', () => expect(recurringStart(new Date('2026-10-18T16:00:00Z'), 1, 'Europe/London').toISOString()).toBe('2026-10-25T17:00:00.000Z'));
  it('rejects nonexistent spring-forward times', () => expect(() => localDateTime('2027-03-28', '01:30', 'Europe/London')).toThrow());
  it('adjacent lessons do not overlap', () => { expect(overlaps(now, 60, new Date(now.getTime() + HOUR), 60)).toBe(false); expect(overlaps(now, 60, new Date(now.getTime() + HOUR - 1), 60)).toBe(true); });
});
describe('join, age and retention', () => {
  it('requires a paid booking and enforces both video-window boundaries', () => {
    const b = { startAt: now.toISOString(), durationMin: 60, status: 'confirmed' as const }, s = { LESSON_JOIN_EARLY_MIN: 10, LESSON_JOIN_LATE_MIN: 30, LESSON_AUTO_END_MIN: 10 };
    expect(joinAllowed(b, s, new Date(now.getTime() - 10 * 60_000))).toBe(true);
    expect(joinAllowed(b, s, new Date(now.getTime() - 10 * 60_000 - 1))).toBe(false);
    expect(joinAllowed(b, s, new Date(now.getTime() + 70 * 60_000 - 1))).toBe(true);
    expect(joinAllowed(b, s, new Date(now.getTime() + 70 * 60_000))).toBe(false);
    expect(joinAllowed({ ...b, status: 'awaiting_payment' }, s, now)).toBe(false);
    expect(joinAllowed({ ...b, status: 'completed' }, s, now)).toBe(false);
  });
  it('turns eighteen on the birthday', () => { expect(ageAt('2008-10-09', now)).toBe(18); expect(ageAt('2008-10-10', now)).toBe(17); });
  it('uses the business timezone at the birthday boundary', () => {
    const midnight = new Date('2026-10-08T23:00:00Z');
    expect(ageAt('2008-10-09', midnight, 'Europe/London')).toBe(18);
    expect(ageAt('2008-10-09', new Date(midnight.getTime() - 1), 'Europe/London')).toBe(17);
  });
  it('resets retention from every later login', () => { const old = new Date('2025-01-01T00:00:00Z'); expect(retentionDeadline(old, now, old, 6).toISOString()).toBe('2027-04-09T12:00:00.000Z'); });
  it('also resets from a later completed lesson', () => expect(retentionDeadline(now, now, new Date('2026-11-01T12:00:00Z'), 6).toISOString()).toBe('2027-05-01T12:00:00.000Z'));
});
