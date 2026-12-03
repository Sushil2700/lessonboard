import { db, pool } from './db.js';
import { boards, guardians, pairs, threads, users } from './schema.js';
import { acceptLegal } from './legal.js';

export const sampleAccounts = [
  { role: 'tutor' as const, name: 'Alex Morgan', email: 'tutor@example.test', dateOfBirth: null },
  { role: 'student' as const, name: 'Sam Okafor', email: 'sam@example.test', dateOfBirth: '2004-06-12' },
  { role: 'student' as const, name: 'Maya Patel', email: 'maya@example.test', dateOfBirth: '2014-03-14' },
  { role: 'parent' as const, name: 'Priya Patel', email: 'priya@example.test', dateOfBirth: null },
];
/** A tutor with an adult student and a child whose parent is linked, all using one password hash. */
export async function createSampleAccounts(passwordHash: string) {
  const inserted = [];
  for (const account of sampleAccounts) {
    const [user] = await db.insert(users).values({ ...account, passwordHash }).onConflictDoUpdate({ target: users.email, set: { passwordHash } }).returning(); inserted.push(user!);
  }
  const [tutor, sam, maya, parent] = inserted;
  for (const account of inserted) await acceptLegal(account.id, '127.0.0.1');
  await db.insert(guardians).values({ studentId: maya!.id, parentId: parent!.id, consentedAt: new Date(), consentIp: '127.0.0.1', termsVersion: 'sample' }).onConflictDoNothing();
  for (const student of [sam!, maya!]) {
    const [pair] = await db.insert(pairs).values({ tutorId: tutor!.id, studentId: student.id }).onConflictDoUpdate({ target: [pairs.tutorId, pairs.studentId], set: { studentId: student.id } }).returning();
    await db.insert(threads).values({ pairId: pair!.id, kind: 'student_tutor' }).onConflictDoNothing();
    const [existingBoard] = (await pool.query<{ id: string }>('select id from boards where pair_id=$1 limit 1', [pair!.id])).rows;
    if (!existingBoard) await db.insert(boards).values([{ pairId: pair!.id, kind: 'whiteboard', title: 'Whiteboard', sortOrder: 0 }, { pairId: pair!.id, kind: 'code', title: 'Code', sortOrder: 1 }]);
    if (student.id === maya!.id) await db.insert(threads).values({ pairId: pair!.id, kind: 'parent_tutor', parentId: parent!.id }).onConflictDoNothing();
  }
  return inserted;
}
