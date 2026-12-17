import { createHash } from "crypto";

// Supabase via PostgREST — no client dependency for a few single-table calls.
// SUPABASE_SERVICE_ROLE_KEY is server-only (never NEXT_PUBLIC).

// IP is personal data under GDPR: store a salted hash instead of the raw value.
// Production must have the salt (an unsalted hash of an IPv4 is reversible); Preview has none by design.
export function hashIp(ip: string): string {
  const secret = process.env.IP_HASH_SECRET ?? "";
  if (!secret && process.env.VERCEL_ENV === "production") throw new Error("IP_HASH_SECRET missing in production");
  return createHash("sha256").update(`${ip}:${secret}`).digest("hex");
}

type LeadRow = {
  name: string;
  contact: string;
  ip_hash: string;
  event_id?: string;
  fbclid?: string;
  fbp?: string;
  consent: boolean;
};

type RestInit = { method?: "GET" | "POST" | "PATCH" | "DELETE"; prefer?: string; body?: unknown };

// One PostgREST call with the service key. Throws on a missing env or a non-2xx answer;
// the error message carries the HTTP status only (lib/alert.ts failReason reads it).
export async function supabase(path: string, { method = "GET", prefer, body }: RestInit = {}): Promise<Response> {
  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!SUPABASE_URL || !SERVICE_KEY) throw new Error("supabase env missing");
  const headers: Record<string, string> = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (prefer) headers.Prefer = prefer;
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    signal: AbortSignal.timeout(8000),
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`supabase ${method} failed: ${res.status}`);
  return res;
}

export async function saveLead(row: LeadRow): Promise<void> {
  await supabase("leads", { method: "POST", prefer: "return=minimal", body: row });
}

// Read-only ping for the keep-alive cron: one id, discarded. Never returns lead data.
export async function pingLeads(): Promise<void> {
  await supabase("leads?select=id&limit=1");
}
