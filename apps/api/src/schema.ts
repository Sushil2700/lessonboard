import { pgTable, uuid, text, timestamp, integer, boolean, jsonb, date, uniqueIndex, unique, index, primaryKey, customType, doublePrecision, check } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { Policy } from '@lessonboard/shared';
import type Stripe from 'stripe';
const key = () => uuid('id').defaultRandom().primaryKey();
const at = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const created = () => at('created_at').defaultNow().notNull();
const bytes = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

export const users = pgTable('users', {
  id: key(), role: text('role', { enum: ['admin', 'tutor', 'student', 'parent'] }).notNull(), name: text('name').notNull(),
  email: text('email').notNull().unique(), passwordHash: text('password_hash').notNull(), dateOfBirth: date('date_of_birth'),
  status: text('status', { enum: ['active', 'pending_parent', 'disabled'] }).notNull().default('active'),
  timezone: text('timezone'), lastLoginAt: at('last_login_at'), lastLessonAt: at('last_lesson_at'), deletionDueAt: at('deletion_due_at'),
  deletionWarnedAt: at('deletion_warned_at'), birthdayNotifiedAt: at('birthday_notified_at'), createdAt: created(),
});
export const sessions = pgTable('sessions', {
  id: key(), tokenHash: text('token_hash').notNull().unique(), csrf: text('csrf').notNull(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }), expiresAt: at('expires_at').notNull(), createdAt: created(),
});
export const guardians = pgTable('guardians', {
  id: key(), parentId: uuid('parent_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  studentId: uuid('student_id').notNull().references(() => users.id, { onDelete: 'cascade' }), relationship: text('relationship').notNull().default('guardian'),
  consentedAt: at('consented_at').notNull(), termsVersion: text('terms_version').notNull(), consentIp: text('consent_ip').notNull(), revokedAt: at('revoked_at'),
  allowBookingConfirmation: boolean('allow_booking_confirmation').notNull().default(false),
}, t => [uniqueIndex('guardian_pair').on(t.parentId, t.studentId)]);
export const invites = pgTable('invites', {
  id: key(), email: text('email').notNull(), name: text('name').notNull().default(''), kind: text('kind', { enum: ['student', 'parent', 'reset'] }).notNull(),
  studentId: uuid('student_id').references(() => users.id, { onDelete: 'cascade' }), tutorId: uuid('tutor_id').references(() => users.id, { onDelete: 'cascade' }),
  parentId: uuid('parent_id').references(() => users.id, { onDelete: 'cascade' }),
  resetUserId: uuid('reset_user_id').references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(), expiresAt: at('expires_at').notNull(), usedAt: at('used_at'), createdAt: created(),
}, t => [check('invites_reset_subject', sql`${t.kind} <> 'reset' or ${t.resetUserId} is not null`)]);
/** Self-registration requests. No account exists until an administrator approves one. */
export const registrations = pgTable('registrations', {
  id: key(), name: text('name').notNull(), email: text('email').notNull().unique(), dateOfBirth: date('date_of_birth').notNull(), passwordHash: text('password_hash').notNull(),
  parentName: text('parent_name'), parentEmail: text('parent_email'), versions: jsonb('versions').$type<Record<string, string>>().notNull(), ip: text('ip').notNull(), createdAt: created(),
});
export const pairs = pgTable('pairs', {
  id: key(), tutorId: uuid('tutor_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  studentId: uuid('student_id').notNull().references(() => users.id, { onDelete: 'cascade' }), createdAt: created(),
}, t => [uniqueIndex('tutor_student').on(t.tutorId, t.studentId)]);
export const availability = pgTable('availability', {
  id: key(), tutorId: uuid('tutor_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  weekday: integer('weekday').notNull(), startTime: text('start_time').notNull(), endTime: text('end_time').notNull(), timezone: text('timezone').notNull(),
});
export const series = pgTable('booking_series', {
  id: key(), pairId: uuid('pair_id').notNull().references(() => pairs.id, { onDelete: 'cascade' }),
  firstStartAt: at('first_start_at').notNull(), timezone: text('timezone').notNull(), durationMin: integer('duration_min').notNull(),
  priceMinor: integer('price_minor').notNull(), note: text('note').notNull().default(''), active: boolean('active').notNull().default(true),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }), generatedThrough: at('generated_through'), createdAt: created(),
});
export const bookings = pgTable('bookings', {
  id: key(), pairId: uuid('pair_id').notNull().references(() => pairs.id, { onDelete: 'cascade' }),
  tutorId: uuid('tutor_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  startAt: at('start_at').notNull(), endAt: at('end_at').notNull(), durationMin: integer('duration_min').notNull(), priceMinor: integer('price_minor'),
  status: text('status', { enum: ['requested', 'awaiting_payment', 'confirmed', 'completed', 'declined', 'cancelled', 'expired'] }).notNull(),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }), paidBy: uuid('paid_by').references(() => users.id, { onDelete: 'set null' }),
  note: text('note').notNull().default(''), policySnapshot: jsonb('policy_snapshot').$type<Policy>().notNull(),
  earlyStartRequestedAt: at('early_start_requested_at'), termsAcceptedAt: at('terms_accepted_at'), stripeCheckoutId: text('stripe_checkout_id').unique(),
  cancelledAt: at('cancelled_at'), cancelledBy: uuid('cancelled_by').references(() => users.id, { onDelete: 'set null' }), cancelReason: text('cancel_reason'),
  seriesId: uuid('series_id').references(() => series.id, { onDelete: 'set null' }), seriesOccurrenceAt: at('series_occurrence_at'),
  graceUntil: at('grace_until'), createdAt: created(),
}, t => [uniqueIndex('series_occurrence').on(t.seriesId, t.seriesOccurrenceAt), index('booking_pair_start').on(t.pairId, t.startAt)]);
export const reschedules = pgTable('reschedule_requests', {
  id: key(), bookingId: uuid('booking_id').notNull().references(() => bookings.id, { onDelete: 'cascade' }),
  requestedBy: uuid('requested_by').notNull().references(() => users.id, { onDelete: 'cascade' }), newStartAt: at('new_start_at').notNull(),
  requestedAt: at('requested_at').notNull().defaultNow(), hoursBeforeStart: doublePrecision('hours_before_start').notNull(),
  status: text('status', { enum: ['pending', 'accepted', 'declined', 'expired'] }).notNull().default('pending'), decidedAt: at('decided_at'),
});
// Invoices for charges outside a booking. Names are copied so the financial record outlives deleted accounts.
export const invoices = pgTable('invoices', {
  id: key(), number: integer('number').generatedAlwaysAsIdentity().notNull().unique(),
  pairId: uuid('pair_id').references(() => pairs.id, { onDelete: 'set null' }), tutorId: uuid('tutor_id').references(() => users.id, { onDelete: 'set null' }),
  studentName: text('student_name').notNull(), tutorName: text('tutor_name').notNull(),
  status: text('status', { enum: ['open', 'paid', 'void'] }).notNull().default('open'), totalMinor: integer('total_minor').notNull(), vatMinor: integer('vat_minor').notNull(),
  note: text('note').notNull().default(''), dueDate: date('due_date'), paidAt: at('paid_at'), paidBy: uuid('paid_by').references(() => users.id, { onDelete: 'set null' }),
  settledOutside: text('settled_outside'), voidedAt: at('voided_at'), termsAcceptedAt: at('terms_accepted_at'), createdAt: created(),
}, t => [index('invoice_pair').on(t.pairId), check('invoice_total_positive', sql`${t.totalMinor} > 0`)]);
export const invoiceItems = pgTable('invoice_items', {
  id: key(), invoiceId: uuid('invoice_id').notNull().references(() => invoices.id, { onDelete: 'cascade' }), position: integer('position').notNull(),
  chargeType: text('charge_type').notNull(), description: text('description').notNull().default(''), serviceDate: date('service_date'),
  quantity: integer('quantity').notNull(), unitMinor: integer('unit_minor').notNull(),
}, t => [uniqueIndex('invoice_item_position').on(t.invoiceId, t.position)]);
export const payments = pgTable('payments', {
  id: key(), bookingId: uuid('booking_id').references(() => bookings.id, { onDelete: 'set null' }), invoiceId: uuid('invoice_id').references(() => invoices.id, { onDelete: 'set null' }),
  payerName: text('payer_name').notNull(), payerEmail: text('payer_email').notNull(), amountMinor: integer('amount_minor').notNull(),
  vatMinor: integer('vat_minor').notNull(), currency: text('currency').notNull(), stripePaymentIntent: text('stripe_payment_intent').notNull().unique(),
  receiptUrl: text('receipt_url'), paidAt: at('paid_at').notNull().defaultNow(),
});
// Persist the exact provider request before calling Stripe, so retries after a crash are identical.
export const checkouts = pgTable('checkouts', {
  id: key(), bookingId: uuid('booking_id').references(() => bookings.id, { onDelete: 'set null' }), invoiceId: uuid('invoice_id').references(() => invoices.id, { onDelete: 'set null' }),
  payerId: uuid('payer_id').references(() => users.id, { onDelete: 'set null' }), payerName: text('payer_name').notNull(),
  request: jsonb('request').$type<Stripe.Checkout.SessionCreateParams>().notNull(), vatMinor: integer('vat_minor').notNull(),
  stripeId: text('stripe_id').unique(), status: text('status').notNull().default('pending'), createdAt: created(),
});
export const refunds = pgTable('refunds', {
  id: key(), paymentId: uuid('payment_id').notNull().references(() => payments.id, { onDelete: 'cascade' }),
  amountMinor: integer('amount_minor').notNull(), reason: text('reason').notNull(), stripeRefundId: text('stripe_refund_id').unique(),
  idempotencyKey: text('idempotency_key').notNull().unique(), status: text('status').notNull().default('pending'), createdAt: created(),
});
// One saved card per payer. The card itself stays at Stripe; these are its references and what the payer sees.
export const savedCards = pgTable('saved_cards', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  stripeCustomerId: text('stripe_customer_id').notNull(), stripePaymentMethodId: text('stripe_payment_method_id').notNull().unique(),
  brand: text('brand').notNull(), last4: text('last4').notNull(), expMonth: integer('exp_month').notNull(), expYear: integer('exp_year').notNull(),
  consentedAt: at('consented_at').notNull(), createdAt: created(),
});
// The payer whose saved card pays a workspace's lessons automatically: at most one per workspace.
export const autoPayers = pgTable('auto_payers', {
  pairId: uuid('pair_id').primaryKey().references(() => pairs.id, { onDelete: 'cascade' }),
  payerId: uuid('payer_id').notNull().references(() => users.id, { onDelete: 'cascade' }), createdAt: created(),
});
// One automatic charge attempt, saved before Stripe is called so a retry after a crash continues the same payment.
export const autoCharges = pgTable('auto_charges', {
  id: key(), bookingId: uuid('booking_id').references(() => bookings.id, { onDelete: 'set null' }),
  payerId: uuid('payer_id').references(() => users.id, { onDelete: 'set null' }), payerName: text('payer_name').notNull(), payerEmail: text('payer_email').notNull(),
  amountMinor: integer('amount_minor').notNull(), vatMinor: integer('vat_minor').notNull(),
  stripeCustomerId: text('stripe_customer_id').notNull(), stripePaymentMethodId: text('stripe_payment_method_id').notNull(),
  stripePaymentIntent: text('stripe_payment_intent').unique(), status: text('status', { enum: ['pending', 'succeeded', 'failed'] }).notNull().default('pending'),
  failure: text('failure'), createdAt: created(),
}, t => [uniqueIndex('auto_charge_pending').on(t.bookingId).where(sql`${t.status} = 'pending'`), index('auto_charge_booking').on(t.bookingId)]);
// Cards to remove at Stripe after their owner removed them or was deleted; the worker retries until Stripe confirms.
export const cardRemovals = pgTable('card_removals', { stripePaymentMethodId: text('stripe_payment_method_id').primaryKey(), createdAt: created() });
export const webhookEvents = pgTable('webhook_events', { id: text('id').primaryKey(), type: text('type').notNull(), createdAt: created() });
export const lessons = pgTable('lessons', {
  id: key(), bookingId: uuid('booking_id').notNull().unique().references(() => bookings.id, { onDelete: 'cascade' }),
  livekitRoom: text('livekit_room').notNull(), startedAt: at('started_at'), endedAt: at('ended_at'), callEndedAt: at('call_ended_at'),
});
// One row per person per lesson call, written when they receive a join token.
export const lessonAttendance = pgTable('lesson_attendance', {
  bookingId: uuid('booking_id').notNull().references(() => bookings.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  firstJoinedAt: at('first_joined_at').notNull().defaultNow(), lastJoinedAt: at('last_joined_at').notNull().defaultNow(),
}, t => [primaryKey({ columns: [t.bookingId, t.userId] })]);
export const adminAudit = pgTable('admin_audit', {
  id: key(), actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }), action: text('action').notNull(),
  targetId: uuid('target_id'), details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}), createdAt: created(),
}, t => [index('admin_audit_time').on(t.createdAt)]);
export const lessonReports = pgTable('lesson_reports', {
  bookingId: uuid('booking_id').primaryKey().references(() => bookings.id, { onDelete: 'cascade' }),
  summary: text('summary').notNull(), homework: text('homework').notNull().default(''), nextSteps: text('next_steps').notNull().default(''),
  updatedAt: at('updated_at').notNull().defaultNow(),
});
export const connectionTests = pgTable('connection_tests', {
  id: key(), userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: at('expires_at').notNull(), state: bytes('state'),
}, t => [index('connection_test_expiry').on(t.expiresAt)]);
// Each extra connection-test tab is its own Yjs document; the tab list lives in connection_tests.state.
export const connectionTestDocuments = pgTable('connection_test_documents', {
  testId: uuid('test_id').notNull().references(() => connectionTests.id, { onDelete: 'cascade' }), tabId: uuid('tab_id').notNull(), state: bytes('state').notNull(),
}, t => [primaryKey({ columns: [t.testId, t.tabId] })]);
export const boards = pgTable('boards', {
  id: key(), pairId: uuid('pair_id').notNull().references(() => pairs.id, { onDelete: 'cascade' }),
  kind: text('kind', { enum: ['whiteboard', 'code'] }).notNull().default('whiteboard'), title: text('title').notNull(),
  sortOrder: integer('sort_order').notNull(), archivedAt: at('archived_at'),
});
export const yjsDocuments = pgTable('yjs_documents', {
  name: uuid('name').primaryKey().references(() => boards.id, { onDelete: 'cascade' }), state: bytes('state').notNull(), updatedAt: at('updated_at').notNull().defaultNow(),
});
/** Room-wide scientific calculator; removed with its tutor–student workspace. */
export const calculators = pgTable('calculators', {
  pairId: uuid('pair_id').primaryKey().references(() => pairs.id, { onDelete: 'cascade' }),
  state: bytes('state').notNull(), updatedAt: at('updated_at').notNull().defaultNow(),
});
export const boardEvents = pgTable('board_events', {
  id: key(), boardId: uuid('board_id').notNull().references(() => boards.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }), at: at('at').notNull().defaultNow(),
  op: text('op').notNull(), elementId: text('element_id').notNull(), elementJson: jsonb('element_json'),
}, t => [index('board_events_time').on(t.boardId, t.at)]);
export const files = pgTable('files', {
  id: key(), pairId: uuid('pair_id').notNull().references(() => pairs.id, { onDelete: 'cascade' }),
  uploaderId: uuid('uploader_id').references(() => users.id, { onDelete: 'set null' }), name: text('name').notNull(),
  mime: text('mime').notNull(), sizeBytes: integer('size_bytes').notNull(), storageKey: text('storage_key').notNull().unique(),
  pageCount: integer('page_count'), createdAt: created(),
  threadId: uuid('thread_id').references(() => threads.id, { onDelete: 'cascade' }),
});
export const threads = pgTable('threads', {
  id: key(), pairId: uuid('pair_id').notNull().references(() => pairs.id, { onDelete: 'cascade' }),
  kind: text('kind', { enum: ['student_tutor', 'parent_tutor'] }).notNull(), parentId: uuid('parent_id').references(() => users.id, { onDelete: 'cascade' }),
}, t => [unique('thread_members').on(t.pairId, t.kind, t.parentId).nullsNotDistinct()]);
export const messages = pgTable('messages', {
  id: key(), threadId: uuid('thread_id').notNull().references(() => threads.id, { onDelete: 'cascade' }),
  senderId: uuid('sender_id').notNull().references(() => users.id, { onDelete: 'cascade' }), body: text('body').notNull(),
  fileId: uuid('file_id').references(() => files.id, { onDelete: 'set null' }), createdAt: created(), readAt: at('read_at'),
}, t => [index('message_thread_time').on(t.threadId, t.createdAt)]);
export const legalDocuments = pgTable('legal_documents', {
  id: key(), kind: text('kind', { enum: ['terms', 'privacy'] }).notNull(), version: text('version').notNull(),
  publishedAt: at('published_at').notNull(), contentMd: text('content_md').notNull(),
}, t => [uniqueIndex('legal_version').on(t.kind, t.version)]);
export const consents = pgTable('consents', {
  id: key(), userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
  documentId: uuid('document_id').notNull().references(() => legalDocuments.id), acceptedAt: at('accepted_at').notNull().defaultNow(),
  ip: text('ip'), onBehalfOf: uuid('on_behalf_of').references(() => users.id, { onDelete: 'set null' }),
  subjectRef: text('subject_ref').notNull(),
});
export const deletionLog = pgTable('deletion_log', { id: key(), subjectRef: text('subject_ref').notNull(), deletedAt: at('deleted_at').notNull().defaultNow(), scope: text('scope').notNull() });
export const emailOutbox = pgTable('email_outbox', {
  id: key(), toAddress: text('to_address').notNull(), userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  template: text('template').notNull(), data: jsonb('data_json').$type<Record<string, string>>().notNull(),
  category: text('category').notNull().default('account'), dedupeKey: text('dedupe_key').unique(),
  status: text('status').notNull().default('pending'), attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: at('next_attempt_at').notNull().defaultNow(), sentAt: at('sent_at'), lastError: text('last_error'), createdAt: created(),
});
export const emailPreferences = pgTable('email_preferences', {
  id: key(), userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }), category: text('category').notNull(), enabled: boolean('enabled').notNull().default(true),
}, t => [uniqueIndex('email_preference').on(t.userId, t.category)]);
export const pushSubscriptions = pgTable('push_subscriptions', {
  id: key(), userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }), endpoint: text('endpoint').notNull().unique(), keys: jsonb('keys').$type<{ p256dh: string; auth: string }>().notNull(),
});
export const pushOutbox = pgTable('push_outbox', {
  id: key(), userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  title: text('title').notNull(), url: text('url').notNull(), createdAt: created(),
});
export const dataRequests = pgTable('data_requests', {
  id: key(), userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }), requestedBy: uuid('requested_by').references(() => users.id, { onDelete: 'set null' }),
  kind: text('kind', { enum: ['export', 'delete'] }).notNull(), status: text('status').notNull().default('pending'),
  storageKey: text('storage_key'), expiresAt: at('expires_at'), createdAt: created(),
});
export const objectDeletions = pgTable('object_deletions', { storageKey: text('storage_key').primaryKey(), createdAt: created() });
/** Settings saved by the administrator; the defaults and environment fill in the rest. */
export const appSettings = pgTable('app_settings', { key: text('key').primaryKey(), value: jsonb('value').notNull(), updatedAt: at('updated_at').defaultNow().notNull() });
