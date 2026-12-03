# Configuration

Business settings are stored in the database and edited by the administrator under **Settings**. Changes apply immediately, without a restart. The settings are validated together, so a save that would leave an inconsistent combination is refused with a message. Every setting, with its default, is defined in `packages/shared/src/settings.ts`.

`.env` holds only the infrastructure options in the README. Secrets are generated into the `config` volume (`/config/secrets.env`).

## Settings groups

| Group | Contents |
|---|---|
| Business | Display and legal name, address, contact email, time zone, currency (two-decimal currencies only), tax name, rate and number |
| Lessons | Lesson lengths, invoice charge types, join windows, automatic end and warnings, whiteboard visit length, connection test length |
| Bookings | Booking window, weekly series horizon, notice, start-time step, payment deadline, saved-card timing, cancellation and reschedule rules, cooling-off period |
| Payments | Simulated or Stripe; Stripe secret key and webhook secret |
| Email | Delivery (email log or SMTP), SMTP details, from and reply-to, sending limits, reminders, DNS check values |
| Accounts | Self-registration, adult age, parents per student, password length, session and link lifetimes, sign-in limits |
| Data | Retention periods, backup and log retention, upload limits |
| Advanced | Token and download link lifetimes, admin page sizes |

Stripe and SMTP secrets are never sent back to the browser. The form shows that a value is set; leave it as it is to keep the stored value.

## Payments

- **Simulated** (default): lessons are confirmed without moving money and are labelled as tests everywhere, including the admin overview.
- **Stripe**: enter the secret key and the webhook signing secret, and point a Stripe webhook at `https://<your domain>/api/stripe/webhook`. Saving Stripe mode without both keys is refused.

## Email

- **Email log** (default): nothing is sent. Messages appear under **Email**, and invitation and password links are shown in full so the administrator can pass them on.
- **SMTP**: enter the host and from address (plus user and password if your provider needs them), then choose SMTP. **Email → Email sending and DNS checks** shows the SPF, DKIM and DMARC records it can see and has **Send test email**.

## Legal documents

The terms and privacy notice start as general templates. Edit them under **Settings → Legal**. Placeholders such as `{{BUSINESS_NAME}}` or `{{CANCEL_CUTOFF_HOURS}}` are filled in from Settings, and lines starting with `#` are headings. Publishing creates a new version; everyone except the administrator accepts it at their next sign-in. Have them reviewed for your country.
