import { supabase } from "./db";
import { alert, failReason } from "./alert";

// Form idempotency for POST /api/lead (security-doctrine G1): one key per form view = one lead.
// Keys live in Supabase (lead_keys, supabase/schema.sql), so they hold across instances, cold
// starts and deploys. A row is the key, its created_at and a done flag: no personal data. A sent
// lead's row is replayed for 24 h, then deleted by the next submit's sweep; a failed run deletes
// its row at once, so a retry with the same key sends again.
export type Outcome = { status: number; body: { ok: boolean; error?: string } };

const TTL_MS = 24 * 60 * 60 * 1000;
// An unfinished row older than any run (app/api/lead/route.ts maxDuration 120 s) is from a crashed run.
const STALE_MS = 5 * 60 * 1000;
const POLL_MS = 250;
const WAIT_MS = 20_000;

export const SENT: Outcome = { status: 200, body: { ok: true } };
const FAILED: Outcome = { status: 502, body: { ok: false, error: "Delivery failed. Try later." } };
const BUSY: Outcome = { status: 409, body: { ok: false, error: "Still sending. Try again in a few minutes." } };

// `key` is z.uuid()-validated by the caller, so it is safe in a PostgREST filter.
const row = (key: string) => `lead_keys?key=eq.${key}`;
const readKey = async (key: string) =>
  (await (await supabase(`${row(key)}&select=done`)).json()) as { done: boolean }[];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Best effort: a failed sweep only delays cleanup (the next submit sweeps again) and must not
// switch the duplicate check off.
async function sweep(): Promise<void> {
  const now = Date.now();
  const expired = new Date(now - TTL_MS).toISOString();
  const stale = new Date(now - STALE_MS).toISOString();
  try {
    await supabase(`lead_keys?or=(created_at.lt."${expired}",and(done.is.false,created_at.lt."${stale}"))`, {
      method: "DELETE",
    });
  } catch (err) {
    console.error("[idempotency] sweep failed", err);
  }
}

// True when this run owns the key; false when another run holds it. Throws when the store is down.
async function claim(key: string): Promise<boolean> {
  await sweep();
  const inserted = await supabase("lead_keys", {
    method: "POST",
    prefer: "resolution=ignore-duplicates,return=representation",
    body: { key },
  });
  return ((await inserted.json()) as unknown[]).length > 0;
}

// The answer of the run that holds the key. Read errors only mean "ask again": once another run
// holds the key, this one never sends.
async function firstRunOutcome(key: string): Promise<Outcome> {
  const until = Date.now() + WAIT_MS;
  while (true) {
    try {
      const rows = await readKey(key);
      if (rows.length === 0) return FAILED; // that run failed and freed the key
      if (rows[0].done) return SENT;
    } catch (err) {
      console.error("[idempotency] wait read failed", err);
    }
    if (Date.now() >= until) return BUSY;
    await sleep(POLL_MS);
  }
}

// The answer to a repeat of `key` without running a send: the first run's answer (waiting while it
// runs), or null when no run holds the key or the store cannot be read.
export async function replay(key: string): Promise<Outcome | null> {
  try {
    if ((await readKey(key)).length === 0) return null;
  } catch (err) {
    console.error("[idempotency] replay read failed", err);
    return null;
  }
  return firstRunOutcome(key);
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
  const owned = await guarded("claim", (r) => `duplicate check failed (${r}), lead sent without it`, () =>
    claim(key),
  );
  // Fail open: a lead must not be lost because the check is down (database outage, table missing).
  if (owned === undefined) return send();
  if (!owned) return firstRunOutcome(key);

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
