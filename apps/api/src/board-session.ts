import { SignJWT, jwtVerify } from 'jose';
import { and, eq, gt, lte, sql } from 'drizzle-orm';
import { db } from './db.js';
import { bookings } from './schema.js';
import { settings } from './config.js';
import { fail } from './access.js';

const key = new TextEncoder().encode(settings.SESSION_SECRET);
export async function activeBoardLesson(pairId: string, now = new Date()) {
  const [booking] = await db.select({ id: bookings.id }).from(bookings).where(and(eq(bookings.pairId, pairId), eq(bookings.status, 'confirmed'),
    lte(bookings.startAt, new Date(now.getTime() + settings.LESSON_JOIN_EARLY_MIN * 60_000)),
    gt(sql`${bookings.endAt} + ${settings.LESSON_AUTO_END_MIN} * interval '1 minute'`, now))).limit(1);
  return !!booking;
}
export async function startBoardSession(userId: string, sessionId: string, pairId: string) {
  const expiresAt = Date.now() + settings.BOARD_SESSION_MIN * 60_000;
  const token = await new SignJWT({ pairId, sessionId, expiresAt }).setProtectedHeader({ alg: 'HS256' }).setSubject(userId).setIssuer(settings.APP_URL).setAudience('board-session').setIssuedAt().sign(key);
  return { token, expiresAt };
}
export async function boardSessionExpiry(body: unknown, userId: string, sessionId: string, pairId: string) {
  const token = (body as { boardSession?: unknown } | undefined)?.boardSession;
  // API clients may open a single document directly. The room supplies one shared deadline for all tabs/reconnects.
  if (token === undefined) return Date.now() + settings.BOARD_SESSION_MIN * 60_000;
  try {
    if (typeof token !== 'string') throw new Error();
    const { payload } = await jwtVerify(token, key, { issuer: settings.APP_URL, audience: 'board-session', algorithms: ['HS256'] });
    if (payload.sub !== userId || payload.sessionId !== sessionId || payload.pairId !== pairId || typeof payload.expiresAt !== 'number') throw new Error();
    if (Date.now() >= payload.expiresAt && !await activeBoardLesson(pairId)) return fail(403, 'Board session finished. Start a new session to continue.');
    return payload.expiresAt;
  } catch { return fail(403, 'Board session finished. Start a new session to continue.'); }
}
