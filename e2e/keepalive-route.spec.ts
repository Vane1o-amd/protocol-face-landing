import { test, expect } from "@playwright/test";
import { NextRequest } from "next/server";
import { GET } from "../app/api/keepalive/route";

// Unit tests of the keep-alive route: fetch is stubbed, no server, no network.
test.describe.configure({ mode: "serial" });

const DB = "https://db.test";
const ALERT_BOT_ID = "unit-alert";
const SECRET = "unit-cron-secret";
process.env.SUPABASE_URL = DB;
process.env.SUPABASE_SERVICE_ROLE_KEY = "unit";
process.env.TELEGRAM_ALERT_BOT_TOKEN = ALERT_BOT_ID;
process.env.TELEGRAM_ALERT_CHAT_ID = "unit";

async function call(auth: string | null, db: number | "throw") {
  const dbCalls: { url: string; method: string }[] = [];
  const alerts: string[] = [];
  const realFetch = globalThis.fetch;
  const realError = console.error;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(`https://api.telegram.org/bot${ALERT_BOT_ID}/`)) {
      alerts.push(JSON.parse(String(init?.body)).text);
      return new Response("{}", { status: 200 });
    }
    dbCalls.push({ url, method: init?.method ?? "GET" });
    if (db === "throw") throw new TypeError("fetch failed");
    return new Response('[{"id":1}]', { status: db });
  }) as typeof fetch;
  console.error = () => {};
  try {
    const headers: Record<string, string> = auth ? { authorization: auth } : {};
    const res = await GET(new NextRequest("https://www.menface.pro/api/keepalive", { headers }));
    return { status: res.status, body: await res.json(), dbCalls, alerts };
  } finally {
    globalThis.fetch = realFetch;
    console.error = realError;
  }
}

test("missing CRON_SECRET returns 500 without touching the database", async () => {
  delete process.env.CRON_SECRET;
  const r = await call(`Bearer ${SECRET}`, 200);
  expect(r.status).toBe(500);
  expect(r.dbCalls).toHaveLength(0);
});

test("no or wrong auth returns 401 without touching the database", async () => {
  process.env.CRON_SECRET = SECRET;
  for (const auth of [null, "Bearer wrong", SECRET]) {
    const r = await call(auth, 200);
    expect(r.status).toBe(401);
    expect(r.dbCalls).toHaveLength(0);
  }
});

test("valid auth does one read and returns only ok:true", async () => {
  const r = await call(`Bearer ${SECRET}`, 200);
  expect(r.status).toBe(200);
  expect(r.body).toEqual({ ok: true });
  expect(r.dbCalls).toEqual([{ url: `${DB}/rest/v1/leads?select=id&limit=1`, method: "GET" }]);
  expect(r.alerts).toHaveLength(0);
});

test("database error returns 502 and alerts once per hour", async () => {
  const first = await call(`Bearer ${SECRET}`, 503);
  expect(first.status).toBe(502);
  expect(first.alerts).toEqual(["menface: keepalive: database not reachable (503)"]);
  const second = await call(`Bearer ${SECRET}`, "throw");
  expect(second.status).toBe(502);
  expect(second.alerts).toHaveLength(0);
});
