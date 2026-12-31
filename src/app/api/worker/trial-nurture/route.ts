import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { activities, contacts, nurtureEmailSends, trialAccounts, trialNurtureSteps, unsubscribeTokens } from "@/db/schema";
import { and, asc, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { isDripSendingEnabled } from "@/lib/killSwitch";
import { decide, dueAt, render, renderSubject, Step, NURTURE_PRODUCTS, sequenceKey } from "@/lib/trialNurture/schedule";
import { NURTURE_BATCH, NURTURE_ENDED_STATUS, retireReason, lateFirstStepConfig, lateFirstStepAction, manualOverrideConfig, manualOverride, countsAsEmailed } from "@/lib/trialNurture/queue";
import { nurtureAlert, errorMessage } from "@/lib/trialNurture/alerts";
import { copyFor } from "@/lib/trialNurture/copy";
import { missingLinkFields, assertSafeNurtureText, UNFILLED_PLACEHOLDER_RE } from "@/lib/trialNurture/links";
import { trialNurtureBccAddress } from "@/lib/trialNurture/bcc";
import { isExcludedWorkspace, isExcludedEmail, isStep5ManualWorkspace, junkReason } from "@/lib/trialNurture/exclusions";
import { emailDeliverabilityReason } from "@/lib/trialNurture/mailQuality";
import { mintConfirmEmailUrl } from "@/lib/trialNurture/confirmEmailLink";
import { SIGNUP_PRODUCT, VERIFY_REMINDER_PRODUCT, contactTrialHistory, signupCreatedAtOf } from "@/lib/trialNurture/signupEnrolment";
import { EMAIL_ALREADY_SENT_REASON } from "@/lib/trialNurture/emailSendClaim";
import { sendEmail, NURTURE_FROM_EMAIL, SIGNUP_NURTURE_FROM_EMAIL, NURTURE_REPLY_TO, LIST_UNSUBSCRIBE_MAILTO } from "@/lib/email";
import { generateUnsubscribeToken } from "@/lib/tokens";
import { renderNurtureHtml, escapeHtml, htmlHasUnfilledPlaceholder, htmlToVisibleText, htmlHrefs } from "@/lib/trialNurture/htmlTemplate";
import { listUnsubscribeHeaders, publicUnsubscribeUrl } from "@/lib/unsubscribe";
import { softphoneDbNeedsRenumber, SOFTPHONE_SEQ_MARKER_STEP, SOFTPHONE_SEQ_MARKER_REASON } from "@/lib/trialNurture/softphoneStepMap";

async function run(req: NextRequest) {
  if (!process.env.CRON_SECRET || req.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`)
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  // Kill switch BEFORE any DB access: when off this route is a pure no-op.
  if (!isDripSendingEnabled()) return NextResponse.json({ enabled: false, sent: 0 });

  const now = new Date();
  // Queue = rows that can still act (mirror of isQueueCandidate in lib/trialNurture/queue.ts),
  // least recently processed first. Without the filter + ORDER BY the same 50 dead rows were
  // returned every run and new signups/trials never got a first email (17-25 Nov 2026).
  const rows = await db.select({ t: trialAccounts, c: contacts }).from(trialAccounts)
    .innerJoin(contacts, eq(trialAccounts.contactId, contacts.id))
    .where(and(
      eq(trialAccounts.planStatus, "trial"),
      inArray(trialAccounts.product, [...NURTURE_PRODUCTS]),
      or(isNull(trialAccounts.trialEndsAt), gt(trialAccounts.trialEndsAt, now)),
    ))
    .orderBy(sql`${trialAccounts.updatedAt} asc nulls first`, asc(trialAccounts.id))
    .limit(NURTURE_BATCH);
  // Touch every picked row so the next run starts with the rows not seen for longest (rotation).
  if (rows.length) {
    await db.update(trialAccounts).set({ updatedAt: now }).where(inArray(trialAccounts.id, rows.map((r) => r.t.id)));
  }
  const late = lateFirstStepConfig();
  const overrides = manualOverrideConfig();
  let sent = 0, skipped = 0, failed = 0, held = 0, retired = 0, heldLate = 0;
  const failures: Array<{ trialAccountId: string; appId: string; step: number; error: string }> = [];
  // Finished rows leave the queue: plan_status='ended' (revived by trial.started / email.verified / plan.changed).
  const retire = async (id: string, product: string, steps: number[], dec: ReturnType<typeof decide>) => {
    const why = retireReason(product, steps, dec);
    if (!why) return;
    await db.update(trialAccounts).set({ planStatus: NURTURE_ENDED_STATUS, updatedAt: new Date() })
      .where(and(eq(trialAccounts.id, id), eq(trialAccounts.planStatus, "trial")));
    console.log(JSON.stringify({ level: "info", msg: "trial_nurture_retired", trialAccountId: id, reason: why }));
    retired++;
  };

  for (const rec of rows) {
    let t = rec.t;
    const c = rec.c;
    // Excluded workspaces / contacts: never auto-send, never claim a step (no DB write).
    if (isExcludedWorkspace(t) || isExcludedEmail(c.email)) {
      console.log(JSON.stringify({ level: "info", msg: "trial_nurture_hold_excluded", trialAccountId: t.id }));
      held++; continue;
    }
    // If they verified after being enrolled in the reminder, promote to finish_setup
    // (clears reminder steps so step 1 of the welcome drip is due immediately).
    if (t.product === VERIFY_REMINDER_PRODUCT && c.emailVerified) {
      await db.update(trialAccounts).set({ product: SIGNUP_PRODUCT, updatedAt: new Date() }).where(eq(trialAccounts.id, t.id));
      await db.delete(trialNurtureSteps).where(eq(trialNurtureSteps.trialAccountId, t.id));
      t = { ...t, product: SIGNUP_PRODUCT };
    }
    const allowUnverified = t.product === VERIFY_REMINDER_PRODUCT;
    const junk = junkReason(t, c, { allowUnverified });
    if (junk) {
      console.log(JSON.stringify({ level: "info", msg: "trial_nurture_hold_junk", trialAccountId: t.id, reason: junk }));
      held++; continue;
    }
    const deliverability = await emailDeliverabilityReason(c.email);
    if (deliverability) {
      console.log(JSON.stringify({ level: "info", msg: "trial_nurture_hold_junk", trialAccountId: t.id, reason: deliverability }));
      held++; continue;
    }
    let done = await db.select({ step: trialNurtureSteps.step, status: trialNurtureSteps.status, reason: trialNurtureSteps.reason, createdAt: trialNurtureSteps.createdAt }).from(trialNurtureSteps).where(eq(trialNurtureSteps.trialAccountId, t.id));
    // Softphone v2: lazy stamp + renumber legacy indices before decide/claim (idempotent).
    if (t.product === "generic_softphone") {
      const rawSteps = done.map((r) => r.step);
      if (!rawSteps.includes(SOFTPHONE_SEQ_MARKER_STEP)) {
        await db.insert(trialNurtureSteps).values({
          trialAccountId: t.id, step: SOFTPHONE_SEQ_MARKER_STEP, status: "skipped", reason: SOFTPHONE_SEQ_MARKER_REASON,
        }).onConflictDoNothing();
      }
      if (softphoneDbNeedsRenumber(rawSteps)) {
        // 5→6 then 4→5 via temp offsets to satisfy unique (trial, step)
        await db.execute(sql`UPDATE trial_nurture_steps SET step = step + 100 WHERE trial_account_id = ${t.id} AND step IN (4, 5)`);
        await db.execute(sql`UPDATE trial_nurture_steps SET step = 6 WHERE trial_account_id = ${t.id} AND step = 105`);
        await db.execute(sql`UPDATE trial_nurture_steps SET step = 5 WHERE trial_account_id = ${t.id} AND step = 104`);
        done = await db.select({ step: trialNurtureSteps.step, status: trialNurtureSteps.status, reason: trialNurtureSteps.reason, createdAt: trialNurtureSteps.createdAt }).from(trialNurtureSteps).where(eq(trialNurtureSteps.trialAccountId, t.id));
      } else if (!rawSteps.includes(SOFTPHONE_SEQ_MARKER_STEP)) {
        done = await db.select({ step: trialNurtureSteps.step, status: trialNurtureSteps.status, reason: trialNurtureSteps.reason, createdAt: trialNurtureSteps.createdAt }).from(trialNurtureSteps).where(eq(trialNurtureSteps.trialAccountId, t.id));
      }
    }
    // Signup finish-setup re-check before any send: the contact's OTHER trial rows (any plan_status)
    // and the signup age at enrolment. decide() records a skip with the reason instead of sending.
    let signupGuard: { contactHasPriorProductTrial?: boolean; contactHasProject?: boolean; signupCreatedAt?: Date | null } = {};
    if (t.product === SIGNUP_PRODUCT || t.product === VERIFY_REMINDER_PRODUCT) {
      const others = await db.select({ product: trialAccounts.product, projectCreatedAt: trialAccounts.projectCreatedAt })
        .from(trialAccounts).where(and(eq(trialAccounts.contactId, c.id), ne(trialAccounts.id, t.id)));
      const h = contactTrialHistory(others);
      signupGuard = { contactHasPriorProductTrial: h.hasPriorProductTrial, contactHasProject: h.hasProject, signupCreatedAt: signupCreatedAtOf(c) };
    }
    // A manual catch-up skip counts as an email: the next worker email waits >= 24h after it.
    const sentTimes = done.filter(countsAsEmailed).map((r) => (r.createdAt ? new Date(r.createdAt).getTime() : 0));
    const lastSentAt = sentTimes.length ? new Date(Math.max(...sentTimes)) : null;
    let d = decide({ ...t, product: t.product as any, planStatus: t.planStatus as any, unsubscribed: !!c.unsubscribed, emailVerified: !!c.emailVerified, sentSteps: done.map((r) => r.step as Step), lastSentAt, ...signupGuard }, now);
    if (d.action === "wait" || d.action === "stop") { await retire(t.id, t.product, done.map((r) => r.step), d); continue; }
    // Sales sends email 05 manually for these tenants: record step 5 as skipped, never send it.
    if (d.action === "send" && d.step === 5 && isStep5ManualWorkspace(t)) d = { step: 5, action: "skip", reason: "manual_sales" };
    const key = sequenceKey(t.product)!;
    const copy = copyFor(key, d.step)!;
    // Copy not final (e.g. hosted_pbx / generic_softphone drafts): hold, don't send or claim.
    if (d.action === "send" && !copy.final) { held++; continue; }
    // Backlog guard: a never-emailed row whose first email is long overdue is held (default) or
    // skipped until Head of Marketing decides; NURTURE_LATE_FIRST_STEP_POLICY / _MAX_HOURS.
    if (d.action === "send") {
      const stepDueAt = dueAt(d.step, { ...t, product: t.product as any, planStatus: t.planStatus as any, unsubscribed: !!c.unsubscribed, emailVerified: !!c.emailVerified, sentSteps: done.map((r) => r.step as Step), lastSentAt });
      // Per-contact decision (env lists) wins over the global policy.
      const manual = manualOverride({ cfg: overrides, email: c.email, appId: t.appId, product: t.product, hasAnyStep: done.some((r) => r.step > 0), dueAt: stepDueAt, now, maxHours: late.maxHours });
      const lateAction = manual ? null : lateFirstStepAction({ everEmailed: sentTimes.length > 0, dueAt: stepDueAt, now, enrolledAt: t.enrolledAt, ...late });
      if (manual) {
        console.log(JSON.stringify({ level: "info", msg: "trial_nurture_manual_skip", trialAccountId: t.id, appId: t.appId, step: d.step, reason: manual.reason }));
        d = { step: d.step, action: "skip", reason: manual.reason };
      }
      if (lateAction === "hold") {
        console.log(JSON.stringify({ level: "info", msg: "trial_nurture_hold_late_first_step", trialAccountId: t.id, appId: t.appId, step: d.step }));
        held++; heldLate++; continue;
      }
      if (lateAction === "skip") d = { step: d.step, action: "skip", reason: "late_first_step" };
    }
    // Hold (don't send a broken link) when sip_domain / accountName needed by this step is missing.
    let verifyUrl: string | null = null;
    if (d.action === "send" && t.product === VERIFY_REMINDER_PRODUCT) {
      const minted = await mintConfirmEmailUrl({
        objectId: c.objectId,
        secret: process.env.WEBHOOK_SECRET,
        apiBase: process.env.SESSIONCLOUD_API_URL,
      });
      if (!minted.ok && minted.reason === "already_verified") {
        await db.update(trialAccounts).set({ product: SIGNUP_PRODUCT, updatedAt: new Date() }).where(eq(trialAccounts.id, t.id));
        await db.delete(trialNurtureSteps).where(eq(trialNurtureSteps.trialAccountId, t.id));
        t = { ...t, product: SIGNUP_PRODUCT };
        done = [];
        d = decide({ ...t, product: t.product as any, planStatus: t.planStatus as any, unsubscribed: !!c.unsubscribed, emailVerified: true, sentSteps: [], lastSentAt, ...signupGuard }, now);
        if (d.action === "wait" || d.action === "stop") { await retire(t.id, t.product, [], d); continue; }
      } else if (!minted.ok) {
        console.log(JSON.stringify({
          level: "info", msg: "trial_nurture_hold_verify_url",
          reason: "verify_url_unavailable",
          trialAccountId: t.id, appId: t.appId, step: d.step,
        }));
        held++;
        continue;
      } else {
        verifyUrl = minted.url;
      }
    }
    if (d.action === "send") {
      const missing = missingLinkFields(d.step, { sipDomain: t.sipDomain, accountName: t.accountName, trialEndsAt: t.trialEndsAt, verifyUrl }, t.product);
      if (missing.length) {
        console.log(JSON.stringify({
          level: "info", msg: "trial_nurture_hold_missing_link_field",
          trialAccountId: t.id, appId: t.appId, step: d.step, missing,
          reason: missing.includes("verify_url") ? "verify_url_unavailable" : undefined,
        }));
        held++;
        continue;
      }
    }
    // Render before claiming so a leftover {token} holds (unclaimed, retried next run) instead of sending raw braces.
    const fields = { accountName: t.accountName, sipDomain: t.sipDomain, trialEndsAt: t.trialEndsAt, product: t.product, step: d.step, verifyUrl };
    const text = d.action === "send" ? render(copy.body, c.firstname, fields) : "";
    const subject = d.action === "send" ? renderSubject(copy.subject, c.firstname, fields) : copy.subject;
    if (d.action === "send" && (UNFILLED_PLACEHOLDER_RE.test(text) || UNFILLED_PLACEHOLDER_RE.test(subject))) {
      console.log(JSON.stringify({
        level: "info", msg: "trial_nurture_hold_unfilled_placeholder", reason: "unfilled_placeholder",
        trialAccountId: t.id, appId: t.appId, step: d.step,
        tokens: [...new Set((subject + "\n" + text).match(/\{[a-zA-Z_]+\}/g) || [])],
      }));
      held++;
      continue;
    }
    // Claim the step first (unique (trial, step)) so concurrent runs on the SAME trial never double-send.
    const claimed = await db.insert(trialNurtureSteps)
      .values({ trialAccountId: t.id, step: d.step, status: d.action === "skip" ? "skipped" : "sending", reason: d.action === "skip" ? d.reason : null })
      .onConflictDoNothing().returning();
    if (!claimed.length || d.action === "skip") { skipped++; continue; }

    // Per-(contact, sequence, step) claim BEFORE SES: duplicate trial_accounts for the same
    // email share one inbox; without this, each enrolment sends the same copy independently.
    const emailClaimed = await db.insert(nurtureEmailSends)
      .values({
        contactId: c.id,
        sequenceKey: key,
        step: d.step,
        status: "pending",
        trialAccountId: t.id,
      })
      .onConflictDoNothing()
      .returning();
    if (!emailClaimed.length) {
      await db.update(trialNurtureSteps)
        .set({ status: "skipped", reason: EMAIL_ALREADY_SENT_REASON })
        .where(eq(trialNurtureSteps.id, claimed[0].id));
      console.log(JSON.stringify({
        level: "info", msg: "trial_nurture_skip_email_claim",
        trialAccountId: t.id, appId: t.appId, sequence: key, step: d.step, reason: EMAIL_ALREADY_SENT_REASON,
      }));
      skipped++;
      continue;
    }

    let sesMessageId: string | null = null;
    try {
      assertSafeNurtureText(text, t.sipDomain);
      // bccInternal was set at enrolment and must not be recomputed here.
      const bcc = t.bccInternal ? [trialNurtureBccAddress()] : undefined;
      // One unsubscribe token per send (same as the sequences worker), used for List-Unsubscribe (RFC 8058 one-click).
      const unsubToken = generateUnsubscribeToken();
      await db.insert(unsubscribeTokens).values({ token: unsubToken, contactId: c.id });
      const unsubUrl = publicUnsubscribeUrl(unsubToken);
      const headers = listUnsubscribeHeaders(unsubUrl, LIST_UNSUBSCRIBE_MAILTO);
      // Multipart: always text + HTML (never HTML-only). HoM's copy.html (if present) gets the same placeholder render.
      const htmlBody = copy.html ? render(copy.html, escapeHtml(c.firstname || ""), fields) : undefined;
      const html = renderNurtureHtml({ textBody: text, unsubscribeUrl: unsubUrl, subject, htmlBody });
      if (htmlHasUnfilledPlaceholder(html)) {
        console.log(JSON.stringify({ level: "info", msg: "trial_nurture_hold_unfilled_placeholder", reason: "unfilled_placeholder_html", trialAccountId: t.id, step: d.step }));
        // Release both claims so it retries next run instead of sending raw braces.
        await db.delete(trialNurtureSteps).where(eq(trialNurtureSteps.id, claimed[0].id));
        await db.delete(nurtureEmailSends).where(eq(nurtureEmailSends.id, emailClaimed[0].id));
        held++; continue;
      }
      assertSafeNurtureText(htmlToVisibleText(html) + "\n" + htmlHrefs(html), t.sipDomain);
      const fromEmail = (key === "signup_finish_setup" || key === "signup_verify_reminder") ? SIGNUP_NURTURE_FROM_EMAIL : NURTURE_FROM_EMAIL;
      const r = await sendEmail({ to: c.email, subject, text, html,
        from: fromEmail, replyTo: NURTURE_REPLY_TO, bcc, headers,
        tags: { nurture: key, step: String(d.step) },
        configurationSetName: process.env.SES_NURTURE_CONFIGURATION_SET || undefined });
      sesMessageId = r.id ?? null;
      await db.update(trialNurtureSteps).set({ status: "sent", sesMessageId: r.id }).where(eq(trialNurtureSteps.id, claimed[0].id));
      // Prefer leaving email claim as pending over clearing it if this update fails after SES:
      // a stuck pending row blocks a second SES send (safe). Pre-SES failures mark failed below.
      await db.update(nurtureEmailSends)
        .set({ status: "sent", sesMessageId: r.id, updatedAt: new Date() })
        .where(eq(nurtureEmailSends.id, emailClaimed[0].id));
      // Observability: one CRM activity per send (contact timeline). Never fails the send.
      try {
        await db.insert(activities).values({ contactId: c.id, type: "email", performedBy: "trial-nurture",
          subject: `Trial nurture ${key} step ${d.step}: ${subject}`.slice(0, 500),
          body: `Auto-sent from ${fromEmail}. SES MessageId ${r.id ?? "n/a"}. app_id ${t.appId}.` });
      } catch (e: any) {
        console.log(JSON.stringify({ level: "warn", msg: "trial_nurture_activity_failed", trialAccountId: t.id, err: String(e?.name || "error") }));
      }
      console.log(JSON.stringify({ level: "info", msg: "trial_nurture_sent", trialAccountId: t.id, appId: t.appId, sequence: key, step: d.step, sesMessageId: r.id }));
      sent++;
    } catch (err: any) {
      const error = errorMessage(err);
      if (sesMessageId) {
        // SES already accepted the message: never mark the email claim failed (that would be wrong
        // and a future reclaim could re-send). Best-effort mark both rows sent; pending still blocks.
        try {
          await db.update(trialNurtureSteps).set({ status: "sent", sesMessageId }).where(eq(trialNurtureSteps.id, claimed[0].id));
          await db.update(nurtureEmailSends)
            .set({ status: "sent", sesMessageId, updatedAt: new Date() })
            .where(eq(nurtureEmailSends.id, emailClaimed[0].id));
        } catch (e: any) {
          console.log(JSON.stringify({ level: "warn", msg: "trial_nurture_post_send_update_failed", trialAccountId: t.id, step: d.step, err: String(e?.name || "error") }));
        }
        console.log(JSON.stringify({ level: "info", msg: "trial_nurture_sent", trialAccountId: t.id, appId: t.appId, sequence: key, step: d.step, sesMessageId, postSendError: error }));
        sent++;
      } else {
        await db.update(trialNurtureSteps).set({ status: "failed", reason: error.slice(0, 64) }).where(eq(trialNurtureSteps.id, claimed[0].id));
        await db.update(nurtureEmailSends)
          .set({ status: "failed", errorMessage: error.slice(0, 255), updatedAt: new Date() })
          .where(eq(nurtureEmailSends.id, emailClaimed[0].id));
        console.error(JSON.stringify({ level: "error", msg: "trial_nurture_send_failed", trialAccountId: t.id, appId: t.appId, sequence: key, step: d.step, error }));
        failures.push({ trialAccountId: t.id, appId: t.appId, step: d.step, error });
        failed++;
      }
    }
  }
  if (failures.length) {
    await nurtureAlert("send_failed", `${failures.length} nurture send(s) failed`, { failures: failures.slice(0, 20) });
  }
  return NextResponse.json({ enabled: true, processed: rows.length, sent, skipped, failed, held, heldLate, retired });
}

export const GET = run;  // Vercel Cron invokes GET
export const POST = run;
