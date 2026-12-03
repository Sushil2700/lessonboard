import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { eq } from 'drizzle-orm';
import { id, type User } from '@lessonboard/shared';
import { joinAllowed } from '@lessonboard/shared/policy';
import { bookingAccess } from './booking-service.js';
import { fail } from './access.js';
import { settings } from './config.js';
import { db } from './db.js';
import { bookings, lessonAttendance, lessons } from './schema.js';
import { completeLesson } from './maintenance.js';
import { lockTutor } from './timetable.js';
import { log } from './logging.js';
const roomService = new RoomServiceClient(settings.LIVEKIT_INTERNAL_URL, settings.LIVEKIT_API_KEY, settings.LIVEKIT_API_SECRET);
export async function lessonToken(user: User, bookingId: string, now = new Date()) {
  return db.transaction(async tx => {
    const { pair } = await bookingAccess(user, bookingId, tx);
    if (user.id !== pair.tutorId && user.id !== pair.studentId) fail(403, 'Only the tutor and student can join the call');
    await lockTutor(tx, pair.tutorId);
    const [booking] = await tx.select().from(bookings).where(eq(bookings.id, bookingId)).for('update');
    if (!booking) return fail(404, 'Booking not found');
    if (!joinAllowed({ ...booking, startAt: booking.startAt.toISOString() }, settings, now)) fail(403, 'The lesson call is not available outside its joining window');
    const room = `lesson-${booking.id}`;
    const [lesson] = await tx.insert(lessons).values({ bookingId, livekitRoom: room, startedAt: now }).onConflictDoUpdate({ target: lessons.bookingId, set: { livekitRoom: room } }).returning();
    if (lesson!.callEndedAt) fail(403, 'The tutor has ended this lesson call');
    await tx.insert(lessonAttendance).values({ bookingId, userId: user.id, firstJoinedAt: now, lastJoinedAt: now }).onConflictDoUpdate({ target: [lessonAttendance.bookingId, lessonAttendance.userId], set: { lastJoinedAt: now } });
    const ttl = Math.max(1, Math.min(settings.TOKEN_TTL_SECONDS, Math.floor((booking.endAt.getTime() + Math.min(settings.LESSON_JOIN_LATE_MIN, settings.LESSON_AUTO_END_MIN) * 60_000 - now.getTime()) / 1000)));
    const token = new AccessToken(settings.LIVEKIT_API_KEY, settings.LIVEKIT_API_SECRET, { identity: `${user.id}:${randomUUID()}`, name: user.name, metadata: JSON.stringify({ userId: user.id, role: user.role }), ttl });
    token.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true, canPublishData: false });
    return { token: await token.toJwt(), url: '/livekit', lessonId: lesson!.id, room, startAt: booking.startAt, endAt: booking.endAt };
  });
}

// Tokens restrict entry, not an existing connection. Sweep live rooms so expiry and
// an interrupted End lesson request still close media without touching board sync.
export async function closeExpiredCalls(now = new Date(), client: { listRooms(): Promise<{ name: string }[]>; deleteRoom(name: string): Promise<void> } = roomService) {
  for (const room of await client.listRooms()) {
    const bookingId = room.name.slice('lesson-'.length);
    if (!room.name.startsWith('lesson-') || !id.safeParse(bookingId).success) continue;
    const [entry] = await db.select({ booking: bookings, ended: lessons.callEndedAt }).from(bookings).leftJoin(lessons, eq(lessons.bookingId, bookings.id)).where(eq(bookings.id, bookingId));
    if (!entry || entry.ended || !joinAllowed({ ...entry.booking, startAt: entry.booking.startAt.toISOString() }, settings, now)) {
      try { await client.deleteRoom(room.name); } catch { log('worker', 'Call closure will retry', { bookingId }); }
    }
  }
}
export async function lessonRoutes(app: FastifyInstance) {
  app.post('/api/bookings/:id/join', async req => lessonToken(req.user, id.parse((req.params as { id: string }).id)));
  app.post('/api/bookings/:id/end', async req => {
    const bookingId = id.parse((req.params as { id: string }).id);
    await db.transaction(async tx => {
      const { pair } = await bookingAccess(req.user, bookingId, tx); if (req.user.id !== pair.tutorId) fail(403, 'Only the tutor can end the lesson for everyone');
      await lockTutor(tx, pair.tutorId); const [booking] = await tx.select().from(bookings).where(eq(bookings.id, bookingId)).for('update');
      if (!booking || !joinAllowed({ ...booking, startAt: booking.startAt.toISOString() }, settings, new Date())) return fail(409, 'This lesson cannot be ended now');
      await completeLesson(tx, booking, new Date());
      await tx.insert(lessons).values({ bookingId, livekitRoom: `lesson-${bookingId}`, callEndedAt: new Date() }).onConflictDoUpdate({ target: lessons.bookingId, set: { callEndedAt: new Date() } });
    });
    // Completion remains durable if LiveKit is down.
    try { await roomService.deleteRoom(`lesson-${bookingId}`); } catch { req.log.warn({ bookingId }, 'Could not close the call room'); }
    return { ok: true };
  });
}
