-- menface.pro leads — run once in Supabase SQL editor.
create table public.leads (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  name text not null,
  contact text not null,
  ip_hash text not null,
  event_id uuid,
  fbclid text,
  fbp text,
  consent boolean not null default true
);

-- RLS on, no policies: anon/authenticated fully denied. Only writer is the
-- server via the service_role key (bypasses RLS), never shipped to the browser.
alter table public.leads enable row level security;

create index leads_created_at_idx on public.leads (created_at desc);

-- Form idempotency keys for /api/lead (lib/idempotency.ts). Added 2026-12-17: run this block once.
-- A row is a key and its outcome flags (done = sent, refused = rate-limited), no personal data.
-- The route deletes rows older than 24 h and unfinished rows older than 5 min; RLS on with no
-- policies, as for leads. `refused` came later: an existing database gets it from
-- supabase/migrations/2026-12-17-lead-key-status.sql.
create table public.lead_keys (
  key uuid primary key,
  created_at timestamptz not null default now(),
  done boolean not null default false,
  refused boolean not null default false
);
alter table public.lead_keys enable row level security;
create index lead_keys_created_at_idx on public.lead_keys (created_at);
