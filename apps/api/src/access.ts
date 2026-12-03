import { and, eq, isNull, or, inArray } from 'drizzle-orm';
import type { User } from '@lessonboard/shared';
import { db, type Db } from './db.js';
import { guardians, pairs, users, threads } from './schema.js';

export class HttpError extends Error { constructor(public statusCode: number, message: string) { super(message); } }
export function fail(status: number, message: string): never { throw new HttpError(status, message); }
export function tutor(user: User) { if (user.role !== 'tutor') fail(403, 'Tutor access required'); }
export function admin(user: User | undefined) { if (!user) fail(401, 'Sign in to continue'); if (user.role !== 'admin' || user.status !== 'active') fail(403, 'Administrator access required'); }
export async function accessiblePairs(user: User, database: Db = db) {
  const links = await database.select({ id: guardians.studentId }).from(guardians).where(and(eq(guardians.parentId, user.id), isNull(guardians.revokedAt)));
  return database.select().from(pairs).where(or(eq(pairs.tutorId, user.id), eq(pairs.studentId, user.id), inArray(pairs.studentId, links.map(l => l.id))));
}
export async function threadAccess(user: User, threadId: string, write = false, database: Db = db) {
  const [thread] = await database.select().from(threads).where(eq(threads.id, threadId));
  if (!thread) return fail(404, 'Conversation not found');
  const access = await pairAccess(user, thread.pairId, 'read', database);
  if (thread.kind === 'parent_tutor' && user.id !== access.pair.tutorId && user.id !== thread.parentId) fail(403, 'This is a private parent conversation');
  if (write && thread.kind === 'student_tutor' && access.readOnly) fail(403, 'Parents can read this conversation but cannot send messages in it');
  return { thread, ...access, readOnly: thread.kind === 'student_tutor' && access.readOnly };
}
export async function pairAccess(user: User, pairId: string, mode: 'read' | 'write' = 'read', database: Db = db) {
  if (user.status !== 'active') fail(403, 'Your account is not active');
  const [pair] = await database.select().from(pairs).where(eq(pairs.id, pairId));
  if (!pair) return fail(404, 'Lesson workspace not found');
  const [student] = await database.select({ status: users.status }).from(users).where(eq(users.id, pair.studentId));
  if (student?.status !== 'active' && user.id !== pair.tutorId) fail(403, 'Parent consent is required');
  if (user.id === pair.tutorId || user.id === pair.studentId) return { pair, readOnly: false };
  if (user.role === 'parent') {
    const [link] = await database.select().from(guardians).where(and(eq(guardians.parentId, user.id), eq(guardians.studentId, pair.studentId), isNull(guardians.revokedAt)));
    if (link && mode === 'read') return { pair, readOnly: true };
  }
  return fail(403, 'You do not have access to this workspace');
}
