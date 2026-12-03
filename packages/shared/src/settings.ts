import { z } from 'zod';

const flag = (value: boolean) => z.preprocess(v => v === 'true' ? true : v === 'false' ? false : v, z.boolean().default(value));
const list = <T extends z.ZodType>(item: T) => z.preprocess(v => typeof v === 'string' ? v.split(',').map(s => s.trim()).filter(Boolean) : v, z.array(item));
const optionalEmail = z.union([z.literal(''), z.email()]).default('');
const timezone = z.string().refine(value => { try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; } catch { return false; } }, 'Unknown time zone');
const currency = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, 'Use a three-letter code such as USD')
  // Amounts are stored in hundredths, so only currencies with two decimal places are supported.
  .refine(code => { try { return new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits === 2; } catch { return false; } }, 'Use a currency with two decimal places');

/** Infrastructure, set by Docker Compose and the generated secrets file. Never edited in the app. */
const infrastructure = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_URL: z.url().default('http://localhost:8848'), DATABASE_URL: z.url(),
  SESSION_SECRET: z.string().min(24), BACKUP_ENCRYPTION_KEY: z.string().regex(/^[a-f0-9]{64}$/, 'Use a generated 32-byte hex key'),
  LIVEKIT_API_KEY: z.string().min(1).default('lessonboard'), LIVEKIT_API_SECRET: z.string().min(24),
  LIVEKIT_INTERNAL_URL: z.url().default('http://localhost:7880'), VAPID_PUBLIC_KEY: z.string().min(1), VAPID_PRIVATE_KEY: z.string().min(1),
  LOG_PATH: z.string().min(1).default('.local/logs'), STORAGE_PATH: z.string().min(1).default('.local/files'),
  BACKUP_PATH: z.string().min(1).default('.local/backups'), BACKUP_DESTINATION: z.string().default(''),
  PUBLIC_IP: z.union([z.literal(''), z.ipv4(), z.ipv6()]).default(''),
  API_PORT: z.coerce.number().int().default(3001), SYNC_PORT: z.coerce.number().int().default(3002),
});

const text = (group: string, label: string, value: string, hint?: string) => ({ group, label, hint, kind: 'text' as const, schema: z.string().trim().max(500).default(value) });
const email = (group: string, label: string, hint?: string) => ({ group, label, hint, kind: 'email' as const, schema: optionalEmail });
const int = (group: string, label: string, value: number, min = 1, hint?: string) => ({ group, label, hint, kind: 'number' as const, schema: z.coerce.number().int().min(min).max(100_000).default(value) });
const yes = (group: string, label: string, value: boolean, hint?: string) => ({ group, label, hint, kind: 'flag' as const, schema: flag(value) });
const secret = (group: string, label: string, hint?: string) => ({ group, label, hint, kind: 'secret' as const, schema: z.string().trim().max(500).default('') });
const select = <T extends string>(group: string, label: string, options: readonly (readonly [T, string])[], value: T, hint?: string) =>
  ({ group, label, hint, kind: 'select' as const, options, schema: z.enum(options.map(([v]) => v) as [T, ...T[]]).default(value) });

/** Everything an administrator manages in Settings, in display order. Stored in the database. */
export const settingFields = {
  TRADING_NAME: text('Business', 'Name shown to people', 'Lessonboard'),
  BUSINESS_NAME: text('Business', 'Legal name', '', 'Used on receipts and in the terms. Leave blank to use the name above'),
  BUSINESS_ADDRESS: text('Business', 'Business address', '', 'Shown on receipts and in the terms'),
  CONTACT_EMAIL: email('Business', 'Contact email', 'Where people reach you, and where refund problems are reported'),
  DEFAULT_TIMEZONE: { ...text('Business', 'Time zone', 'UTC', 'An IANA name such as Europe/London or America/New_York'), schema: timezone.default('UTC') },
  CURRENCY: { ...text('Business', 'Currency', 'USD', 'Three-letter code such as USD, EUR or GBP'), schema: currency.default('USD') },
  VAT_REGISTERED: yes('Business', 'Prices include tax', false, 'Shows the tax share on receipts and invoices'),
  TAX_LABEL: text('Business', 'Tax name', 'VAT', 'For example VAT, GST or sales tax'),
  VAT_RATE: { ...int('Business', 'Tax rate (%)', 20, 0), schema: z.coerce.number().min(0).max(100).default(20) },
  VAT_NUMBER: text('Business', 'Tax registration number', ''),

  LESSON_LENGTHS_MIN: { group: 'Lessons', label: 'Lesson lengths (minutes)', kind: 'list' as const, hint: 'Comma separated', schema: list(z.coerce.number().int().positive().max(600)).pipe(z.array(z.number()).min(1)).default([30, 45, 60, 90]) },
  INVOICE_CHARGE_TYPES: { group: 'Lessons', label: 'Invoice charge types', kind: 'list' as const, hint: 'Comma separated, in display order', schema: list(z.string().min(1).max(60)).pipe(z.array(z.string()).min(1).max(30)).default(['Lesson', 'Homework marking', 'Materials', 'Late cancellation fee', 'Other']) },
  LESSON_JOIN_EARLY_MIN: int('Lessons', 'Join early (minutes)', 15, 0),
  LESSON_JOIN_LATE_MIN: int('Lessons', 'Rejoin after the end (minutes)', 30, 0, 'Capped by the automatic end'),
  LESSON_AUTO_END_MIN: int('Lessons', 'End the call after the scheduled end (minutes)', 10),
  LESSON_END_WARNING_MIN: int('Lessons', 'Second end warning (minutes)', 5),
  BOARD_SESSION_MIN: int('Lessons', 'Whiteboard visit outside a lesson (minutes)', 60),
  CONNECTION_TEST_MIN: int('Lessons', 'Connection test length (minutes)', 5),

  BOOKING_WINDOW_MONTHS: int('Bookings', 'Book up to (months ahead)', 1),
  RECURRING_HORIZON_WEEKS: int('Bookings', 'Weekly series horizon (weeks)', 20),
  MIN_BOOKING_NOTICE_MIN: int('Bookings', 'Minimum notice (minutes)', 5),
  SLOT_STEP_MIN: int('Bookings', 'Start times every (minutes)', 15),
  UNPAID_EXPIRY_HOURS: int('Bookings', 'Unpaid offers expire after (hours)', 24),
  AUTO_PAY_LEAD_HOURS: int('Bookings', 'Saved cards pay before the deadline (hours)', 24, 0),
  CANCEL_CUTOFF_HOURS: int('Bookings', 'Free cancellation until (hours before)', 23, 0),
  LATE_RESCHEDULE_HOURS: int('Bookings', 'Late reschedule window (hours before)', 24),
  RESCHEDULE_CUTOFF_HOURS: int('Bookings', 'No rescheduling within (hours before)', 6),
  DECLINE_GRACE_HOURS: int('Bookings', 'Decline grace period (hours)', 2, 0),
  COOLING_OFF_DAYS: int('Bookings', 'Cooling-off period (days)', 14, 0, 'Set to 0 where no statutory cooling-off period applies'),

  PAYMENT_MODE: select('Payments', 'Payments', [['simulated', 'Simulated (no money moves)'], ['stripe', 'Stripe']] as const, 'simulated', 'Simulated payments are labelled everywhere and are meant for trying the app out'),
  STRIPE_SECRET_KEY: secret('Payments', 'Stripe secret key', 'sk_live_… or sk_test_…'),
  STRIPE_WEBHOOK_SECRET: secret('Payments', 'Stripe webhook signing secret', 'Point the Stripe webhook at <your address>/api/stripe/webhook'),

  EMAIL_TRANSPORT: select('Email', 'Delivery', [['capture', 'Keep in the email log only'], ['smtp', 'Send through SMTP']] as const, 'capture'),
  SMTP_HOST: text('Email', 'SMTP host', ''), SMTP_PORT: int('Email', 'SMTP port', 587),
  SMTP_SECURE: yes('Email', 'Use TLS from the start', false, 'Usually on for port 465 and off for 587'),
  SMTP_USER: text('Email', 'SMTP user', ''), SMTP_PASS: secret('Email', 'SMTP password'),
  MAIL_FROM: email('Email', 'From address'), MAIL_REPLY_TO: email('Email', 'Reply-to address'),
  MAIL_MAX_PER_HOUR: int('Email', 'Emails per hour', 50), EMAIL_MAX_ATTEMPTS: int('Email', 'Attempts per email', 5),
  MESSAGE_DIGEST_MIN: int('Email', 'Unread message digest (minutes)', 15), REMINDER_HOURS: int('Email', 'Lesson reminder (hours before)', 24),
  SPF_EXPECTED: text('Email', 'Expected SPF include', '', 'Checked on the email setup page'), DKIM_SELECTOR: text('Email', 'DKIM selector', ''),
  DNS_CHECK_SERVERS: { group: 'Email', label: 'DNS servers for checks', kind: 'list' as const, schema: list(z.union([z.ipv4(), z.ipv6()])).pipe(z.array(z.string()).min(1)).default(['1.1.1.1', '8.8.8.8']) },

  SELF_REGISTRATION: yes('Accounts', 'Allow students to register', true, 'Registrations wait for administrator approval'),
  ADULT_AGE: int('Accounts', 'Adult age', 18), MAX_GUARDIANS: int('Accounts', 'Parents per student', 2),
  PASSWORD_MIN_LENGTH: int('Accounts', 'Minimum password length', 10, 8),
  SESSION_TTL_DAYS: int('Accounts', 'Stay signed in (days)', 14), INVITE_TTL_DAYS: int('Accounts', 'Invitations last (days)', 7),
  REGISTRATION_TTL_DAYS: int('Accounts', 'Pending registrations last (days)', 30), RESET_TTL_MIN: int('Accounts', 'Password reset links last (minutes)', 60),
  ADMIN_SETUP_TTL_DAYS: int('Accounts', 'Tutor set-up links last (days)', 7),
  AUTH_RATE_LIMIT: int('Accounts', 'Sign-in attempts per window', 10), AUTH_RATE_WINDOW_MIN: int('Accounts', 'Sign-in attempt window (minutes)', 15),

  DATA_RETENTION_MONTHS: int('Data', 'Delete inactive learning data after (months)', 6), DELETION_WARNING_DAYS: int('Data', 'Warn before deletion (days)', 14),
  FINANCIAL_RETENTION_YEARS: int('Data', 'Keep financial records (years)', 7), BACKUP_RETENTION_DAYS: int('Data', 'Keep backups (days)', 30),
  LOG_RETENTION_DAYS: int('Data', 'Keep logs (days)', 30), EXPORT_TTL_HOURS: int('Data', 'Data export links last (hours)', 24),
  PDF_MAX_MB: int('Data', 'PDF upload limit (MB)', 50), IMAGE_MAX_MB: int('Data', 'Image upload limit (MB)', 20),
  MESSAGE_MAX_MB: int('Data', 'Message attachment limit (MB)', 20), IMAGE_MAX_EDGE: int('Data', 'Resize images to (pixels)', 2560),

  TOKEN_TTL_SECONDS: int('Advanced', 'Whiteboard and call token lifetime (seconds)', 300), DOWNLOAD_TTL_SECONDS: int('Advanced', 'Download link lifetime (seconds)', 300),
  ADMIN_LOG_LINES: int('Advanced', 'Log lines per page', 200), ADMIN_EMAIL_PAGE_SIZE: int('Advanced', 'Emails per page', 50),
  ADMIN_ANNOUNCEMENT_MAX_CHARS: int('Advanced', 'Announcement length limit', 5000),
};

export type SettingKey = keyof typeof settingFields;
export const settingKeys = Object.keys(settingFields) as SettingKey[];
export const secretKeys = settingKeys.filter(key => settingFields[key].kind === 'secret');
const stored = Object.fromEntries(settingKeys.map(key => [key, settingFields[key].schema])) as { [K in SettingKey]: (typeof settingFields)[K]['schema'] };
export const settingsSchema = infrastructure.extend(stored).superRefine((s, ctx) => {
  const issue = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  if (s.RESCHEDULE_CUTOFF_HOURS > s.LATE_RESCHEDULE_HOURS) issue('RESCHEDULE_CUTOFF_HOURS', 'Must not exceed the late reschedule window');
  if (s.VAT_REGISTERED && !s.VAT_NUMBER) issue('VAT_NUMBER', 'Required when prices include tax');
  if (s.PAYMENT_MODE === 'stripe' && (!s.STRIPE_SECRET_KEY || !s.STRIPE_WEBHOOK_SECRET)) issue('STRIPE_SECRET_KEY', 'Enter the Stripe secret key and webhook secret to use Stripe');
  if (s.EMAIL_TRANSPORT === 'smtp' && (!s.SMTP_HOST || !s.MAIL_FROM)) issue('SMTP_HOST', 'Enter the SMTP host and from address to send email');
});

export type Settings = z.infer<typeof settingsSchema>;
/** Defaults, then the environment, then values saved by the administrator. */
export function loadSettings(env: Record<string, unknown>, saved: Record<string, unknown> = {}): Settings {
  const result = settingsSchema.safeParse({ ...env, ...saved });
  if (!result.success) throw new Error(`Invalid settings: ${result.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  return result.data;
}

export const displayName = (s: Pick<Settings, 'TRADING_NAME' | 'BUSINESS_NAME'>) => s.TRADING_NAME || s.BUSINESS_NAME || 'Lessonboard';
export function publicSettings(s: Settings) {
  return {
    businessName: s.BUSINESS_NAME || displayName(s), tradingName: displayName(s),
    contactEmail: s.CONTACT_EMAIL, currency: s.CURRENCY, vatRegistered: s.VAT_REGISTERED, taxLabel: s.TAX_LABEL,
    lessonLengths: s.LESSON_LENGTHS_MIN, invoiceChargeTypes: s.INVOICE_CHARGE_TYPES, timezone: s.DEFAULT_TIMEZONE, adultAge: s.ADULT_AGE, selfRegistration: s.SELF_REGISTRATION,
    joinEarlyMin: s.LESSON_JOIN_EARLY_MIN, joinLateMin: Math.min(s.LESSON_JOIN_LATE_MIN, s.LESSON_AUTO_END_MIN),
    lessonAutoEndMin: s.LESSON_AUTO_END_MIN, lessonEndWarningMin: s.LESSON_END_WARNING_MIN, boardSessionMin: s.BOARD_SESSION_MIN,
    connectionTestMin: s.CONNECTION_TEST_MIN,
    bookingWindowMonths: s.BOOKING_WINDOW_MONTHS, recurringHorizonWeeks: s.RECURRING_HORIZON_WEEKS,
    minBookingNoticeMin: s.MIN_BOOKING_NOTICE_MIN, slotStepMin: s.SLOT_STEP_MIN,
    cancelCutoffHours: s.CANCEL_CUTOFF_HOURS, rescheduleCutoffHours: s.RESCHEDULE_CUTOFF_HOURS,
    unpaidExpiryHours: s.UNPAID_EXPIRY_HOURS, autoPayLeadHours: s.AUTO_PAY_LEAD_HOURS, testPaymentsAutoApprove: s.PAYMENT_MODE === 'simulated',
    lateRescheduleHours: s.LATE_RESCHEDULE_HOURS, coolingOffDays: s.COOLING_OFF_DAYS,
    dataRetentionMonths: s.DATA_RETENTION_MONTHS, passwordMinLength: s.PASSWORD_MIN_LENGTH,
    pdfMaxMb: s.PDF_MAX_MB, imageMaxMb: s.IMAGE_MAX_MB, imageMaxEdge: s.IMAGE_MAX_EDGE,
    messageMaxMb: s.MESSAGE_MAX_MB, vapidPublicKey: s.VAPID_PUBLIC_KEY,
    resetTtlMin: s.RESET_TTL_MIN, mailMaxPerHour: s.MAIL_MAX_PER_HOUR, adminAnnouncementMaxChars: s.ADMIN_ANNOUNCEMENT_MAX_CHARS, logRetentionDays: s.LOG_RETENTION_DAYS,
  };
}
