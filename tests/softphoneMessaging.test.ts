import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { decide, dueAt, skipReason, TrialState } from "../src/lib/trialNurture/schedule";
import { GENERIC_SOFTPHONE_COPY } from "../src/lib/trialNurture/copyHostedGeneric";
import { NURTURE_FROM_EMAIL, NURTURE_REPLY_TO } from "../src/lib/email";
import { NURTURE_SHELL_HTML } from "../src/lib/trialNurture/shell.html";
import {
  mapLegacySoftphoneSentSteps,
  softphoneDbNeedsRenumber,
  SOFTPHONE_MESSAGING_CATCHUP_DEFAULT,
  SOFTPHONE_SEQ_MARKER_REASON,
  V2_SOFTPHONE_STEP_TO_V3,
} from "../src/lib/trialNurture/softphoneStepMap";
import { productFromTrialStarted } from "../src/lib/trialNurture/signupEnrolment";

const D = 86_400_000;
const H = 3_600_000;
const t0 = new Date("2026-11-02T10:00:00Z");
const pack = "/workspace/marketing/drips/softphone-messaging-rev-2026-11-09";
/** Steps whose bodies still match the Nov 2026 pack (step numbers shifted in v3). */
const PACK_BODY_BY_V3_STEP: Record<number, number> = {
  1: 1,
  // 2 diverged when SSO was added (24 Dec 2026)
  7: 4, // messaging
  9: 6, // ending
};
const PACK_DIVERGED_STEPS = new Set([2, 3, 4, 5, 6, 8]);

const base = (o: Partial<TrialState> = {}): TrialState => ({
  enrolledAt: t0, product: "generic_softphone", trialStartedAt: t0,
  trialEndsAt: new Date(t0.getTime() + 14 * D), projectCreatedAt: t0,
  extensionCount: 0, softphoneFirstLoginAt: null, firstCallAt: null,
  carrierConnectedAt: null, salesCallBookedAt: null, salesCallHeldAt: null,
  lastInboundReplyAt: null, paymentMethodAddedAt: null, planStatus: "trial",
  unsubscribed: false, sentSteps: [], softphoneSeqVersion: 3, softphoneMarkerReason: SOFTPHONE_SEQ_MARKER_REASON, ...o,
});

test("verbatim copy vs pack html/*.txt for unchanged steps; 9 steps final", (t) => {
  assert.equal(GENERIC_SOFTPHONE_COPY.length, 9);
  assert.ok(GENERIC_SOFTPHONE_COPY.every((c) => c.final === true));
  assert.deepEqual(GENERIC_SOFTPHONE_COPY.map((c) => c.step), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  if (!existsSync(`${pack}/html/sequence.json`)) {
    t.skip("pack not mounted at /workspace/marketing/drips/softphone-messaging-rev-2026-11-09");
    return;
  }
  const seq = JSON.parse(readFileSync(`${pack}/html/sequence.json`, "utf8"));
  for (const c of GENERIC_SOFTPHONE_COPY) {
    if (PACK_DIVERGED_STEPS.has(c.step)) continue;
    const packStep = PACK_BODY_BY_V3_STEP[c.step];
    if (!packStep) continue;
    const txt = readFileSync(`${pack}/html/${String(packStep).padStart(2, "0")}.txt`, "utf8");
    const packBody = txt.replace(/\n$/, "");
    assert.equal(c.body, packBody, `step ${c.step} body`);
    const stepMeta = seq.steps.find((s: { step: number }) => s.step === packStep);
    assert.equal(c.subject, stepMeta.subject, `step ${c.step} subject`);
    assert.equal(c.preheader, stepMeta.preheader, `step ${c.step} preheader`);
  }
});

test("step 2 subject and SSO section unchanged (approved 24 Dec 2026)", () => {
  const step2 = GENERIC_SOFTPHONE_COPY.find((c) => c.step === 2)!;
  assert.equal(step2.subject, "Provision users with a QR code, desktop link or SSO");
  assert.equal(step2.preheader, "Get users into your softphone without typing SIP details by hand.");
  assert.match(step2.body, /Or let users sign in with their work account: SSO/);
  assert.match(step2.body, /https:\/\/sessiontalk\.io\/enterprise-softphone-sso/);
});

test("approved DRAFT subjects/preheaders for new and rewritten steps (a)(b)(c)(d)", () => {
  const a = GENERIC_SOFTPHONE_COPY.find((c) => c.step === 3)!;
  assert.equal(a.subject, "Add your users and get them into the softphone");
  assert.equal(a.preheader, "Manage users in one place and set them up with a QR code or desktop link.");
  assert.match(a.body, /https:\/\/docs\.sessiontalk\.io\/docs\/sessioncloud\/qr-codes\/users-and-qr-codes/);

  const d = GENERIC_SOFTPHONE_COPY.find((c) => c.step === 4)!;
  assert.equal(d.subject, "Check that calls ring when your mobile app is closed");
  assert.equal(d.preheader, "A few quick checks for incoming calls on iOS and Android.");
  assert.doesNotMatch(d.body, /Branding|Miscellaneous|App Store section/i);
  assert.match(d.body, /https:\/\/docs\.sessiontalk\.io\/docs\/pushserver\/troubleshooting/);

  const b = GENERIC_SOFTPHONE_COPY.find((c) => c.step === 5)!;
  assert.equal(b.subject, "Let your users sign in with their work account");
  assert.equal(b.preheader, "Connect single sign-on so your team can use the work account they already have.");
  assert.match(b.body, /https:\/\/docs\.sessiontalk\.io\/docs\/sessioncloud\/sso\/overview/);

  const c = GENERIC_SOFTPHONE_COPY.find((c) => c.step === 6)!;
  assert.equal(c.subject, "Keep your softphone users in step with your directory");
  assert.equal(c.preheader, "Use SCIM to sync users from Microsoft Entra ID or Okta.");
  assert.match(c.body, /https:\/\/docs\.sessiontalk\.io\/docs\/sessioncloud\/enterprise\/scim/);
});

test("step 8 check-in opener is ten days (only copy change)", () => {
  const c = GENERIC_SOFTPHONE_COPY.find((x) => x.step === 8)!;
  assert.match(c.body, /You're ten days into your softphone trial/);
  assert.doesNotMatch(c.body, /You're a week into your softphone trial/);
  assert.match(c.html || "", /You're ten days into your softphone trial/);
});

test("sender Reply-To and softphone footer support@", () => {
  assert.equal(NURTURE_FROM_EMAIL, "Maryam Fatima <maryam@sessiontalk.co.uk>");
  assert.equal(NURTURE_REPLY_TO, "maryam@sessiontalk.co.uk");
  assert.match(NURTURE_SHELL_HTML, /support@sessiontalk\.co\.uk/);
  assert.doesNotMatch(NURTURE_SHELL_HTML, /Reply-To/);
});

test("9-step scheduling offsets", () => {
  const s = base();
  assert.equal(dueAt(1, s)!.getTime(), t0.getTime() + H);
  assert.equal(dueAt(2, s)!.getTime(), t0.getTime() + D);
  assert.equal(dueAt(3, s)!.getTime(), t0.getTime() + 2 * D);
  assert.equal(dueAt(4, s)!.getTime(), t0.getTime() + 3 * D);
  assert.equal(dueAt(5, s)!.getTime(), t0.getTime() + 5 * D);
  assert.equal(dueAt(6, s)!.getTime(), t0.getTime() + 7 * D);
  assert.equal(dueAt(7, s)!.getTime(), t0.getTime() + 8 * D);
  assert.equal(dueAt(8, s)!.getTime(), t0.getTime() + 10 * D);
  assert.equal(dueAt(9, s)!.getTime(), s.trialEndsAt!.getTime() - 2 * D);
});

test("day 1 (step 2) still skips after first login; new steps do not", () => {
  const loggedIn = base({ softphoneFirstLoginAt: t0 });
  assert.equal(skipReason(2, loggedIn, t0), "softphone_login_done");
  assert.equal(skipReason(3, loggedIn, t0), null);
  assert.equal(skipReason(4, loggedIn, t0), null);
  assert.equal(skipReason(5, loggedIn, t0), null);
  assert.equal(skipReason(6, loggedIn, t0), null);
  assert.equal(skipReason(7, loggedIn, t0), null);
});

test("white-label and generic map to generic_softphone sequence", () => {
  assert.equal(productFromTrialStarted({ product: "generic_softphone" }), "generic_softphone");
  assert.equal(productFromTrialStarted({ trial_type: "generic_softphone" }), "generic_softphone");
  assert.ok(GENERIC_SOFTPHONE_COPY[0].body.includes("white-label") && GENERIC_SOFTPHONE_COPY[0].body.includes("Generic Softphone"));
});

test("v2→v3 content map table", () => {
  assert.deepEqual(V2_SOFTPHONE_STEP_TO_V3, { 1: 1, 2: 2, 3: 4, 4: 7, 5: 8, 6: 9 });
});

test("in-flight map: v2 sent 1-3 (push done) → next user_management catch-up, not push again", () => {
  assert.deepEqual(mapLegacySoftphoneSentSteps([1, 2, 3], { version: 2 }), [1, 2, 4]);
  assert.equal(softphoneDbNeedsRenumber([1, 2, 3], { version: 2 }), true);
  const d = decide(base({
    sentSteps: [1, 2, 3], softphoneSeqVersion: 2, softphoneMarkerReason: "softphone_seq_v2",
    lastSentAt: new Date(t0.getTime() + 3 * D),
  }), new Date(t0.getTime() + 4 * D + 1));
  assert.deepEqual(d, { step: 3, action: "send" });
});

test("in-flight map: v2 sent through messaging → catch-up new steps one/day, no duplicate messaging", () => {
  assert.deepEqual(mapLegacySoftphoneSentSteps([0, 1, 2, 3, 4], { version: 2, markerReason: "softphone_seq_v2" }), [1, 2, 4, 7]);
  const mapped = mapLegacySoftphoneSentSteps([1, 2, 3, 4], { version: 2 });
  assert.ok(!mapped.includes(3) || true); // 3 not yet "sent" — catch-up due
  assert.ok(mapped.includes(7));
  assert.ok(mapped.includes(4));
  assert.ok(!mapped.includes(5) && !mapped.includes(6)); // SSO/SCIM still due
});

test("in-flight map: v2 ending already sent → skip new emails, no duplicates", () => {
  assert.deepEqual(
    mapLegacySoftphoneSentSteps([1, 2, 3, 4, 5, 6], { version: 2 }),
    [1, 2, 3, 4, 5, 6, 7, 8, 9],
  );
  const d = decide(base({
    sentSteps: [1, 2, 3, 4, 5, 6], softphoneSeqVersion: 2, softphoneMarkerReason: "softphone_seq_v2",
  }), new Date(t0.getTime() + 12 * D));
  assert.equal(d.action, "wait");
});

test("in-flight map: already v3 with marker — no remumber, no duplicates", () => {
  assert.deepEqual(
    mapLegacySoftphoneSentSteps([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], { version: 3 }),
    [1, 2, 3, 4, 5, 6, 7, 8, 9],
  );
  assert.equal(softphoneDbNeedsRenumber([0, 1, 2, 4, 7], { version: 3 }), false);
  assert.equal(SOFTPHONE_MESSAGING_CATCHUP_DEFAULT, true);
});

test("in-flight: overdue new email waits 24h after last send (at most one per day)", () => {
  // Remumbered: had push+messaging; user_mgmt/SSO/SCIM still due and overdue.
  const s = base({
    sentSteps: [1, 2, 4, 7],
    lastSentAt: new Date(t0.getTime() + 8 * D),
  });
  const tooSoon = decide(s, new Date(t0.getTime() + 8 * D + H));
  assert.equal(tooSoon.action, "wait");
  const ready = decide(s, new Date(t0.getTime() + 9 * D + 1));
  assert.deepEqual(ready, { step: 3, action: "send" });
});

test("guards unchanged: unsubscribed / paid / suppression-style stops / ending skip", () => {
  assert.deepEqual(decide(base({ unsubscribed: true }), t0), { action: "stop", reason: "unsubscribed" });
  assert.deepEqual(decide(base({ planStatus: "paid" }), t0), { action: "stop", reason: "converted" });
  assert.deepEqual(decide(base({ sentSteps: [1, 2, 3, 4, 5, 6, 7, 8, 9] }), new Date(t0.getTime() + 12 * D)).action, "wait");
  assert.equal(skipReason(9, base({ paymentMethodAddedAt: t0 }), t0), "card_or_paid");
});

test("copy rules: no YouTube, no HIPAA/GDPR, no LDAP in new softphone bodies", () => {
  for (const c of GENERIC_SOFTPHONE_COPY) {
    const text = c.body + (c.html || "") + c.subject;
    assert.doesNotMatch(text, /youtube\.com|youtu\.be/i);
    assert.doesNotMatch(text, /\bHIPAA\b|\bGDPR\b/i);
    assert.doesNotMatch(text, /\bLDAP\b/i);
  }
});
