import { createContext, lazy, Suspense, useContext, useEffect, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { pairSchema, setCurrency, type User } from '@lessonboard/shared';
import { api, forgetPrivateData, session, sessionSchema, type PublicSettings } from './api';
import { Icon, Logo, type IconName } from './icons';
const Room = lazy(() => import('./board/Room').then(module => ({ default: module.Room })));
import { InvitePage, LegalPage, PasswordPage, RegisterPage, TermsUpdate, WaitingParent } from './AuthPages';
import { BookingDetail, BookingEdit, BookingForm, HomePage, LessonsPage, PaymentPage } from './BookingPages';
import { PeoplePage } from './PeoplePages';
import { AdminEmail, AdminOverview, AdminPeople, AdminServer } from './AdminPages';
import { MessagesPage } from './MessagesPage';
import { AdminLegal, AdminSettings, SetupPage } from './SetupPages';
import { InvoiceDetail, InvoiceForm, InvoicesPage, useInvoices } from './InvoicePages';
import { applyTheme, savedTheme, AvailabilityPage, EmailSettingsPage, SettingsPage } from './SettingsPage';
import { useEvents, useThreads } from './hooks';
import { DeviceCheck } from './DeviceCheck';
import { Page } from './BookingPages';
const TestRoom = lazy(() => import('./board/TestRoom').then(module => ({ default: module.TestRoom })));

const AppContext = createContext<{ user: User; settings: PublicSettings } | null>(null);
export function useApp() { const context = useContext(AppContext); if (!context) throw new Error('Missing app context'); return context; }
export function usePairs() { return useQuery({ queryKey: ['pairs'], queryFn: async () => pairSchema.array().parse(await api('/pairs')) }); }
export function App() {
  const query = useQueryClient();
  useEffect(() => { const update = () => applyTheme(savedTheme()); update(); const media = matchMedia('(prefers-color-scheme: dark)'); media.addEventListener('change', update); const auth = () => { void query.invalidateQueries({ queryKey: ['session'] }); }; const signedOut = () => { void forgetPrivateData(query); }; window.addEventListener('signed-out', signedOut); window.addEventListener('auth-changed', auth); return () => { media.removeEventListener('change', update); window.removeEventListener('auth-changed', auth); window.removeEventListener('signed-out', signedOut); }; }, [query]);
  const config = useQuery({ queryKey: ['settings'], queryFn: () => api<PublicSettings>('/settings/public') });
  const me = useQuery({ queryKey: ['session'], queryFn: session, retry: false, refetchInterval: query => query.state.data?.user.status === 'pending_parent' ? 5000 : false });
  useEffect(() => { if (config.data) { document.title = config.data.tradingName; setCurrency(config.data.currency); } }, [config.data]);
  if (!config.data) return <main className="auth-page" aria-busy={config.isPending}><div className="auth-card stack"><p role="status">{config.error ? 'Unable to connect. Check your internet connection and try again.' : 'Loading…'}</p>{config.error && <button disabled={config.isFetching} onClick={() => void config.refetch()}>{config.isFetching ? 'Trying again…' : 'Try again'}</button>}</div></main>;
  if (config.data.setupNeeded && !me.data) return <SetupPage settings={config.data} />;
  const protectedPage = me.isPending ? <main className="auth-page">Loading…</main> : me.error && !me.data ? <main className="auth-page"><div className="auth-card stack"><h1>Unable to check your sign-in</h1><p role="alert">Check your internet connection and try again.</p><button disabled={me.isFetching} onClick={() => void me.refetch()}>{me.isFetching ? 'Trying again…' : 'Try again'}</button></div></main> : !me.data ? <SignedOut settings={config.data} /> : <AppContext value={{ user: me.data.user, settings: config.data }}>{me.data.user.status === 'pending_parent' ? <WaitingParent /> : me.data.needsConsent ? <TermsUpdate /> : <Routes>
    <Route path="/room/:pairId" element={<Suspense fallback={<main className="auth-page">Opening your whiteboards…</main>}><Room /></Suspense>} />
    <Route path="/connection-test/:id" element={<Suspense fallback={<main className="auth-page">Opening connection test…</main>}><TestRoom /></Suspense>} />
    <Route path="/*" element={<Shell />} />
  </Routes>}</AppContext>;
  return <Routes><Route path="/login" element={me.data ? <Navigate to="/" replace /> : <Login settings={config.data} />} /><Route path="/legal/:kind" element={<LegalPage />} />{config.data.selfRegistration && !me.data && <Route path="/register" element={<RegisterPage settings={config.data} />} />}<Route path="/invite/:token" element={<InvitePage settings={config.data} />} /><Route path="/forgot-password" element={<PasswordPage settings={config.data} />} /><Route path="/reset-password/:token" element={<PasswordPage settings={config.data} />} /><Route path="/*" element={protectedPage} /></Routes>;
}
function SignedOut({ settings }: { settings: PublicSettings }) { const location = useLocation(); return location.pathname === "/" ? <Login settings={settings} /> : <main className="auth-page"><div className="auth-card stack"><h1>Sign in to continue</h1><p>Your session has ended. Sign in again to open your lessons.</p><Link className="button primary" to="/login">Go to sign in</Link></div></main>; }
export function Login({ settings, onSuccess }: { settings: PublicSettings; onSuccess?: () => void }) {
  const [error, setError] = useState(''), [busy, setBusy] = useState(false); const query = useQueryClient();
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); setBusy(true); setError(''); const data = new FormData(event.currentTarget);
    try { const result = sessionSchema.parse(await api('/auth/login', { email: data.get('email'), password: data.get('password') })); await forgetPrivateData(query); query.setQueryData(['session'], result); onSuccess?.(); }
    catch (error) { setError((error as Error).message); } finally { setBusy(false); }
  };
  return <main className="auth-page"><div className="auth-wrap"><form className="auth-card" onSubmit={submit}>
    <header><Logo className="auth-logo" full name={settings.tradingName} /><h1>Sign in</h1></header>
    <label>Email<input name="email" type="email" autoComplete="username" required /></label>
    <label>Password<input name="password" type="password" autoComplete="current-password" required /></label>
    {error && <p className="error" role="alert">{error}</p>}
    <button className="primary full" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
    <Link to="/forgot-password" className="auth-forgot">Forgot password</Link>
  </form><p className="auth-footer">{settings.selfRegistration ? <>No account? <Link to="/register">Register</Link></> : 'No account? Your tutor sends you an invite by email.'}</p><LegalLinks /></div></main>;
}
export function LegalLinks() { return <footer className="legal-links"><Link to="/legal/terms">Terms</Link><Link to="/legal/privacy">Privacy</Link><Link to="/legal/cookies">Cookies</Link></footer>; }
function Shell() {
  const { user, settings } = useApp(), query = useQueryClient(), navigate = useNavigate(), location = useLocation();
  useEvents(); const threads = useThreads(), unread = threads.data?.reduce((n, t) => n + t.unread, 0) ?? 0;
  // Families see Invoices once they have one; tutors always can issue them.
  const invoices = useInvoices(), hasInvoices = user.role === 'tutor' || !!invoices.data?.length, invoiceLink: [string, string, IconName][] = hasInvoices ? [['/invoices', 'Invoices', 'file']] : [];
  const links: [string, string, IconName][] = user.role === 'admin' ? [['/', 'Overview', 'home'], ['/admin/people', 'People', 'people'], ['/admin/email', 'Email', 'mail'], ['/admin/settings', 'Settings', 'settings'], ['/admin/server', 'Server', 'server']] : user.role === 'tutor' ? [['/', 'Home', 'home'], ['/students', 'Students', 'people'], ...invoiceLink, ['/messages', 'Messages', 'message'], ['/settings', 'Settings', 'settings']] : user.role === 'parent' ? [['/', 'Home', 'home'], ...invoiceLink, ['/messages', 'Messages', 'message'], ['/settings', 'Settings', 'settings']] : [['/', 'Home', 'home'], ['/lessons', 'Lessons', 'calendar'], ...invoiceLink, ['/messages', 'Messages', 'message']];
  const logout = async () => { await api('/auth/logout', {}); await forgetPrivateData(query); navigate('/login', { replace: true }); };
  return <div className={`app-shell ${/\/payment(?:\/|$)/.test(location.pathname) ? 'payment-shell' : ''}`}><aside className="navigation"><Logo className="nav-mark" /><div className="brand"><Logo className="brand-logo" />{settings.tradingName}</div><nav aria-label="Main navigation">{links.map(([to, name, icon]) => <NavLink key={to} to={to} end={to === '/'} className={({ isActive }) => isActive || (to === '/' && user.role === 'parent' && /^\/(children|bookings)\//.test(location.pathname)) || (to === '/lessons' && location.pathname.startsWith('/bookings/')) ? 'active' : undefined}><Icon name={icon} /><span>{name}</span>{name === 'Messages' && unread > 0 && <span className="badge">{unread}</span>}</NavLink>)}</nav><div className="nav-end">{user.role === 'admin' ? <span className="muted">{user.name}</span> : <Link to="/settings"><span>{user.name}</span></Link>}<button className="text-button" onClick={logout}>Sign out</button></div></aside>{user.role === 'student' && location.pathname === '/' && <Link className="mobile-account" to="/settings" aria-label="Account settings"><Icon name="settings" /></Link>}{user.role === 'admin' ? <Routes>
    <Route path="/" element={<AdminOverview />} /><Route path="/admin/people" element={<AdminPeople />} /><Route path="/admin/email" element={<AdminEmail />} /><Route path="/admin/email/setup" element={<EmailSettingsPage />} /><Route path="/admin/settings" element={<AdminSettings />} /><Route path="/admin/legal" element={<AdminLegal />} /><Route path="/admin/server" element={<AdminServer />} />
    <Route path="*" element={<Navigate to="/" replace />} />
  </Routes> : <Routes>
    <Route path="/device-check" element={<Page title="Device lobby" back="/"><DeviceCheck /></Page>} />
    <Route path="/" element={<HomePage />} /><Route path="/lessons" element={<LessonsPage />} />
    <Route path="/bookings/new" element={<BookingForm />} /><Route path="/bookings/:id" element={<BookingDetail />} /><Route path="/bookings/:id/edit" element={<BookingEdit />} /><Route path="/bookings/:id/reschedule" element={<BookingForm reschedule />} />
    <Route path="/bookings/:id/payment" element={<PaymentPage />} /><Route path="/bookings/:id/payment/success" element={<PaymentPage result="success" />} /><Route path="/bookings/:id/payment/cancelled" element={<PaymentPage result="cancelled" />} />
    <Route path="/invoices" element={<InvoicesPage />} /><Route path="/invoices/new" element={user.role === 'tutor' ? <InvoiceForm /> : <Navigate to="/invoices" replace />} /><Route path="/invoices/:id" element={<InvoiceDetail />} />
    <Route path="/students" element={<PeoplePage />} /><Route path="/students/:id" element={<PeoplePage />} /><Route path="/children/:id" element={<PeoplePage />} />
    <Route path="/messages" element={<MessagesPage />} /><Route path="/messages/:id" element={<MessagesPage />} /><Route path="/settings" element={<SettingsPage />} /><Route path="/settings/availability" element={<AvailabilityPage />} />
    <Route path="*" element={<Navigate to="/" replace />} />
  </Routes>}</div>;
}
