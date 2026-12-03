import { emailOutbox, users } from './schema.js';
import { db, type Db } from './db.js';
import { settings } from './config.js';
import { displayName } from '@lessonboard/shared/settings';
import { eq } from 'drizzle-orm';
/** Low-priority categories the worker sends only after all other due mail. */
export const bulkCategories = ['announcement'];
/** One email's content. `note` is the small print under the button; `name` is the recipient, for the greeting. */
export type Mail = { title: string; body: string; actionLabel?: string; actionUrl?: string; note?: string; name?: string; threadId?: string; messageId?: string };
export async function queueEmail(userId: string, template: string, mail: Mail, options: { category?: string; dedupeKey?: string; nextAttemptAt?: Date } = {}, database: Db = db) {
  const [user] = await database.select({ email: users.email, name: users.name }).from(users).where(eq(users.id, userId));
  if (user) await database.insert(emailOutbox).values({ userId, toAddress: user.email, template, data: { name: user.name, ...mail }, ...options }).onConflictDoNothing();
}
export async function queueAddress(toAddress: string, template: string, mail: Mail, database: Db = db) {
  await database.insert(emailOutbox).values({ toAddress, template, data: mail });
}
export const businessName = () => displayName(settings);
const escape = (text: string) => text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

// Tables and inline styles, because mail clients ignore most CSS.
const font = `font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;`;
const paragraphs = (text: string, style = 'margin:0 0 14px;') => text.split(/\n{2,}/).filter(Boolean).map(part => `<p style="${style}">${escape(part).replace(/\n/g, '<br>')}</p>`).join('');
/** The subject, text and HTML the worker sends for an outbox row; the administrator email log shows the same text. */
export function renderEmail(data: Partial<Mail>) {
  const business = businessName(), title = data.title ?? `${business} update`, body = data.body ?? '', label = data.actionLabel ?? `Open ${business}`;
  const greeting = data.name?.trim() ? `Hi ${data.name.trim().split(/\s+/)[0]},` : 'Hello,';
  const terms = `${settings.APP_URL}/legal/terms`, privacy = `${settings.APP_URL}/legal/privacy`;
  const text = [title, greeting, body, data.actionUrl && `${label}: ${data.actionUrl}`, data.note, `${business} · ${settings.CONTACT_EMAIL}\nTerms: ${terms}\nPrivacy Policy: ${privacy}`].filter(Boolean).join('\n\n');
  const button = data.actionUrl ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:10px 0 6px;"><tr><td bgcolor="#1F3FA8" style="border-radius:6px;background:#2B55C7;"><a href="${escape(data.actionUrl)}" style="display:inline-block;padding:13px 28px;${font}font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">${escape(label)}</a></td></tr></table>` : '';
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="x-apple-disable-message-reformatting"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${escape(title)}</title><style>@media only screen and (max-width:620px){.px{padding-left:22px !important;padding-right:22px !important;}}</style></head>
<body style="margin:0;padding:0;background:#F3F3F1;"><div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escape(body.split('\n')[0] ?? '')}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#F3F3F1" style="background:#F3F3F1;"><tr><td align="center" style="padding:24px 12px;">
<!--[if mso]><table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background:#ffffff;border-radius:8px;overflow:hidden;">
<tr><td class="px" style="padding:20px 32px;border-bottom:1px solid #E6E6E3;"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td valign="middle" style="${font}font-size:17px;font-weight:600;color:#1B1D21;">${escape(business)}</td></tr></table></td></tr>
<tr><td class="px" style="padding:30px 32px 34px;${font}font-size:15px;line-height:1.6;color:#2A2C30;">
<h1 style="margin:0 0 16px;font-size:24px;line-height:1.3;font-weight:600;color:#1B1D21;">${escape(title)}</h1><p style="margin:0 0 14px;">${escape(greeting)}</p>${paragraphs(body)}${button}${data.note ? paragraphs(data.note, 'margin:16px 0 0;font-size:13px;color:#6E7076;') : ''}
</td></tr></table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;"><tr><td align="center" style="padding:18px 12px 8px;${font}font-size:12px;line-height:1.6;color:#6E7076;">${escape(business)} · <a href="mailto:${escape(settings.CONTACT_EMAIL)}" style="color:#6E7076;">${escape(settings.CONTACT_EMAIL)}</a><br><a href="${terms}" style="color:#6E7076;text-decoration:underline;">Terms</a> &nbsp;·&nbsp; <a href="${privacy}" style="color:#6E7076;text-decoration:underline;">Privacy Policy</a></td></tr></table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table></body></html>`;
  return { subject: title, text, html };
}
/** Reset, set-up and invitation links end in a single-use token (43 base64url characters; ids are 36), which the log must never reveal. */
export const hideToken = (url?: string) => url?.replace(/[A-Za-z0-9_-]{40,}/g, '[link hidden]');
