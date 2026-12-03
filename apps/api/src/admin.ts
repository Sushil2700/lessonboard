import type { FastifyInstance } from 'fastify';
import { existsSync, readdirSync } from 'node:fs';
import { open, readFile, statfs } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { and, desc, eq, ilike, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { RoomServiceClient } from 'livekit-server-sdk';
import { adminAnnouncementSchema, adminAssignSchema, adminEmailQuerySchema, adminLogQuerySchema, adminTutorSchema, adminUserUpdateSchema, audienceSchema, id, registrationApproveSchema, type User } from '@lessonboard/shared';
import { ageAt } from '@lessonboard/shared/policy';
import { db, type Db } from './db.js';
import { adminAudit, boards, bookings, calculators, emailOutbox, guardians, messages, pairs, registrations, sessions, threads, users, yjsDocuments } from './schema.js';
import { settings } from './config.js';
import { admin, fail } from './access.js';
import { passwordHash, safeUser, token } from './auth.js';
import { makeInvite, queueReset, updateUser } from './accounts.js';
import { businessName, hideToken, queueAddress, queueEmail, renderEmail } from './email.js';
import { acceptLegal, currentLegal } from './legal.js';

type Audience = z.infer<typeof audienceSchema>;
const rows = <T>(result: { rows: unknown[] }) => result.rows as T[];
const audit = (database: Db, actor: User, action: string, targetId: string | null, details: Record<string, unknown> = {}) =>
  database.insert(adminAudit).values({ actorId: actor.id, action, targetId, details }).returning().then(r => r[0]!);
const audienceFilter = (audience: Audience) => audience !== 'all' ? eq(users.role, audience) : undefined;
// Invitations and receipts are addressed by email only; match them to the account using that address.
const recipient = or(eq(users.id, emailOutbox.userId), and(isNull(emailOutbox.userId), eq(users.email, emailOutbox.toAddress)));
// A pending email that has already failed once is waiting to retry.
const emailState = sql<string>`case when ${emailOutbox.status} = 'pending' and ${emailOutbox.lastError} is not null then 'retrying' else ${emailOutbox.status} end`;
const param = (req: { params: unknown }) => id.parse((req.params as { id: string }).id);

/** Same records an invitation creates, so an assigned student sees the tutor everywhere at once. */
async function assign(database: Db, tutorId: string, studentId: string) {
  const people = await database.select().from(users).where(inArray(users.id, [tutorId, studentId]));
  if (people.find(u => u.id === tutorId)?.role !== 'tutor') fail(400, 'Choose a tutor account');
  if (people.find(u => u.id === studentId)?.role !== 'student') fail(400, 'Choose a student account');
  const [pair] = await database.insert(pairs).values({ tutorId, studentId }).onConflictDoNothing().returning();
  if (!pair) return fail(409, 'This student is already assigned to that tutor');
  await database.insert(threads).values({ pairId: pair.id, kind: 'student_tutor' });
  await database.insert(boards).values({ pairId: pair.id, title: 'Whiteboard', kind: 'whiteboard', sortOrder: 0 });
  const links = await database.select({ parentId: guardians.parentId }).from(guardians).where(and(eq(guardians.studentId, studentId), isNull(guardians.revokedAt)));
  if (links.length) await database.insert(threads).values(links.map(l => ({ pairId: pair.id, kind: 'parent_tutor' as const, parentId: l.parentId }))).onConflictDoNothing();
  return pair;
}

async function tail(file: string, maxBytes = 1_048_576) {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat(), length = Math.min(size, maxBytes), buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n').filter(Boolean);
    if (length < size) lines.shift(); // The first line is probably cut.
    return lines;
  } finally { await handle.close(); }
}
const levels: Record<number, string> = { 10: 'trace', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'fatal' };
function parseLog(line: string) {
  try {
    const { level, time, msg, message, service: _service, pid: _pid, hostname: _host, ...fields } = JSON.parse(line) as Record<string, unknown>;
    return { time: new Date(time as string | number).toISOString(), level: typeof level === 'number' ? levels[level] ?? String(level) : typeof level === 'string' ? level : 'info', message: String(msg ?? message ?? ''), fields };
  } catch { return { time: null, level: 'info', message: line.slice(0, 2000), fields: {} }; }
}
export async function readLogs(service: 'api' | 'sync' | 'worker', level: 'all' | 'warn' | 'error', limit = settings.ADMIN_LOG_LINES) {
  if (!existsSync(settings.LOG_PATH)) return { available: false, entries: [] };
  const names = readdirSync(settings.LOG_PATH).filter(f => new RegExp(`^${service}-\\d{4}-\\d{2}-\\d{2}\\.log$`).test(f)).sort().reverse();
  const minimum = level === 'error' ? 2 : level === 'warn' ? 1 : 0, rank = (l: string) => ['error', 'fatal'].includes(l) ? 2 : l === 'warn' ? 1 : 0;
  const entries: ReturnType<typeof parseLog>[] = [];
  for (const name of names) {
    entries.push(...(await tail(join(settings.LOG_PATH, name))).map(parseLog).filter(e => rank(e.level) >= minimum).reverse());
    if (entries.length >= limit) break;
  }
  return { available: names.length > 0, entries: entries.slice(0, limit) };
}

async function networkCounters() {
  try {
    return (await readFile('/proc/net/dev', 'utf8')).split('\n').slice(2).filter(Boolean).map(line => {
      const [name, data] = line.split(':'), values = data!.trim().split(/\s+/).map(Number);
      return { name: name!.trim(), rxBytes: values[0]!, rxPackets: values[1]!, txBytes: values[8]!, txPackets: values[9]! };
    });
  } catch { return []; }
}
const rooms = new RoomServiceClient(settings.LIVEKIT_INTERNAL_URL, settings.LIVEKIT_API_KEY, settings.LIVEKIT_API_SECRET);
async function liveRooms() {
  try { return (await Promise.race([rooms.listRooms(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000))])).map(r => ({ name: r.name, participants: r.numParticipants })); }
  catch { return null; }
}

export async function adminStats(months: number, now = new Date()) {
  const from = new Date(now); from.setUTCMonth(from.getUTCMonth() - months);
  const tz = settings.DEFAULT_TIMEZONE;
  const [people, bookingCounts, tracking] = await Promise.all([
    db.select({ role: users.role, status: users.status, count: sql<number>`count(*)::int` }).from(users).groupBy(users.role, users.status),
    db.select({ status: bookings.status, count: sql<number>`count(*)::int` }).from(bookings).where(sql`${bookings.startAt} >= ${from}`).groupBy(bookings.status),
    db.select({ at: adminAudit.createdAt }).from(adminAudit).where(eq(adminAudit.action, 'attendance_tracking_started')).limit(1),
  ]);
  // Join records exist only from the migration that added them; earlier lessons are not counted as missed.
  const since = new Date(Math.max(from.getTime(), tracking[0]?.at.getTime() ?? now.getTime()));
  const attendance = (group: 'tutor' | 'student') => db.execute(sql`
    select ${sql.raw(group === 'tutor' ? 'b.tutor_id' : 'p.student_id')} as "userId", u.name, count(*)::int as lessons,
      count(t.user_id)::int as "tutorJoined", count(s.user_id)::int as "studentJoined",
      count(*) filter (where b.status = 'completed')::int as completed
    from bookings b join pairs p on p.id = b.pair_id join users u on u.id = ${sql.raw(group === 'tutor' ? 'b.tutor_id' : 'p.student_id')}
    left join lesson_attendance t on t.booking_id = b.id and t.user_id = b.tutor_id
    left join lesson_attendance s on s.booking_id = b.id and s.user_id = p.student_id
    where b.status in ('confirmed', 'completed') and b.start_at >= ${since} and b.end_at < ${now}
    group by 1, 2 order by 2`).then(r => rows<{ userId: string; name: string; lessons: number; tutorJoined: number; studentJoined: number; completed: number }>(r));
  const revenue = (by: 'month' | 'tutor') => db.execute(sql`
    select ${by === 'month' ? sql`to_char(date_trunc('month', p.paid_at at time zone ${tz}), 'YYYY-MM')` : sql`coalesce(u.name, 'Unlinked payment')`} as "key",
      (p.stripe_payment_intent like 'pi_simulated_%') as simulated, ${by === 'tutor' ? sql`coalesce(b.tutor_id, i.tutor_id)` : sql`null::uuid`} as "tutorId", count(*)::int as payments,
      sum(p.amount_minor)::int as gross, coalesce(sum(r.refunded), 0)::int as refunded, sum(p.vat_minor)::int as vat
    from payments p
    left join (select payment_id, sum(amount_minor) as refunded from refunds where status = 'succeeded' group by payment_id) r on r.payment_id = p.id
    left join bookings b on b.id = p.booking_id left join invoices i on i.id = p.invoice_id left join users u on u.id = coalesce(b.tutor_id, i.tutor_id)
    where p.paid_at >= ${from} group by 1, 2, 3 order by 1`).then(r => rows<{ key: string; simulated: boolean; tutorId: string | null; payments: number; gross: number; refunded: number; vat: number }>(r));
  const [byTutor, byStudent, byMonth, revenueByTutor] = await Promise.all([attendance('tutor'), attendance('student'), revenue('month'), revenue('tutor')]);
  const total = (simulated: boolean) => byMonth.filter(r => r.simulated === simulated).reduce((t, r) => ({ payments: t.payments + r.payments, gross: t.gross + r.gross, refunded: t.refunded + r.refunded, net: t.net + r.gross - r.refunded }), { payments: 0, gross: 0, refunded: 0, net: 0 });
  return { from, attendanceSince: since, people, bookings: bookingCounts, attendance: { byTutor, byStudent }, revenue: { real: total(false), test: total(true), byMonth, byTutor: revenueByTutor } };
}

export async function adminRoutes(app: FastifyInstance) {
  // Registered as an encapsulated plugin, so this guard is bound to these routes whatever the request URL spelling.
  app.addHook('preHandler', async req => admin(req.user));

  app.get('/api/admin/users', async () => {
    const [people, assignments, links] = await Promise.all([
      db.select().from(users).orderBy(users.role, users.name),
      db.select({ id: pairs.id, tutorId: pairs.tutorId, studentId: pairs.studentId, createdAt: pairs.createdAt }).from(pairs),
      db.select({ parentId: guardians.parentId, studentId: guardians.studentId }).from(guardians).where(isNull(guardians.revokedAt)),
    ]);
    return { users: people.map(u => ({ ...safeUser(u), createdAt: u.createdAt })), pairs: assignments, guardians: links };
  });
  app.post('/api/admin/tutors', async req => {
    const input = adminTutorSchema.parse(req.body), hash = await passwordHash(token()); // Unusable until the set-up link is followed.
    return db.transaction(async tx => {
      const [user] = await tx.insert(users).values({ role: 'tutor', name: input.name, email: input.email.toLowerCase(), passwordHash: hash }).returning();
      await queueReset(user!, tx, { setup: true }); await audit(tx, req.user, 'tutor_created', user!.id);
      return safeUser(user!);
    });
  });
  app.patch('/api/admin/users/:id', async req => {
    const userId = param(req), input = adminUserUpdateSchema.parse(req.body);
    return db.transaction(async tx => {
      const [target] = await tx.select({ role: users.role }).from(users).where(eq(users.id, userId)); if (!target) return fail(404, 'Account not found');
      if (target.role === 'admin') fail(403, 'Administrator accounts are managed directly in the database');
      if (input.dateOfBirth && target.role !== 'student') fail(400, 'Only students have a date of birth');
      const { before, user } = await updateUser(tx, userId, input);
      await audit(tx, req.user, 'user_updated', userId, { fields: Object.keys(input), ...(input.email && input.email.toLowerCase() !== before.email ? { previousEmail: before.email } : {}), ...(before.status !== user.status ? { status: [before.status, user.status] } : {}) });
      return safeUser(user);
    });
  });
  app.post('/api/admin/pairs', async req => {
    const { tutorId, studentId } = adminAssignSchema.parse(req.body);
    return db.transaction(async tx => { const pair = await assign(tx, tutorId, studentId); await audit(tx, req.user, 'student_assigned', studentId, { tutorId, pairId: pair.id }); return pair; });
  });
  app.delete('/api/admin/pairs/:id', async req => {
    const pairId = param(req);
    return db.transaction(async tx => {
      const [pair] = await tx.select().from(pairs).where(eq(pairs.id, pairId)).for('update'); if (!pair) return fail(404, 'Assignment not found');
      // Pairs cascade to bookings, boards and messages; only an unused assignment may be removed.
      const [used] = await tx.execute(sql`select 1 from bookings where pair_id = ${pairId}
        union all select 1 from files where pair_id = ${pairId}
        union all select 1 from ${messages} m join ${threads} t on t.id = m.thread_id where t.pair_id = ${pairId}
        union all select 1 from ${calculators} where pair_id = ${pairId}
        union all select 1 from ${yjsDocuments} y join ${boards} b on b.id = y.name where b.pair_id = ${pairId} limit 1`).then(r => r.rows);
      if (used) fail(409, 'This assignment has lessons, messages, files or board content, so it cannot be removed. Assign the student to another tutor instead.');
      await tx.delete(pairs).where(eq(pairs.id, pairId)); await audit(tx, req.user, 'student_unassigned', pair.studentId, { tutorId: pair.tutorId });
      return { ok: true };
    });
  });
  app.get('/api/admin/registrations', async () => db.select({ id: registrations.id, name: registrations.name, email: registrations.email, dateOfBirth: registrations.dateOfBirth, parentName: registrations.parentName, parentEmail: registrations.parentEmail, createdAt: registrations.createdAt }).from(registrations).orderBy(registrations.createdAt));
  // Approval creates the account the applicant asked for, with the terms they agreed to when they applied.
  app.post('/api/admin/registrations/:id/approve', async req => {
    const { tutorId } = registrationApproveSchema.parse(req.body);
    return db.transaction(async tx => {
      const [request] = await tx.select().from(registrations).where(eq(registrations.id, param(req))).for('update'); if (!request) return fail(404, 'This request has already been handled');
      if ((await tx.select({ id: users.id }).from(users).where(eq(users.email, request.email))).length) fail(409, 'An account with this email already exists. Decline this request.');
      const underAge = ageAt(request.dateOfBirth, new Date(), settings.DEFAULT_TIMEZONE) < settings.ADULT_AGE;
      const [user] = await tx.insert(users).values({ role: 'student', name: request.name, email: request.email, dateOfBirth: request.dateOfBirth, passwordHash: request.passwordHash, status: underAge ? 'pending_parent' : 'active' }).returning();
      // If the terms changed since the request, the student is asked to accept the new version at first sign-in.
      if ((await currentLegal(tx)).every(d => request.versions[d.kind] === d.version)) await acceptLegal(user!.id, request.ip, null, request.versions, tx, request.createdAt);
      if (tutorId) await assign(tx, tutorId, user!.id);
      if (underAge && request.parentEmail) await makeInvite({ kind: 'parent', studentId: user!.id, tutorId, email: request.parentEmail, name: request.parentName ?? '' }, tx);
      await tx.delete(registrations).where(eq(registrations.id, request.id));
      await queueEmail(user!.id, 'registration_approved', { title: 'Your registration is approved', body: underAge ? `Your ${businessName()} account is ready. We’ve emailed ${request.parentName} to give their consent; after that you can request lessons.` : `Your ${businessName()} account is ready. Sign in with the email and password you registered with.`, actionLabel: 'Sign in', actionUrl: settings.APP_URL }, {}, tx);
      await audit(tx, req.user, 'registration_approved', user!.id, { tutorId: tutorId ?? null });
      return safeUser(user!);
    });
  });
  app.post('/api/admin/registrations/:id/decline', async req => db.transaction(async tx => {
    const [request] = await tx.delete(registrations).where(eq(registrations.id, param(req))).returning(); if (!request) return fail(404, 'This request has already been handled');
    await queueAddress(request.email, 'registration_declined', { title: 'Your registration request', body: `Your request to join ${businessName()} was not approved. If you think this is a mistake, contact ${settings.CONTACT_EMAIL}.`, name: request.name }, tx);
    await audit(tx, req.user, 'registration_declined', null);
    return { ok: true };
  }));
  // Resets go to one person at a time, as normal account mail with the usual link lifetime.
  app.post('/api/admin/users/:id/reset', async req => {
    const userId = param(req);
    return db.transaction(async tx => {
      const [target] = await tx.select().from(users).where(eq(users.id, userId)).for('update'); if (!target) return fail(404, 'Account not found');
      if (target.role === 'admin') fail(403, 'Administrator accounts are managed directly in the database');
      if (target.status === 'disabled') fail(409, 'Re-enable this account before sending a password reset');
      await queueReset(target, tx); await audit(tx, req.user, 'password_reset_sent', userId);
      return { email: target.email, expiresInMin: settings.RESET_TTL_MIN };
    });
  });
  app.post('/api/admin/announcements', async req => {
    const input = adminAnnouncementSchema.parse(req.body);
    if (input.body.length > settings.ADMIN_ANNOUNCEMENT_MAX_CHARS) fail(400, `Keep the message under ${settings.ADMIN_ANNOUNCEMENT_MAX_CHARS} characters`);
    return db.transaction(async tx => {
      const recipients = await tx.select({ id: users.id, email: users.email, name: users.name }).from(users).where(and(eq(users.status, 'active'), audienceFilter(input.audience)));
      const entry = await audit(tx, req.user, 'announcement_sent', null, { audience: input.audience, subject: input.subject, count: recipients.length });
      if (recipients.length) await tx.insert(emailOutbox).values(recipients.map(r => ({ userId: r.id, toAddress: r.email, template: 'announcement', category: 'announcement', dedupeKey: `announcement:${entry.id}:${r.id}`, data: { title: input.subject, body: input.body, name: r.name } }))).onConflictDoNothing();
      return { queued: recipients.length, perHour: settings.MAIL_MAX_PER_HOUR };
    });
  });
  app.get('/api/admin/emails', async req => {
    const { status, search, page } = adminEmailQuerySchema.parse(req.query), size = settings.ADMIN_EMAIL_PAGE_SIZE, term = `%${search.replace(/[\\%_]/g, c => `\\${c}`)}%`;
    const state = status === 'all' ? undefined : status === 'retrying' ? and(eq(emailOutbox.status, 'pending'), isNotNull(emailOutbox.lastError))
      : status === 'pending' ? and(eq(emailOutbox.status, 'pending'), isNull(emailOutbox.lastError)) : eq(emailOutbox.status, status);
    const [list, counts] = await Promise.all([
      db.select({ id: emailOutbox.id, toAddress: emailOutbox.toAddress, userName: users.name, role: users.role, template: emailOutbox.template, category: emailOutbox.category, status: emailState, attempts: emailOutbox.attempts, lastError: emailOutbox.lastError, subject: sql<string>`${emailOutbox.data}->>'title'`, createdAt: emailOutbox.createdAt, sentAt: emailOutbox.sentAt })
        .from(emailOutbox).leftJoin(users, recipient).where(and(state, search ? or(ilike(emailOutbox.toAddress, term), ilike(users.name, term), sql`${emailOutbox.data}->>'title' ilike ${term}`) : undefined))
        .orderBy(desc(emailOutbox.createdAt), desc(emailOutbox.id)).limit(size + 1).offset((page - 1) * size),
      db.select({ status: emailState, count: sql<number>`count(*)::int` }).from(emailOutbox).groupBy(emailState),
    ]);
    return { emails: list.slice(0, size), hasMore: list.length > size, page, counts };
  });
  app.get('/api/admin/emails/:id', async req => {
    const [row] = await db.select({ mail: emailOutbox, userName: users.name, role: users.role, status: emailState }).from(emailOutbox).leftJoin(users, recipient).where(eq(emailOutbox.id, param(req)));
    if (!row) return fail(404, 'Email not found');
    const { data, dedupeKey: _key, status: _status, ...mail } = row.mail, // Nothing is delivered while email is kept in the log, so the administrator passes links on by hand.
      actionUrl = settings.EMAIL_TRANSPORT === 'capture' ? data.actionUrl : hideToken(data.actionUrl), { subject, text } = renderEmail({ ...data, actionUrl });
    return { ...mail, status: row.status, userName: row.userName, role: row.role, subject, text, linkHidden: actionUrl !== data.actionUrl };
  });
  app.get('/api/admin/stats', async req => adminStats(z.object({ months: z.coerce.number().int().min(1).max(60).default(12) }).parse(req.query).months));
  app.get('/api/admin/logs', async req => { const { service, level } = adminLogQuerySchema.parse(req.query); return { production: settings.NODE_ENV === 'production', ...(await readLogs(service, level)) }; });
  app.get('/api/admin/server', async () => {
    const disk = await statfs(existsSync(settings.LOG_PATH) ? settings.LOG_PATH : process.cwd());
    const [database] = rows<{ bytes: string; connections: number }>(await db.execute(sql`select pg_database_size(current_database())::text as bytes, (select count(*) from pg_stat_activity where datname = current_database())::int as connections`));
    const [outbox, active, network, calls] = await Promise.all([
      db.select({ status: emailOutbox.status, count: sql<number>`count(*)::int` }).from(emailOutbox).groupBy(emailOutbox.status),
      db.select({ count: sql<number>`count(*)::int` }).from(sessions).where(sql`${sessions.expiresAt} > now()`),
      networkCounters(), liveRooms(),
    ]);
    return {
      time: new Date(), hostname: os.hostname(), platform: `${os.type()} ${os.release()}`, node: process.version, uptimeSeconds: os.uptime(), processUptimeSeconds: process.uptime(),
      cpus: os.cpus().length, loadAverage: os.loadavg(), memory: { total: os.totalmem(), free: os.freemem(), process: process.memoryUsage().rss },
      disk: { total: disk.blocks * disk.bsize, free: disk.bavail * disk.bsize }, database: { bytes: Number(database!.bytes), connections: database!.connections },
      sessions: active[0]!.count, email: outbox, network, calls,
    };
  });
  app.get('/api/admin/audit', async () => db.select({ id: adminAudit.id, action: adminAudit.action, targetId: adminAudit.targetId, details: adminAudit.details, createdAt: adminAudit.createdAt, actor: users.name }).from(adminAudit).leftJoin(users, eq(users.id, adminAudit.actorId)).orderBy(desc(adminAudit.createdAt)).limit(100));
}
