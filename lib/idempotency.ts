import { supabase } from "./db";
import { alert, failReason } from "./alert";

// Form idempotency for POST /api/lead (security-doctrine G1): one key per form view = one lead.
// Keys live in Supabase (lead_keys, supabase/schema.sql), so they hold across instances, cold
// starts and deploys. A row is the key and a done flag, no personal data. Only a sent lead keeps
// its row (24 h); a failed run deletes it, so a retry with the same key sends again.
export type Outcome = { status: number; body: { ok: boolean; error?: string } };

const TTL_MS = 24 * 60 * 60 * 1000;
// An unfinished row older than any function run (Vercel's limit is 300 s) is from a crashed run.
const STALE_MS = 5 * 60 * 1000;
const POLL_MS = 250;
const WAIT_MS = 20_000;

const SENT: Outcome = { status: 200, body: { ok: true } };
const BUSY: Outcome = { status: 409, body: { ok: false, error: "Already sending. Try again shortly." } };

// `key` is z.uuid()-validated by the caller, so it is safe in a PostgREST filter.
const row = (key: string) => `lead_keys?key=eq.${key}`;

type Claim = "new" | "done" | "busy";

async function claim(key: string): Promise<Claim> {
  const now = Date.now();
  const expired = new Date(now - TTL_MS).toISOString();
  const stale = new Date(now - STALE_MS).toISOString();
  await supabase(`lead_keys?or=(created_at.lt."${expired}",and(done.is.false,created_at.lt."${stale}"))`, {
    method: "DELETE",
  });
  const inserted = await supabase("lead_keys", {
    method: "POST",
    prefer: "resolution=ignore-duplicates,return=representation",
    body: { key },
  });
  if (((await inserted.json()) as unknown[]).length > 0) return "new";

  // Another run holds the key: wait for its result.
  for (const until = Date.now() + WAIT_MS; Date.now() < until; ) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    const rows = (await (await supabase(`${row(key)}&select=done`)).json()) as { done: boolean }[];
    if (rows.length === 0) return "busy"; // that run failed and freed the key: the visitor retries
    if (rows[0].done) return "done";
  }
  return "busy";
}

// Returns undefined after a failure, which it logs and alerts (no lead data, at most hourly per
// instance); never throws.
async function guarded<T>(step: string, alertText: (reason: string) => string, fn: () => Promise<T>) {
  try {
    return await fn();
  } catch (err) {
    console.error(`[idempotency] ${step} failed`, err);
    await alert(alertText(failReason(err)), `idempotency-${step}`);
    return undefined;
  }
}

// Runs `send` at most once per key; a repeat gets the first answer, a concurrent duplicate waits for it.
export async function once(key: string, send: () => Promise<Outcome>): Promise<Outcome> {
  const claimed = await guarded("claim", (r) => `duplicate check failed (${r}), lead sent without it`, () =>
    claim(key),
  );
  // Fail open: a lead must not be lost because the check is down (database outage, table missing).
  if (!claimed) return send();
  if (claimed === "done") return SENT;
  if (claimed === "busy") return BUSY;

  let result: Outcome | undefined;
  try {
    result = await send();
    return result;
  } finally {
    if (result?.status === 200) {
      await guarded("store", (r) => `duplicate check could not store a sent lead (${r}), a repeat may send again`, () =>
        supabase(row(key), { method: "PATCH", body: { done: true } }),
      );
    } else {
      await guarded("release", (r) => `duplicate check could not free a failed lead's key (${r}), its retry waits 5 min`, () =>
        supabase(row(key), { method: "DELETE" }),
      );
    }
  }
}
