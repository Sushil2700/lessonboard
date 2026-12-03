import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import * as Y from 'yjs';
import { db, settings, disposeDatabase } from './test-fixture.js';

const { buildApp } = await import('./app.js');
const { passwordHash } = await import('./auth.js');
const { queueReset, updateUser } = await import('./accounts.js');
const { acceptLegal, seedLegal } = await import('./legal.js');
const { users, pairs, boards, invites, emailOutbox, sessions, yjsDocuments } = await import('./schema.js');
const app = await buildApp();
const password = 'Recovery-test-original!42', changedPassword = 'Recovery-test-changed!43';
let hash: string;
beforeAll(async () => { await seedLegal(); hash = await passwordHash(password); });
afterAll(async () => { await app.close(); await disposeDatabase(); });

async function person(role: 'tutor' | 'student' | 'parent' | 'admin' = 'student', email = `${randomUUID()}@recovery.invalid`) {
  const [user] = await db.insert(users).values({ name: 'Recovery test', email, role, passwordHash: hash, dateOfBirth: role === 'student' ? '2000-01-01' : null }).returning();
  await acceptLegal(user!.id, '127.0.0.1');
  return user!;
}
async function login(email: string, value = password) {
  return app.inject({ method: 'POST', url: '/api/auth/login', headers: { origin: settings.APP_URL }, payload: { email, password: value } });
}
async function headers(email: string) {
  const result = await login(email); expect(result.statusCode).toBe(200);
  return { origin: settings.APP_URL, cookie: result.cookies.map(c => `${c.name}=${c.value}`).join('; '), 'x-csrf-token': result.json().csrf as string };
}
async function recovery(user: { id: string }, setup = false) {
  const before = new Set((await db.select({ id: emailOutbox.id }).from(emailOutbox).where(eq(emailOutbox.userId, user.id))).map(row => row.id));
  await queueReset(user, db, { setup });
  const mail = (await db.select().from(emailOutbox).where(eq(emailOutbox.userId, user.id))).find(row => !before.has(row.id))!;
  expect(mail).toBeDefined();
  return { mail, token: mail.data.actionUrl!.split('/').at(-1)! };
}
const complete = (token: string, value = changedPassword) => app.inject({ method: 'POST', url: '/api/auth/reset/complete', headers: { origin: settings.APP_URL }, payload: { token, password: value } });

describe('account-bound email recovery', () => {
  it('emails a tutor-requested link without exposing it or interrupting sessions and saved boards', async () => {
    const tutor = await person('tutor'), student = await person();
    const [pair] = await db.insert(pairs).values({ tutorId: tutor.id, studentId: student.id }).returning();
    const [board] = await db.insert(boards).values({ pairId: pair!.id, title: 'Keep this board', sortOrder: 0 }).returning();
    const element = { id: randomUUID(), authorId: student.id, createdAt: new Date().toISOString(), z: 'a0', type: 'stroke', tool: 'pen', colour: '#17181a', size: 3, points: [0, 0, .5, 10, 10, .5] };
    const doc = new Y.Doc(); doc.getMap('elements').set(element.id, element);
    const state = Buffer.from(Y.encodeStateAsUpdate(doc)); doc.destroy();
    await db.insert(yjsDocuments).values({ name: board!.id, state });
    const tutorHeaders = await headers(tutor.email), studentHeaders = await headers(student.email);
    const url = `/api/students/${student.id}/reset-link`;
    const response = await app.inject({ method: 'POST', url, headers: tutorHeaders, payload: {} });
    expect(response.statusCode).toBe(200); expect(response.json()).toEqual({ ok: true });
    const [mail] = await db.select().from(emailOutbox).where(and(eq(emailOutbox.userId, student.id), eq(emailOutbox.template, 'password_reset')));
    const raw = mail!.data.actionUrl!.split('/').at(-1)!;
    expect(mail!.toAddress).toBe(student.email); expect(mail!.category).toBe('account');
    expect(response.body).not.toContain(raw);
    const [invite] = await db.select().from(invites).where(eq(invites.resetUserId, student.id));
    expect(invite!.email).toBe(student.email);
    expect((await app.inject({ url: '/api/me', headers: studentHeaders })).statusCode).toBe(200);
    expect((await app.inject({ url: `/api/boards/${board!.id}/snapshot`, headers: studentHeaders })).json().elements).toEqual([element]);
    expect((await app.inject({ method: 'POST', url: `/api/boards/${board!.id}/token`, headers: studentHeaders, payload: {} })).statusCode).toBe(200);
    expect((await complete(raw)).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/me', headers: studentHeaders })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/me', headers: tutorHeaders })).statusCode).toBe(200);
    expect((await login(student.email)).statusCode).toBe(401);
    expect((await login(student.email, changedPassword)).statusCode).toBe(200);
    expect((await complete(raw)).statusCode).toBe(410);
    const [saved] = await db.select().from(yjsDocuments).where(eq(yjsDocuments.name, board!.id));
    expect(saved!.state.equals(state)).toBe(true);
    expect((await db.select().from(boards).where(eq(boards.id, board!.id)))[0]!.title).toBe('Keep this board');
  });

  it('keeps tutor reset requests scoped, authenticated and CSRF protected', async () => {
    const tutor = await person('tutor'), other = await person('tutor'), student = await person(), parent = await person('parent');
    await db.insert(pairs).values({ tutorId: tutor.id, studentId: student.id });
    const tutorHeaders = await headers(tutor.email), url = `/api/students/${student.id}/reset-link`;
    expect((await app.inject({ method: 'POST', url, headers: { origin: settings.APP_URL }, payload: {} })).statusCode).toBe(401);
    for (const actor of [other, student, parent]) expect((await app.inject({ method: 'POST', url, headers: await headers(actor.email), payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url, headers: { ...tutorHeaders, 'x-csrf-token': '' }, payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url, headers: { ...tutorHeaders, origin: 'https://attacker.invalid' }, payload: {} })).statusCode).toBe(403);
    await db.transaction(tx => updateUser(tx, student.id, { status: 'disabled' }));
    expect((await app.inject({ method: 'POST', url, headers: tutorHeaders, payload: {} })).statusCode).toBe(409);
    expect(await db.select().from(invites).where(eq(invites.resetUserId, student.id))).toHaveLength(0);
  });

  it('cannot transfer a reset to the new owner of an email address or revive it by restoring the address', async () => {
    const original = await person(), issued = await recovery(original);
    const nextEmail = `${randomUUID()}@recovery.invalid`;
    await db.transaction(tx => updateUser(tx, original.id, { email: nextEmail }));
    const newOwner = await person('admin', original.email), otherSession = await headers(newOwner.email);
    expect((await complete(issued.token)).statusCode).toBe(410);
    expect((await login(nextEmail)).statusCode).toBe(200);
    expect((await login(newOwner.email)).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/me', headers: otherSession })).statusCode).toBe(200);
    await db.transaction(tx => updateUser(tx, newOwner.id, { email: `${randomUUID()}@recovery.invalid` }));
    await db.transaction(tx => updateUser(tx, original.id, { email: original.email }));
    expect((await complete(issued.token)).statusCode).toBe(410);
    expect((await db.select().from(users).where(eq(users.id, newOwner.id)))[0]!.passwordHash).toBe(hash);
  });

  it('checks the immutable subject and saved address even after an out-of-band email change', async () => {
    const original = await person(), issued = await recovery(original);
    // Bypass updateUser to prove the completion guard independently of token invalidation.
    await db.update(users).set({ email: `${randomUUID()}@recovery.invalid` }).where(eq(users.id, original.id));
    const newOwner = await person('parent', original.email);
    expect((await complete(issued.token)).statusCode).toBe(410);
    expect((await db.select().from(users).where(eq(users.id, original.id)))[0]!.passwordHash).toBe(hash);
    expect((await db.select().from(users).where(eq(users.id, newOwner.id)))[0]!.passwordHash).toBe(hash);
  });

  it('invalidates setup and reset links on disable and does not revive them on re-enable', async () => {
    const user = await person('tutor');
    const setup = await recovery(user, true), reset = await recovery(user);
    expect(setup.mail.template).toBe('account_setup');
    await db.transaction(tx => updateUser(tx, user.id, { status: 'disabled' }));
    for (const link of [setup, reset]) expect((await complete(link.token)).statusCode).toBe(410);
    const count = (await db.select().from(invites).where(eq(invites.resetUserId, user.id))).length;
    await queueReset(user);
    expect(await db.select().from(invites).where(eq(invites.resetUserId, user.id))).toHaveLength(count);
    await db.transaction(tx => updateUser(tx, user.id, { status: 'active' }));
    for (const link of [setup, reset]) expect((await complete(link.token)).statusCode).toBe(410);
    expect((await complete((await recovery(user, true)).token)).statusCode).toBe(200);
  });

  it('serialises concurrent completions and consumes every outstanding link for that account only', async () => {
    const user = await person(), other = await person();
    const first = await recovery(user), second = await recovery(user), unrelated = await recovery(other);
    const results = await Promise.all([complete(first.token), complete(second.token)]);
    expect(results.map(result => result.statusCode).sort()).toEqual([200, 410]);
    const tokens = await db.select().from(invites).where(eq(invites.resetUserId, user.id));
    expect(tokens.every(invite => invite.usedAt !== null)).toBe(true);
    expect(await db.select().from(sessions).where(eq(sessions.userId, user.id))).toHaveLength(0);
    expect((await complete(unrelated.token)).statusCode).toBe(200);
  });

  it('uses current locked account details when issuance is given a stale account object', async () => {
    const user = await person(), nextEmail = `${randomUUID()}@recovery.invalid`;
    await db.transaction(tx => updateUser(tx, user.id, { email: nextEmail }));
    const issued = await recovery(user);
    expect(issued.mail.toAddress).toBe(nextEmail);
    expect((await db.select().from(invites).where(eq(invites.resetUserId, user.id)))[0]!.email).toBe(nextEmail);
    expect((await complete(issued.token)).statusCode).toBe(200);
    expect((await login(nextEmail, changedPassword)).statusCode).toBe(200);
  });

  it('still rejects expired and unknown links without changing credentials or ending sessions', async () => {
    const user = await person(), signedIn = await headers(user.email), issued = await recovery(user);
    await db.update(invites).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(invites.resetUserId, user.id));
    expect((await complete(issued.token)).statusCode).toBe(410);
    expect((await complete('unknown-token-with-at-least-thirty-two-characters')).statusCode).toBe(410);
    expect((await app.inject({ url: '/api/me', headers: signedIn })).statusCode).toBe(200);
    expect((await db.select().from(users).where(eq(users.id, user.id)))[0]!.passwordHash).toBe(hash);
  });

  it('requires a real reset subject at the database boundary', async () => {
    const { digest, token } = await import('./auth.js');
    const user = await person();
    await expect(db.insert(invites).values({ kind: 'reset', email: user.email, tokenHash: digest(token()), expiresAt: new Date(Date.now() + 60_000) })).rejects.toThrow();
    await expect(db.insert(invites).values({ kind: 'reset', resetUserId: randomUUID(), email: user.email, tokenHash: digest(token()), expiresAt: new Date(Date.now() + 60_000) })).rejects.toThrow();
    const issued = await recovery(user);
    await db.delete(users).where(eq(users.id, user.id));
    expect((await complete(issued.token)).statusCode).toBe(410);
  });
});
