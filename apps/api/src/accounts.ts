import type { FastifyInstance } from 'fastify';
import { and, eq, gt, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { guardianAcceptSchema, id, inviteAcceptSchema, inviteInputSchema, parentInviteSchema, profileUpdateSchema, registerSchema, resetCompleteSchema, resetInputSchema } from '@lessonboard/shared';
import { ageAt, DAY } from '@lessonboard/shared/policy';
import { db, type Db } from './db.js';
import { boards, guardians, invites, pairs, registrations, sessions, threads, users } from './schema.js';
import { settings } from './config.js';
import { authRateLimit, createSession, digest, passwordHash, safeUser, token } from './auth.js';
import { fail, tutor, pairAccess } from './access.js';
import { acceptLegal, currentLegal } from './legal.js';
import { businessName, queueAddress, queueEmail } from './email.js';

function checkPassword(password: string) { if (password.length < settings.PASSWORD_MIN_LENGTH) fail(400, `Use at least ${settings.PASSWORD_MIN_LENGTH} characters for your password`); }
export async function makeInvite(data: Omit<typeof invites.$inferInsert, 'tokenHash' | 'expiresAt'>, database: Db = db) {
  const raw = token(), expiresAt = new Date(Date.now() + settings.INVITE_TTL_DAYS * DAY);
  await database.insert(invites).values({ ...data, email: data.email.toLowerCase(), tokenHash: digest(raw), expiresAt });
  const parent = data.kind === 'parent';
  const ids = [data.tutorId, data.studentId].filter((value): value is string => !!value);
  const people = ids.length ? await database.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids)) : [];
  const tutorName = people.find(p => p.id === data.tutorId)?.name || 'Your tutor', studentName = people.find(p => p.id === data.studentId)?.name || 'Your child';
  const note = `This invite expires in ${settings.INVITE_TTL_DAYS} days.`, actionUrl = `${settings.APP_URL}/invite/${raw}`, name = data.name || undefined;
  await queueAddress(data.email.toLowerCase(), parent ? 'parent_consent' : 'student_invite', parent
    ? { title: 'Your consent is needed', body: `${studentName} wants to join ${businessName()} for lessons with ${tutorName}. As their parent or guardian, please review the invitation, give your consent and set up your account.`, actionLabel: 'Review request', actionUrl, note: `${note} If you don’t know this student, you can ignore this email.`, name }
    : { title: `You’re invited to ${businessName()}`, body: `${tutorName} has invited you to join ${businessName()} as a student. Set up your account to book lessons, message your tutor and use your whiteboards.`, actionLabel: 'Accept invite', actionUrl, note, name }, database);
  return { expiresAt };
}
// With several tutors, a tutor only sees parents linked to their own students.
async function tutorParents(tutorId: string) {
  const students = db.select({ id: pairs.studentId }).from(pairs).where(eq(pairs.tutorId, tutorId));
  return db.selectDistinct({ user: users }).from(users).innerJoin(guardians, eq(guardians.parentId, users.id)).where(and(eq(users.role, 'parent'), isNull(guardians.revokedAt), inArray(guardians.studentId, students))).then(rows => rows.map(r => r.user));
}
async function inviteByToken(raw: string, kind: 'student' | 'parent' | 'reset', database: Db = db) {
  const [invite] = await database.select().from(invites).where(and(eq(invites.tokenHash, digest(raw)), eq(invites.kind, kind), isNull(invites.usedAt), gt(invites.expiresAt, new Date()))).for('update');
  if (!invite) return fail(410, 'This link has expired or has already been used');
  return invite;
}
/** Emails a single-use password link. Existing passwords and sessions stay valid until it is used. */
export async function queueReset(user: { id: string }, database: Db = db, options: { setup?: boolean } = {}): Promise<void> {
  if (database === db) return db.transaction(tx => queueReset(user, tx, options));
  // All recovery operations lock the account before its tokens, including email changes and completion.
  const [account] = await database.select().from(users).where(eq(users.id, user.id)).for('update');
  if (!account || account.status === 'disabled') return;
  const raw = token(), expiresAt = new Date(Date.now() + (options.setup ? settings.ADMIN_SETUP_TTL_DAYS * DAY : settings.RESET_TTL_MIN * 60_000));
  const expiry = options.setup ? `in ${settings.ADMIN_SETUP_TTL_DAYS} days` : `in ${settings.RESET_TTL_MIN} minutes`;
  await database.insert(invites).values({ kind: 'reset', resetUserId: account.id, email: account.email, tokenHash: digest(raw), expiresAt });
  await queueEmail(user.id, options.setup ? 'account_setup' : 'password_reset', options.setup
    ? { title: 'Finish setting up your account', body: `Your ${businessName()} tutor account is almost ready. Choose a password to get started.`, actionLabel: 'Set up account', actionUrl: `${settings.APP_URL}/reset-password/${raw}`, note: `This link can be used once and expires ${expiry}.` }
    : { title: 'Reset your password', body: 'We received a request to reset your password.', actionLabel: 'Reset password', actionUrl: `${settings.APP_URL}/reset-password/${raw}`, note: `This link can be used once and expires ${expiry}. If you didn’t ask for this, you can ignore this email; your password stays the same.` }, {}, database);
}
/** Profile changes shared by self-service, tutor and administrator edits; recalculates parent gating from date of birth. */
export async function updateUser(database: Db, userId: string, input: { name?: string; email?: string; timezone?: string; dateOfBirth?: string; status?: 'active' | 'disabled' }) {
  if (input.dateOfBirth && new Date(input.dateOfBirth) > new Date()) fail(400, 'Invalid date of birth');
  if (input.timezone) { try { new Intl.DateTimeFormat('en', { timeZone: input.timezone }); } catch { fail(400, 'Invalid timezone'); } }
  const [current] = await database.select().from(users).where(eq(users.id, userId)).for('update'); if (!current) return fail(404, 'Account not found');
  const email = input.email?.toLowerCase(), disabled = (input.status ?? current.status) === 'disabled';
  let status = current.status;
  if (input.status === 'disabled') status = 'disabled';
  if ((input.dateOfBirth || input.status === 'active') && !disabled) {
    const dateOfBirth = input.dateOfBirth ?? current.dateOfBirth;
    const [guardian] = current.role === 'student' && dateOfBirth ? await database.select().from(guardians).where(and(eq(guardians.studentId, userId), isNull(guardians.revokedAt))) : [];
    status = current.role === 'student' && dateOfBirth && ageAt(dateOfBirth, new Date(), settings.DEFAULT_TIMEZONE) < settings.ADULT_AGE && !guardian ? 'pending_parent' : 'active';
  }
  const [updated] = await database.update(users).set({ ...input, ...(email ? { email } : {}), status, ...(input.dateOfBirth ? { birthdayNotifiedAt: null } : {}) }).where(eq(users.id, userId)).returning();
  // Re-enabling an account or restoring an old address must not revive earlier recovery links.
  if (status === 'disabled' || (email && email !== current.email)) {
    await database.delete(sessions).where(eq(sessions.userId, userId));
    await database.update(invites).set({ usedAt: new Date() }).where(and(eq(invites.kind, 'reset'), eq(invites.resetUserId, userId), isNull(invites.usedAt)));
  }
  return { before: current, user: updated! };
}
export async function accountRoutes(app: FastifyInstance) {
  const rateLimit = authRateLimit;
  app.post('/api/invites', async req => {
    tutor(req.user); const input = inviteInputSchema.parse(req.body);
    if (input.studentId) { const [pair] = await db.select().from(pairs).where(and(eq(pairs.studentId, input.studentId), eq(pairs.tutorId, req.user.id))); if (!pair) fail(403, 'Student not found'); }
    if (input.parentId && !(await tutorParents(req.user.id)).some(p => p.id === input.parentId)) fail(400, 'Parent account not found');
    return makeInvite({ ...input, tutorId: req.user.id });
  });
  app.get('/api/invites/:token', async req => {
    const raw = z.string().min(32).parse((req.params as { token: string }).token);
    const [invite] = await db.select().from(invites).where(and(eq(invites.tokenHash, digest(raw)), isNull(invites.usedAt), gt(invites.expiresAt, new Date())));
    if (!invite || invite.kind === 'reset') return fail(410, 'This invitation has expired or has already been used');
    const [child] = invite.studentId ? await db.select({ name: users.name }).from(users).where(eq(users.id, invite.studentId)) : [];
    const [parent] = invite.parentId ? await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, invite.parentId)) : [];
    const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, invite.email));
    return { kind: invite.kind, email: invite.email, name: invite.name, childName: child?.name ?? null, parent: parent ?? null, existingAccount: !!existing, expiresAt: invite.expiresAt };
  });
  app.post('/api/invites/accept', { config: { rateLimit } }, async (req, reply) => {
    const input = inviteAcceptSchema.parse(req.body); checkPassword(input.password);
    if (new Date(input.dateOfBirth) > new Date()) fail(400, 'Enter your date of birth');
    const underAge = ageAt(input.dateOfBirth, new Date(), settings.DEFAULT_TIMEZONE) < settings.ADULT_AGE;
    if (underAge && (!input.parentName?.trim() || !input.parentEmail)) fail(400, 'A parent’s name and email are required');
    const hash = await passwordHash(input.password);
    const user = await db.transaction(async tx => {
      const invite = await inviteByToken(input.token, 'student', tx);
      if (!invite.tutorId) return fail(410, 'The tutor invitation is no longer valid');
      if (underAge && input.parentEmail!.toLowerCase() === invite.email) fail(400, 'Your parent needs a different email address');
      const [user] = await tx.insert(users).values({ email: invite.email, name: input.name, role: 'student', dateOfBirth: input.dateOfBirth, passwordHash: hash, status: underAge ? 'pending_parent' : 'active' }).returning();
      const [pair] = await tx.insert(pairs).values({ studentId: user!.id, tutorId: invite.tutorId }).returning();
      await tx.insert(threads).values({ pairId: pair!.id, kind: 'student_tutor' });
      await tx.insert(boards).values({ pairId: pair!.id, title: 'Whiteboard', kind: 'whiteboard', sortOrder: 0 });
      await acceptLegal(user!.id, req.ip, null, input.versions, tx);
      await tx.update(invites).set({ usedAt: new Date() }).where(eq(invites.id, invite.id));
      if (underAge) await makeInvite({ kind: 'parent', studentId: user!.id, tutorId: invite.tutorId, email: input.parentEmail!, name: input.parentName! }, tx);
      return user!;
    });
    return createSession(user, reply);
  });
  // Held for an administrator. The reply is the same whether or not the address has an account, so it cannot be used to find accounts.
  app.post('/api/register', { config: { rateLimit } }, async req => {
    if (!settings.SELF_REGISTRATION) return fail(404, 'Registration is closed');
    const input = registerSchema.parse(req.body), email = input.email.toLowerCase(); checkPassword(input.password);
    if (new Date(input.dateOfBirth) > new Date()) fail(400, 'Enter a valid date of birth');
    const underAge = ageAt(input.dateOfBirth, new Date(), settings.DEFAULT_TIMEZONE) < settings.ADULT_AGE;
    if (underAge && (!input.parentName || !input.parentEmail)) fail(400, 'A parent’s name and email are required');
    if (underAge && input.parentEmail!.toLowerCase() === email) fail(400, 'The parent needs a different email address');
    const documents = await currentLegal();
    if (documents.length !== 2 || documents.some(d => input.versions[d.kind] !== d.version)) fail(409, 'The terms have changed. Please review the current version.');
    const hash = await passwordHash(input.password);
    await db.transaction(async tx => {
      if ((await tx.select({ id: users.id }).from(users).where(eq(users.email, email))).length) return;
      const [request] = await tx.insert(registrations).values({ name: input.name, email, dateOfBirth: input.dateOfBirth, passwordHash: hash, versions: input.versions, ip: req.ip, ...(underAge ? { parentName: input.parentName, parentEmail: input.parentEmail!.toLowerCase() } : {}) }).onConflictDoNothing().returning();
      if (!request) return;
      const mail = { title: 'New registration request', body: `${input.name} (${email}) has asked to join ${businessName()} as a student${underAge ? ` under ${settings.ADULT_AGE}. Parent or guardian: ${input.parentName} (${input.parentEmail})` : ''}.`, actionLabel: 'Review request', actionUrl: `${settings.APP_URL}/admin/people` };
      const admins = await tx.select({ id: users.id }).from(users).where(and(eq(users.role, 'admin'), eq(users.status, 'active')));
      for (const admin of admins) await queueEmail(admin.id, 'registration_request', mail, {}, tx);
      if (!admins.length) await queueAddress(settings.CONTACT_EMAIL, 'registration_request', mail, tx);
    });
    return { ok: true };
  });
  app.post('/api/guardians/accept', { config: { rateLimit } }, async (req, reply) => {
    const input = guardianAcceptSchema.parse(req.body);
    if (input.password) checkPassword(input.password);
    const hash = input.password ? await passwordHash(input.password) : null;
    const parent = await db.transaction(async tx => {
      const invite = await inviteByToken(input.token, 'parent', tx);
      const [existing] = await tx.select().from(users).where(eq(users.email, invite.email));
      if (existing && (req.user?.id !== existing.id || existing.role !== 'parent')) return fail(403, 'Sign in with the invited parent account first');
      if (!existing && !hash) return fail(400, 'Choose a password for your parent account');
      const user = existing ?? (await tx.insert(users).values({ role: 'parent', name: input.name, email: invite.email, passwordHash: hash! }).returning())[0]!;
      const documents = await acceptLegal(user.id, req.ip, invite.studentId, input.versions, tx);
      if (invite.studentId) {
        // Lock the child to enforce the guardian limit under concurrent acceptances.
        await tx.select().from(users).where(eq(users.id, invite.studentId)).for('update');
        const links = await tx.select().from(guardians).where(and(eq(guardians.studentId, invite.studentId), isNull(guardians.revokedAt)));
        if (!links.some(l => l.parentId === user.id) && links.length >= settings.MAX_GUARDIANS) fail(409, 'This child already has the maximum number of linked parents');
        await tx.insert(guardians).values({ parentId: user.id, studentId: invite.studentId, consentedAt: new Date(), termsVersion: documents.find(d => d.kind === 'terms')!.version, consentIp: req.ip }).onConflictDoUpdate({ target: [guardians.parentId, guardians.studentId], set: { consentedAt: new Date(), revokedAt: null, consentIp: req.ip, allowBookingConfirmation: false } });
        await tx.update(users).set({ status: 'active' }).where(and(eq(users.id, invite.studentId), eq(users.status, 'pending_parent')));
        const childPairs = await tx.select().from(pairs).where(eq(pairs.studentId, invite.studentId));
        for (const pair of childPairs) await tx.insert(threads).values({ pairId: pair.id, kind: 'parent_tutor', parentId: user.id }).onConflictDoNothing();
        await queueEmail(invite.studentId, 'parent_accepted', { title: 'Parent consent confirmed', body: 'Your parent or guardian has given their consent. You can now request lessons, message your tutor and open your whiteboards.', actionLabel: 'Get started', actionUrl: settings.APP_URL }, {}, tx);
      }
      await tx.update(invites).set({ usedAt: new Date() }).where(eq(invites.id, invite.id));
      return user;
    });
    return createSession(parent, reply);
  });
  app.get('/api/parent-invite', async req => {
    if (req.user.status !== 'pending_parent') return null;
    const [invite] = await db.select({ name: invites.name, email: invites.email, expiresAt: invites.expiresAt }).from(invites).where(and(eq(invites.studentId, req.user.id), eq(invites.kind, 'parent'), isNull(invites.usedAt))).orderBy(invites.createdAt);
    return invite ?? null;
  });
  app.post('/api/parent-invite', { config: { rateLimit } }, async req => {
    if (req.user.status !== 'pending_parent') return fail(403, 'Parent consent is already complete');
    const input = parentInviteSchema.parse(req.body); if (input.email.toLowerCase() === req.user.email) fail(400, 'Your parent needs a different email address');
    return db.transaction(async tx => {
      await tx.select().from(users).where(eq(users.id, req.user.id)).for('update');
      const [pair] = await tx.select().from(pairs).where(eq(pairs.studentId, req.user.id));
      await tx.update(invites).set({ usedAt: new Date() }).where(and(eq(invites.studentId, req.user.id), eq(invites.kind, 'parent'), isNull(invites.usedAt)));
      return makeInvite({ kind: 'parent', studentId: req.user.id, tutorId: pair?.tutorId, ...input }, tx);
    });
  });
  app.post('/api/auth/reset', { config: { rateLimit } }, async req => {
    const { email } = resetInputSchema.parse(req.body);
    const [user] = await db.select().from(users).where(eq(users.email, email.toLowerCase()));
    if (user && user.status !== 'disabled') await db.transaction(tx => queueReset(user, tx));
    return { ok: true };
  });
  app.post('/api/auth/reset/complete', { config: { rateLimit } }, async req => {
    const input = resetCompleteSchema.parse(req.body); checkPassword(input.password); const hash = await passwordHash(input.password);
    await db.transaction(async tx => {
      // The first lookup only identifies the account to lock. Revalidate the token after taking that lock.
      const [candidate] = await tx.select({ userId: invites.resetUserId }).from(invites).where(and(eq(invites.tokenHash, digest(input.token)), eq(invites.kind, 'reset')));
      if (!candidate?.userId) return fail(410, 'This link has expired or has already been used');
      const [user] = await tx.select().from(users).where(eq(users.id, candidate.userId)).for('update');
      if (!user || user.status === 'disabled') return fail(410, 'This link has expired or has already been used');
      const invite = await inviteByToken(input.token, 'reset', tx);
      if (invite.resetUserId !== user.id || invite.email !== user.email) return fail(410, 'This link has expired or has already been used');
      await tx.update(users).set({ passwordHash: hash }).where(eq(users.id, user.id));
      await tx.delete(sessions).where(eq(sessions.userId, user.id));
      await tx.update(invites).set({ usedAt: new Date() }).where(and(eq(invites.resetUserId, user.id), eq(invites.kind, 'reset'), isNull(invites.usedAt)));
      await queueEmail(user.id, 'password_changed', { title: 'Your password was changed', body: 'The password for your account was just changed.\n\nIf this wasn’t you, reset your password now and contact your tutor.', actionLabel: 'Reset my password', actionUrl: `${settings.APP_URL}/forgot-password`, note: 'If this was you, no action is needed.' }, {}, tx);
    }); return { ok: true };
  });
  app.post('/api/students/:id/reset-link', { config: { rateLimit } }, async req => {
    tutor(req.user); const studentId = id.parse((req.params as { id: string }).id);
    const [pair] = await db.select().from(pairs).where(and(eq(pairs.studentId, studentId), eq(pairs.tutorId, req.user.id))); if (!pair) return fail(403, 'Student not found');
    return db.transaction(async tx => {
      const [user] = await tx.select().from(users).where(eq(users.id, studentId)).for('update');
      if (!user || user.role !== 'student') return fail(404, 'Student not found');
      if (user.status === 'disabled') fail(409, 'Re-enable this account before sending a password reset');
      await queueReset(user, tx);
      return { ok: true };
    });
  });
  app.patch('/api/users/:id', async req => {
    const userId = id.parse((req.params as { id: string }).id), input = profileUpdateSchema.parse(req.body);
    if (userId !== req.user.id) { tutor(req.user); const [pair] = await db.select().from(pairs).where(and(eq(pairs.studentId, userId), eq(pairs.tutorId, req.user.id))); if (!pair) return fail(403, 'Student not found'); }
    if (input.dateOfBirth) tutor(req.user);
    return db.transaction(async tx => safeUser((await updateUser(tx, userId, input)).user));
  });
  app.get('/api/parents', async req => { tutor(req.user); return (await tutorParents(req.user.id)).map(safeUser); });
  app.get('/api/pairs/:id/guardians', async req => { const pairId = id.parse((req.params as { id: string }).id); const { pair } = await pairAccess(req.user, pairId); return db.select({ id: guardians.id, parentId: users.id, name: users.name, email: users.email, consentedAt: guardians.consentedAt }).from(guardians).innerJoin(users, eq(users.id, guardians.parentId)).where(and(eq(guardians.studentId, pair.studentId), isNull(guardians.revokedAt))); });
  app.delete('/api/guardians/:id', async req => {
    const guardianId = id.parse((req.params as { id: string }).id); const [link] = await db.select().from(guardians).where(eq(guardians.id, guardianId));
    if (!link || req.user.id !== link.studentId || !req.user.dateOfBirth || ageAt(req.user.dateOfBirth, new Date(), settings.DEFAULT_TIMEZONE) < settings.ADULT_AGE) return fail(403, 'Only an adult student can remove parent access');
    await db.transaction(async tx => { await tx.update(guardians).set({ revokedAt: new Date() }).where(eq(guardians.id, guardianId)); await queueEmail(link.parentId, 'parent_removed', { title: 'Parent link removed', body: `${req.user.name} has removed your parent access to their ${businessName()} account. You can no longer see their lessons or messages.`, note: 'If you didn’t expect this, reply to this email.' }, {}, tx); });
    return { ok: true };
  });
}
