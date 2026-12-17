# Backlog

Out-of-scope findings from review rounds, one line each.

- 2026-12-17 (fix/dup-ratelimit-msg review M1): leads from one IP that race past the lead-limit check together: the one refused inside the send frees its key, and a same-key duplicate waiting on it gets 502 instead of 429. Fix = a status column in `lead_keys` (schema change, Ivan runs the SQL), so a waiter replays the real answer instead of reading an empty row as a failure.
