import { NextRequest, NextResponse } from "next/server";
import { requireApiKey } from "@/lib/api-auth";
import { sendEmail } from "@/lib/email";
import { parseInboundLeadBody, processInboundLead } from "@/lib/inboundLead";
import { dbInboundLeadStore } from "@/lib/inboundLeadDb";
import { dbSuppressionStore } from "@/lib/suppressionDb";

/**
 * POST /api/crm/inbound-leads
 * Authenticated inbound lead magnet intake: upsert Account/Contact, dedupe open
 * Opportunity, log Activity, optionally email the kit download link via SES.
 */
export async function POST(req: NextRequest) {
  const denied = requireApiKey(req);
  if (denied) return denied;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const parsed = parseInboundLeadBody(body);
  if (!parsed.ok) {
    return NextResponse.json(
      { error: parsed.error.message, field: parsed.error.field },
      { status: 400 }
    );
  }

  const outcome = await processInboundLead(parsed.value, {
    store: dbInboundLeadStore,
    suppression: dbSuppressionStore,
    sendEmail,
  });

  if (!outcome.ok) {
    return NextResponse.json(
      {
        ok: false,
        error: outcome.error,
        contactId: outcome.result.contactId,
        accountId: outcome.result.accountId,
        opportunityId: outcome.result.opportunityId,
        emailSent: false,
      },
      { status: 502 }
    );
  }

  const { contactId, accountId, opportunityId, emailSent } = outcome.result;
  return NextResponse.json(
    { ok: true, contactId, accountId, opportunityId, emailSent },
    { status: 200 }
  );
}
