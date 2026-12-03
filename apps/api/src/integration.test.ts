import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, and } from 'drizzle-orm';
import type Stripe from 'stripe';
import { DAY, HOUR, snapshot } from '@lessonboard/shared/policy';
import { db, settings, FakePayments, disposeDatabase, restoreDatabase } from './test-fixture.js';
const { buildApp } = await import('./app.js');
const { passwordHash, safeUser } = await import('./auth.js');
const { acceptLegal, seedLegal } = await import('./legal.js');
const { bookingDto, cancelBooking, editBooking, requestReschedule, decideReschedule, queueRefund } = await import('./booking-service.js');
const { createCheckout, processPaymentEvent, processRefunds } = await import('./payment-service.js');
const { users, pairs, guardians, availability, bookings, payments, refunds, checkouts, emailOutbox, boards, threads, messages, files, consents, dataRequests, objectDeletions, series, reschedules, lessons } = await import('./schema.js');
const schemaExtras = await import('./schema.js');
const app = await buildApp(), gateway = new FakePayments(), now = new Date('2026-10-09T08:00Z');
const password = 'Integration-only!4816';
const actors: Record<string, ReturnType<typeof safeUser>> = {};
let pairId: string;
beforeAll(async () => {
  await seedLegal(); const hash = await passwordHash(password);
  for (const [key, role, dateOfBirth] of [['tutor', 'tutor', null], ['adult', 'student', '2000-01-01'], ['child', 'student', '2012-01-01'], ['parent', 'parent', null], ['stranger', 'student', '2000-01-01']] as const) {
    const [row] = await db.insert(users).values({ role, name: key, email: `${key}@tests.invalid`, dateOfBirth, passwordHash: hash }).returning(); actors[key] = safeUser(row!); await acceptLegal(row!.id, '127.0.0.1');
  }
  const [pair] = await db.insert(pairs).values({ tutorId: actors.tutor!.id, studentId: actors.child!.id }).returning(); pairId = pair!.id;
  await db.insert(guardians).values({ parentId: actors.parent!.id, studentId: actors.child!.id, consentedAt: now, termsVersion: 'test', consentIp: '127.0.0.1' });
  await db.insert(threads).values([{ pairId, kind: 'student_tutor' }, { pairId, kind: 'parent_tutor', parentId: actors.parent!.id }]);
  await db.insert(boards).values({ pairId, title: 'Test board', sortOrder: 0 });
  await db.insert(availability).values(Array.from({ length: 7 }, (_, weekday) => ({ tutorId: actors.tutor!.id, weekday, startTime: '00:00', endTime: '23:59', timezone: 'UTC' })));
});

async function loginAs(key: string) {
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: actors[key]!.email, password }, headers: { origin: settings.APP_URL } });
  expect(login.statusCode).toBe(200);
  return { cookie: login.cookies.map(c => `${c.name}=${c.value}`).join('; '), 'x-csrf-token': login.json().csrf as string, origin: settings.APP_URL };
}
describe('account, messaging, lesson and job permissions', () => {
  it('scopes calculator tokens to the workspace and preserves parent read-only access', async () => {
    const { jwtVerify } = await import('jose'), { signingKey } = await import('./boards.js');
    for (const actor of ['tutor', 'child', 'parent']) {
      const response = await app.inject({ method: 'POST', url: `/api/pairs/${pairId}/calculator-token`, headers: await loginAs(actor), payload: {} });
      expect(response.statusCode).toBe(200); expect(response.json().readOnly).toBe(actor === 'parent');
      const { payload } = await jwtVerify(response.json().token, signingKey, { audience: 'sync', issuer: settings.APP_URL });
      expect(payload.boardId).toBe(`calculator:${pairId}`); expect(payload.sub).toBe(actors[actor]!.id); expect(payload.readOnly).toBe(actor === 'parent');
    }
    expect((await app.inject({ method: 'POST', url: `/api/pairs/${pairId}/calculator-token`, headers: await loginAs('stranger'), payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/pairs/${pairId}/calculator-token`, headers: { origin: settings.APP_URL }, payload: {} })).statusCode).toBe(401);
  });

  it('shares an hour deadline across board tabs and reconnects, bound to account, login and pair', async () => {
    const { jwtVerify } = await import('jose'), { signingKey } = await import('./boards.js');
    const headers = await loginAs('child'), tutorHeaders = await loginAs('tutor');
    const start = await app.inject({ method: 'POST', url: `/api/pairs/${pairId}/board-session`, headers, payload: {} });
    expect(start.statusCode).toBe(200);
    expect(start.json().expiresAt - Date.now()).toBeGreaterThan(settings.BOARD_SESSION_MIN * 60_000 - 2000);
    const [board] = await db.select().from(boards).where(eq(boards.pairId, pairId));
    for (const path of [`/api/boards/${board!.id}/token`, `/api/pairs/${pairId}/calculator-token`, `/api/pairs/${pairId}/room-token`]) {
      const response = await app.inject({ method: 'POST', url: path, headers, payload: { boardSession: start.json().token } });
      expect(response.statusCode).toBe(200);
      const { payload } = await jwtVerify(response.json().token, signingKey);
      expect(payload.boardSessionExpiresAt).toBe(start.json().expiresAt);
      expect((await app.inject({ method: 'POST', url: path, headers: tutorHeaders, payload: { boardSession: start.json().token } })).statusCode).toBe(403);
    }
    const { boardSessionExpiry, startBoardSession } = await import('./board-session.js');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 2 * HOUR);
    const expired = await startBoardSession(actors.child!.id, 'session-test', pairId);
    vi.restoreAllMocks();
    await expect(boardSessionExpiry({ boardSession: expired.token }, actors.child!.id, 'session-test', pairId)).rejects.toMatchObject({ statusCode: 403 });
    const lesson = await offer(new Date(Date.now() - 30 * 60_000), 'confirmed');
    expect(await boardSessionExpiry({ boardSession: expired.token }, actors.child!.id, 'session-test', pairId)).toBe(expired.expiresAt);
    await db.update(bookings).set({ status: 'completed' }).where(eq(bookings.id, lesson.id));
    await expect(boardSessionExpiry({ boardSession: expired.token }, actors.child!.id, 'session-test', pairId)).rejects.toMatchObject({ statusCode: 403 });
  });
  it('keeps the lesson confirmed until the ten-minute grace deadline and preserves its board snapshot', async () => {
    const { maintainBookings } = await import('./maintenance.js'), { lessonToken, closeExpiredCalls } = await import('./lessons.js');
    const Y = await import('yjs'), lesson = await offer(undefined, 'confirmed');
    const [board] = await db.select().from(boards).where(eq(boards.pairId, pairId));
    const doc = new Y.Doc(); doc.getMap('elements').set('last-stroke', { type: 'text', text: 'Last work before lesson ends' });
    const state = Buffer.from(Y.encodeStateAsUpdate(doc)); doc.destroy();
    await db.insert(schemaExtras.yjsDocuments).values({ name: board!.id, state }).onConflictDoUpdate({ target: schemaExtras.yjsDocuments.name, set: { state } });
    const deadline = new Date(lesson.endAt.getTime() + settings.LESSON_AUTO_END_MIN * 60_000);
    const closed: string[] = [], client = { listRooms: async () => [{ name: `lesson-${lesson.id}` }], deleteRoom: async (name: string) => { closed.push(name); } };
    for (const time of [lesson.endAt, new Date(lesson.endAt.getTime() + settings.LESSON_END_WARNING_MIN * 60_000), new Date(deadline.getTime() - 1)]) {
      await maintainBookings(time);
      expect((await db.select().from(bookings).where(eq(bookings.id, lesson.id)))[0]!.status).toBe('confirmed');
      await lessonToken(actors.child!, lesson.id, time);
      await closeExpiredCalls(time, client); expect(closed).toHaveLength(0);
    }
    await closeExpiredCalls(deadline, client); expect(closed).toEqual([`lesson-${lesson.id}`]);
    await expect(lessonToken(actors.child!, lesson.id, deadline)).rejects.toMatchObject({ statusCode: 403 });
    await maintainBookings(deadline); await maintainBookings(deadline);
    expect((await db.select().from(bookings).where(eq(bookings.id, lesson.id)))[0]!.status).toBe('completed');
    expect((await db.select().from(schemaExtras.yjsDocuments).where(eq(schemaExtras.yjsDocuments.name, board!.id)))[0]!.state).toEqual(state);
    for (const actor of ['tutor', 'child', 'parent']) {
      const response = await app.inject({ method: 'POST', url: `/api/boards/${board!.id}/token`, headers: await loginAs(actor), payload: {} });
      expect(response.statusCode).toBe(200); expect(response.json().readOnly).toBe(actor === 'parent');
    }
  });

  it('never renders credentials or connection strings into the public legal pages', async () => {
    const { renderLegal } = await import('./legal.js');
    expect(renderLegal('{{CONTACT_EMAIL}}')).toBe(settings.CONTACT_EMAIL);
    for (const key of ['SESSION_SECRET', 'STRIPE_SECRET_KEY', 'SMTP_PASS', 'DATABASE_URL', 'BACKUP_ENCRYPTION_KEY']) expect(() => renderLegal(`{{${key}}}`)).toThrow('cannot include');
  });
  it('keeps an invited minor gated until a single-use parent consent, then revokes reset sessions', async () => {
    const tutor = await loginAs('tutor');
    const versions = Object.fromEntries((await (await import('./legal.js')).currentLegal()).map(d => [d.kind, d.version]));
    const email = 'invited-child@tests.invalid', parentEmail = 'invited-parent@tests.invalid';
    expect((await app.inject({ method: 'POST', url: '/api/invites', headers: tutor, payload: { email, name: 'Invited child' } })).statusCode).toBe(200);
    const [mail] = await db.select().from(emailOutbox).where(eq(emailOutbox.toAddress, email));
    const token = mail!.data.actionUrl!.split('/').at(-1)!;
    const payload = { token, name: 'Invited child', password, dateOfBirth: '2012-04-01', parentName: 'Invited parent', parentEmail, terms: true, privacy: true, versions };
    const accepted = await app.inject({ method: 'POST', url: '/api/invites/accept', headers: { origin: settings.APP_URL }, payload }); expect(accepted.statusCode).toBe(200);
    const childCookie = accepted.cookies.map(c => `${c.name}=${c.value}`).join('; '); expect(accepted.json().user.status).toBe('pending_parent');
    expect((await app.inject({ url: '/api/bookings', headers: { cookie: childCookie } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/invites/accept', headers: { origin: settings.APP_URL }, payload })).statusCode).toBe(410);
    const [invitation] = await db.select().from(emailOutbox).where(eq(emailOutbox.toAddress, parentEmail));
    const consent = await app.inject({ method: 'POST', url: '/api/guardians/accept', headers: { origin: settings.APP_URL }, payload: { token: invitation!.data.actionUrl!.split('/').at(-1), name: 'Invited parent', password, guardian: true, terms: true, privacy: true, versions } }); expect(consent.statusCode).toBe(200);
    expect((await app.inject({ url: '/api/bookings', headers: { cookie: childCookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/auth/reset', headers: { origin: settings.APP_URL }, payload: { email } })).statusCode).toBe(200);
    const [reset] = await db.select().from(emailOutbox).where(and(eq(emailOutbox.toAddress, email), eq(emailOutbox.template, 'password_reset')));
    const resetPayload = { token: reset!.data.actionUrl!.split('/').at(-1), password: 'New test password!281' };
    expect((await app.inject({ method: 'POST', url: '/api/auth/reset/complete', headers: { origin: settings.APP_URL }, payload: resetPayload })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/me', headers: { cookie: childCookie } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/auth/reset/complete', headers: { origin: settings.APP_URL }, payload: resetPayload })).statusCode).toBe(410);
  });

  it('holds self-registrations until an administrator approves or declines them', async () => {
    const { registrations, invites } = schemaExtras, { currentLegal } = await import('./legal.js');
    const [adminRow] = await db.insert(users).values({ role: 'admin', name: 'registrar', email: 'registrar@tests.invalid', passwordHash: await passwordHash(password) }).returning();
    actors.registrar = safeUser(adminRow!); await acceptLegal(adminRow!.id, '127.0.0.1');
    const versions = Object.fromEntries((await currentLegal()).map(d => [d.kind, d.version]));
    const register = (payload: Record<string, string>) => app.inject({ method: 'POST', url: '/api/register', headers: { origin: settings.APP_URL }, payload: { password, terms: true, privacy: true, versions, ...payload } });
    expect((await register({ name: 'Young', email: 'young@tests.invalid', dateOfBirth: '2015-03-01' })).statusCode).toBe(400);
    expect((await register({ name: 'Young', email: 'young@tests.invalid', dateOfBirth: '2015-03-01', parentName: 'Guardian', parentEmail: 'young@tests.invalid' })).statusCode).toBe(400);
    expect((await register({ name: 'Young', email: 'young@tests.invalid', dateOfBirth: '2015-03-01', parentName: 'Guardian', parentEmail: 'guardian@tests.invalid' })).statusCode).toBe(200);
    expect((await register({ name: 'Grown', email: 'Grown@tests.invalid', dateOfBirth: '1999-03-01' })).statusCode).toBe(200);
    expect((await register({ name: 'Nope', email: 'nope@tests.invalid', dateOfBirth: '1999-03-01' })).statusCode).toBe(200);
    // An existing address gets the same reply and stores nothing.
    expect((await register({ name: 'Copy', email: actors.adult!.email, dateOfBirth: '1999-03-01' })).statusCode).toBe(200);
    const stored = await db.select().from(registrations), byEmail = (email: string) => stored.find(r => r.email === email)!;
    expect(stored.map(r => r.email).sort()).toEqual(['grown@tests.invalid', 'nope@tests.invalid', 'young@tests.invalid']);
    expect(await db.select().from(emailOutbox).where(and(eq(emailOutbox.template, 'registration_request'), eq(emailOutbox.userId, adminRow!.id)))).toHaveLength(3);
    const signIn = () => app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'grown@tests.invalid', password }, headers: { origin: settings.APP_URL } });
    expect((await signIn()).statusCode).toBe(401);
    for (const actor of ['tutor', 'adult']) {
      const headers = await loginAs(actor);
      expect((await app.inject({ method: 'GET', url: '/api/admin/registrations', headers })).statusCode).toBe(403);
      expect((await app.inject({ method: 'POST', url: `/api/admin/registrations/${byEmail('grown@tests.invalid').id}/approve`, headers, payload: {} })).statusCode).toBe(403);
    }
    const admin = await loginAs('registrar'), decide = (email: string, action: string, payload = {}) => app.inject({ method: 'POST', url: `/api/admin/registrations/${byEmail(email).id}/${action}`, headers: admin, payload });
    expect((await app.inject({ method: 'GET', url: '/api/admin/registrations', headers: admin })).json()).toHaveLength(3);
    expect((await decide('grown@tests.invalid', 'approve', { tutorId: actors.tutor!.id })).statusCode).toBe(200);
    const [grown] = await db.select().from(users).where(eq(users.email, 'grown@tests.invalid'));
    expect(grown!.status).toBe('active'); expect(await db.select().from(pairs).where(and(eq(pairs.studentId, grown!.id), eq(pairs.tutorId, actors.tutor!.id)))).toHaveLength(1);
    expect((await db.select().from(consents).where(eq(consents.userId, grown!.id))).map(c => c.acceptedAt.getTime())).toEqual([byEmail('grown@tests.invalid').createdAt.getTime(), byEmail('grown@tests.invalid').createdAt.getTime()]);
    expect((await signIn()).statusCode).toBe(200);
    expect((await decide('grown@tests.invalid', 'approve')).statusCode).toBe(404);
    expect((await decide('young@tests.invalid', 'approve')).statusCode).toBe(200);
    const [young] = await db.select().from(users).where(eq(users.email, 'young@tests.invalid'));
    expect(young!.status).toBe('pending_parent');
    expect(await db.select().from(invites).where(and(eq(invites.kind, 'parent'), eq(invites.studentId, young!.id), eq(invites.email, 'guardian@tests.invalid')))).toHaveLength(1);
    expect((await decide('nope@tests.invalid', 'decline')).statusCode).toBe(200);
    expect(await db.select().from(users).where(eq(users.email, 'nope@tests.invalid'))).toHaveLength(0);
    expect(await db.select().from(emailOutbox).where(and(eq(emailOutbox.template, 'registration_declined'), eq(emailOutbox.toAddress, 'nope@tests.invalid')))).toHaveLength(1);
    expect(await db.select().from(registrations)).toHaveLength(0);
  });
  it('keeps parent conversations private and prevents parents writing to student threads', async () => {
    const parent = await loginAs('parent'), child = await loginAs('child'), tutor = await loginAs('tutor');
    const allThreads = await db.select().from(threads).where(eq(threads.pairId, pairId));
    const own = allThreads.find(t => t.kind === 'parent_tutor')!, student = allThreads.find(t => t.kind === 'student_tutor')!;
    expect((await app.inject({ method: 'POST', url: `/api/threads/${student.id}/messages`, headers: parent, payload: { body: 'Denied' } })).statusCode).toBe(403);
    expect((await app.inject({ url: `/api/threads/${own.id}/messages`, headers: child })).statusCode).toBe(403);
    const sent = await app.inject({ method: 'POST', url: `/api/threads/${student.id}/messages`, headers: tutor, payload: { body: 'Hello student' } }); expect(sent.statusCode).toBe(200);
    await app.inject({ method: 'POST', url: `/api/threads/${student.id}/read`, headers: parent, payload: { lastId: sent.json().id } });
    expect((await db.select().from(messages).where(eq(messages.id, sent.json().id)))[0]?.readAt).toBeNull();
    await app.inject({ method: 'POST', url: `/api/threads/${student.id}/read`, headers: child, payload: { lastId: sent.json().id } });
    expect((await db.select().from(messages).where(eq(messages.id, sent.json().id)))[0]?.readAt).toBeInstanceOf(Date);
    const [privateFile] = await db.insert(files).values({ pairId, threadId: own.id, uploaderId: actors.parent!.id, name: 'private.pdf', mime: 'application/pdf', sizeBytes: 1, storageKey: `test-${randomUUID()}` }).returning();
    expect((await app.inject({ url: `/api/files/${privateFile!.id}/url`, headers: child })).statusCode).toBe(403);
    const [board] = await db.select().from(boards).where(eq(boards.pairId, pairId));
    expect((await app.inject({ method: 'PATCH', url: `/api/boards/${board!.id}`, headers: parent, payload: { title: 'Denied' } })).statusCode).toBe(403);
    const token = await app.inject({ method: 'POST', url: `/api/boards/${board!.id}/token`, headers: parent, payload: {} }); expect(token.json().readOnly).toBe(true);
    await db.delete(files).where(eq(files.id, privateFile!.id));
  });
  it('resets retention for a parent and linked child on every login', async () => {
    await db.update(users).set({ lastLoginAt: new Date('2020-01-01'), deletionWarnedAt: new Date('2020-01-01') }).where(eq(users.id, actors.child!.id));
    const before = Date.now(); await loginAs('parent'); const [child] = await db.select().from(users).where(eq(users.id, actors.child!.id));
    expect(child!.lastLoginAt!.getTime()).toBeGreaterThanOrEqual(before); expect(child?.deletionWarnedAt).toBeNull();
    expect(child!.deletionDueAt!.getTime()).toBeGreaterThan(before + 150 * DAY);
  });
  it('scopes room presence and atomically reorders tabs for pair members only', async () => {
    const tutor = await loginAs('tutor'), child = await loginAs('child'), parent = await loginAs('parent'), stranger = await loginAs('stranger');
    for (const headers of [tutor, child, parent]) expect((await app.inject({ method: 'POST', url: `/api/pairs/${pairId}/room-token`, headers, payload: {} })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/pairs/${pairId}/room-token`, headers: stranger, payload: {} })).statusCode).toBe(403);
    const created = await db.insert(boards).values(['First', 'Second', 'Third'].map((title, index) => ({ pairId, title, sortOrder: index + 1 }))).returning();
    const url = `/api/pairs/${pairId}/boards/reorder`, payload = { boardId: created[2]!.id, beforeId: created[0]!.id };
    for (const headers of [parent, stranger]) expect((await app.inject({ method: 'POST', url, headers, payload })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url, headers: child, payload: { ...payload, beforeId: randomUUID() } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url, headers: child, payload })).statusCode).toBe(200);
    let ordered = (await app.inject({ url: `/api/pairs/${pairId}/boards`, headers: child })).json() as { id: string; sortOrder: number }[];
    expect(ordered.filter(board => created.some(item => item.id === board.id)).map(board => board.id)).toEqual([created[2]!.id, created[0]!.id, created[1]!.id]);
    await Promise.all([app.inject({ method: 'POST', url, headers: tutor, payload: { boardId: created[0]!.id, beforeId: null } }), app.inject({ method: 'POST', url, headers: child, payload: { boardId: created[1]!.id, beforeId: created[2]!.id } })]);
    ordered = (await app.inject({ url: `/api/pairs/${pairId}/boards`, headers: child })).json(); expect(new Set(ordered.map(board => board.sortOrder)).size).toBe(ordered.length);
    expect((await app.inject({ method: 'PATCH', url: `/api/boards/${created[0]!.id}`, headers: parent, payload: { archived: true } })).statusCode).toBe(403);
    await app.inject({ method: 'PATCH', url: `/api/boards/${created[0]!.id}`, headers: tutor, payload: { archived: true } });
    await app.inject({ method: 'POST', url, headers: child, payload: { boardId: created[1]!.id, beforeId: null } });
    await app.inject({ method: 'PATCH', url: `/api/boards/${created[0]!.id}`, headers: tutor, payload: { archived: false } });
    ordered = (await app.inject({ url: `/api/pairs/${pairId}/boards`, headers: child })).json(); expect(ordered.at(-1)?.id).toBe(created[0]!.id); expect(new Set(ordered.map(board => board.sortOrder)).size).toBe(ordered.length);
    for (const board of created) await db.delete(boards).where(eq(boards.id, board.id));
  });
  it('issues call tokens only for the two pair members during the paid lesson window', async () => {
    const { lessonToken } = await import('./lessons.js'); const booking = await offer(undefined, 'confirmed');
    const joinTime = new Date(booking.startAt.getTime() - settings.LESSON_JOIN_EARLY_MIN * 60_000);
    for (const key of ['parent', 'stranger']) await expect(lessonToken(actors[key]!, booking.id, joinTime)).rejects.toMatchObject({ statusCode: 403 });
    await expect(lessonToken(actors.child!, booking.id, new Date(joinTime.getTime() - 1))).rejects.toMatchObject({ statusCode: 403 });
    const result = await lessonToken(actors.child!, booking.id, joinTime); const payload = JSON.parse(Buffer.from(result.token.split('.')[1]!, 'base64url').toString());
    expect(payload.sub).toMatch(new RegExp(`^${actors.child!.id}:`)); expect(JSON.parse(payload.metadata).userId).toBe(actors.child!.id);
    const secondDevice = await lessonToken(actors.child!, booking.id, joinTime), secondPayload = JSON.parse(Buffer.from(secondDevice.token.split('.')[1]!, 'base64url').toString());
    expect(secondPayload.sub).not.toBe(payload.sub); expect(payload.video.room).toBe(`lesson-${booking.id}`); expect(payload.video.roomJoin).toBe(true);
    await expect(lessonToken(actors.child!, booking.id, new Date(booking.endAt.getTime() + settings.LESSON_JOIN_LATE_MIN * 60_000 + 1))).rejects.toMatchObject({ statusCode: 403 });
    const { closeExpiredCalls } = await import('./lessons.js');
    const closed: string[] = [], client = { async listRooms() { return [{ name: result.room }]; }, async deleteRoom(name: string) { closed.push(name); } };
    await closeExpiredCalls(joinTime, client); expect(closed).toHaveLength(0);
    await db.update(lessons).set({ callEndedAt: joinTime }).where(eq(lessons.bookingId, booking.id));
    await expect(lessonToken(actors.child!, booking.id, joinTime)).rejects.toMatchObject({ statusCode: 403 });
    await closeExpiredCalls(joinTime, client); expect(closed).toEqual([result.room]);
    await db.update(lessons).set({ callEndedAt: null }).where(eq(lessons.bookingId, booking.id));
    await closeExpiredCalls(new Date(booking.endAt.getTime() + settings.LESSON_JOIN_LATE_MIN * 60_000 + 1), client); expect(closed).toHaveLength(2);
  });
  it('keeps connection tests private, bounded and expired after exactly five minutes', async () => {
    const { connectionTests, connectionTestDocuments } = await import('./schema.js'), { testAccess, expireConnectionTests, loadTestDocument, saveTestDocument, parseTestDocument } = await import('./connection-tests.js');
    const child = await loginAs('child'), tutor = await loginAs('tutor'), stranger = await loginAs('stranger'), parent = await loginAs('parent');
    expect((await app.inject({ method: 'POST', url: '/api/connection-tests', headers: parent, payload: {} })).statusCode).toBe(403);
    const before = Date.now(), response = await app.inject({ method: 'POST', url: '/api/connection-tests', headers: child, payload: {} }); expect(response.statusCode).toBe(200);
    const test = response.json(); expect(new Date(test.expiresAt).getTime() - before).toBeGreaterThanOrEqual(5 * 60_000);
    const repeat = await app.inject({ method: 'POST', url: '/api/connection-tests', headers: child, payload: {} }); expect(repeat.json().id).toBe(test.id);
    for (const headers of [tutor, stranger, parent]) for (const suffix of ['', '/token', '/join']) expect((await app.inject({ method: suffix ? 'POST' : 'GET', url: `/api/connection-tests/${test.id}${suffix}`, headers, ...(suffix ? { payload: {} } : {}) })).statusCode).toBeGreaterThanOrEqual(400);
    const token = (await app.inject({ method: 'POST', url: `/api/connection-tests/${test.id}/token`, headers: child, payload: {} })).json().token;
    const decoded = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()); expect(decoded.boardId).toBe(`test:${test.id}`); expect(decoded.exp).toBe(Math.floor(new Date(test.expiresAt).getTime() / 1000));
    const calls = await Promise.all([1, 2].map(() => app.inject({ method: 'POST', url: `/api/connection-tests/${test.id}/join`, headers: child, payload: {} })));
    const claims = calls.map(call => JSON.parse(Buffer.from(call.json().token.split('.')[1], 'base64url').toString())); expect(claims[0].sub).not.toBe(claims[1].sub); expect(claims[0].video.room).toBe(`test-${test.id}`);
    const echo = JSON.parse(Buffer.from((await app.inject({ method: 'POST', url: `/api/connection-tests/${test.id}/join`, headers: child, payload: { echo: true } })).json().token.split('.')[1], 'base64url').toString());
    expect(echo.sub).toMatch(new RegExp(`^${actors.child!.id}:echo:`)); expect(echo.video).toMatchObject({ room: `test-${test.id}`, canPublish: false, canSubscribe: true, hidden: true });
    const tab = randomUUID(), tabToken = (await app.inject({ method: 'POST', url: `/api/connection-tests/${test.id}/token`, headers: child, payload: { tab } })).json().token;
    expect(JSON.parse(Buffer.from(tabToken.split('.')[1], 'base64url').toString()).boardId).toBe(`test:${test.id}/${tab}`);
    expect((await app.inject({ method: 'POST', url: `/api/connection-tests/${test.id}/token`, headers: child, payload: { tab: '../other' } })).statusCode).toBe(400);
    for (const name of [`test:${test.id}/x`, `test:${test.id}/${tab}/${tab}`, `room:${test.id}`]) expect(() => parseTestDocument(name)).toThrow();
    await saveTestDocument(`test:${test.id}/${tab}`, Buffer.from('tab one')); await saveTestDocument(`test:${test.id}/${tab}`, Buffer.from('tab two'));
    expect((await loadTestDocument(`test:${test.id}/${tab}`))?.toString()).toBe('tab two'); expect(await loadTestDocument(`test:${test.id}/${randomUUID()}`)).toBeNull();
    await expect(testAccess(actors.child!, test.id, new Date(new Date(test.expiresAt).getTime() - 1))).resolves.toBeTruthy();
    await expect(testAccess(actors.child!, test.id, new Date(test.expiresAt))).rejects.toMatchObject({ statusCode: 410 });
    await db.update(connectionTests).set({ state: Buffer.from('test work') }).where(eq(connectionTests.id, test.id));
    await expireConnectionTests(new Date(test.expiresAt), { async deleteRoom() { throw new Error('Offline media'); } });
    expect((await db.select().from(connectionTests).where(eq(connectionTests.id, test.id)))[0]?.state).toBeNull();
    expect(await db.select().from(connectionTestDocuments).where(eq(connectionTestDocuments.testId, test.id))).toHaveLength(0);
    // Late writes after expiry cannot recreate test work.
    await db.update(connectionTests).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(connectionTests.id, test.id));
    await saveTestDocument(`test:${test.id}/${tab}`, Buffer.from('late')); expect(await db.select().from(connectionTestDocuments).where(eq(connectionTestDocuments.testId, test.id))).toHaveLength(0);
    const closed: string[] = []; await expireConnectionTests(new Date(test.expiresAt), { async deleteRoom(name) { closed.push(name); } }); expect(closed).toEqual([`test-${test.id}`]); expect(await db.select().from(connectionTests).where(eq(connectionTests.id, test.id))).toHaveLength(0);
  });
  it('allows only the owning tutor to write post-lesson reports and scopes readers', async () => {
    const booking = await offer(), tutor = await loginAs('tutor'), child = await loginAs('child'), parent = await loginAs('parent'), stranger = await loginAs('stranger');
    const url = `/api/bookings/${booking.id}/report`, payload = { summary: 'Fractions and equivalent forms', homework: 'Practise simplifying fractions', nextSteps: 'Add fractions' };
    expect((await app.inject({ method: 'PUT', url, headers: tutor, payload })).statusCode).toBe(409);
    await db.update(bookings).set({ status: 'completed' }).where(eq(bookings.id, booking.id));
    for (const headers of [child, parent, stranger]) expect((await app.inject({ method: 'PUT', url, headers, payload })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url, headers: tutor, payload })).json()).toMatchObject(payload);
    for (const headers of [tutor, child, parent]) expect((await app.inject({ url, headers })).json()).toMatchObject(payload);
    expect((await app.inject({ url, headers: stranger })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url, headers: tutor, payload: { summary: ' ' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url, headers: tutor, payload: { ...payload, summary: 'Updated report' } })).json().summary).toBe('Updated report');
    await db.update(guardians).set({ revokedAt: new Date() }).where(eq(guardians.parentId, actors.parent!.id));
    try { expect((await app.inject({ url, headers: parent })).statusCode).toBe(403); } finally { await db.update(guardians).set({ revokedAt: null }).where(eq(guardians.parentId, actors.parent!.id)); }
  });
  it('sends the adult birthday notice once at midnight in the business timezone', async () => {
    const { birthdayNotices } = await import('../../worker/src/retention.js');
    await db.update(users).set({ dateOfBirth: '2008-10-09', birthdayNotifiedAt: null }).where(eq(users.id, actors.child!.id));
    try {
      await birthdayNotices(new Date('2026-10-08T22:59:59Z'));
      expect(await db.select().from(emailOutbox).where(eq(emailOutbox.template, 'adult_birthday'))).toHaveLength(0);
      await birthdayNotices(new Date('2026-10-08T23:00:00Z')); await birthdayNotices(new Date('2026-10-08T23:00:01Z'));
      expect(await db.select().from(emailOutbox).where(eq(emailOutbox.template, 'adult_birthday'))).toHaveLength(2);
    } finally { await db.update(users).set({ dateOfBirth: actors.child!.dateOfBirth }).where(eq(users.id, actors.child!.id)); }
  });
  it('expires unpaid bookings and unanswered requests once, granting the saved early-decline grace', async () => {
    const { maintainBookings } = await import('./maintenance.js');
    const booking = await offer(), [updated] = await db.update(bookings).set({ policySnapshot: { ...booking.policySnapshot, unpaidExpiryHours: 12 } }).where(eq(bookings.id, booking.id)).returning();
    await maintainBookings(new Date(booking.startAt.getTime() - 13 * HOUR)); expect((await db.select().from(bookings).where(eq(bookings.id, booking.id)))[0]?.status).toBe('awaiting_payment');
    await maintainBookings(new Date(booking.startAt.getTime() - 12 * HOUR)); expect((await db.select().from(bookings).where(eq(bookings.id, booking.id)))[0]?.status).toBe('expired');
    const count = (await db.select().from(emailOutbox).where(eq(emailOutbox.dedupeKey, `expired:${updated!.id}:${actors.parent!.id}`))).length;
    await maintainBookings(new Date(booking.startAt.getTime() - 11 * HOUR)); expect((await db.select().from(emailOutbox).where(eq(emailOutbox.dedupeKey, `expired:${updated!.id}:${actors.parent!.id}`))).length).toBe(count);
    const confirmed = await offer(undefined, 'confirmed');
    const [request] = await db.insert(reschedules).values({ bookingId: confirmed.id, requestedBy: actors.parent!.id, newStartAt: new Date(confirmed.startAt.getTime() + DAY), requestedAt: now, hoursBeforeStart: 48 }).returning();
    const expiry = new Date(confirmed.startAt.getTime() - confirmed.policySnapshot.rescheduleCutoffHours * HOUR);
    await maintainBookings(expiry); await maintainBookings(new Date(expiry.getTime() + HOUR));
    expect((await db.select().from(reschedules).where(eq(reschedules.id, request!.id)))[0]?.status).toBe('expired');
    expect((await db.select().from(bookings).where(eq(bookings.id, confirmed.id)))[0]?.graceUntil).toEqual(new Date(expiry.getTime() + confirmed.policySnapshot.declineGraceHours * HOUR));
  });
  it('maintains the rolling 20-week recurrence without regenerating a moved occurrence', async () => {
    const { materialiseSeries } = await import('./booking-service.js');
    const first = new Date(now.getTime() + 3 * DAY); first.setUTCHours(19);
    const [rule] = await db.insert(series).values({ pairId, createdBy: actors.tutor!.id, firstStartAt: first, timezone: 'UTC', durationMin: 60, priceMinor: 3000 }).returning();
    await materialiseSeries(rule!.id, now); let occurrences = await db.select().from(bookings).where(eq(bookings.seriesId, rule!.id)); expect(occurrences).toHaveLength(20);
    const firstOccurrence = occurrences.sort((a, b) => a.startAt.getTime() - b.startAt.getTime())[0]!;
    await db.update(bookings).set({ startAt: new Date(firstOccurrence.startAt.getTime() + HOUR), endAt: new Date(firstOccurrence.endAt.getTime() + HOUR) }).where(eq(bookings.id, firstOccurrence.id));
    await materialiseSeries(rule!.id, now); expect(await db.select().from(bookings).where(eq(bookings.seriesId, rule!.id))).toHaveLength(20);
    await materialiseSeries(rule!.id, new Date(now.getTime() + 7 * DAY)); occurrences = await db.select().from(bookings).where(eq(bookings.seriesId, rule!.id)); expect(occurrences).toHaveLength(21);
    expect(occurrences.some(b => b.startAt.getTime() > now.getTime() + 31 * DAY)).toBe(true);
  });
  it('exports PNG/JSON and removes learning data while retaining financial and consent evidence', async () => {
    const { exportSubject, processDataRequests } = await import('../../worker/src/data.js');
    const { deleteLearningData, deleteObjects } = await import('../../worker/src/retention.js');
    const { storage } = await import('./storage.js');
    const Y = await import('yjs'), { unzipSync, strFromU8 } = await import('fflate');
    const calculator = new Y.Doc(); calculator.getText('expression').insert(0, 'sin(30)'); calculator.getMap('calculator').set('answer', 0.5);
    await db.insert(schemaExtras.calculators).values({ pairId, state: Buffer.from(Y.encodeStateAsUpdate(calculator)) }); calculator.destroy();
    const zip = await exportSubject(actors.child!.id); expect(zip.subarray(0, 2).toString()).toBe('PK');
    expect(JSON.parse(strFromU8(unzipSync(zip)[`calculators/${pairId}.json`]!))).toMatchObject({ expression: 'sin(30)', settings: { answer: 0.5 } });
    const [subject] = await db.insert(users).values({ role: 'student', name: 'Expired account', email: 'expired@tests.invalid', dateOfBirth: '2000-01-01', passwordHash: 'not-a-login', createdAt: new Date('2020-01-01'), lastLoginAt: new Date('2020-01-01') }).returning();
    const [pair] = await db.insert(pairs).values({ tutorId: actors.tutor!.id, studentId: subject!.id }).returning(); await acceptLegal(subject!.id, '127.0.0.1');
    const [booking] = await db.insert(bookings).values({ pairId: pair!.id, tutorId: actors.tutor!.id, startAt: new Date('2020-01-01'), endAt: new Date('2020-01-01T01:00Z'), durationMin: 60, status: 'completed', priceMinor: 3000, policySnapshot: snapshot(settings) }).returning();
    const [payment] = await db.insert(payments).values({ bookingId: booking!.id, payerName: subject!.name, payerEmail: subject!.email, amountMinor: 3000, vatMinor: 0, currency: 'GBP', stripePaymentIntent: `pi_${randomUUID()}` }).returning();
    const key = `${pair!.id}/private-file`; await storage.put(key, Buffer.from('Learning data'), 'text/plain');
    await db.insert(files).values({ pairId: pair!.id, uploaderId: subject!.id, name: 'data.txt', mime: 'text/plain', sizeBytes: 13, storageKey: key });
    await db.insert(schemaExtras.calculators).values({ pairId: pair!.id, state: Buffer.from(Y.encodeStateAsUpdate(new Y.Doc())) });
    expect(await deleteLearningData(subject!.id, now, true)).toBe(true);
    expect(await db.select().from(schemaExtras.calculators).where(eq(schemaExtras.calculators.pairId, pair!.id))).toHaveLength(0);
    expect(await db.select().from(users).where(eq(users.id, subject!.id))).toHaveLength(0);
    expect((await db.select().from(payments).where(eq(payments.id, payment!.id)))[0]?.bookingId).toBeNull();
    expect(await db.select().from(consents).where(eq(consents.subjectRef, (await import('./legal.js')).subjectRef(subject!.id)))).toHaveLength(2);
    expect(await db.select().from(objectDeletions).where(eq(objectDeletions.storageKey, key))).toHaveLength(1); await deleteObjects(); await expect(storage.get(key)).rejects.toThrow();
    const [request] = await db.insert(dataRequests).values({ userId: actors.child!.id, requestedBy: actors.parent!.id, kind: 'export' }).returning(); await processDataRequests(now);
    expect((await db.select().from(dataRequests).where(eq(dataRequests.id, request!.id)))[0]?.status).toBe('ready');
  });
  it('restores an authenticated encrypted backup into a separate empty database and storage', async () => {
    const { backup, restore } = await import('../../worker/src/backup.js');
    const { connectDatabase } = await import('./db.js');
    const { mkdir, writeFile, access } = await import('node:fs/promises');
    const abandoned = `${settings.BACKUP_PATH}/.staging-interrupted`; await mkdir(abandoned, { recursive: true }); await writeFile(`${abandoned}/postgres.dump`, 'Unencrypted interrupted backup');
    const path = await backup(now), url = await restoreDatabase(), objects = new Map<string, Buffer>();
    await expect(access(abandoned)).rejects.toThrow();
    const result = await restore(path, url, { async put(key, bytes) { objects.set(key, bytes); }, async get(key) { return objects.get(key)!; }, async delete(key) { objects.delete(key); } });
    const target = connectDatabase(url); try { const restored = await target.query('select id from users where id=$1', [actors.child!.id]); expect(restored.rows).toHaveLength(1); expect(result.files).toBeGreaterThan(0); expect(objects.size).toBe(result.files); } finally { await target.end(); }
    await expect(restore(path, url)).rejects.toThrow('empty database');
  });
  it('keeps the last guardian when two parent deletions were queued while both were linked', async () => {
    const hash = await passwordHash(password);
    const accounts = await db.insert(users).values([
      { role: 'student', name: 'Deletion child', email: 'deletion-child@tests.invalid', dateOfBirth: '2015-01-01', passwordHash: hash },
      { role: 'parent', name: 'First guardian', email: 'delete-first@tests.invalid', passwordHash: hash },
      { role: 'parent', name: 'Second guardian', email: 'delete-second@tests.invalid', passwordHash: hash },
    ]).returning();
    const child = accounts[0]!, parents = accounts.slice(1);
    await db.insert(guardians).values(parents.map(parent => ({ studentId: child.id, parentId: parent.id, consentedAt: now, consentIp: '127.0.0.1', termsVersion: 'test' })));
    const requests = await db.insert(dataRequests).values(parents.map(parent => ({ userId: parent.id, requestedBy: parent.id, kind: 'delete' as const }))).returning();
    await (await import('../../worker/src/data.js')).processDataRequests(now);
    const remaining = await db.select().from(guardians).where(eq(guardians.studentId, child.id)); expect(remaining).toHaveLength(1);
    expect(await db.select().from(users).where(eq(users.id, remaining[0]!.parentId))).toHaveLength(1);
    const states = await Promise.all(requests.map(async request => (await db.select().from(dataRequests).where(eq(dataRequests.id, request.id)))[0]?.status));
    expect(states.sort()).toEqual(['cancelled', 'deleted']);
  });
  it('retains only the configured number of days of dated application logs', async () => {
    const { pruneLogs, logStream } = await import('./logging.js'), { mkdir, writeFile, readdir, readFile } = await import('node:fs/promises');
    await mkdir(settings.LOG_PATH, { recursive: true });
    const old = new Date(Date.now() - (settings.LOG_RETENTION_DAYS + 1) * DAY).toISOString().slice(0, 10), today = new Date().toISOString().slice(0, 10);
    await writeFile(`${settings.LOG_PATH}/api-${old}.log`, 'Expired security log'); await writeFile(`${settings.LOG_PATH}/keep.txt`, 'Unrelated file');
    const mode = settings.NODE_ENV;
    try { settings.NODE_ENV = 'production'; logStream('api').write('{"message":"Verification"}\n'); } finally { settings.NODE_ENV = mode; }
    pruneLogs(); const names = await readdir(settings.LOG_PATH);
    expect(names).not.toContain(`api-${old}.log`); expect(names).toContain('keep.txt'); expect(await readFile(`${settings.LOG_PATH}/api-${today}.log`, 'utf8')).toContain('Verification');
  });
});
afterAll(async () => { await app.close(); await disposeDatabase(); });

describe('short-notice bookings', () => {
  const clock = new Date('2026-10-09T08:10:00Z'), start = new Date('2026-10-09T08:15:00Z');
  it('offers quarter-hour slots at the five-minute boundary and rejects stale or off-grid submissions', async () => {
    const { availableSlots, availableDates, requireSlot } = await import('./timetable.js');
    expect((await availableSlots(actors.tutor!.id, '2026-10-09', 30, clock)).slice(0, 3)).toEqual(['2026-10-09T08:15:00.000Z', '2026-10-09T08:30:00.000Z', '2026-10-09T08:45:00.000Z']);
    expect((await availableSlots(actors.tutor!.id, '2026-10-09', 30, new Date(clock.getTime() + 1)))[0]).toBe('2026-10-09T08:30:00.000Z');
    expect(await availableDates(actors.tutor!.id, '2026-10', 30, clock)).toContain('2026-10-09');
    await requireSlot(actors.tutor!.id, start, 30, clock);
    await expect(requireSlot(actors.tutor!.id, start, 30, new Date(clock.getTime() + 1))).rejects.toMatchObject({ statusCode: 400 });
    await expect(requireSlot(actors.tutor!.id, new Date('2026-10-09T08:16:00Z'), 30, clock)).rejects.toMatchObject({ statusCode: 409 });
  });
  it('rounds irregular availability up to the next quarter hour', async () => {
    const { availableSlots, isAvailable } = await import('./timetable.js'), saved = await db.select().from(availability).where(eq(availability.tutorId, actors.tutor!.id));
    try {
      await db.delete(availability).where(eq(availability.tutorId, actors.tutor!.id));
      await db.insert(availability).values({ tutorId: actors.tutor!.id, weekday: 5, startTime: '08:07', endTime: '09:00', timezone: 'UTC' });
      expect(await availableSlots(actors.tutor!.id, '2026-10-09', 30, now)).toEqual(['2026-10-09T08:15:00.000Z', '2026-10-09T08:30:00.000Z']);
      expect(await isAvailable(actors.tutor!.id, new Date('2026-10-09T08:07Z'), 30)).toBe(false);
      expect(await isAvailable(actors.tutor!.id, start, 30)).toBe(true);
    } finally { await db.delete(availability).where(eq(availability.tutorId, actors.tutor!.id)); await db.insert(availability).values(saved); }
  });
  it('creates, accepts and pays short-notice tutor, student and parent bookings through the API', async () => {
    const saved = settings.PAYMENT_MODE;
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(clock);
    try {
      settings.PAYMENT_MODE = 'simulated';
      const tutor = await loginAs('tutor'), parent = await loginAs('parent'), child = await loginAs('child');
      const input = { pairId, startAt: start.toISOString(), durationMin: 30, priceMinor: 3000 };
      const stale = await app.inject({ method: 'POST', url: '/api/bookings', headers: tutor, payload: { ...input, startAt: '2026-10-09T08:10:00Z' } }); expect(stale.statusCode).toBe(400);
      const offGrid = await app.inject({ method: 'POST', url: '/api/bookings', headers: parent, payload: { ...input, startAt: '2026-10-09T08:16:00Z' } }); expect(offGrid.statusCode).toBe(409);
      for (const requester of [tutor, child, parent]) {
        const response = await app.inject({ method: 'POST', url: '/api/bookings', headers: requester, payload: input }); expect(response.statusCode, response.body).toBe(200);
        const booking = response.json().booking;
        if (requester !== tutor) {
          // A request made earlier may be reviewed inside the normal unpaid-expiry window.
          await db.update(bookings).set({ policySnapshot: { ...booking.policySnapshot, unpaidExpiryHours: 24 } }).where(eq(bookings.id, booking.id));
          const accepted = await app.inject({ method: 'POST', url: `/api/bookings/${booking.id}/accept`, headers: tutor, payload: { priceMinor: 3000 } }); expect(accepted.statusCode, accepted.body).toBe(200); expect(accepted.json().policySnapshot.unpaidExpiryHours).toBe(0);
        } else expect(booking.policySnapshot.unpaidExpiryHours).toBe(0);
        expect((await app.inject({ method: 'POST', url: '/api/bookings', headers: tutor, payload: input })).statusCode).toBe(409);
        const checkout = await app.inject({ method: 'POST', url: `/api/bookings/${booking.id}/checkout`, headers: parent, payload: { acceptTerms: true } }); expect(checkout.statusCode, checkout.body).toBe(200);
        expect((await app.inject({ url: `/api/bookings/${booking.id}`, headers: parent })).json().booking.status).toBe('confirmed');
        await cancelBooking(actors.tutor!, booking.id, 'Test complete', false, clock);
        await processRefunds(gateway);
      }
    } finally { settings.PAYMENT_MODE = saved; vi.useRealTimers(); }
  });
  it('keeps a short-notice offer payable before its start and refunds a payment arriving at the deadline', async () => {
    const { maintainBookings } = await import('./maintenance.js');
    const booking = await offer(start), policy = { ...booking.policySnapshot, unpaidExpiryHours: 0 };
    await db.update(bookings).set({ policySnapshot: policy }).where(eq(bookings.id, booking.id));
    await maintainBookings(new Date(start.getTime() - 1));
    expect((await db.select().from(bookings).where(eq(bookings.id, booking.id)))[0]?.status).toBe('awaiting_payment');
    await createCheckout(actors.parent!, booking.id, true, clock, gateway);
    const [checkout] = await db.select().from(checkouts).where(eq(checkouts.bookingId, booking.id));
    const session = await gateway.checkout(checkout!.stripeId!); session.status = 'complete'; session.payment_status = 'paid';
    await expect(createCheckout(actors.parent!, booking.id, true, start, gateway)).rejects.toMatchObject({ statusCode: 409 });
    await maintainBookings(start);
    expect((await db.select().from(bookings).where(eq(bookings.id, booking.id)))[0]?.status).toBe('expired');
    await processPaymentEvent(event('checkout.session.completed', session), start, gateway);
    const [payment] = await db.select().from(payments).where(eq(payments.bookingId, booking.id));
    expect((await db.select().from(refunds).where(eq(refunds.paymentId, payment!.id)))[0]).toMatchObject({ amountMinor: 3000, status: 'pending' });
    await processRefunds(gateway);
  });
  it('includes the first occurrence of a recurring series starting in five minutes', async () => {
    const [rule] = await db.insert(series).values({ pairId, createdBy: actors.tutor!.id, firstStartAt: start, timezone: 'UTC', durationMin: 30, priceMinor: 3000 }).returning();
    const { materialiseSeries } = await import('./booking-service.js'); await materialiseSeries(rule!.id, clock);
    const occurrences = await db.select().from(bookings).where(eq(bookings.seriesId, rule!.id));
    expect(occurrences.find(b => b.startAt.getTime() === start.getTime())?.policySnapshot.unpaidExpiryHours).toBe(0);
    expect(occurrences.some(b => b.startAt > start && b.policySnapshot.unpaidExpiryHours === 24)).toBe(true);
    await db.update(series).set({ active: false }).where(eq(series.id, rule!.id));
    await db.update(bookings).set({ status: 'cancelled' }).where(eq(bookings.seriesId, rule!.id));
  });
});
let counter = 0;
async function offer(startAt = new Date(now.getTime() + (++counter + 2) * DAY), status: 'awaiting_payment' | 'confirmed' = 'awaiting_payment') {
  const [row] = await db.insert(bookings).values({ pairId, tutorId: actors.tutor!.id, createdBy: actors.tutor!.id, startAt, endAt: new Date(startAt.getTime() + HOUR), durationMin: 60, priceMinor: 3000, status, policySnapshot: snapshot(settings) }).returning(); return row!;
}
function event(type: Stripe.Event.Type, object: unknown, id = `evt_${randomUUID()}`) { return { id, type, created: Math.floor(now.getTime() / 1000), data: { object } } as Stripe.Event; }
async function paid(bookingId: string) {
  await createCheckout(actors.parent!, bookingId, true, now, gateway);
  const [checkout] = await db.select().from(checkouts).where(eq(checkouts.bookingId, bookingId));
  const session = await gateway.checkout(checkout!.stripeId!); session.payment_status = 'paid'; session.status = 'complete';
  const notification = event('checkout.session.completed', session); await processPaymentEvent(notification, now, gateway); return { session, notification };
}
describe('server financial transitions', () => {
  it('confirms a free lesson only with terms acceptance, the payer\'s authority and no Stripe call', async () => {
    const tutor = await loginAs('tutor'), parent = await loginAs('parent');
    const slot = (days: number) => new Date(Math.ceil((Date.now() + days * DAY) / (15 * 60_000)) * 15 * 60_000).toISOString();
    const created = await app.inject({ method: 'POST', url: '/api/bookings', headers: tutor, payload: { pairId, startAt: slot(3), durationMin: 60, priceMinor: 0 } });
    expect(created.statusCode).toBe(200); expect(created.json().booking.priceMinor).toBe(0);
    expect((await app.inject({ method: 'POST', url: '/api/bookings', headers: tutor, payload: { pairId, startAt: slot(4), durationMin: 60, priceMinor: -1 } })).statusCode).toBe(400);
    const booking = { id: created.json().booking.id as string }, untouched = { ...gateway, createCheckout: async () => { throw new Error('Free lesson contacted Stripe'); } } as unknown as typeof gateway;
    for (const key of ['child', 'stranger', 'tutor']) await expect(createCheckout(actors[key]!, booking.id, true, now, untouched)).rejects.toMatchObject({ statusCode: 403 });
    expect((await app.inject({ method: 'POST', url: `/api/bookings/${booking.id}/checkout`, headers: parent, payload: { acceptTerms: false } })).statusCode).toBe(400);
    const confirmed = await app.inject({ method: 'POST', url: `/api/bookings/${booking.id}/checkout`, headers: parent, payload: { acceptTerms: true } });
    expect(confirmed.json().url).toBe(`${settings.APP_URL}/bookings/${booking.id}/payment/success`);
    const [row] = await db.select().from(bookings).where(eq(bookings.id, booking.id));
    expect(row).toMatchObject({ status: 'confirmed', paidBy: actors.parent!.id, priceMinor: 0 }); expect(row?.termsAcceptedAt).toBeInstanceOf(Date);
    expect(await db.select().from(checkouts).where(eq(checkouts.bookingId, booking.id))).toHaveLength(0);
    expect(await db.select().from(payments).where(eq(payments.bookingId, booking.id))).toHaveLength(0);
    expect((await app.inject({ method: 'POST', url: `/api/bookings/${booking.id}/checkout`, headers: parent, payload: { acceptTerms: true } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: `/api/bookings/${booking.id}/cancel`, headers: parent, payload: { reason: 'Test' } })).statusCode).toBe(200);
    expect(await db.select().from(payments).where(eq(payments.bookingId, booking.id))).toHaveLength(0);
  });
  it('escapes untrusted text in emails', async () => {
    const { renderEmail } = await import('./email.js');
    const hostile = renderEmail({ title: '<b>Title</b>', body: 'Hi <script>x()</script>\n\nSecond', name: '<img src=x> Sam', note: '"quoted"', actionLabel: 'Go', actionUrl: 'https://example.test/?a="b"' });
    for (const raw of ['<script>', '<img src=x>', '<b>Title</b>', '"quoted"', '?a="b"']) expect(hostile.html).not.toContain(raw);
    expect(hostile.html).toContain('&lt;script&gt;'); expect(hostile.text).toContain('Hi <img,');
  });
  it('requires parent permission for child confirmation and refunds a payment after permission is withdrawn', async () => {
    const parent = await loginAs('parent'), child = await loginAs('child'), stranger = await loginAs('stranger'), tutor = await loginAs('tutor');
    const url = `/api/pairs/${pairId}/confirmation-permission`;
    expect((await app.inject({ url, headers: child })).json().allowed).toBe(false);
    for (const headers of [child, tutor, stranger]) expect((await app.inject({ method: 'PUT', url, headers, payload: { allowed: true } })).statusCode).toBe(403);
    const booking = await offer(); await expect(createCheckout(actors.child!, booking.id, true, now, gateway)).rejects.toMatchObject({ statusCode: 403 });
    expect((await app.inject({ method: 'PUT', url, headers: parent, payload: { allowed: true } })).statusCode).toBe(200);
    try {
      expect((await app.inject({ url, headers: child })).json().allowed).toBe(true);
      await db.update(guardians).set({ revokedAt: new Date() }).where(eq(guardians.parentId, actors.parent!.id));
      try { await expect(createCheckout(actors.child!, booking.id, true, now, gateway)).rejects.toMatchObject({ statusCode: 403 }); }
      finally { await db.update(guardians).set({ revokedAt: null }).where(eq(guardians.parentId, actors.parent!.id)); }
      await expect(createCheckout(actors.child!, booking.id, false, now, gateway)).rejects.toMatchObject({ statusCode: 400 });
      await createCheckout(actors.child!, booking.id, true, now, gateway);
      const [checkout] = await db.select().from(checkouts).where(eq(checkouts.bookingId, booking.id));
      const session = await gateway.checkout(checkout!.stripeId!); session.payment_status = 'paid'; session.status = 'complete';
      await app.inject({ method: 'PUT', url, headers: parent, payload: { allowed: false } });
      await processPaymentEvent(event('checkout.session.completed', session), now, gateway);
      expect((await db.select().from(bookings).where(eq(bookings.id, booking.id)))[0]?.status).not.toBe('confirmed');
      const [payment] = await db.select().from(payments).where(eq(payments.bookingId, booking.id)); expect(await db.select().from(refunds).where(eq(refunds.paymentId, payment!.id))).toHaveLength(1);
      await processRefunds(gateway);
      await app.inject({ method: 'PUT', url, headers: parent, payload: { allowed: true } });
      const next = await offer(); await createCheckout(actors.child!, next.id, true, now, gateway);
      const [nextCheckout] = await db.select().from(checkouts).where(eq(checkouts.bookingId, next.id)); const nextSession = await gateway.checkout(nextCheckout!.stripeId!); nextSession.payment_status = 'paid'; nextSession.status = 'complete';
      await processPaymentEvent(event('checkout.session.completed', nextSession), now, gateway);
      expect((await db.select().from(bookings).where(eq(bookings.id, next.id)))[0]).toMatchObject({ status: 'confirmed', paidBy: actors.child!.id });
      await expect(cancelBooking(actors.child!, next.id, 'Still parent controlled', false, now)).rejects.toMatchObject({ statusCode: 403 });
      await cancelBooking(actors.tutor!, next.id, 'Test complete', false, now); await processRefunds(gateway);
    } finally { await app.inject({ method: 'PUT', url, headers: parent, payload: { allowed: false } }); }
  });
  it('auto-approves local test payments once and simulates refunds without Stripe', async () => {
    const saved = settings.PAYMENT_MODE;
    const { paymentGateway } = await import('./stripe.js');
    const original = { ...paymentGateway };
    Object.assign(paymentGateway, Object.fromEntries(Object.keys(original).map(key => [key, async () => { throw new Error('Test payment contacted Stripe'); }])));
    try {
      settings.PAYMENT_MODE = 'simulated'; const booking = await offer();
      for (const key of ['child', 'stranger', 'tutor']) await expect(createCheckout(actors[key]!, booking.id, true, now)).rejects.toMatchObject({ statusCode: 403 });
      await expect(createCheckout(actors.parent!, booking.id, false, now)).rejects.toMatchObject({ statusCode: 400 });
      const results = await Promise.all([createCheckout(actors.parent!, booking.id, true, now), createCheckout(actors.parent!, booking.id, true, now)]);
      expect(results[0]?.url).toBe(`${settings.APP_URL}/bookings/${booking.id}/payment/success`);
      expect(await createCheckout(actors.parent!, booking.id, true, now)).toEqual(results[0]);
      expect(await db.select().from(checkouts).where(eq(checkouts.bookingId, booking.id))).toHaveLength(1);
      const rows = await db.select().from(payments).where(eq(payments.bookingId, booking.id)); expect(rows).toHaveLength(1);
      expect(rows[0]?.stripePaymentIntent).toMatch(/^pi_simulated_/); expect(rows[0]?.receiptUrl).toBeNull();
      expect((await db.select().from(bookings).where(eq(bookings.id, booking.id)))[0]).toMatchObject({ status: 'confirmed', paidBy: actors.parent!.id });
      const headers = await loginAs('parent'); expect((await app.inject({ url: `/api/bookings/${booking.id}`, headers })).json().payments[0].simulated).toBe(true);
      settings.PAYMENT_MODE = 'stripe';
      await cancelBooking(actors.tutor!, booking.id, 'Test cancellation', false, now); await Promise.all([processRefunds(), processRefunds()]);
      const refunded = await db.select().from(refunds).where(eq(refunds.paymentId, rows[0]!.id)); expect(refunded).toHaveLength(1); expect(refunded[0]).toMatchObject({ status: 'succeeded', amountMinor: 3000 }); expect(refunded[0]?.stripeRefundId).toMatch(/^re_simulated_/);
      const history = (await app.inject({ url: `/api/pairs/${pairId}/payments`, headers })).json().find((row: { id: string }) => row.id === rows[0]!.id); expect(history.simulated).toBe(true); expect(history).not.toHaveProperty('stripePaymentIntent');
    } finally { settings.PAYMENT_MODE = saved; Object.assign(paymentGateway, original); }
  });
  it('preserves payment deadlines for simulated payments', async () => {
    const saved = settings.PAYMENT_MODE;
    try {
      settings.PAYMENT_MODE = 'simulated';
      const booking = await offer();
      await expect(createCheckout(actors.parent!, booking.id, true, new Date(booking.startAt.getTime() - 24 * HOUR))).rejects.toMatchObject({ statusCode: 409 });
      expect(await db.select().from(payments).where(eq(payments.bookingId, booking.id))).toHaveLength(0);
    } finally { settings.PAYMENT_MODE = saved; }
  });
  it('rejects minors, unrelated students and tutors at checkout; requires early-start consent', async () => {
    const booking = await offer();
    for (const key of ['child', 'stranger', 'tutor']) await expect(createCheckout(actors[key]!, booking.id, true, now, gateway)).rejects.toMatchObject({ statusCode: 403 });
    await expect(createCheckout(actors.parent!, booking.id, false, now, gateway)).rejects.toMatchObject({ statusCode: 400 });
  });
  it('creates one checkout under concurrent clicks and confirms only after a paid event', async () => {
    const booking = await offer(), before = gateway.creates;
    await Promise.all([createCheckout(actors.parent!, booking.id, true, now, gateway), createCheckout(actors.parent!, booking.id, true, now, gateway)]);
    expect(gateway.creates - before).toBe(1);
    expect((await db.select().from(bookings).where(eq(bookings.id, booking.id)))[0]?.status).toBe('awaiting_payment');
    const { notification } = await paid(booking.id); await Promise.all([processPaymentEvent(notification, now, gateway), processPaymentEvent({ ...notification, id: `evt_${randomUUID()}` }, now, gateway)]);
    expect(await db.select().from(payments).where(eq(payments.bookingId, booking.id))).toHaveLength(1);
    const [updated] = await db.select().from(bookings).where(eq(bookings.id, booking.id)); expect(updated?.status).toBe('confirmed'); expect(updated?.paidBy).toBe(actors.parent!.id);
  });
  it('queues and sends one full refund for tutor cancellation, including duplicate workers and webhooks', async () => {
    const emailsBefore = await db.select().from(emailOutbox).where(eq(emailOutbox.template, 'refund_issued'));
    const booking = await offer(); const { session } = await paid(booking.id); await cancelBooking(actors.tutor!, booking.id, '', false, new Date(booking.startAt.getTime() - HOUR));
    const before = gateway.refundsCreated; await Promise.all([processRefunds(gateway), processRefunds(gateway)]); expect(gateway.refundsCreated - before).toBe(1);
    const refund = gateway.refundRows.find(r => r.payment_intent === session.payment_intent)!; expect(refund.amount).toBe(3000);
    const notification = event('charge.refunded', { payment_intent: session.payment_intent }); await processPaymentEvent(notification, now, gateway); await processPaymentEvent(notification, now, gateway);
    expect(await db.select().from(refunds).where(eq(refunds.stripeRefundId, refund.id))).toHaveLength(1);
    expect(await db.select().from(emailOutbox).where(eq(emailOutbox.template, 'refund_issued'))).toHaveLength(emailsBefore.length + 1);
  });
  it('refunds a paid webhook after cancellation, without restoring the lesson', async () => {
    const booking = await offer(); await createCheckout(actors.parent!, booking.id, true, now, gateway); await cancelBooking(actors.parent!, booking.id, '', false, now);
    await paid(booking.id).catch(async error => { if (error.statusCode !== 409) throw error; const [checkout] = await db.select().from(checkouts).where(eq(checkouts.bookingId, booking.id)); const session = await gateway.checkout(checkout!.stripeId!); session.payment_status = 'paid'; await processPaymentEvent(event('checkout.session.completed', session), now, gateway); });
    expect((await db.select().from(bookings).where(eq(bookings.id, booking.id)))[0]?.status).toBe('cancelled');
    const [payment] = await db.select().from(payments).where(eq(payments.bookingId, booking.id)); expect((await db.select().from(refunds).where(eq(refunds.paymentId, payment!.id)))[0]?.amountMinor).toBe(3000);
  });
  it('leaves a future offer payable when the checkout expires before its payment deadline', async () => {
    const booking = await offer(); await createCheckout(actors.parent!, booking.id, true, now, gateway);
    const [checkout] = await db.select().from(checkouts).where(eq(checkouts.bookingId, booking.id)); const session = await gateway.checkout(checkout!.stripeId!);
    await processPaymentEvent(event('checkout.session.expired', session), now, gateway);
    expect((await db.select().from(bookings).where(eq(bookings.id, booking.id)))[0]?.status).toBe('awaiting_payment');
    await processPaymentEvent(event('checkout.session.expired', session), new Date(booking.startAt.getTime() - 24 * HOUR), gateway);
    expect((await db.select().from(bookings).where(eq(bookings.id, booking.id)))[0]?.status).toBe('expired');
  });
  it('preserves the saved cancellation boundary and grants the early-decline grace period', async () => {
    const start = new Date(now.getTime() + 25 * HOUR), booking = await offer(start, 'confirmed');
    const request = await requestReschedule(actors.parent!, booking.id, new Date(now.getTime() + 2 * DAY), now);
    await decideReschedule(actors.tutor!, request!.id, false, new Date(start.getTime() - 22 * HOUR));
    const [changed] = await db.select().from(bookings).where(eq(bookings.id, booking.id)); expect(bookingDto(changed!).graceUntil).toBe(new Date(start.getTime() - 20 * HOUR).toISOString());
    expect(await cancelBooking(actors.parent!, booking.id, '', false, new Date(start.getTime() - 21 * HOUR))).toEqual({ refund: true });
  });
  it.each([
    ['parent', 23, 23, true], ['parent', 23 - 1 / HOUR, 23, false],
    ['parent', 23, 30, false], ['tutor', -1, 23, true],
  ] as const)('enforces %s cancellation at %s hours using the saved %s-hour policy', async (actor, hours, cutoff, expected) => {
    const booking = await offer(); await paid(booking.id);
    await db.update(bookings).set({ policySnapshot: { ...booking.policySnapshot, cancelCutoffHours: cutoff } }).where(eq(bookings.id, booking.id));
    expect(await cancelBooking(actors[actor]!, booking.id, 'Policy boundary test', false, new Date(booking.startAt.getTime() - hours * HOUR))).toEqual({ refund: expected });
    const [payment] = await db.select().from(payments).where(eq(payments.bookingId, booking.id));
    const queued = await db.select().from(refunds).where(eq(refunds.paymentId, payment!.id));
    expect(queued).toHaveLength(expected ? 1 : 0); if (expected) expect(queued[0]?.amountMinor).toBe(payment!.amountMinor);
  });
  it('keeps a late declined reschedule charged and rejects requests inside six hours', async () => {
    const booking = await offer(new Date('2026-10-30T12:00:00Z')); await paid(booking.id);
    const request = await requestReschedule(actors.parent!, booking.id, new Date('2026-10-31T18:00:00Z'), new Date(booking.startAt.getTime() - 23 * HOUR));
    await decideReschedule(actors.tutor!, request!.id, false, new Date(booking.startAt.getTime() - 22 * HOUR));
    const [current] = await db.select().from(bookings).where(eq(bookings.id, booking.id)); expect(current?.graceUntil).toBeNull(); expect(current?.status).toBe('confirmed');
    await expect(requestReschedule(actors.parent!, booking.id, new Date('2026-10-31T18:00:00Z'), new Date(booking.startAt.getTime() - 6 * HOUR + 1))).rejects.toMatchObject({ statusCode: 400 });
    expect(await cancelBooking(actors.parent!, booking.id, '', false, new Date(booking.startAt.getTime() - 21 * HOUR))).toEqual({ refund: false });
  });
  it('moves an accepted reschedule with its payment, rejecting occupied slots', async () => {
    const booking = await offer(new Date('2026-10-30T14:00:00Z')); await paid(booking.id);
    const taken = await offer(new Date('2026-10-31T14:00:00Z'), 'confirmed');
    await expect(requestReschedule(actors.parent!, booking.id, taken.startAt, now)).rejects.toMatchObject({ statusCode: 409 });
    const next = new Date('2026-10-31T18:00:00Z'), request = await requestReschedule(actors.parent!, booking.id, next, now);
    await decideReschedule(actors.tutor!, request!.id, true, now);
    const [changed] = await db.select().from(bookings).where(eq(bookings.id, booking.id)); expect(changed?.startAt).toEqual(next); expect(changed?.status).toBe('confirmed'); expect(changed?.paidBy).toBe(actors.parent!.id);
    expect(await db.select().from(payments).where(eq(payments.bookingId, booking.id))).toHaveLength(1);
    expect(changed?.policySnapshot).toEqual(booking.policySnapshot);
  });
  it('lets the tutor edit an unpaid offer, closing an open checkout so the old price cannot confirm it', async () => {
    const booking = await offer(new Date('2026-11-02T10:00:00Z')); await createCheckout(actors.parent!, booking.id, true, now, gateway);
    const [checkout] = await db.select().from(checkouts).where(eq(checkouts.bookingId, booking.id)), session = await gateway.checkout(checkout!.stripeId!);
    const next = new Date('2026-11-02T15:00:00Z'), edited = await editBooking(actors.tutor!, booking.id, { startAt: next.toISOString(), durationMin: 30, priceMinor: 2000, note: 'Bring the mock paper' }, now, gateway);
    expect(edited).toMatchObject({ startAt: next.toISOString(), durationMin: 30, priceMinor: 2000, note: 'Bring the mock paper', status: 'awaiting_payment' });
    const [saved] = await db.select().from(bookings).where(eq(bookings.id, booking.id)); expect(saved?.endAt).toEqual(new Date(next.getTime() + 30 * 60_000));
    expect(session.status).toBe('expired'); expect((await db.select().from(checkouts).where(eq(checkouts.id, checkout!.id)))[0]?.status).toBe('expired');
    // A payment that still arrives for the old price is refunded and never confirms the lesson.
    session.payment_status = 'paid'; await processPaymentEvent(event('checkout.session.completed', session), now, gateway);
    const [late] = await db.select().from(payments).where(eq(payments.bookingId, booking.id)); expect((await db.select().from(refunds).where(eq(refunds.paymentId, late!.id)))[0]?.amountMinor).toBe(3000);
    expect((await db.select().from(bookings).where(eq(bookings.id, booking.id)))[0]?.status).toBe('expired');
    // The new price is what a fresh checkout charges.
    const second = await offer(new Date('2026-11-03T10:00:00Z')); await editBooking(actors.tutor!, second.id, { priceMinor: 4500 }, now, gateway);
    const { session: fresh } = await paid(second.id); expect(fresh.amount_total).toBe(4500);
    expect((await db.select().from(bookings).where(eq(bookings.id, second.id)))[0]?.status).toBe('confirmed');
  });
  it('moves a confirmed lesson with its payment and a refund window, but refuses a new price or length', async () => {
    const booking = await offer(new Date(now.getTime() + 30 * HOUR)); await paid(booking.id);
    const taken = await offer(new Date('2026-11-05T10:00:00Z'), 'confirmed');
    await requestReschedule(actors.parent!, booking.id, new Date('2026-11-06T10:00:00Z'), now);
    await expect(editBooking(actors.tutor!, booking.id, { priceMinor: 1000 }, now, gateway)).rejects.toMatchObject({ statusCode: 409 });
    await expect(editBooking(actors.tutor!, booking.id, { durationMin: 30 }, now, gateway)).rejects.toMatchObject({ statusCode: 409 });
    await expect(editBooking(actors.tutor!, booking.id, { startAt: taken.startAt.toISOString() }, now, gateway)).rejects.toMatchObject({ statusCode: 409 });
    for (const actor of ['parent', 'child', 'stranger']) await expect(editBooking(actors[actor]!, booking.id, { note: 'x' }, now, gateway)).rejects.toMatchObject({ statusCode: 403 });
    const next = new Date(now.getTime() + 20 * HOUR), edited = await editBooking(actors.tutor!, booking.id, { startAt: next.toISOString(), priceMinor: 3000, durationMin: 60 }, now, gateway);
    expect(edited).toMatchObject({ startAt: next.toISOString(), status: 'confirmed', priceMinor: 3000, graceUntil: new Date(now.getTime() + booking.policySnapshot.declineGraceHours * HOUR).toISOString() });
    expect(edited.policySnapshot).toEqual(booking.policySnapshot);
    expect(await db.select().from(payments).where(eq(payments.bookingId, booking.id))).toHaveLength(1);
    expect((await db.select().from(reschedules).where(eq(reschedules.bookingId, booking.id)))[0]?.status).toBe('expired');
    // The payer may cancel inside the window even though the normal cut-off has passed.
    expect(await cancelBooking(actors.parent!, booking.id, '', false, new Date(now.getTime() + HOUR))).toEqual({ refund: true });
    await expect(editBooking(actors.tutor!, booking.id, { note: 'late' }, now, gateway)).rejects.toMatchObject({ statusCode: 409 });
    await expect(editBooking(actors.tutor!, taken.id, { note: 'late' }, new Date(taken.startAt.getTime() + 1), gateway)).rejects.toMatchObject({ statusCode: 409 });
  });
  it('lets a requester edit their own unreviewed request through the API, without setting a price', async () => {
    const parent = await loginAs('parent'), child = await loginAs('child'), day = Math.floor(Date.now() / DAY) * DAY + 3 * DAY, start = new Date(day + 3 * HOUR), next = new Date(day + 5 * HOUR); // The routes use the real clock.
    const created = await app.inject({ method: 'POST', url: '/api/bookings', headers: parent, payload: { pairId, startAt: start.toISOString(), durationMin: 60, note: '' } }); expect(created.statusCode).toBe(200);
    const url = `/api/bookings/${created.json().booking.id}/edit`;
    expect((await app.inject({ method: 'POST', url, headers: parent, payload: { priceMinor: 100 } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url, headers: child, payload: { note: 'Mine now' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url, headers: await loginAs('tutor'), payload: { priceMinor: 100 } })).statusCode).toBe(400);
    const edited = await app.inject({ method: 'POST', url, headers: parent, payload: { startAt: next.toISOString(), durationMin: 30, note: 'Algebra please' } });
    expect(edited.statusCode).toBe(200); expect(edited.json()).toMatchObject({ startAt: next.toISOString(), durationMin: 30, note: 'Algebra please', status: 'requested', priceMinor: null });
  });
  it('continues other refunds after a provider error and retries a failed refund with a new key', async () => {
    const first = await offer(), second = await offer(); const one = await paid(first.id), two = await paid(second.id);
    for (const booking of [first, second]) await cancelBooking(actors.tutor!, booking.id, '', false, now);
    const original = gateway.refund.bind(gateway);
    gateway.refund = async (...args) => { if (args[0] === one.session.payment_intent) throw new Error('Simulated provider timeout'); return original(...args); };
    try { await expect(processRefunds(gateway)).rejects.toThrow('retrying'); } finally { gateway.refund = original; }
    expect(gateway.refundRows.some(r => r.payment_intent === two.session.payment_intent)).toBe(true);
    await processRefunds(gateway);
    const [payment] = await db.select().from(payments).where(eq(payments.bookingId, first.id));
    const providerRefund = gateway.refundRows.find(r => r.payment_intent === one.session.payment_intent)!;
    providerRefund.status = 'failed'; await processPaymentEvent(event('refund.failed', providerRefund), now, gateway);
    await db.transaction(tx => queueRefund(tx, payment!, 'statutory'));
    await processRefunds(gateway);
    const records = await db.select().from(refunds).where(eq(refunds.paymentId, payment!.id));
    expect(records).toHaveLength(2); expect(new Set(records.map(r => r.idempotencyKey)).size).toBe(2); expect(records.filter(r => r.status === 'succeeded')).toHaveLength(1);
  });
  it('rejects a forged webhook and cross-pair API access', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/stripe/webhook', payload: {}, headers: { 'stripe-signature': 'forged' } })).statusCode).toBe(400);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: actors.stranger!.email, password }, headers: { origin: settings.APP_URL } }); expect(login.statusCode).toBe(200);
    const cookie = login.cookies.map(c => `${c.name}=${c.value}`).join('; ');
    expect((await app.inject({ url: `/api/pairs/${pairId}/boards`, headers: { cookie } })).statusCode).toBe(403);
    expect((await app.inject({ url: `/api/pairs/${pairId}/payments`, headers: { cookie } })).statusCode).toBe(403);
    expect((await app.inject({ url: `/api/pairs/${pairId}/calendar?month=2026-10&duration=60`, headers: { cookie } })).statusCode).toBe(403);
    const child = await db.select().from(users).where(and(eq(users.id, actors.child!.id), eq(users.status, 'active'))); expect(child).toHaveLength(1);
  });
  it('restricts manual and statutory refunds to the tutor and exposes only scoped receipt history', async () => {
    const parent = await loginAs('parent'), child = await loginAs('child'), tutor = await loginAs('tutor');
    for (const reason of ['manual', 'statutory']) {
      const booking = await offer(); await paid(booking.id);
      for (const headers of [parent, child]) expect((await app.inject({ method: 'POST', url: `/api/bookings/${booking.id}/refund`, headers, payload: { reason } })).statusCode).toBe(403);
      for (let i = 0; i < 2; i++) expect((await app.inject({ method: 'POST', url: `/api/bookings/${booking.id}/refund`, headers: tutor, payload: { reason } })).statusCode).toBe(200);
      const history = await app.inject({ url: `/api/pairs/${pairId}/payments`, headers: parent }); expect(history.statusCode).toBe(200);
      const payment = history.json().find((row: { bookingId: string }) => row.bookingId === booking.id);
      expect(payment.amountMinor).toBe(3000); expect(payment.refunds).toHaveLength(1); expect(payment.refunds[0].reason).toBe(reason);
      expect(payment).not.toHaveProperty('payerEmail'); expect(payment).not.toHaveProperty('stripePaymentIntent');
    }
  });
  it('marks calendar days from available slots within the individual booking horizon', async () => {
    const { availableDates, availableSlots } = await import('./timetable.js');
    const october = await availableDates(actors.tutor!.id, '2026-10', 60, now), november = await availableDates(actors.tutor!.id, '2026-11', 60, now);
    expect(october).toContain('2026-10-09'); expect(october).toContain('2026-10-11'); expect(november).toContain('2026-11-09'); expect(november).not.toContain('2026-11-10');
    for (const day of october) expect((await availableSlots(actors.tutor!.id, day, 60, now)).length).toBeGreaterThan(0);
  });
  it('shows availability on the correct business-calendar date across timezone midnight', async () => {
    const { availableSlots } = await import('./timetable.js'), saved = await db.select().from(availability).where(eq(availability.tutorId, actors.tutor!.id));
    try {
      await db.delete(availability).where(eq(availability.tutorId, actors.tutor!.id));
      await db.insert(availability).values({ tutorId: actors.tutor!.id, weekday: 2, startTime: '00:00', endTime: '01:00', timezone: 'Asia/Tokyo' });
      // Tuesday midnight in Tokyo falls on Monday afternoon in London.
      expect(await availableSlots(actors.tutor!.id, '2026-10-12', 30, now)).toEqual(['2026-10-12T15:00:00.000Z', '2026-10-12T15:15:00.000Z', '2026-10-12T15:30:00.000Z']);
      expect(await availableSlots(actors.tutor!.id, '2026-10-13', 30, now)).toEqual([]);
    } finally { await db.delete(availability).where(eq(availability.tutorId, actors.tutor!.id)); await db.insert(availability).values(saved); }
  });
  it('expires a late unanswered reschedule without granting cancellation grace', async () => {
    const { maintainBookings } = await import('./maintenance.js'), booking = await offer(new Date('2026-11-03T15:00:00Z')); await paid(booking.id);
    const request = await requestReschedule(actors.parent!, booking.id, new Date('2026-11-04T15:00:00Z'), new Date(booking.startAt.getTime() - 23 * HOUR));
    await maintainBookings(new Date(booking.startAt.getTime() - 6 * HOUR));
    expect((await db.select().from(reschedules).where(eq(reschedules.id, request!.id)))[0]?.status).toBe('expired');
    const [current] = await db.select().from(bookings).where(eq(bookings.id, booking.id)); expect(current?.status).toBe('confirmed'); expect(current?.graceUntil).toBeNull();
    expect(await cancelBooking(actors.parent!, booking.id, '', false, new Date(booking.startAt.getTime() - 5 * HOUR))).toEqual({ refund: false });
  });
});
describe('invoices outside lessons', () => {
  const items = [{ chargeType: 'Lesson outside the platform', description: 'Algebra revision', serviceDate: '2026-10-30', quantity: 2, unitMinor: 3500 }, { chargeType: 'Materials', quantity: 1, unitMinor: 800 }];
  async function issue(payload: Record<string, unknown> = { pairId, items, note: 'Lessons held by video call while the site was down' }) {
    const response = await app.inject({ method: 'POST', url: '/api/invoices', headers: await loginAs('tutor'), payload }); expect(response.statusCode).toBe(200); return response.json() as { id: string; number: number; totalMinor: number };
  }
  async function payInvoice(invoiceId: string) {
    const { createInvoiceCheckout } = await import('./invoices.js');
    await createInvoiceCheckout(actors.parent!, invoiceId, true, now, gateway);
    const [checkout] = await db.select().from(checkouts).where(eq(checkouts.invoiceId, invoiceId));
    const session = await gateway.checkout(checkout!.stripeId!); session.payment_status = 'paid'; session.status = 'complete';
    const notification = event('checkout.session.completed', session); await processPaymentEvent(notification, now, gateway); return { session, notification, checkout: checkout! };
  }
  it('lets only the tutor issue invoices from the configured charge types, totals them on the server and notifies the family', async () => {
    const invoice = await issue(); expect(invoice.totalMinor).toBe(7800);
    const mail = await db.select().from(emailOutbox).where(eq(emailOutbox.toAddress, actors.parent!.email));
    expect(mail.some(row => row.data.title === 'New invoice to pay' && row.data.actionUrl?.endsWith(`/invoices/${invoice.id}`))).toBe(true);
    for (const key of ['parent', 'child', 'stranger']) expect((await app.inject({ method: 'POST', url: '/api/invoices', headers: await loginAs(key), payload: { pairId, items } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/invoices', headers: await loginAs('tutor'), payload: { pairId, items: [{ chargeType: 'Made up', quantity: 1, unitMinor: 100 }] } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/invoices', headers: await loginAs('tutor'), payload: { pairId, items: [] } })).statusCode).toBe(400);
    const detail = await app.inject({ url: `/api/invoices/${invoice.id}`, headers: await loginAs('parent') }); expect(detail.statusCode).toBe(200);
    expect(detail.json().items.map((item: { chargeType: string }) => item.chargeType)).toEqual(['Lesson outside the platform', 'Materials']);
    expect(detail.json().invoice).not.toHaveProperty('tutorId');
    expect((await app.inject({ url: `/api/invoices/${invoice.id}`, headers: await loginAs('stranger') })).statusCode).toBe(403);
    expect((await app.inject({ url: '/api/invoices', headers: await loginAs('stranger') })).json().some((row: { id: string }) => row.id === invoice.id)).toBe(false);
  });
  it('takes one Stripe checkout per invoice from an authorised payer and marks it paid only from the webhook', async () => {
    const { createInvoiceCheckout } = await import('./invoices.js'), { expireCheckouts } = await import('./maintenance.js');
    const invoice = await issue();
    for (const key of ['child', 'stranger', 'tutor']) await expect(createInvoiceCheckout(actors[key]!, invoice.id, true, now, gateway)).rejects.toMatchObject({ statusCode: 403 });
    await expect(createInvoiceCheckout(actors.parent!, invoice.id, false, now, gateway)).rejects.toMatchObject({ statusCode: 400 });
    const before = gateway.creates;
    await Promise.all([createInvoiceCheckout(actors.parent!, invoice.id, true, now, gateway), createInvoiceCheckout(actors.parent!, invoice.id, true, now, gateway)]);
    expect(gateway.creates - before).toBe(1);
    const [checkout] = await db.select().from(checkouts).where(eq(checkouts.invoiceId, invoice.id)); expect(checkout!.request.line_items).toHaveLength(2);
    await expireCheckouts(gateway); expect((await gateway.checkout(checkout!.stripeId!)).status).toBe('open');
    expect((await db.select().from(schemaExtras.invoices).where(eq(schemaExtras.invoices.id, invoice.id)))[0]?.status).toBe('open');
    const { notification } = await payInvoice(invoice.id); await processPaymentEvent({ ...notification, id: `evt_${randomUUID()}` }, now, gateway);
    const paymentRows = await db.select().from(payments).where(eq(payments.invoiceId, invoice.id)); expect(paymentRows).toHaveLength(1); expect(paymentRows[0]!.amountMinor).toBe(7800);
    const [paidInvoice] = await db.select().from(schemaExtras.invoices).where(eq(schemaExtras.invoices.id, invoice.id)); expect(paidInvoice?.status).toBe('paid'); expect(paidInvoice?.paidBy).toBe(actors.parent!.id);
    await expect(createInvoiceCheckout(actors.parent!, invoice.id, true, now, gateway)).rejects.toMatchObject({ statusCode: 409 });
    expect(await db.select().from(refunds).where(eq(refunds.paymentId, paymentRows[0]!.id))).toHaveLength(0);
  });
  it('refunds a payment that arrives after the tutor voids the invoice, and limits tutor actions to the issuer', async () => {
    const { createInvoiceCheckout } = await import('./invoices.js'), tutor = await loginAs('tutor'), parent = await loginAs('parent');
    const invoice = await issue(); await createInvoiceCheckout(actors.parent!, invoice.id, true, now, gateway);
    expect((await app.inject({ method: 'POST', url: `/api/invoices/${invoice.id}/void`, headers: parent, payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/invoices/${invoice.id}/void`, headers: tutor, payload: {} })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/api/invoices/${invoice.id}/void`, headers: tutor, payload: {} })).statusCode).toBe(409);
    const [checkout] = await db.select().from(checkouts).where(eq(checkouts.invoiceId, invoice.id));
    const session = await gateway.checkout(checkout!.stripeId!); session.status = 'complete'; session.payment_status = 'paid';
    await processPaymentEvent(event('checkout.session.completed', session), now, gateway);
    const [payment] = await db.select().from(payments).where(eq(payments.invoiceId, invoice.id));
    expect((await db.select().from(refunds).where(eq(refunds.paymentId, payment!.id)))[0]?.amountMinor).toBe(7800);
    expect((await db.select().from(schemaExtras.invoices).where(eq(schemaExtras.invoices.id, invoice.id)))[0]?.status).toBe('void');
  });
  it('reports a refused Stripe key as a provider error instead of signing the payer out', async () => {
    const { default: Stripe } = await import('stripe');
    const refusing = Object.assign(new FakePayments(), { createCheckout: async () => { throw new Stripe.errors.StripeAuthenticationError({ message: 'Invalid API Key provided', type: 'invalid_request_error' }); } });
    const providerApp = await buildApp({ gateway: refusing });
    try {
      const invoice = await issue(), headers = await loginAs('parent');
      const response = await providerApp.inject({ method: 'POST', url: `/api/invoices/${invoice.id}/checkout`, headers, payload: { acceptTerms: true } });
      expect(response.statusCode).toBe(502); expect(response.json().error).toMatch(/payment provider/);
      expect((await providerApp.inject({ url: '/api/me', headers })).statusCode).toBe(200);
    } finally { await providerApp.close(); }
  });
  it('records payment made outside the app and queues tutor refunds of card payments', async () => {
    const tutor = await loginAs('tutor'), parent = await loginAs('parent');
    const cash = await issue();
    expect((await app.inject({ method: 'POST', url: `/api/invoices/${cash.id}/mark-paid`, headers: parent, payload: { method: 'Bank transfer' } })).statusCode).toBe(403);
    const marked = await app.inject({ method: 'POST', url: `/api/invoices/${cash.id}/mark-paid`, headers: tutor, payload: { method: 'Bank transfer' } });
    expect(marked.statusCode).toBe(200); expect(marked.json().status).toBe('paid'); expect(marked.json().settledOutside).toBe('Bank transfer');
    expect((await app.inject({ method: 'POST', url: `/api/invoices/${cash.id}/refund`, headers: tutor, payload: {} })).statusCode).toBe(400);
    const card = await issue(); await payInvoice(card.id);
    expect((await app.inject({ method: 'POST', url: `/api/invoices/${card.id}/refund`, headers: parent, payload: {} })).statusCode).toBe(403);
    for (let i = 0; i < 2; i++) expect((await app.inject({ method: 'POST', url: `/api/invoices/${card.id}/refund`, headers: tutor, payload: {} })).statusCode).toBe(200);
    const [payment] = await db.select().from(payments).where(eq(payments.invoiceId, card.id));
    expect(await db.select().from(refunds).where(eq(refunds.paymentId, payment!.id))).toHaveLength(1);
    const detail = (await app.inject({ url: `/api/invoices/${card.id}`, headers: parent })).json();
    expect(detail.payments[0].refunds).toHaveLength(1); expect(detail.payments[0]).not.toHaveProperty('stripePaymentIntent');
  });
});
describe('administrator console', () => {
  const { invites, sessions, lessonAttendance, adminAudit } = schemaExtras;
  const as = (headers: Record<string, string>) => ({
    get: (url: string) => app.inject({ url: `/api/admin/${url}`, headers }),
    post: (url: string, payload: object) => app.inject({ method: 'POST', url: `/api/admin/${url}`, headers, payload }),
  });
  beforeAll(async () => {
    const [row] = await db.insert(users).values({ role: 'admin', name: 'admin', email: 'admin@tests.invalid', passwordHash: await passwordHash(password) }).returning();
    actors.admin = safeUser(row!); await acceptLegal(row!.id, '127.0.0.1');
  });
  it('refuses every administrator route to other roles', async () => {
    for (const key of ['tutor', 'parent', 'adult']) {
      const headers = await loginAs(key);
      for (const url of ['users', 'stats', 'logs', 'server', 'audit', 'emails', `emails/${randomUUID()}`]) expect((await as(headers).get(url)).statusCode).toBe(403);
      expect((await as(headers).post('announcements', { audience: 'all', subject: 'x', body: 'x' })).statusCode).toBe(403);
      expect((await as(headers).post(`users/${actors.child!.id}/reset`, {})).statusCode).toBe(403);
      expect((await as(headers).post('tutors', { name: 'x', email: 'x@tests.invalid' })).statusCode).toBe(403);
    }
    expect((await app.inject({ url: '/api/admin/users' })).statusCode).toBe(401);
    // The router decodes escapes, so guards must follow the matched route rather than the URL text.
    expect((await app.inject({ url: '/%61pi/admin/users' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/%61pi/admin/emails' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `/%61pi/admin/users/${actors.child!.id}/reset`, headers: { origin: settings.APP_URL }, payload: {} })).statusCode).toBe(401);
    expect((await app.inject({ url: '/%61pi/me' })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/%61dmin/users', headers: await loginAs('tutor') })).statusCode).toBe(403);
    const headers = await loginAs('admin');
    // Email sending setup is administrator-only.
    for (const key of ['tutor', 'parent']) { const other = await loginAs(key); expect((await app.inject({ url: '/api/admin/email-setup', headers: other })).statusCode).toBe(403); expect((await app.inject({ method: 'POST', url: '/api/admin/email-setup/test', headers: other, payload: { email: 'test-inbox@tests.invalid' } })).statusCode).toBe(403); }
    expect((await app.inject({ method: 'POST', url: '/api/admin/email-setup/test', headers, payload: { email: 'test-inbox@tests.invalid' } })).statusCode).toBe(200);
    expect(await db.select().from(emailOutbox).where(and(eq(emailOutbox.template, 'smtp_test'), eq(emailOutbox.toAddress, 'test-inbox@tests.invalid')))).toHaveLength(1);
    expect((await app.inject({ url: '/api/settings/email', headers: await loginAs('tutor') })).statusCode).toBe(404);
    for (const url of ['users', 'stats', 'logs', 'server', 'audit', 'emails']) expect((await as(headers).get(url)).statusCode).toBe(200);
    expect((await app.inject({ method: 'PATCH', url: `/api/admin/users/${actors.admin!.id}`, headers, payload: { name: 'renamed' } })).statusCode).toBe(403);
  });
  it('creates a tutor with a set-up link, assigns students with their conversations, and only removes unused assignments', async () => {
    const admin = as(await loginAs('admin'));
    const created = await admin.post('tutors', { name: 'Second tutor', email: 'Second.Tutor@tests.invalid' }); expect(created.statusCode).toBe(200);
    const tutorId = created.json().id as string;
    const [setup] = await db.select().from(emailOutbox).where(eq(emailOutbox.toAddress, 'second.tutor@tests.invalid')); expect(setup?.template).toBe('account_setup');
    expect((await db.select().from(invites).where(and(eq(invites.email, 'second.tutor@tests.invalid'), eq(invites.kind, 'reset')))).length).toBe(1);
    expect((await admin.post('pairs', { tutorId: actors.adult!.id, studentId: actors.child!.id })).statusCode).toBe(400);
    const assigned = await admin.post('pairs', { tutorId, studentId: actors.child!.id }); expect(assigned.statusCode).toBe(200);
    const newPair = assigned.json().id as string;
    const pairThreads = await db.select().from(threads).where(eq(threads.pairId, newPair));
    expect(pairThreads.map(t => t.kind).sort()).toEqual(['parent_tutor', 'student_tutor']); expect(pairThreads.find(t => t.kind === 'parent_tutor')?.parentId).toBe(actors.parent!.id);
    expect((await db.select().from(boards).where(eq(boards.pairId, newPair))).length).toBe(1);
    expect((await admin.post('pairs', { tutorId, studentId: actors.child!.id })).statusCode).toBe(409);
    // A new tutor only sees parents of their own students.
    const second = { ...safeUser((await db.update(users).set({ passwordHash: await passwordHash(password) }).where(eq(users.id, tutorId)).returning())[0]!) };
    actors.second = second; await acceptLegal(tutorId, '127.0.0.1');
    expect((await app.inject({ url: '/api/parents', headers: await loginAs('second') })).json().map((p: { id: string }) => p.id)).toEqual([actors.parent!.id]);
    const adultPair = (await admin.post('pairs', { tutorId, studentId: actors.adult!.id })).json().id as string;
    expect((await app.inject({ url: '/api/parents', headers: await loginAs('second') })).json()).toHaveLength(1);
    await db.insert(messages).values({ threadId: pairThreads.find(t => t.kind === 'student_tutor')!.id, senderId: tutorId, body: 'Hello' });
    expect((await app.inject({ method: 'DELETE', url: `/api/admin/pairs/${newPair}`, headers: await loginAs('admin') })).statusCode).toBe(409);
    expect((await app.inject({ method: 'DELETE', url: `/api/admin/pairs/${adultPair}`, headers: await loginAs('admin') })).statusCode).toBe(200);
    expect(await db.select().from(pairs).where(eq(pairs.id, adultPair))).toHaveLength(0);
  });
  it('edits any non-administrator, signing a disabled account out everywhere', async () => {
    const headers = await loginAs('admin'), stranger = await loginAs('stranger');
    const update = (payload: object) => app.inject({ method: 'PATCH', url: `/api/admin/users/${actors.stranger!.id}`, headers, payload });
    expect((await update({ name: 'Renamed stranger', timezone: 'Not/AZone' })).statusCode).toBe(400);
    expect((await update({ email: 'adult@tests.invalid' })).statusCode).toBe(409);
    expect((await update({ status: 'disabled' })).json().status).toBe('disabled');
    expect(await db.select().from(sessions).where(eq(sessions.userId, actors.stranger!.id))).toHaveLength(0);
    expect((await app.inject({ url: '/api/me', headers: stranger })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: actors.stranger!.email, password }, headers: { origin: settings.APP_URL } })).statusCode).toBe(401);
    const restored = (await update({ status: 'active', name: 'Renamed stranger' })).json(); expect(restored).toMatchObject({ status: 'active', name: 'Renamed stranger' });
    expect((await app.inject({ method: 'PATCH', url: `/api/admin/users/${actors.parent!.id}`, headers, payload: { dateOfBirth: '1990-01-01' } })).statusCode).toBe(400);
  });
  it('resets one person at a time as normal account mail, refuses audience-wide resets, and queues announcements', async () => {
    const admin = as(await loginAs('admin')), parent = await loginAs('parent');
    const links = () => db.select().from(invites).where(and(eq(invites.email, actors.parent!.email), eq(invites.kind, 'reset')));
    const mails = () => db.select().from(emailOutbox).where(and(eq(emailOutbox.toAddress, actors.parent!.email), eq(emailOutbox.template, 'password_reset')));
    const [before, mailsBefore] = [await links(), await mails()];
    // There is no route that takes an audience or a list of people any more.
    expect((await admin.post('resets', { audience: 'parent' })).statusCode).toBe(404);
    expect((await admin.post('resets', { userIds: [actors.parent!.id] })).statusCode).toBe(404);
    expect(await links()).toHaveLength(before.length);
    const reset = await admin.post(`users/${actors.parent!.id}/reset`, {});
    expect(reset.json()).toEqual({ email: actors.parent!.email, expiresInMin: settings.RESET_TTL_MIN });
    const created = (await links()).filter(i => !before.some(b => b.id === i.id)); expect(created).toHaveLength(1);
    expect(Math.abs(created[0]!.expiresAt.getTime() - Date.now() - settings.RESET_TTL_MIN * 60_000)).toBeLessThan(60_000);
    // Normal account priority, not paced behind announcements.
    const resetMail = (await mails()).filter(m => !mailsBefore.some(b => b.id === m.id)); expect(resetMail.map(m => m.category)).toEqual(['account']);
    expect((await app.inject({ url: '/api/me', headers: parent })).statusCode).toBe(200);
    expect((await db.select().from(adminAudit).where(and(eq(adminAudit.action, 'password_reset_sent'), eq(adminAudit.targetId, actors.parent!.id)))).length).toBe(1);
    expect((await admin.post(`users/${actors.admin!.id}/reset`, {})).statusCode).toBe(403);
    expect((await admin.post(`users/${randomUUID()}/reset`, {})).statusCode).toBe(404);
    await db.update(users).set({ status: 'disabled' }).where(eq(users.id, actors.stranger!.id));
    expect((await admin.post(`users/${actors.stranger!.id}/reset`, {})).statusCode).toBe(409);
    await db.update(users).set({ status: 'active' }).where(eq(users.id, actors.stranger!.id));
    const sent = await admin.post('announcements', { audience: 'tutor', subject: 'Staff meeting', body: 'Thursday at 6pm.' }); expect(sent.statusCode).toBe(200);
    const queued = await db.select().from(emailOutbox).where(eq(emailOutbox.template, 'announcement'));
    const tutors = await db.select().from(users).where(and(eq(users.role, 'tutor'), eq(users.status, 'active')));
    expect(queued.map(m => m.userId).sort()).toEqual(tutors.map(t => t.id).sort()); expect(sent.json().queued).toBe(tutors.length);
    expect(queued.every(m => m.category === 'announcement' && m.data.title === 'Staff meeting')).toBe(true);
    expect((await admin.post('announcements', { audience: 'all', subject: 'Too long', body: 'x'.repeat(settings.ADMIN_ANNOUNCEMENT_MAX_CHARS + 1) })).statusCode).toBe(400);
  });
  it('lists sent, retrying and failed email with the text sent, never revealing single-use links', async () => {
    const { sendOutbox } = await import('../../worker/src/email.js'), { queueAddress } = await import('./email.js');
    const admin = as(await loginAs('admin')), delivered: Record<string, string> = {};
    await db.update(emailOutbox).set({ status: 'skipped' }).where(eq(emailOutbox.status, 'pending')); // Isolate from earlier queued mail.
    expect((await admin.post(`users/${actors.adult!.id}/reset`, {})).statusCode).toBe(200);
    await queueAddress(actors.parent!.email, 'payment_receipt', { title: 'Payment receipt', body: 'Thanks for your payment.' });
    await queueAddress('bounce@tests.invalid', 'payment_receipt', { title: 'Payment receipt', body: 'This one bounces.' });
    const sender = { async send(message: { to: string; text: string }) {
      if (message.to === 'bounce@tests.invalid') throw Object.assign(new Error('Mailbox unavailable'), { code: 'EENVELOPE', responseCode: 550, response: '550 5.1.1 User unknown' });
      delivered[message.to] = message.text;
    } };
    const start = Date.now() + DAY; await sendOutbox(sender, new Date(start));
    const find = async (query: string, to: string) => (await admin.get(`emails?${query}`)).json().emails.find((m: { toAddress: string }) => m.toAddress === to);
    expect(await find('status=retrying', 'bounce@tests.invalid')).toMatchObject({ status: 'retrying', attempts: 1, lastError: 'EENVELOPE 550: 550 5.1.1 User unknown' });
    for (let i = 1; i < settings.EMAIL_MAX_ATTEMPTS; i++) await sendOutbox(sender, new Date(start + i * DAY));
    const failed = (await admin.get('emails?status=failed')).json();
    expect(failed.emails.every((m: { status: string }) => m.status === 'failed')).toBe(true);
    expect(failed.emails.find((m: { toAddress: string }) => m.toAddress === 'bounce@tests.invalid')).toMatchObject({ attempts: settings.EMAIL_MAX_ATTEMPTS, subject: 'Payment receipt', userName: null });
    expect(failed.counts.find((c: { status: string }) => c.status === 'failed').count).toBeGreaterThanOrEqual(1);
    // Address-only mail is matched to the account that uses that address.
    expect(await find(`status=sent&search=${encodeURIComponent('payment receipt')}`, actors.parent!.email)).toMatchObject({ userName: 'parent', role: 'parent' });
    const resetRow = await find(`search=${actors.adult!.email}`, actors.adult!.email); expect(resetRow).toMatchObject({ status: 'sent', template: 'password_reset', userName: 'adult' });
    const [raw] = await db.select().from(emailOutbox).where(eq(emailOutbox.id, resetRow.id)), secret = raw!.data.actionUrl!.split('/').at(-1)!;
    const detail = await admin.get(`emails/${resetRow.id}`); expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ subject: 'Reset your password', status: 'sent', linkHidden: true, attempts: 1 });
    expect(detail.json().text).toBe(delivered[actors.adult!.email]!.replace(secret, '[link hidden]'));
    for (const body of [detail.body, (await admin.get('emails')).body]) expect(body).not.toContain(secret);
    expect((await admin.get(`emails/${randomUUID()}`)).statusCode).toBe(404);
    expect((await admin.get('emails?status=unknown')).statusCode).toBe(400);
  });
  it('reports attendance from call joins and revenue net of refunds, excluding simulated payments', async () => {
    const { adminStats } = await import('./admin.js'), { lessonToken } = await import('./lessons.js');
    const tutorId = actors.second!.id, [pair] = await db.select().from(pairs).where(and(eq(pairs.tutorId, tutorId), eq(pairs.studentId, actors.child!.id)));
    const start = new Date(Date.now() + DAY), lesson = (offset: number) => ({ pairId: pair!.id, tutorId, startAt: new Date(start.getTime() + offset), endAt: new Date(start.getTime() + offset + 30 * 60_000), durationMin: 30, priceMinor: 4000, status: 'confirmed' as const, policySnapshot: snapshot(settings) });
    const [attended, missed] = await db.insert(bookings).values([lesson(0), lesson(2 * HOUR)]).returning();
    await lessonToken(actors.second!, attended!.id, attended!.startAt); await lessonToken(actors.child!, attended!.id, attended!.startAt);
    await lessonToken(actors.second!, attended!.id, new Date(attended!.startAt.getTime() + 60_000));
    expect(await db.select().from(lessonAttendance).where(eq(lessonAttendance.bookingId, attended!.id))).toHaveLength(2);
    await lessonToken(actors.second!, missed!.id, missed!.startAt);
    const [real] = await db.insert(payments).values({ bookingId: attended!.id, payerName: 'Parent', payerEmail: actors.parent!.email, amountMinor: 4000, vatMinor: 0, currency: 'gbp', stripePaymentIntent: `pi_admin_${randomUUID()}`, paidAt: start }).returning();
    await db.insert(payments).values({ bookingId: missed!.id, payerName: 'Parent', payerEmail: actors.parent!.email, amountMinor: 4000, vatMinor: 0, currency: 'gbp', stripePaymentIntent: `pi_simulated_${randomUUID()}`, paidAt: start });
    await db.insert(refunds).values([{ paymentId: real!.id, amountMinor: 1000, reason: 'test', status: 'succeeded', idempotencyKey: randomUUID() }, { paymentId: real!.id, amountMinor: 500, reason: 'test', status: 'failed', idempotencyKey: randomUUID() }]);
    const stats = await adminStats(1, new Date(start.getTime() + DAY));
    expect(stats.attendance.byTutor.find(a => a.userId === tutorId)).toMatchObject({ lessons: 2, tutorJoined: 2, studentJoined: 1 });
    const child = stats.attendance.byStudent.find(a => a.userId === actors.child!.id)!; // Earlier cases also booked this child.
    expect(child.lessons).toBeGreaterThanOrEqual(2); expect(child.studentJoined).toBeLessThan(child.lessons);
    const byTutor = stats.revenue.byTutor.filter(r => r.key === 'Second tutor');
    expect(byTutor.find(r => !r.simulated)).toMatchObject({ payments: 1, gross: 4000, refunded: 1000 }); expect(byTutor.find(r => r.simulated)).toMatchObject({ gross: 4000 });
    expect(stats.revenue.test.gross).toBeGreaterThanOrEqual(4000);
    expect(stats.revenue.real.net).toBe(stats.revenue.real.gross - stats.revenue.real.refunded);
    expect(stats.revenue.byMonth.filter(r => !r.simulated).reduce((n, r) => n + r.gross, 0)).toBe(stats.revenue.real.gross);
  });
  it('never schedules a staff account for retention deletion', async () => {
    const { retentionSweep, deleteLearningData } = await import('../../worker/src/retention.js');
    await db.update(users).set({ createdAt: new Date('2020-01-01'), lastLoginAt: new Date('2020-01-01') }).where(eq(users.id, actors.admin!.id));
    expect(await deleteLearningData(actors.admin!.id, new Date(), true)).toBe(false);
    await retentionSweep(new Date());
    const [admin] = await db.select().from(users).where(eq(users.id, actors.admin!.id)); expect(admin?.deletionWarnedAt).toBeNull();
  });
  it('reads production log files newest first and filters by level', async () => {
    const { readLogs } = await import('./admin.js'), { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(settings.LOG_PATH, { recursive: true });
    writeFileSync(`${settings.LOG_PATH}/worker-2026-10-09.log`, `${JSON.stringify({ level: 50, time: 1, msg: 'older failure' })}\n`);
    writeFileSync(`${settings.LOG_PATH}/worker-2026-10-10.log`, [{ level: 30, time: 2, msg: 'started' }, { level: 40, time: 3, msg: 'slow' }, { time: '2026-10-10T00:00:04Z', service: 'worker', message: 'Call closure will retry', bookingId: 'b' }].map(l => JSON.stringify(l)).join('\n') + '\nnot json\n');
    expect((await readLogs('worker', 'all')).entries.map(e => e.message)).toEqual(['not json', 'Call closure will retry', 'slow', 'started', 'older failure']);
    expect((await readLogs('worker', 'warn')).entries.map(e => e.message)).toEqual(['slow', 'older failure']);
    expect((await readLogs('worker', 'error', 1)).entries).toHaveLength(1);
    expect((await readLogs('sync', 'all')).available).toBe(false);
  });
  it('sends due transactional email before administrator bulk mail', async () => {
    const { sendOutbox } = await import('../../worker/src/email.js'), { queueAddress } = await import('./email.js');
    await db.update(emailOutbox).set({ status: 'skipped' }).where(eq(emailOutbox.status, 'pending')); // Last case: isolate from earlier queued mail.
    await db.insert(emailOutbox).values({ toAddress: 'bulk-first@tests.invalid', template: 'announcement', category: 'announcement', data: { title: 'News', body: 'Queued first.' }, createdAt: new Date(Date.now() - HOUR) });
    await queueAddress('receipt-second@tests.invalid', 'payment_receipt', { title: 'Payment receipt', body: 'Queued second.' });
    const order: string[] = [];
    await sendOutbox({ async send(message) { order.push(message.to); } }, new Date(Date.now() + 10 * DAY));
    expect(order).toEqual(['receipt-second@tests.invalid', 'bulk-first@tests.invalid']);
  });
});
