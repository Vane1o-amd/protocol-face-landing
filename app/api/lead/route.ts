import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { rateLimitCheap, rateLimit, leadLimitReached } from "@/lib/rateLimit";
import { sendLead, type LeadData } from "@/lib/telegram";
import { sendLeadEvent } from "@/lib/meta-capi";
import { saveLead, hashIp } from "@/lib/db";
import { alert, failReason } from "@/lib/alert";
import { once, replay, SENT, type Outcome } from "@/lib/idempotency";

// Worst case about 70 s when every call times out (key store 3 × 8 s, database 8 s, Telegram 2 × 8 s,
// CAPI 8 s, alerts 2 × 5 s). Pinned under 5 minutes so lib/idempotency.ts can treat an unfinished
// key that old as crashed.
export const maxDuration = 120;

const LeadSchema = z.object({
  // Made once per form view (components/ApplyForm.tsx): a repeat of it is answered, not sent again.
  idempotencyKey: z.uuid(),
  name: z.string().trim().min(1).max(200),
  contact: z.string().trim().min(1).max(200),
  consent: z.boolean().refine((v) => v === true, "Consent required"),
  eventId: z.string().uuid().optional(),
  fbclid: z.string().max(512).optional(),
  fbclidAt: z.number().int().positive().optional(),
  fbp: z.string().max(512).optional(),
  company: z.string().max(200).optional(),
});

function clientIp(req: NextRequest): string {
  const fwd = req.headers.get("x-vercel-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  const real = req.headers.get("x-real-ip");
  if (real) return real.trim();
  return "0.0.0.0";
}

// Hardcoded: the domain never changes, so no env var. Local runs get 403 by design.
const ALLOWED_ORIGINS = new Set([
  "https://menface.pro",
  "https://www.menface.pro",
]);

function originAllowed(req: NextRequest): boolean {
  const origin = req.headers.get("origin")?.toLowerCase();
  return !!origin && ALLOWED_ORIGINS.has(origin);
}

// One retry: a single Telegram hiccup must not cost a notification. Returns the last error, or null.
async function sendLeadWithRetry(lead: LeadData): Promise<unknown> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await sendLead(lead);
      return null;
    } catch (err) {
      lastError = err;
      console.error(`[/api/lead] telegram send failed (attempt ${attempt})`, err);
    }
  }
  return lastError;
}

export async function POST(req: NextRequest) {
  if (!originAllowed(req)) {
    return NextResponse.json({ ok: false, error: "Origin not allowed" }, { status: 403 });
  }

  const ip = clientIp(req);

  if (!rateLimitCheap(ip)) {
    await alert("rate limit hit on /api/lead (requests)", "rate-limit");
    return NextResponse.json(
      { ok: false, error: "Too many requests. Try later." },
      { status: 429 },
    );
  }

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON" }, { status: 400 });
  }

  // Honeypot first: a bot that fills the hidden field gets the silent fake success, whatever else
  // it sent (no key, bad fields), so the answer never tells it which check caught it.
  const company = (raw as { company?: unknown } | null)?.company;
  if (typeof company === "string" && company.trim().length > 0) {
    return NextResponse.json({ ok: true });
  }

  const parsed = LeadSchema.safeParse(raw);
  if (!parsed.success) {
    // "key": the client shows "reload the page" (a form without a valid key cannot be sent).
    if (parsed.error.issues.some((i) => i.path[0] === "idempotencyKey")) {
      return NextResponse.json({ ok: false, error: "key" }, { status: 400 });
    }
    const firstIssue = parsed.error.issues[0];
    const msg = firstIssue?.message ?? "Validation error";
    return NextResponse.json({ ok: false, error: msg }, { status: 400 });
  }

  const d = parsed.data;
  // Over the lead limit: refuse before the key is claimed. A refused run frees its key, and a
  // concurrent duplicate would read that as a failed send (502); now both get 429. A repeat of a
  // lead that was sent, or is being sent, still gets that lead's answer.
  if (leadLimitReached(ip)) {
    const { status, body } = (await replay(d.idempotencyKey)) ?? (await rateLimited());
    return NextResponse.json(body, { status });
  }
  const { status, body } = await once(d.idempotencyKey, () => deliver(d, ip, req));
  return NextResponse.json(body, { status });
}

async function rateLimited(): Promise<Outcome> {
  await alert("rate limit hit on /api/lead (leads)", "rate-limit");
  return { status: 429, body: { ok: false, error: "Too many leads. Try later." } };
}

async function deliver(d: z.infer<typeof LeadSchema>, ip: string, req: NextRequest): Promise<Outcome> {
  // Counts the lead; refuses only when concurrent leads from this IP passed the check above together.
  if (!rateLimit(ip)) return rateLimited();

  const leadData: LeadData = {
    name: d.name,
    contact: d.contact,
  };

  // The DB is the system of record, Telegram the notification: the lead is lost only if both fail.
  let dbError: unknown = null;
  try {
    await saveLead({
      name: d.name,
      contact: d.contact,
      ip_hash: hashIp(ip),
      event_id: d.eventId,
      fbclid: d.fbclid,
      fbp: d.fbp,
      consent: d.consent,
    });
  } catch (err) {
    dbError = err;
    console.error("[/api/lead] supabase save failed", err);
  }
  const tgError = await sendLeadWithRetry(leadData);

  if (dbError && tgError) {
    await alert(`lead LOST, database (${failReason(dbError)}) and Telegram (${failReason(tgError)}) failed`);
    return { status: 502, body: { ok: false, error: "Delivery failed. Try later." } };
  }
  if (tgError) await alert(`lead saved, Telegram notify failed (${failReason(tgError)})`);
  if (dbError) await alert(`lead NOT saved in database (${failReason(dbError)}), Telegram notify sent`);

  // CAPI only for leads with an eventId: the form sends one only after a marketing yes on the banner.
  if (d.eventId) {
    try {
      await sendLeadEvent({
        name: d.name,
        contact: d.contact,
        eventId: d.eventId,
        fbclid: d.fbclid,
        fbclidAt: d.fbclidAt,
        fbp: d.fbp,
        ip,
        userAgent: req.headers.get("user-agent") ?? undefined,
      });
    } catch (err) {
      // CAPI failure never blocks the lead: the Pixel still has the event.
      console.error("[/api/lead] CAPI send failed", err);
    }
  }

  return SENT;
}

export async function GET() {
  return NextResponse.json({ ok: false, error: "Method not allowed" }, { status: 405 });
}