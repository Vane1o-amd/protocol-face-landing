# Security notes: menface.pro

## Known gaps

### Lead-path alerts (lib/alert.ts)
- A failed Telegram send is retried once. Then Ivan gets an alert on any lead-path failure
  (Telegram, database, or both = lead lost) and on rate-limit hits (at most one per hour per
  instance). Alerts carry no lead data, only the step and an HTTP status or error name, e.g.
  `menface: lead saved, Telegram notify failed (500)`.
- Env: `TELEGRAM_ALERT_BOT_TOKEN`, `TELEGRAM_ALERT_CHAT_ID` (Vercel Production, Sensitive).
  Missing vars = log only, the visitor's response never changes.
- The bot is Ivan's existing alert-only bot @uptimealertsibot (it also sends his uptime alerts),
  so its token lives in two places: the uptime monitor and this Vercel project.
- **Handover to Roman: delete both Vercel vars first.** Roman must not get the token of Ivan's
  uptime bot, and alerts would otherwise keep going to Ivan.

### Rate limits are per server instance
- `lib/rateLimit.ts` keeps counts in module memory, so each Vercel instance counts separately
  and a cold start resets them; an attempt counts even when delivery fails.

### Content-Security-Policy (proxy.ts)
- Per-request nonce: `script-src 'self' 'nonce-…' 'strict-dynamic'`, no `'unsafe-inline'`, no
  `'unsafe-eval'` (dev mode only adds eval for React stack traces). Next puts the nonce on its own
  scripts; `app/layout.tsx` passes it to the consent-gated Pixel and Clarity loaders, and
  `'strict-dynamic'` lets them load fbevents.js and clarity.js.
- Cost: reading the nonce renders every page per request instead of serving a static file.
- `style-src` keeps `'unsafe-inline'`: React and motion write `style` attributes, which a nonce
  cannot cover. Accepted: style injection is far weaker than script injection.

### Form idempotency (lib/idempotency.ts)
- The form sends a UUID key made once per form view (new when name, contact or consent change, or
  after a success); `/api/lead` answers a repeat of a key with the first answer instead of a second lead.
  Missing or malformed key = 400 `"key"` (the form asks to reload).
- Keys live in Supabase `lead_keys` (`supabase/schema.sql`): key, created_at and two outcome flags
  (done = sent, refused = rate-limited), no personal data, RLS on with no policies. A sent lead's
  key is replayed for 24 h, then deleted by the next submit's sweep; a failed run deletes its row,
  so a retry sends again.
- A concurrent duplicate never sends: it gets the first run's answer (200, 429 if that run was
  refused, 502 if it failed), or 409 if the first run is still going after 20 s. A run that
  crashed mid-send blocks its key for 5 min (`maxDuration` 120 s in the route).
- An IP over the lead limit is refused (429) before its key is claimed, so it stores nothing; a
  repeat of a lead that was sent, refused or is still being sent gets that lead's answer. Only an
  actual delivery counts against the limit. Leads from one IP that race past that check together
  are counted inside the send: the one over the limit marks its row refused, and a later retry of
  that key takes the row over (an update that matches only while it is still refused, so one
  retry wins).
- Fails open: if `lead_keys` is unreachable or missing, the lead is still sent and Ivan gets
  `menface: duplicate check failed (…), lead sent without it` (hourly per instance).

### Supabase keep-alive cron
- `/api/keepalive` (daily Vercel cron, `vercel.json`) reads one lead id so the free-plan project never pauses; GET only, needs `Authorization: Bearer $CRON_SECRET` (Vercel env, set by Ivan; missing = 500), never writes or returns lead data, alerts on failure.
