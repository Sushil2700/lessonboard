import { Resolver } from 'node:dns/promises';
import type { FastifyInstance } from 'fastify';
import { and, desc, eq } from 'drizzle-orm';
import { testEmailSchema } from '@lessonboard/shared';
import { settings } from './config.js';
import { admin } from './access.js';
import { db } from './db.js';
import { emailOutbox } from './schema.js';
// Public resolvers show what the rest of the internet sees. The server's own resolver may answer with LAN addresses
// (for example a home router or AdGuard rewrite), which would wrongly fail the A-record checks.
const dns = () => { const resolver = new Resolver({ timeout: 3000, tries: 2 }); resolver.setServers(settings.DNS_CHECK_SERVERS); return resolver; };
const resolve4 = (host: string) => dns().resolve4(host), resolve6 = (host: string) => dns().resolve6(host), resolveCname = (host: string) => dns().resolveCname(host), resolveMx = (host: string) => dns().resolveMx(host), resolveTxt = (host: string) => dns().resolveTxt(host);
/** Administrator-only: mail transport details, live DNS checks and a test send. */
export async function mailSettingsRoutes(app: FastifyInstance) {
  app.get('/api/admin/email-setup', async req => {
    admin(req.user);
    const domain = settings.MAIL_FROM.split('@')[1] || new URL(settings.APP_URL).hostname, ses = /^email-smtp\.([a-z0-9-]+)\.amazonaws\.com$/.exec(settings.SMTP_HOST), mailFrom = `mail.${domain}`, txt = async (host: string) => { try { return (await resolveTxt(host)).map(r => r.join('')); } catch { return []; } };
    const records = await Promise.all([
      ...[new URL(settings.APP_URL).hostname].map(async host => {
        const result = await Promise.allSettled([resolve4(host), resolve6(host)]), actual = result.flatMap(r => r.status === 'fulfilled' ? r.value : []);
        return { type: settings.PUBLIC_IP.includes(':') ? 'AAAA' : 'A', host, expected: settings.PUBLIC_IP || 'Set PUBLIC_IP in .env to check this', actual: actual.join(', '), status: !settings.PUBLIC_IP ? 'unconfigured' : actual.includes(settings.PUBLIC_IP) ? 'pass' : 'fail' };
      }),
      ses ? (async () => { const actual = await resolveMx(mailFrom).catch(() => []), expected = `10 feedback-smtp.${ses[1]}.amazonses.com`; return { type: 'MX (SES MAIL FROM)', host: mailFrom, expected, actual: actual.map(r => `${r.priority} ${r.exchange}`).join(', '), status: actual.some(r => `${r.priority} ${r.exchange}`.toLowerCase() === expected) ? 'pass' : 'fail' }; })() :
      (async () => { const actual = await resolveMx(domain).catch(() => []); return { type: 'MX', host: domain, expected: 'The records supplied by your email provider', actual: actual.map(r => `${r.priority} ${r.exchange}`).join(', '), status: actual.length ? 'pass' : 'fail' }; })(),
      ses ? (async () => { const expected = 'v=spf1 include:amazonses.com ~all', actual = (await txt(mailFrom)).filter(r => r.startsWith('v=spf1')); return { type: 'TXT (SPF, SES MAIL FROM)', host: mailFrom, expected, actual: actual.join(', '), status: actual.length === 1 && actual[0] === expected ? 'pass' : 'fail' }; })() :
      (async () => { const actual = (await txt(domain)).filter(r => r.startsWith('v=spf1')); return { type: 'TXT (SPF)', host: domain, expected: settings.SPF_EXPECTED || 'Enter the SPF value from your email provider in Settings', actual: actual.join(', '), status: !settings.SPF_EXPECTED ? 'unconfigured' : actual.length === 1 && actual[0] === settings.SPF_EXPECTED ? 'pass' : 'fail' }; })(),
      (async () => { const actual = (await txt(`_dmarc.${domain}`)).filter(r => r.startsWith('v=DMARC1')); return { type: 'TXT (DMARC)', host: `_dmarc.${domain}`, expected: `v=DMARC1; p=none; rua=mailto:dmarc@${domain}`, actual: actual.join(', '), status: actual.length === 1 && /p=(none|quarantine|reject)(;|$)/.test(actual[0]!) ? 'pass' : 'fail' }; })(),
      ...(ses ? settings.DKIM_SELECTOR.split(',').filter(Boolean).map(async token => { const host = `${token.trim()}._domainkey.${domain}`, actual = await resolveCname(host).catch(() => []); return { type: 'CNAME (SES DKIM)', host, expected: `${token.trim()}.dkim.amazonses.com`, actual: actual.join(', '), status: actual.some(r => r.toLowerCase() === `${token.trim()}.dkim.amazonses.com`) ? 'pass' : 'fail' }; }) : []),
      ses ? null : (async () => { const host = settings.DKIM_SELECTOR ? `${settings.DKIM_SELECTOR}._domainkey.${domain}` : domain, actual = settings.DKIM_SELECTOR ? await txt(host) : []; return { type: 'TXT (DKIM)', host, expected: 'Use the selector and public key supplied by your email provider, if available', actual: actual.join(', '), status: !settings.DKIM_SELECTOR ? 'unconfigured' : actual.some(r => /p=[A-Za-z0-9+/]/.test(r)) ? 'pass' : 'fail' }; })(),
    ]).then(rows => rows.filter(Boolean));
    const [test] = await db.select({ status: emailOutbox.status, sentAt: emailOutbox.sentAt, lastError: emailOutbox.lastError }).from(emailOutbox).where(and(eq(emailOutbox.userId, req.user.id), eq(emailOutbox.template, 'smtp_test'))).orderBy(desc(emailOutbox.createdAt)).limit(1);
    return { records, transport: settings.EMAIL_TRANSPORT, host: settings.SMTP_HOST, port: settings.SMTP_PORT, secure: settings.SMTP_SECURE, from: settings.MAIL_FROM, replyTo: settings.MAIL_REPLY_TO, maxPerHour: settings.MAIL_MAX_PER_HOUR, test: test ?? null };
  });
  app.post('/api/admin/email-setup/test', async req => {
    admin(req.user); const { email } = testEmailSchema.parse(req.body);
    await db.insert(emailOutbox).values({ userId: req.user.id, toAddress: email ?? req.user.email, template: 'smtp_test', data: { title: 'Test email', name: req.user.name, body: 'If you can read this, email sending is working.', note: `Sent ${new Date().toUTCString()}. Check the message headers for SPF, DKIM and DMARC results.` } });
    return { ok: true };
  });
}
