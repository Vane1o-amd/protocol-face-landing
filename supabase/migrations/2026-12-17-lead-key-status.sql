-- lead_keys outcome: a lead refused by the per-IP limit keeps its key row, marked refused, so a
-- duplicate waiting on it gets the same 429 instead of reading a freed key as a failed send
-- (lib/idempotency.ts). With done (= sent) the row now holds every stored outcome.
-- Additive and backward compatible: the default keeps the live code, which never names the
-- column, working; safe to run twice. Run it in the Supabase SQL editor BEFORE the code ships, and
-- give the go only after the check query below returns its row: code without the column answers
-- duplicates 409 after 20 s and alerts on every refused lead.
alter table public.lead_keys add column if not exists refused boolean not null default false;
notify pgrst, 'reload schema';

-- Check (read-only, safe to repeat). Expect one row: refused | boolean | NO | false
select column_name, data_type, is_nullable, column_default
from information_schema.columns
where table_schema = 'public' and table_name = 'lead_keys' and column_name = 'refused';

-- Code rollback to f8ebfbb needs no SQL: that code reads a refused row as still sending, so a retry
-- of such a key gets 409 for at most 5 min, until the sweep removes the row.
-- Column rollback, only after the code is back on f8ebfbb or older (that code never names it):
-- alter table public.lead_keys drop column if exists refused;
