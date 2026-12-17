import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { POST } from "../app/api/lead/route";
import { hashIp } from "../lib/db";
import { alert } from "../lib/alert";

// Unit tests of the lead route: no server, no network (fetch is stubbed). Runs serially:
// the alert throttle and rate limits are module state.
test.describe.configure({ mode: "serial" });

const DB = "https://db.test";
const LEADS = `${DB}/rest/v1/leads`;
const KEYS = `${DB}/rest/v1/lead_keys`;
const LEAD_BOT_ID = "unit-lead";
const ALERT_BOT_ID = "unit-alert";
const LEAD_BOT = `https://api.telegram.org/bot${LEAD_BOT_ID}/`;
const ALERT_BOT = `https://api.telegram.org/bot${ALERT_BOT_ID}/`;
const LEAD = { name: "Test Person", contact: "+4700000000", consent: true };
const ENV: [string, string][] = [
  ["SUPABASE_URL", DB],
  ["SUPABASE_SERVICE_ROLE_KEY", "unit"],
  ["TG_CHAT_ID", "unit"],
  ["META_CAPI_TOKEN", "unit"],
  ["NEXT_PUBLIC_META_PIXEL_ID", "unit"],
  ["TELEGRAM_ALERT_CHAT_ID", "unit"],
  ["TG_BOT_TOKEN", LEAD_BOT_ID],
  ["TELEGRAM_ALERT_BOT_TOKEN", ALERT_BOT_ID],
];
for (const [name, value] of ENV) process.env[name] = value;

const realFetch = globalThis.fetch;
const realError = console.error;
test.afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realError;
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const noContent = () => new Response(null, { status: 204 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// `tg` lists the lead bot's status per attempt; alerts always get 200. `keysDown` fails the
// lead_keys table (all calls, or one HTTP method); otherwise it is a fake PostgREST table.
type Net = { db: number; tg: number[]; keysDown?: { status: number; method?: string } };
type KeyRow = { done: boolean; refused: boolean };

function stubNet({ db, tg, keysDown }: Net) {
  const tgQueue = [...tg];
  const net = {
    leadCalls: [] as string[],
    dbInserts: 0,
    keyCalls: 0,
    keyInserts: [] as unknown[],
    keyPatches: [] as unknown[],
    keys: new Map<string, KeyRow>(),
    alerts: [] as string[],
    errors: [] as string[],
  };
  const keyStore = (url: string, method: string, body: string): Response => {
    net.keyCalls++;
    if (keysDown && (!keysDown.method || keysDown.method === method)) return json({}, keysDown.status);
    const params = new URL(url).searchParams;
    const key = params.get("key")?.replace(/^eq\./, "");
    if (method === "POST") {
      const row = JSON.parse(body) as { key: string };
      net.keyInserts.push(row);
      if (net.keys.has(row.key)) return json([], 201); // resolution=ignore-duplicates
      net.keys.set(row.key, { done: false, refused: false });
      return json([row], 201);
    }
    const row = key ? net.keys.get(key) : undefined;
    if (method === "GET") return json(row ? [{ done: row.done, refused: row.refused }] : []);
    if (method === "PATCH" && key) {
      // An update filtered on refused=is.true matches only a refused row (return=representation).
      if (!row || (params.get("refused") === "is.true" && !row.refused)) return json([]);
      const patch = JSON.parse(body) as Partial<KeyRow>;
      net.keyPatches.push(patch);
      net.keys.set(key, { done: patch.done ?? row.done, refused: patch.refused ?? row.refused });
      return json([net.keys.get(key)]);
    }
    if (method === "DELETE" && key) net.keys.delete(key); // without a key: the expiry sweep
    return noContent();
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(ALERT_BOT)) {
      net.alerts.push(JSON.parse(String(init?.body)).text);
      return json({});
    }
    if (url.startsWith(LEAD_BOT)) {
      net.leadCalls.push(url);
      await sleep(20); // a real send takes time: lets a concurrent duplicate arrive mid-run
      return json({}, tgQueue.shift() ?? 200);
    }
    if (url.startsWith(KEYS)) return keyStore(url, init?.method ?? "GET", String(init?.body));
    if (url.startsWith(LEADS)) {
      net.dbInserts++;
      return new Response(null, { status: db });
    }
    return json({});
  }) as typeof fetch;
  console.error = (msg: string) => net.errors.push(msg);
  return net;
}

let ipSeq = 0;
const lead = (key: string = crypto.randomUUID()) => ({ ...LEAD, idempotencyKey: key });

async function send(body: Record<string, unknown>, ip = `10.0.1.${++ipSeq}`) {
  const res = await POST(
    new NextRequest("https://www.menface.pro/api/lead", {
      method: "POST",
      headers: { origin: "https://www.menface.pro", "x-vercel-forwarded-for": ip },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, body: await res.json() };
}

const noLeadData = (alerts: string[]) => {
  for (const a of alerts) {
    expect(a).not.toContain(LEAD.name);
    expect(a).not.toContain(LEAD.contact);
  }
};

test("Telegram fails twice: lead saved, one retry, one alert without lead data", async () => {
  const net = stubNet({ db: 201, tg: [500, 500] });
  const r = await send(lead());
  expect(r.status).toBe(200);
  expect(net.leadCalls).toHaveLength(2);
  expect(net.alerts).toEqual(["menface: lead saved, Telegram notify failed (500)"]);
  noLeadData(net.alerts);
});

test("Telegram fails once: the retry delivers, no alert", async () => {
  const net = stubNet({ db: 201, tg: [500, 200] });
  const r = await send(lead());
  expect(r.status).toBe(200);
  expect(net.leadCalls).toHaveLength(2);
  expect(net.alerts).toEqual([]);
});

test("database fails, Telegram works: alert says the lead is not in the database", async () => {
  const net = stubNet({ db: 500, tg: [200] });
  const r = await send(lead());
  expect(r.status).toBe(200);
  expect(net.alerts).toEqual(["menface: lead NOT saved in database (500), Telegram notify sent"]);
});

test("both fail: 502, both logged, one 'lead LOST' alert", async () => {
  const net = stubNet({ db: 500, tg: [500, 500] });
  const r = await send(lead());
  expect(r.status).toBe(502);
  expect(net.errors).toEqual([
    "[/api/lead] supabase save failed",
    "[/api/lead] telegram send failed (attempt 1)",
    "[/api/lead] telegram send failed (attempt 2)",
  ]);
  expect(net.alerts).toEqual(["menface: lead LOST, database (500) and Telegram (500) failed"]);
  noLeadData(net.alerts);
});

test("rate limit: alerts once per hour, not on every hit; a limited lead stores no key", async () => {
  const net = stubNet({ db: 201, tg: [] });
  const ip = "10.0.2.1";
  for (let i = 0; i < 3; i++) expect((await send(lead(), ip)).status).toBe(200);
  const limitedKey = crypto.randomUUID();
  const first = await send(lead(limitedKey), ip);
  expect(first.status).toBe(429);
  expect(net.alerts).toEqual(["menface: rate limit hit on /api/lead (leads)"]);
  expect(net.keys.has(limitedKey)).toBe(false);
  const second = await send(lead(), ip);
  expect(second.status).toBe(429);
  expect(net.alerts).toHaveLength(1);
});

test("concurrent duplicates of a rate-limited lead: both get 429, nothing sent or stored", async () => {
  const net = stubNet({ db: 201, tg: [] });
  const ip = "10.0.2.2";
  for (let i = 0; i < 3; i++) expect((await send(lead(), ip)).status).toBe(200);
  const key = crypto.randomUUID();
  const both = await Promise.all([send(lead(key), ip), send(lead(key), ip)]);
  expect(both.map((r) => r.status)).toEqual([429, 429]);
  expect(net.leadCalls).toHaveLength(3);
  expect(net.keys.has(key)).toBe(false);
});

// Two different leads from one IP pass the limit check together (2 of 3 used); the second to count is
// refused inside its send while a duplicate of it waits on its key. All three take the same number of
// awaits to reach the count, so the first-sent lead (no key repeat) counts first and the keyed one is
// refused; the real-stack run checks the same race against a real database.
async function raceToTheLimit(ip: string, refusedKey: string) {
  for (let i = 0; i < 2; i++) expect((await send(lead(), ip)).status).toBe(200);
  return Promise.all([send(lead(), ip), send(lead(refusedKey), ip), send(lead(refusedKey), ip)]);
}

test("leads racing past the limit: a duplicate of the refused one gets its 429, not 502", async () => {
  const net = stubNet({ db: 201, tg: [] });
  const key = crypto.randomUUID();
  const [sent, refused, duplicate] = await raceToTheLimit("10.0.2.6", key);
  expect(sent.status).toBe(200);
  expect(refused).toEqual({ status: 429, body: { ok: false, error: "Too many leads. Try later." } });
  expect(duplicate).toEqual(refused);
  expect(net.leadCalls).toHaveLength(3);
});

test("a refused lead's key is not stuck: its retry from an IP under the limit sends", async () => {
  const net = stubNet({ db: 201, tg: [] });
  const key = crypto.randomUUID();
  await raceToTheLimit("10.0.2.7", key);
  expect(await send(lead(key), "10.0.2.8")).toEqual({ status: 200, body: { ok: true } });
  expect(net.leadCalls).toHaveLength(4);
  expect(net.keys.get(key)).toEqual({ done: true, refused: false });
  // The take-over restarts created_at, or the stale sweep could delete the row mid-send.
  expect(net.keyPatches).toContainEqual({ refused: false, created_at: expect.any(String) });
});

test("taking over a refused key fails: the retry answers the stored 429 and never sends", async () => {
  const net = stubNet({ db: 201, tg: [], keysDown: { status: 500, method: "PATCH" } });
  const key = crypto.randomUUID();
  net.keys.set(key, { done: false, refused: true });
  expect(await send(lead(key))).toEqual({ status: 429, body: { ok: false, error: "Too many leads. Try later." } });
  expect(net.leadCalls).toHaveLength(0);
  expect(net.alerts).toEqual([
    "menface: duplicate check could not take over a refused lead's key (500), its retry may wait 5 min",
  ]);
});

test("a repeat of a lead still being sent waits for its success, though the lead reached the IP limit", async () => {
  const net = stubNet({ db: 201, tg: [] });
  const ip = "10.0.2.4";
  for (let i = 0; i < 2; i++) expect((await send(lead(), ip)).status).toBe(200);
  const key = crypto.randomUUID();
  const first = send(lead(key), ip);
  // Repeat once the first run has counted its lead and reached Telegram, so the repeat meets the limit.
  await expect.poll(() => net.leadCalls.length, { timeout: 2_000, intervals: [1] }).toBe(3);
  const repeat = send(lead(key), ip);
  expect(await Promise.all([first, repeat])).toEqual([
    { status: 200, body: { ok: true } },
    { status: 200, body: { ok: true } },
  ]);
  expect(net.leadCalls).toHaveLength(3);
});

test("over the lead limit with the key store down: 429, nothing sent", async () => {
  const ip = "10.0.2.5";
  stubNet({ db: 201, tg: [] });
  for (let i = 0; i < 3; i++) expect((await send(lead(), ip)).status).toBe(200);
  const net = stubNet({ db: 201, tg: [], keysDown: { status: 503 } });
  expect((await send(lead(), ip)).status).toBe(429);
  expect(net.leadCalls).toHaveLength(0);
});

test("a repeat of a sent lead still gets success after the IP reached the lead limit", async () => {
  const net = stubNet({ db: 201, tg: [] });
  const ip = "10.0.2.3";
  const key = crypto.randomUUID();
  expect((await send(lead(key), ip)).status).toBe(200);
  for (let i = 0; i < 2; i++) expect((await send(lead(), ip)).status).toBe(200);
  expect((await send(lead(), ip)).status).toBe(429);
  expect(await send(lead(key), ip)).toEqual({ status: 200, body: { ok: true } });
  expect(net.leadCalls).toHaveLength(3);
});

test("alert vars missing: log only, the visitor still gets success", async () => {
  delete process.env.TELEGRAM_ALERT_BOT_TOKEN;
  try {
    const net = stubNet({ db: 201, tg: [500, 500] });
    const r = await send(lead());
    expect(r.status).toBe(200);
    expect(net.alerts).toEqual([]);
    expect(net.errors).toContain("[alert] TELEGRAM_ALERT_* not set:");
  } finally {
    process.env.TELEGRAM_ALERT_BOT_TOKEN = ALERT_BOT_ID;
  }
});

test("IP hash: the salt is required in production only", () => {
  delete process.env.IP_HASH_SECRET;
  process.env.VERCEL_ENV = "preview";
  expect(hashIp("10.0.0.3")).toMatch(/^[0-9a-f]{64}$/);
  process.env.VERCEL_ENV = "production";
  try {
    expect(() => hashIp("10.0.0.3")).toThrow("IP_HASH_SECRET missing in production");
  } finally {
    delete process.env.VERCEL_ENV;
  }
});

test("every alert starts with 'menface:' (the bot also alerts for other sites)", async () => {
  const sent: string[] = [];
  globalThis.fetch = (async (_: RequestInfo | URL, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)).text);
    return json({});
  }) as typeof fetch;
  await alert("any text");
  expect(sent).toEqual(["menface: any text"]);
});

// Form idempotency (security-doctrine G1): one key per form view = one lead.

test("no or bad idempotency key: 400 'key', nothing sent or stored", async () => {
  const net = stubNet({ db: 201, tg: [] });
  for (const key of [undefined, "", "not-a-uuid", "../x", 42]) {
    const r = await send({ ...LEAD, idempotencyKey: key });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ ok: false, error: "key" });
  }
  expect(net.leadCalls).toEqual([]);
  expect(net.dbInserts).toBe(0);
  expect(net.keyCalls).toBe(0);
});

test("honeypot runs before the key check: a bot gets the silent fake success, nothing sent or stored", async () => {
  const net = stubNet({ db: 201, tg: [] });
  for (const key of [undefined, "not-a-uuid", crypto.randomUUID()]) {
    const r = await send({ ...LEAD, company: "Bot Inc", idempotencyKey: key });
    expect(r).toEqual({ status: 200, body: { ok: true } });
  }
  expect(net.leadCalls).toEqual([]);
  expect(net.dbInserts).toBe(0);
  expect(net.keyCalls).toBe(0);
});

test("repeat with the same key: one lead, one Telegram message, the first answer replayed", async () => {
  const net = stubNet({ db: 201, tg: [] });
  const key = crypto.randomUUID();
  const first = await send(lead(key));
  const repeat = await send(lead(key));
  expect(first).toEqual({ status: 200, body: { ok: true } });
  expect(repeat).toEqual(first);
  expect(net.dbInserts).toBe(1);
  expect(net.leadCalls).toHaveLength(1);
  expect(net.alerts).toEqual([]);
});

test("the stored record holds the key and its outcome flags only, no personal data", async () => {
  const net = stubNet({ db: 201, tg: [] });
  const key = crypto.randomUUID();
  await send(lead(key));
  expect(net.keyInserts).toEqual([{ key }]);
  expect(net.keyPatches).toEqual([{ done: true }]);
  expect(net.keys.get(key)).toEqual({ done: true, refused: false });
});

test("concurrent duplicates share one send", async () => {
  const net = stubNet({ db: 201, tg: [] });
  const key = crypto.randomUUID();
  const both = await Promise.all([send(lead(key)), send(lead(key))]);
  expect(both).toEqual([
    { status: 200, body: { ok: true } },
    { status: 200, body: { ok: true } },
  ]);
  expect(net.dbInserts).toBe(1);
  expect(net.leadCalls).toHaveLength(1);
});

test("replays do not count against the lead limit", async () => {
  const net = stubNet({ db: 201, tg: [] });
  const key = crypto.randomUUID();
  for (let i = 0; i < 5; i++) expect((await send(lead(key), "10.0.3.1")).status).toBe(200);
  expect(net.leadCalls).toHaveLength(1);
});

test("a failed send is not stored: the retry with the same key sends again", async () => {
  const net = stubNet({ db: 500, tg: [500, 500, 200] });
  const key = crypto.randomUUID();
  expect((await send(lead(key))).status).toBe(502);
  expect(net.keys.has(key)).toBe(false);
  expect((await send(lead(key))).status).toBe(200);
  expect(net.leadCalls).toHaveLength(3);
});

test("concurrent duplicates of a failing lead: one send, one alert, both get the failure", async () => {
  const net = stubNet({ db: 500, tg: [500, 500] });
  const key = crypto.randomUUID();
  const both = await Promise.all([send(lead(key)), send(lead(key))]);
  expect(both.map((r) => r.status)).toEqual([502, 502]);
  expect(net.dbInserts).toBe(1);
  expect(net.leadCalls).toHaveLength(2); // one send and its one retry
  expect(net.alerts).toEqual(["menface: lead LOST, database (500) and Telegram (500) failed"]);
});

test("a key-store read error while a duplicate waits never sends a second lead", async () => {
  test.setTimeout(60_000); // the duplicate waits out its full 20 s
  const net = stubNet({ db: 201, tg: [], keysDown: { status: 503, method: "GET" } });
  const key = crypto.randomUUID();
  const both = await Promise.all([send(lead(key)), send(lead(key))]);
  expect(net.leadCalls).toHaveLength(1);
  expect(net.dbInserts).toBe(1);
  expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
});

test("a failed expiry sweep does not skip the duplicate check", async () => {
  const net = stubNet({ db: 201, tg: [], keysDown: { status: 503, method: "DELETE" } });
  const key = crypto.randomUUID();
  await send(lead(key));
  await send(lead(key));
  expect(net.leadCalls).toHaveLength(1);
  expect(net.alerts).toEqual([]);
});

test("key store down: the lead is still sent once, one alert without lead data", async () => {
  const net = stubNet({ db: 201, tg: [], keysDown: { status: 503 } });
  const r = await send(lead());
  expect(r.status).toBe(200);
  expect(net.dbInserts).toBe(1);
  expect(net.leadCalls).toHaveLength(1);
  expect(net.alerts).toEqual(["menface: duplicate check failed (503), lead sent without it"]);
  noLeadData(net.alerts);
});

test("result not stored after a sent lead: alert, the visitor still gets success", async () => {
  const net = stubNet({ db: 201, tg: [], keysDown: { status: 500, method: "PATCH" } });
  const r = await send(lead());
  expect(r.status).toBe(200);
  expect(net.leadCalls).toHaveLength(1);
  expect(net.alerts).toEqual(["menface: duplicate check could not store a sent lead (500), a repeat may send again"]);
});
