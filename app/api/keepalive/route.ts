import { createHash, timingSafeEqual } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { pingLeads } from "@/lib/db";
import { alert, failReason } from "@/lib/alert";

// Daily Vercel cron (vercel.json): one read keeps the free-plan Supabase project from pausing.
const sha = (s: string) => createHash("sha256").update(s).digest();

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error("[keepalive] CRON_SECRET not set");
    return NextResponse.json({ ok: false }, { status: 500 });
  }
  const auth = req.headers.get("authorization") ?? "";
  if (!timingSafeEqual(sha(auth), sha(`Bearer ${secret}`))) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }
  try {
    await pingLeads();
    return NextResponse.json({ ok: true });
  } catch (err) {
    await alert(`keepalive: database not reachable (${failReason(err)})`, "keepalive");
    return NextResponse.json({ ok: false }, { status: 502 });
  }
}
