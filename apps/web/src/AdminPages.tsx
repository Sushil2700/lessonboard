import { useDeferredValue, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { money, type User } from '@lessonboard/shared';
import { ageAt } from '@lessonboard/shared/policy';
import { useApp } from './App';
import { api } from './api';
import { formatDate, Page } from './BookingPages';
import { useAction } from './hooks';
import { Link } from 'react-router-dom';
import './admin.css';

type Role = User['role'];
type AdminUser = User & { createdAt: string };
type Directory = { users: AdminUser[]; pairs: { id: string; tutorId: string; studentId: string }[]; guardians: { parentId: string; studentId: string }[] };
type Registration = { id: string; name: string; email: string; dateOfBirth: string; parentName: string | null; parentEmail: string | null; createdAt: string };
type Attendance = { userId: string; name: string; lessons: number; tutorJoined: number; studentJoined: number; completed: number };
type Revenue = { key: string; simulated: boolean; payments: number; gross: number; refunded: number; vat: number };
type Totals = { payments: number; gross: number; refunded: number; net: number };
type Stats = { from: string; attendanceSince: string; people: { role: Role; status: string; count: number }[]; bookings: { status: string; count: number }[]; attendance: { byTutor: Attendance[]; byStudent: Attendance[] }; revenue: { real: Totals; test: Totals; byMonth: Revenue[]; byTutor: Revenue[] } };
type LogEntry = { time: string | null; level: string; message: string; fields: Record<string, unknown> };
type Server = { time: string; hostname: string; platform: string; node: string; uptimeSeconds: number; processUptimeSeconds: number; cpus: number; loadAverage: number[]; memory: { total: number; free: number; process: number }; disk: { total: number; free: number }; database: { bytes: number; connections: number }; sessions: number; email: { status: string; count: number }[]; network: { name: string; rxBytes: number; txBytes: number }[]; calls: { name: string; participants: number }[] | null };
type AuditEntry = { id: string; action: string; targetId: string | null; details: Record<string, unknown>; createdAt: string; actor: string | null };
type EmailStatus = typeof emailStatuses[number][0];
type EmailRow = { id: string; toAddress: string; userName: string | null; role: Role | null; template: string; category: string; status: Exclude<EmailStatus, 'all'>; attempts: number; lastError: string | null; subject: string | null; createdAt: string; sentAt: string | null };
type EmailDetail = Omit<EmailRow, 'subject'> & { userId: string | null; nextAttemptAt: string; subject: string; text: string; linkHidden: boolean };

const audiences = [['all', 'Everyone'], ['tutor', 'Tutors'], ['student', 'Students'], ['parent', 'Parents']] as const;
const emailStatuses = [['all', 'All emails'], ['sent', 'Sent'], ['failed', 'Failed'], ['retrying', 'Retrying'], ['pending', 'Queued'], ['skipped', 'Skipped']] as const;
const statusClass: Partial<Record<EmailStatus, string>> = { sent: 'confirmed', failed: 'failed', retrying: 'requested' };
const statusLabel = (status: EmailStatus) => emailStatuses.find(([value]) => value === status)?.[1] ?? status;
const percent = (part: number, whole: number) => whole ? `${Math.round(part / whole * 100)}%` : '—';
const bytes = (value: number) => { const units = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; } return `${value.toFixed(i ? 1 : 0)} ${units[i]}`; };
const duration = (seconds: number) => { const d = Math.floor(seconds / 86400), h = Math.floor(seconds % 86400 / 3600), m = Math.floor(seconds % 3600 / 60); return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`; };
const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
const useDirectory = () => useQuery({ queryKey: ['admin-users'], queryFn: () => api<Directory>('/admin/users') });
/** One person at a time: the link goes to their own inbox; nobody else sees or chooses the password. */
const sendReset = (userId: string) => api<{ email: string; expiresInMin: number }>(`/admin/users/${userId}/reset`, {}).then(r => `Password reset link emailed to ${r.email}. It expires in ${r.expiresInMin} minutes; their current password works until the link is used.`);

function Table({ head, rows, empty }: { head: string[]; rows: ReactNode[][]; empty: string }) {
  return <div className="admin-table-wrap"><table className="admin-table"><thead><tr>{head.map(h => <th key={h}>{h}</th>)}</tr></thead><tbody>{rows.length ? rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j} data-label={head[j]}>{cell}</td>)}</tr>) : <tr><td colSpan={head.length} className="muted">{empty}</td></tr>}</tbody></table></div>;
}
const Tile = ({ label, value, note }: { label: string; value: ReactNode; note?: string }) => <div className="card admin-tile"><small className="muted">{label}</small><strong>{value}</strong>{note && <small className="muted">{note}</small>}</div>;

export function AdminOverview() {
  const { settings } = useApp(), [months, setMonths] = useState(12);
  const stats = useQuery({ queryKey: ['admin-stats', months], queryFn: () => api<Stats>(`/admin/stats?months=${months}`) });
  const s = stats.data, count = (role: Role) => s?.people.filter(p => p.role === role && p.status !== 'disabled').reduce((n, p) => n + p.count, 0) ?? 0;
  const status = (name: string) => s?.bookings.find(b => b.status === name)?.count ?? 0;
  const attendanceRows = (list: Attendance[], own: 'tutorJoined' | 'studentJoined') => list.map(a => [a.name, a.lessons, `${a[own]} (${percent(a[own], a.lessons)})`, `${a[own === 'tutorJoined' ? 'studentJoined' : 'tutorJoined']} (${percent(a[own === 'tutorJoined' ? 'studentJoined' : 'tutorJoined'], a.lessons)})`, a.completed]);
  return <Page title="Organisation overview" action={<label className="row admin-period">Period<select value={months} onChange={e => setMonths(Number(e.target.value))}>{[1, 3, 6, 12, 24].map(m => <option key={m} value={m}>Last {m} month{m > 1 ? 's' : ''}</option>)}</select></label>}><div className="stack admin-content">
    {settings.testPaymentsAutoApprove && <p className="notice">Payments are simulated, so no money moves. Connect Stripe in <Link to="/admin/settings">Settings</Link> when you are ready.</p>}
    {stats.error && <p className="error" role="alert">{stats.error.message}</p>}
    {!s ? <p>Loading statistics…</p> : <>
      <section className="admin-tiles">
        <Tile label="Tutors" value={count('tutor')} /><Tile label="Students" value={count('student')} /><Tile label="Parents" value={count('parent')} />
        <Tile label="Completed lessons" value={status('completed')} note={`${status('confirmed')} confirmed · ${status('cancelled')} cancelled`} />
        <Tile label="Net revenue" value={money(s.revenue.real.net)} note={`${money(s.revenue.real.gross)} paid · ${money(s.revenue.real.refunded)} refunded`} />
        {s.revenue.test.payments > 0 && <Tile label="Test payments" value={money(s.revenue.test.gross)} note="Simulated; not revenue" />}
      </section>
      <section className="stack-sm"><h2>Tutor attendance</h2><p className="muted">Past confirmed or completed lessons since {formatDate(s.attendanceSince, settings.timezone)}. A person counts as attending when their device joined the lesson call.</p>
        <Table head={['Tutor', 'Lessons', 'Tutor joined', 'Student joined', 'Completed']} rows={attendanceRows(s.attendance.byTutor, 'tutorJoined')} empty="No past lessons in this period." /></section>
      <section className="stack-sm"><h2>Student attendance</h2>
        <Table head={['Student', 'Lessons', 'Student joined', 'Tutor joined', 'Completed']} rows={attendanceRows(s.attendance.byStudent, 'studentJoined')} empty="No past lessons in this period." /></section>
      <section className="stack-sm"><h2>Revenue by month</h2><p className="muted">Refunds are shown against the month of the original payment. Amounts include tax where charged.</p>
        <Table head={['Month', 'Payments', 'Paid', 'Refunded', 'Net']} rows={s.revenue.byMonth.filter(r => !r.simulated).map(r => [r.key, r.payments, money(r.gross), money(r.refunded), money(r.gross - r.refunded)])} empty="No payments in this period." /></section>
      <section className="stack-sm"><h2>Revenue by tutor</h2>
        <Table head={['Tutor', 'Payments', 'Paid', 'Refunded', 'Net']} rows={s.revenue.byTutor.filter(r => !r.simulated).map(r => [r.key, r.payments, money(r.gross), money(r.refunded), money(r.gross - r.refunded)])} empty="No payments in this period." /></section>
    </>}
  </div></Page>;
}

export function AdminPeople() {
  const directory = useDirectory(), [role, setRole] = useState<Role | 'all'>('all'), [search, setSearch] = useState(''), [selected, setSelected] = useState(''), [adding, setAdding] = useState(false);
  const people = directory.data?.users ?? [], byId = new Map(people.map(u => [u.id, u]));
  const links = (u: AdminUser) => u.role === 'student' ? directory.data!.pairs.filter(p => p.studentId === u.id).map(p => byId.get(p.tutorId)?.name).join(', ') || 'No tutor'
    : u.role === 'tutor' ? `${directory.data!.pairs.filter(p => p.tutorId === u.id).length} students`
    : u.role === 'parent' ? directory.data!.guardians.filter(g => g.parentId === u.id).map(g => byId.get(g.studentId)?.name).join(', ') || 'No linked child' : '—';
  const shown = people.filter(u => (role === 'all' || u.role === role) && `${u.name} ${u.email}`.toLowerCase().includes(search.toLowerCase()));
  const person = byId.get(selected);
  return <Page title="People" action={<button className="primary" onClick={() => setAdding(true)}>Add tutor</button>}><div className="stack admin-content">
    <div className="row wrap admin-filters"><label className="grow">Search<input type="search" value={search} onChange={e => setSearch(e.target.value)} placeholder="Name or email" /></label><label>Role<select value={role} onChange={e => setRole(e.target.value as Role | 'all')}><option value="all">All roles</option>{(['admin', 'tutor', 'student', 'parent'] as const).map(r => <option key={r} value={r}>{r[0]!.toUpperCase() + r.slice(1)}s</option>)}</select></label></div>
    {directory.data && <Registrations tutors={people.filter(u => u.role === 'tutor' && u.status !== 'disabled')} />}
    {directory.error && <p className="error" role="alert">{directory.error.message}</p>}
    {!directory.data ? <p>Loading people…</p> : <Table head={['Name', 'Email', 'Role', 'Status', 'Linked', 'Last sign-in', '']} empty="Nobody matches this filter." rows={shown.map(u => [u.name, u.email, u.role, <span className={`status ${u.status === 'active' ? 'confirmed' : u.status === 'disabled' ? 'cancelled' : 'requested'}`}>{u.status.replace('_', ' ')}</span>, links(u), u.lastLoginAt ? when(u.lastLoginAt) : 'Never', <button onClick={() => setSelected(u.id)}>Manage</button>])} />}
    {person && directory.data && <UserEditor key={person.id} person={person} directory={directory.data} close={() => setSelected('')} />}
    {adding && <AddTutor close={() => setAdding(false)} />}
  </div></Page>;
}

/** Self-registrations wait here; approving creates the student account and, for a minor, emails the parent for consent. */
function Registrations({ tutors }: { tutors: AdminUser[] }) {
  const { settings } = useApp(), query = useQueryClient(), { run, error, busy } = useAction(), [tutor, setTutor] = useState<Record<string, string>>({});
  const requests = useQuery({ queryKey: ['admin-registrations'], queryFn: () => api<Registration[]>('/admin/registrations') });
  const decide = (request: Registration, approve: boolean) => run(async () => {
    const tutorId = tutor[request.id] ?? (tutors.length === 1 ? tutors[0]!.id : '');
    await api(`/admin/registrations/${request.id}/${approve ? 'approve' : 'decline'}`, approve && tutorId ? { tutorId } : {});
    await Promise.all([query.invalidateQueries({ queryKey: ['admin-registrations'] }), query.invalidateQueries({ queryKey: ['admin-users'] })]);
  });
  if (requests.error) return <section className="stack-sm"><h2>Registration requests</h2><p className="error" role="alert">{requests.error.message}</p><button disabled={requests.isFetching} onClick={() => void requests.refetch()}>Try again</button></section>;
  if (requests.isPending) return <p role="status">Loading registration requests…</p>;
  if (!requests.data?.length) return null;
  return <section className="stack-sm"><h2>Registration requests · {requests.data.length}</h2>
    <Table head={['Name', 'Email', 'Age', 'Parent or guardian', 'Requested', 'Tutor', '']} empty="" rows={requests.data.map(r => [r.name, r.email, ageAt(r.dateOfBirth, new Date(), settings.timezone), r.parentName ? `${r.parentName} (${r.parentEmail})` : '—', when(r.createdAt),
      <select aria-label={`Tutor for ${r.name}`} value={tutor[r.id] ?? (tutors.length === 1 ? tutors[0]!.id : '')} onChange={e => setTutor(t => ({ ...t, [r.id]: e.target.value }))}><option value="">Assign later</option>{tutors.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</select>,
      <div className="row"><button className="primary" disabled={busy} onClick={() => void decide(r, true)}>Approve</button><button disabled={busy} onClick={() => { if (confirm(`Decline ${r.name}’s registration? They will be emailed.`)) void decide(r, false); }}>Decline</button></div>])} />
    {error && <p className="error" role="alert">{error}</p>}
  </section>;
}

function UserEditor({ person, directory, close }: { person: AdminUser; directory: Directory; close: () => void }) {
  const query = useQueryClient(), { run, error, busy } = useAction(), [notice, setNotice] = useState(''), [other, setOther] = useState('');
  const refresh = () => query.invalidateQueries({ queryKey: ['admin-users'] }), name = (id: string) => directory.users.find(u => u.id === id)?.name ?? 'Unknown';
  const assignments = directory.pairs.filter(p => person.role === 'student' ? p.studentId === person.id : p.tutorId === person.id);
  const choices = directory.users.filter(u => u.role === (person.role === 'student' ? 'tutor' : 'student') && u.status !== 'disabled' && !assignments.some(p => p.tutorId === u.id || p.studentId === u.id));
  const save = (event: FormEvent<HTMLFormElement>) => { event.preventDefault(); const data = new FormData(event.currentTarget), value = (key: string) => String(data.get(key) ?? '');
    void run(async () => { await api(`/admin/users/${person.id}`, { name: value('name'), email: value('email'), ...(value('timezone') ? { timezone: value('timezone') } : {}), ...(value('dateOfBirth') ? { dateOfBirth: value('dateOfBirth') } : {}), status: value('status') }, 'PATCH'); await refresh(); setNotice('Saved.'); }); };
  return <div className="modal-backdrop" onClick={e => { if (e.target === e.currentTarget) close(); }}><div className="modal stack admin-editor" role="dialog" aria-labelledby="admin-editor-title">
    <header className="row between"><h2 id="admin-editor-title">{person.name}</h2><button className="text-button" onClick={close}>Close</button></header>
    {person.role === 'admin' ? <p className="notice">Administrator accounts are managed directly in the database.</p> : <>
      <form className="stack-sm" onSubmit={save}>
        <label>Name<input name="name" defaultValue={person.name} required maxLength={100} /></label>
        <label>Email<input name="email" type="email" defaultValue={person.email} required /></label>
        <label>Timezone<input name="timezone" defaultValue={person.timezone ?? ''} placeholder="Business default" /></label>
        {person.role === 'student' && <label>Date of birth<input name="dateOfBirth" type="date" defaultValue={person.dateOfBirth ?? ''} /></label>}
        <label>Account<select name="status" defaultValue={person.status === 'disabled' ? 'disabled' : 'active'}><option value="active">Active</option><option value="disabled">Disabled (signs out everywhere)</option></select></label>
        <div className="row wrap"><button className="primary" disabled={busy}>Save changes</button><button type="button" disabled={busy || person.status === 'disabled'} onClick={() => run(async () => { setNotice(await sendReset(person.id)); await query.invalidateQueries({ queryKey: ['admin-emails'] }); })}>Send password reset</button></div>
      </form>
      {(person.role === 'student' || person.role === 'tutor') && <section className="stack-sm"><h3>{person.role === 'student' ? 'Tutors' : 'Students'}</h3>
        {assignments.map(p => <div className="list-row" key={p.id}><span>{name(person.role === 'student' ? p.tutorId : p.studentId)}</span><button className="text-button" disabled={busy} onClick={() => run(async () => { await api(`/admin/pairs/${p.id}`, undefined, 'DELETE'); await refresh(); setNotice('Assignment removed.'); })}>Remove</button></div>)}
        {!assignments.length && <p className="muted">None assigned.</p>}
        <div className="row wrap"><select className="grow" aria-label={person.role === 'student' ? 'Tutor to assign' : 'Student to assign'} value={other} onChange={e => setOther(e.target.value)}><option value="">Choose a {person.role === 'student' ? 'tutor' : 'student'}</option>{choices.map(u => <option key={u.id} value={u.id}>{u.name} · {u.email}</option>)}</select><button disabled={!other || busy} onClick={() => run(async () => { await api('/admin/pairs', person.role === 'student' ? { tutorId: other, studentId: person.id } : { tutorId: person.id, studentId: other }); setOther(''); await refresh(); setNotice('Assigned. Their workspace and conversations are ready.'); })}>Assign</button></div>
        <p className="muted">An assignment with lessons, messages, files or board content cannot be removed; assign another tutor instead.</p>
      </section>}
    </>}
    {notice && <p role="status" className="notice">{notice}</p>}{error && <p className="error" role="alert">{error}</p>}
  </div></div>;
}

function AddTutor({ close }: { close: () => void }) {
  const query = useQueryClient(), { run, error, busy } = useAction(), [done, setDone] = useState('');
  return <div className="modal-backdrop"><form className="modal stack-sm" onSubmit={e => { e.preventDefault(); const data = new FormData(e.currentTarget); void run(async () => { await api('/admin/tutors', { name: data.get('name'), email: data.get('email') }); await query.invalidateQueries({ queryKey: ['admin-users'] }); setDone(String(data.get('email'))); }); }}>
    <h2>Add tutor</h2>{done ? <p role="status" className="notice">We’ve emailed {done} a link to choose their password.</p> : <>
      <label>Name<input name="name" required maxLength={100} /></label><label>Email<input name="email" type="email" required /></label>
      <p className="muted">The tutor receives a single-use link to set their password, then adds their availability.</p></>}
    {error && <p className="error" role="alert">{error}</p>}
    <div className="row">{!done && <button className="primary" disabled={busy}>Create and send link</button>}<button type="button" onClick={close}>{done ? 'Done' : 'Cancel'}</button></div>
  </form></div>;
}

export function AdminEmail() {
  const { settings } = useApp(), query = useQueryClient(), directory = useDirectory(), { run, error, busy } = useAction(), [notice, setNotice] = useState('');
  const [audience, setAudience] = useState<typeof audiences[number][0]>('all'), [length, setLength] = useState(0), [person, setPerson] = useState('');
  const recipients = directory.data?.users.filter(u => (audience === 'all' || u.role === audience) && u.status === 'active').length ?? 0;
  const resettable = (directory.data?.users ?? []).filter(u => u.role !== 'admin' && u.status !== 'disabled'), label = (u: AdminUser) => `${u.name} <${u.email}>`;
  const chosen = resettable.find(u => label(u) === person || u.email === person.trim().toLowerCase());
  return <Page title="Organisation email"><div className="stack admin-content">
    <Link className="list-row card" to="/admin/email/setup">Email sending and DNS checks <span>→</span></Link>
    <div className="admin-email-forms">
      <form className="card stack-sm" onSubmit={e => { e.preventDefault(); const form = e.currentTarget, data = new FormData(form); void run(async () => { const result = await api<{ queued: number; perHour: number }>('/admin/announcements', { audience, subject: data.get('subject'), body: data.get('body') }); form.reset(); setLength(0); setNotice(`Queued for ${result.queued} people. Delivery is paced at up to ${result.perHour} emails an hour, after other email.`); await query.invalidateQueries({ queryKey: ['admin-emails'] }); }); }}>
        <h2>Send an announcement</h2>
        <label>To<select value={audience} onChange={e => setAudience(e.target.value as typeof audience)}>{audiences.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        <label>Subject<input name="subject" required maxLength={200} /></label>
        <label>Message<textarea name="body" required rows={8} maxLength={settings.adminAnnouncementMaxChars} onChange={e => setLength(e.target.value.length)} /></label>
        <p className="muted">{length}/{settings.adminAnnouncementMaxChars} characters · sends to {recipients} active {recipients === 1 ? 'account' : 'accounts'}. Plain text; each person receives their own copy.</p>
        <button className="primary admin-start" disabled={busy || !recipients}>Send to {recipients}</button>
      </form>
      <form className="card stack-sm" onSubmit={e => { e.preventDefault(); if (chosen) void run(async () => { setNotice(await sendReset(chosen.id)); setPerson(''); await query.invalidateQueries({ queryKey: ['admin-emails'] }); }); }}>
        <h2>Reset a password</h2>
        <p className="muted">Emails one person a single-use link to choose a new password. It expires {settings.resetTtlMin} minutes after it is sent, and their current password keeps working until the link is used. You never see or choose the password.</p>
        <label>Person<input list="admin-reset-people" value={person} onChange={e => setPerson(e.target.value)} placeholder="Type a name or email" autoComplete="off" /></label>
        <datalist id="admin-reset-people">{resettable.map(u => <option key={u.id} value={label(u)}>{u.role}</option>)}</datalist>
        <button className="admin-start" disabled={busy || !chosen}>{chosen ? `Send reset link to ${chosen.name}` : 'Send reset link'}</button>
      </form>
    </div>
    {notice && <p role="status" className="notice">{notice}</p>}{error && <p className="error" role="alert">{error}</p>}
    <EmailLog />
  </div></Page>;
}

function EmailLog() {
  const { settings } = useApp(), [status, setStatus] = useState<EmailStatus>('all'), [search, setSearch] = useState(''), [page, setPage] = useState(1), [open, setOpen] = useState('');
  const term = useDeferredValue(search.trim());
  const log = useQuery({ queryKey: ['admin-emails', status, term, page], placeholderData: keepPreviousData, refetchInterval: 15000,
    queryFn: () => api<{ emails: EmailRow[]; hasMore: boolean; counts: { status: EmailStatus; count: number }[] }>(`/admin/emails?${new URLSearchParams({ status, search: term, page: String(page) })}`) });
  const count = (value: EmailStatus) => log.data?.counts.reduce((n, c) => value === 'all' || c.status === value ? n + c.count : n, 0) ?? 0;
  return <section className="stack-sm"><h2>Email log</h2>
    <p className="muted">Every email the platform has queued, newest first. Sent means the mail server accepted it, not that it reached the inbox. Emails are kept for {settings.logRetentionDays} days.</p>
    <div className="row wrap admin-filters"><label className="grow">Search<input type="search" value={search} onChange={e => { setSearch(e.target.value); setPage(1); }} placeholder="Recipient, name or subject" /></label>
      <label>Status<select value={status} onChange={e => { setStatus(e.target.value as EmailStatus); setPage(1); }}>{emailStatuses.map(([value, label]) => <option key={value} value={value}>{label}{log.data ? ` (${count(value)})` : ''}</option>)}</select></label></div>
    {log.error && <p className="error" role="alert">{log.error.message}</p>}
    {!log.data ? <p>Loading emails…</p> : <Table head={['Queued', 'To', 'Subject', 'Type', 'Status', '']} empty="No emails match this filter." rows={log.data.emails.map(m => [
      when(m.createdAt), <span className="admin-recipient">{m.userName ?? m.toAddress}{m.userName && <small>{m.toAddress} · {m.role}</small>}</span>, m.subject ?? '—', m.template.replaceAll('_', ' '),
      <span className={`status ${statusClass[m.status] ?? ''}`} title={m.lastError ?? undefined}>{statusLabel(m.status)}{m.attempts > 1 ? ` · ${m.attempts} tries` : ''}</span>,
      <button onClick={() => setOpen(m.id)}>View</button>])} />}
    {log.data && (page > 1 || log.data.hasMore) && <div className="row admin-pager"><button disabled={page === 1} onClick={() => setPage(page - 1)}>Newer</button><span className="muted">Page {page}</span><button disabled={!log.data.hasMore} onClick={() => setPage(page + 1)}>Older</button></div>}
    {open && <EmailView id={open} close={() => setOpen('')} />}
  </section>;
}

function EmailView({ id, close }: { id: string; close: () => void }) {
  const mail = useQuery({ queryKey: ['admin-email', id], queryFn: () => api<EmailDetail>(`/admin/emails/${id}`) }), m = mail.data;
  const rows: [string, ReactNode][] = !m ? [] : [
    ['To', m.toAddress], ['Account', m.userName ? `${m.userName} (${m.role})` : 'No account'], ['Type', `${m.template.replaceAll('_', ' ')} · ${m.category.replaceAll('_', ' ')}`],
    ['Status', <span className={`status ${statusClass[m.status] ?? ''}`}>{statusLabel(m.status)}</span>], ['Attempts', m.attempts], ['Queued', when(m.createdAt)],
    ...(m.sentAt ? [['Sent', when(m.sentAt)] as [string, ReactNode]] : []),
    ...(m.status === 'pending' || m.status === 'retrying' ? [['Next attempt', when(m.nextAttemptAt)] as [string, ReactNode]] : []),
    ...(m.lastError ? [[m.status === 'failed' ? 'Failure' : 'Last error', <code>{m.lastError}</code>] as [string, ReactNode]] : []),
  ];
  return <div className="modal-backdrop" onClick={e => { if (e.target === e.currentTarget) close(); }}><div className="modal stack admin-editor" role="dialog" aria-labelledby="admin-email-title">
    <header className="row between"><h2 id="admin-email-title">{m?.subject ?? 'Email'}</h2><button className="text-button" onClick={close}>Close</button></header>
    {mail.error ? <p className="error" role="alert">{mail.error.message}</p> : !m ? <p>Loading…</p> : <>
      <dl className="admin-details">{rows.map(([term, value]) => <div key={term}><dt>{term}</dt><dd>{value}</dd></div>)}</dl>
      <pre className="admin-email-text" aria-label="Email text">{m.text}</pre>
      {m.linkHidden && <p className="muted">The single-use link is hidden here; only the recipient’s copy contains it.</p>}
    </>}
  </div></div>;
}

export function AdminServer() {
  const previous = useRef<Server | null>(null), rates = useRef<Record<string, { rx: number; tx: number }>>({});
  const server = useQuery({ queryKey: ['admin-server'], refetchInterval: 5000, queryFn: async () => {
    const next = await api<Server>('/admin/server'), before = previous.current;
    if (before) { const seconds = (new Date(next.time).getTime() - new Date(before.time).getTime()) / 1000; rates.current = Object.fromEntries(next.network.map(n => { const old = before.network.find(o => o.name === n.name); return [n.name, old && seconds > 0 ? { rx: (n.rxBytes - old.rxBytes) / seconds, tx: (n.txBytes - old.txBytes) / seconds } : { rx: 0, tx: 0 }]; })); }
    previous.current = next; return next;
  } });
  const [service, setService] = useState<'api' | 'sync' | 'worker'>('api'), [level, setLevel] = useState<'all' | 'warn' | 'error'>('warn');
  const logs = useQuery({ queryKey: ['admin-logs', service, level], queryFn: () => api<{ production: boolean; available: boolean; entries: LogEntry[] }>(`/admin/logs?service=${service}&level=${level}`), refetchInterval: 15000 });
  const audit = useQuery({ queryKey: ['admin-audit'], queryFn: () => api<AuditEntry[]>('/admin/audit') });
  const s = server.data;
  return <Page title="Server"><div className="stack admin-content">
    {server.error && <p className="error" role="alert">{server.error.message}</p>}
    {s && <><section className="admin-tiles">
      <Tile label="Host" value={s.hostname} note={`${s.platform} · Node ${s.node}`} />
      <Tile label="Uptime" value={duration(s.uptimeSeconds)} note={`API process ${duration(s.processUptimeSeconds)}`} />
      <Tile label="Load (1/5/15 min)" value={s.loadAverage.map(l => l.toFixed(2)).join(' / ')} note={`${s.cpus} CPUs`} />
      <Tile label="Memory used" value={percent(s.memory.total - s.memory.free, s.memory.total)} note={`${bytes(s.memory.total - s.memory.free)} of ${bytes(s.memory.total)} · API ${bytes(s.memory.process)}`} />
      <Tile label="Data disk used" value={percent(s.disk.total - s.disk.free, s.disk.total)} note={`${bytes(s.disk.free)} free of ${bytes(s.disk.total)}`} />
      <Tile label="Database" value={bytes(s.database.bytes)} note={`${s.database.connections} connections`} />
      <Tile label="Signed-in sessions" value={s.sessions} />
      <Tile label="Live lesson calls" value={s.calls ? s.calls.length : 'Unavailable'} note={s.calls ? `${s.calls.reduce((n, c) => n + c.participants, 0)} participants` : 'Media server did not respond'} />
    </section>
    <section className="stack-sm"><h2>Network</h2><p className="muted">Counters for the API container’s network interfaces, refreshed every 5 seconds. Host-wide traffic is not visible from inside the container.</p>
      <Table head={['Interface', 'Received', 'Sent', 'Receive rate', 'Send rate']} empty="Network counters are not available on this platform." rows={s.network.map(n => [n.name, bytes(n.rxBytes), bytes(n.txBytes), `${bytes(rates.current[n.name]?.rx ?? 0)}/s`, `${bytes(rates.current[n.name]?.tx ?? 0)}/s`])} /></section>
    <section className="stack-sm"><h2>Email queue</h2><Table head={['Status', 'Emails']} empty="No emails queued." rows={s.email.map(e => [e.status, e.count])} /></section></>}
    <section className="stack-sm"><div className="row wrap between"><h2>Logs</h2><div className="row wrap"><select aria-label="Service" value={service} onChange={e => setService(e.target.value as typeof service)}><option value="api">API</option><option value="sync">Sync</option><option value="worker">Worker</option></select><select aria-label="Level" value={level} onChange={e => setLevel(e.target.value as typeof level)}><option value="all">All levels</option><option value="warn">Warnings and errors</option><option value="error">Errors only</option></select><button onClick={() => logs.refetch()}>Refresh</button></div></div>
      {logs.error && <p className="error">{logs.error.message}</p>}
      {logs.data && !logs.data.available ? <p className="muted">{logs.data.production ? 'No log files yet for this service.' : 'Log files are written in production only; development logs go to the terminal.'}</p>
        : <ol className="admin-logs">{logs.data?.entries.map((entry, i) => <li key={i} className={`log-${entry.level}`}><time>{entry.time ? new Date(entry.time).toLocaleString('en-GB') : '—'}</time><b>{entry.level}</b><span>{entry.message}{Object.keys(entry.fields).length > 0 && <code>{JSON.stringify(entry.fields)}</code>}</span></li>)}{logs.data?.entries.length === 0 && <li className="muted">No matching entries.</li>}</ol>}
    </section>
    <section className="stack-sm"><h2>Administrator activity</h2><Table head={['When', 'Who', 'Action', 'Details']} empty="No administrator activity yet." rows={(audit.data ?? []).map(a => [new Date(a.createdAt).toLocaleString('en-GB'), a.actor ?? 'System', a.action.replaceAll('_', ' '), <code>{JSON.stringify(a.details)}</code>])} /></section>
  </div></Page>;
}
