// POST /api/lookup/{token}: the global lead lookup webhook. Body (JSON or form), or a GET with the same fields in the address: name, email, phone
// (common alternative names accepted). Answers with only a phone number as plain text (mentor, else sub-mentor, else
// the fallback number), and sends the full result to the outbound webhook set on the Lead lookup page.
import { NextResponse, type NextRequest } from "next/server";
import { rateLimit } from "@/lib/ingest/guards";
import { MAX_BODY_BYTES } from "@/lib/ingest/schema";
import { readBody } from "@/lib/ingest/webhook";
import { logger } from "@/lib/logger";
import { logWebhook, lookupAndLog, lookupInput, LookupInputError, lookupTokenMatches, replyPhone } from "@/lib/lookup";

type Params = { params: Promise<{ token: string }> };

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, GET, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" };
const reply = (status: number, body: unknown) => NextResponse.json(body, { status, headers: CORS });

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

const unauthorised = async () => {
  // Logged without the body (it isn't ours to keep), so an old URL left in Pabbly shows up in the history.
  if (rateLimit("lookup-401-log", 60, 60_000)) await logWebhook({ status: "rejected", httpStatus: 401, error: "Wrong or old lookup webhook URL" });
  return reply(401, { error: "unauthorised", message: "Wrong or old lookup webhook URL." });
};

/** With ?name=&email=&phone= it's a lookup like POST; a bare URL is a ping (some tools check it before saving it). */
export async function GET(req: NextRequest, { params }: Params) {
  if (!(await lookupTokenMatches((await params).token))) return unauthorised();
  const query = Object.fromEntries(req.nextUrl.searchParams);
  return Object.keys(query).length ? lookup(async () => query) : reply(200, { ok: true });
}

export async function POST(req: NextRequest, { params }: Params) {
  if (!(await lookupTokenMatches((await params).token))) return unauthorised();
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    await logWebhook({ status: "rejected", httpStatus: 400, error: "Body too large" });
    return reply(400, { error: "payload_too_large" });
  }
  return lookup(() => readBody(req));
}

async function lookup(read: () => Promise<unknown>) {
  if (!rateLimit("lookup", 1200, 60_000)) return reply(429, { error: "rate_limited" });
  const body = await read();
  if (!body) {
    await logWebhook({ status: "rejected", httpStatus: 400, error: "Body isn't JSON or form fields" });
    return reply(400, { error: "malformed_body" });
  }
  try {
    const { payload, lookupId } = await lookupAndLog(lookupInput(body as Record<string, unknown>), "webhook", true);
    const phone = replyPhone(payload.mentor_phone, payload.sub_mentor_phone);
    await logWebhook({ status: "received", lookupId, httpStatus: 200, body, response: JSON.stringify({ lead_type: payload.lead_type, mentor_name: payload.mentor_name, sub_mentor_name: payload.sub_mentor_name, replied: phone }) });
    return new NextResponse(phone, { status: 200, headers: { ...CORS, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof LookupInputError) {
      await logWebhook({ status: "rejected", httpStatus: 422, body, error: err.message });
      return reply(422, { error: "missing_contact", message: err.message });
    }
    logger.error({ err }, "lead lookup webhook failed");
    const message = err instanceof Error ? err.message : "Lookup failed";
    await logWebhook({ status: "rejected", httpStatus: 503, body, error: message });
    return reply(503, { error: "lookup_unavailable", message });
  }
}
