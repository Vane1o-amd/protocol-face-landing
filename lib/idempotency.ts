import { supabase } from "./db";
import { alert, failReason } from "./alert";

// Form idempotency for POST /api/lead (security-doctrine G1): one key per form view = one lead.
// Keys live in Supabase (lead_keys, supabase/schema.sql), so they hold across instances, cold
// starts and deploys. A row is the key, its created_at and two outcome flags (done = sent,
// refused = rate-limited): no personal data. A sent lead's row is replayed for 24 h, then deleted
// by the next submit's sweep. A refused run keeps its row marked refused, so a duplicate waiting on
// it gets the same 429; a later retry takes the row over. A failed run deletes its row at once, so
// a retry with the same key sends again.
export type Outcome = { status: number; body: { ok: boolean; error?: string } };

const TTL_MS = 24 * 60 * 60 * 1000;
// An unfinished row older than any run (app/api/lead/route.ts maxDuration 120 s) is from a crashed
// run; refused rows also count as unfinished, so they go at 5 min too (a retry then inserts afresh).
const STALE_MS = 5 * 60 * 1000;
const POLL_MS = 250;
const WAIT_MS = 20_000;

export const SENT: Outcome = { status: 200, body: { ok: true } };
export const REFUSED: Outcome = { status: 429, body: { ok: false, error: "Too many leads. Try later." } };
export const FAILED: Outcome = { status: 502, body: { ok: false, error: "Delivery failed. Try later." } };
const BUSY: Outcome = { status: 409, body: { ok: false, error: "Still sending. Try again in a few minutes." } };

// `key` is z.uuid()-validated by the caller, so it is safe in a PostgREST filter.
const row = (key: string) => `lead_keys?key=eq.${key}`;
const readKey = async (key: string) =>
  (await (await supabase(`${row(key)}&select=done,refused`)).json()) as { done: boolean; refused: boolean }[];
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

// True when this run owns the key; false when another run holds it. Throws only when the insert
// fails (store down), the one case where the caller may send without the check.
async function claim(key: string): Promise<boolean> {
  await sweep();
  const inserted = await supabase("lead_keys", {
    method: "POST",
    prefer: "resolution=ignore-duplicates,return=representation",
    body: { key },
  });
  if (((await inserted.json()) as unknown[]).length > 0) return true;
  return takeOver(key);
}

// A refused run's row is free for a retry. The update matches only while the row is still refused,
// so of concurrent retries exactly one takes it. created_at restarts, or the stale sweep could
// delete the row under the new run. An error here means "held": never a send; it alerts, since an
// update that landed but timed out leaves the key unowned (409 for its retries until the sweep).
async function takeOver(key: string): Promise<boolean> {
  const taken = await guarded(
    "takeover",
    (r) => `duplicate check could not take over a refused lead's key (${r}), its retry may wait 5 min`,
    async () => {
      const res = await supabase(`${row(key)}&refused=is.true`, {
        method: "PATCH",
        prefer: "return=representation",
        body: { refused: false, created_at: new Date().toISOString() },
      });
      return ((await res.json()) as unknown[]).length > 0;
    },
  );
  return taken === true;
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
      if (rows[0].refused) return REFUSED;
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
    } else if (result === REFUSED) {
      await guarded("refuse", (r) => `duplicate check could not store a refused lead (${r}), its retry waits 5 min`, () =>
        supabase(row(key), { method: "PATCH", body: { refused: true } }),
      );
    } else {
      await guarded("release", (r) => `duplicate check could not free a failed lead's key (${r}), its retry waits 5 min`, () =>
        supabase(row(key), { method: "DELETE" }),
      );
    }
  }
}
