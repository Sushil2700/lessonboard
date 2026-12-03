import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { api, sessionSchema, type PublicSettings } from './api';
import { Page } from './BookingPages';
import { useAction } from './hooks';
import { Logo } from './icons';

const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const currencies = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'NZD', 'CHF', 'SEK', 'NOK', 'DKK', 'PLN', 'INR', 'SGD', 'HKD', 'ZAR'];

/** Shown on a new installation until the first administrator exists. */
export function SetupPage({ settings }: { settings: PublicSettings }) {
  const query = useQueryClient(), { run, error, busy } = useAction();
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const data = Object.fromEntries(new FormData(event.currentTarget));
    if (data.password !== data.confirm) return void run(async () => { throw new Error('The passwords do not match'); });
    void run(async () => {
      const session = sessionSchema.parse(await api('/setup', { ...data, samples: data.samples === 'on' }));
      query.setQueryData(['session'], session); await query.invalidateQueries({ queryKey: ['settings'] });
    });
  };
  return <main className="auth-page"><div className="auth-wrap"><form className="auth-card" onSubmit={submit}>
    <header><Logo className="auth-logo" full name={settings.tradingName} /><h1>Set up your workspace</h1><p className="muted">Create the administrator account. You can change everything else later in Settings.</p></header>
    <label>Your name<input name="name" required maxLength={100} autoComplete="name" /></label>
    <label>Email<input name="email" type="email" required autoComplete="username" /><small className="muted">You sign in with this address</small></label>
    <label>Password<input name="password" type="password" required minLength={settings.passwordMinLength} autoComplete="new-password" /></label>
    <label>Confirm password<input name="confirm" type="password" required minLength={settings.passwordMinLength} autoComplete="new-password" /></label>
    <label>Business name<input name="businessName" required maxLength={200} placeholder="Shown to tutors, students and parents" /></label>
    <div className="row">
      <label className="grow">Time zone<input name="timezone" required defaultValue={browserZone} /></label>
      <label>Currency<select name="currency" defaultValue={currencies.includes(settings.currency) ? settings.currency : 'USD'}>{currencies.map(code => <option key={code}>{code}</option>)}</select></label>
    </div>
    <label className="checkbox"><input type="checkbox" name="samples" /> Add a sample tutor, students and parent to try things out. They use your password; remove them in People when you are done</label>
    {error && <p className="error" role="alert">{error}</p>}
    <button className="primary full" disabled={busy}>{busy ? 'Setting up…' : 'Create administrator'}</button>
  </form></div></main>;
}

type Field = { key: string; group: string; label: string; kind: 'text' | 'email' | 'number' | 'flag' | 'list' | 'secret' | 'select'; hint?: string; options?: [string, string][] };
type Values = Record<string, string | number | boolean | (string | number)[]>;
const groups = ['Business', 'Lessons', 'Bookings', 'Payments', 'Email', 'Accounts', 'Data', 'Advanced'];

/** Every business setting, grouped as the server describes them. Saving validates the whole set together. */
export function AdminSettings() {
  const navigate = useNavigate(), query = useQueryClient(), { run, error, busy } = useAction(), [group, setGroup] = useState('Business'), [saved, setSaved] = useState(false);
  const data = useQuery({ queryKey: ['admin-settings'], queryFn: () => api<{ fields: Field[]; values: Values }>('/admin/settings') });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); setSaved(false); const form = new FormData(event.currentTarget);
    const changes = Object.fromEntries(data.data!.fields.filter(f => f.group === group).map(f => [f.key, f.kind === 'flag' ? form.get(f.key) === 'on' : form.get(f.key)]));
    void run(async () => { await api('/admin/settings', changes, 'PUT'); await Promise.all([query.invalidateQueries({ queryKey: ['admin-settings'] }), query.invalidateQueries({ queryKey: ['settings'] })]); setSaved(true); });
  };
  const input = (field: Field, value: Values[string] | undefined) => {
    if (field.kind === 'flag') return <div className="stack-sm" key={field.key}><label className="checkbox"><input type="checkbox" name={field.key} defaultChecked={!!value} /> {field.label}</label>{field.hint && <small className="muted">{field.hint}</small>}</div>;
    const control = field.kind === 'select'
      ? <select name={field.key} defaultValue={String(value)}>{field.options!.map(([v, label]) => <option key={v} value={v}>{label}</option>)}</select>
      : <input name={field.key} type={field.kind === 'number' ? 'number' : field.kind === 'secret' ? 'password' : field.kind === 'email' ? 'email' : 'text'} step="any"
        defaultValue={Array.isArray(value) ? value.join(', ') : String(value ?? '')} autoComplete="off" placeholder={field.kind === 'secret' ? 'Not set' : undefined} />;
    return <label key={field.key}>{field.label}{control}{field.hint && <small className="muted">{field.hint}</small>}</label>;
  };
  return <Page title="Settings"><div className="stack admin-content">
    <nav className="row admin-tabs" aria-label="Setting groups">{groups.map(name => <button key={name} type="button" className={name === group ? 'primary' : ''} aria-pressed={name === group} onClick={() => { setGroup(name); setSaved(false); }}>{name}</button>)}<button type="button" onClick={() => navigate('/admin/legal')}>Legal</button></nav>
    {data.error && <p className="error" role="alert">{data.error.message}</p>}
    {data.data && <form key={`${group}:${data.dataUpdatedAt}`} className="card stack-sm settings-form" onSubmit={submit}>
      {group === 'Email' && <p className="muted">While delivery is set to the email log, nothing is sent. Invitation and password links appear in full under Email, so you can pass them on. <Link to="/admin/email/setup">Check DNS and send a test</Link></p>}
      {group === 'Payments' && <p className="muted">Simulated payments confirm lessons without moving money and are labelled as tests everywhere. Switch to Stripe once your keys are entered.</p>}
      {data.data.fields.filter(f => f.group === group).map(f => input(f, data.data.values[f.key]))}
      {error && <p className="error" role="alert">{error}</p>}
      {saved && <p role="status" className="notice">Saved. Changes apply straight away.</p>}
      <div className="row"><button className="primary" disabled={busy}>{busy ? 'Saving…' : `Save ${group.toLowerCase()} settings`}</button></div>
    </form>}
  </div></Page>;
}

type Document = { kind: 'terms' | 'privacy'; version: string; publishedAt: string; content: string };
/** Terms and privacy notice. Publishing a change asks everyone to accept it at their next sign-in. */
export function AdminLegal() {
  const query = useQueryClient(), { run, error, busy } = useAction(), [kind, setKind] = useState<Document['kind']>('terms'), [published, setPublished] = useState('');
  const docs = useQuery({ queryKey: ['admin-legal'], queryFn: () => api<Document[]>('/admin/legal') }), doc = docs.data?.find(d => d.kind === kind);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const content = String(new FormData(event.currentTarget).get('content'));
    void run(async () => { const { version } = await api<{ version: string }>(`/admin/legal/${kind}`, { content }, 'PUT'); await query.invalidateQueries({ queryKey: ['admin-legal'] }); setPublished(version); });
  };
  return <Page title="Legal" back="/admin/settings"><div className="stack admin-content">
    <nav className="row admin-tabs" aria-label="Documents">{(['terms', 'privacy'] as const).map(k => <button key={k} type="button" className={k === kind ? 'primary' : ''} aria-pressed={k === kind} onClick={() => { setKind(k); setPublished(''); }}>{k === 'terms' ? 'Terms' : 'Privacy notice'}</button>)}</nav>
    <p className="muted">These start as general templates. Have them reviewed for your country before you rely on them. Placeholders such as {'{{BUSINESS_NAME}}'} or {'{{CANCEL_CUTOFF_HOURS}}'} are filled in from Settings. Lines starting with # are headings.</p>
    {docs.error && <p className="error" role="alert">{docs.error.message}</p>}
    {doc && <form key={`${kind}:${doc.version}`} className="card stack-sm" onSubmit={submit}>
      <p className="muted">Version {doc.version} · <Link to={`/legal/${kind}`}>View the published page</Link></p>
      <textarea name="content" defaultValue={doc.content} rows={24} required className="legal-editor" />
      {error && <p className="error" role="alert">{error}</p>}
      {published && <p role="status" className="notice">Published version {published}. Everyone is asked to accept it when they next sign in.</p>}
      <div className="row"><button className="primary" disabled={busy}>Publish new version</button></div>
    </form>}
  </div></Page>;
}
