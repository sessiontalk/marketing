import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  EMAIL_ALREADY_SENT_REASON,
  InMemoryEmailSendClaims,
  blocksEmailSend,
} from "../src/lib/trialNurture/emailSendClaim";

test("blocksEmailSend: pending, sent, and failed all block; missing does not", () => {
  assert.equal(blocksEmailSend(null), false);
  assert.equal(blocksEmailSend(undefined), false);
  assert.equal(blocksEmailSend({ status: "pending" }), true);
  assert.equal(blocksEmailSend({ status: "sent" }), true);
  assert.equal(blocksEmailSend({ status: "failed" }), true);
});

test("duplicate enrolment: two trial accounts for one contact → one SES send", () => {
  const store = new InMemoryEmailSendClaims();
  const sesCalls: string[] = [];
  const send = (trialAccountId: string) =>
    store.sendOnce({
      contactId: "contact-rsk",
      sequenceKey: "sessionpbx_trial",
      step: 4,
      trialAccountId,
      doSend: () => {
        const id = `ses-${trialAccountId}`;
        sesCalls.push(id);
        return { id };
      },
    });

  assert.equal(send("trial-a"), "sent");
  assert.equal(send("trial-b"), "skipped");
  assert.deepEqual(sesCalls, ["ses-trial-a"]);
});

test("two worker passes (cron rotation ~1h50m later): second pass does not re-send", () => {
  const store = new InMemoryEmailSendClaims();
  let ses = 0;
  const pass = (trialAccountId: string) =>
    store.sendOnce({
      contactId: "c1",
      sequenceKey: "sessionpbx_trial",
      step: 4,
      trialAccountId,
      doSend: () => ({ id: `m-${++ses}` }),
    });

  // First cron batch picks trial-a at 05:20Z
  assert.equal(pass("trial-a"), "sent");
  // Later rotation picks the duplicate enrolment at 07:10Z
  assert.equal(pass("trial-b"), "skipped");
  assert.equal(ses, 1);
});

test("failed post-send DB update: pending claim still blocks a second SES send", () => {
  const store = new InMemoryEmailSendClaims();
  let ses = 0;
  assert.equal(
    store.sendOnce({
      contactId: "c1",
      sequenceKey: "sessionpbx_trial",
      step: 4,
      trialAccountId: "t1",
      dropPostSendUpdate: true,
      doSend: () => ({ id: `m-${++ses}` }),
    }),
    "sent",
  );
  const row = store.rows.get(InMemoryEmailSendClaims.key("c1", "sessionpbx_trial", 4));
  assert.equal(row?.status, "pending"); // claim left pending after SES
  assert.equal(
    store.sendOnce({
      contactId: "c1",
      sequenceKey: "sessionpbx_trial",
      step: 4,
      trialAccountId: "t2",
      doSend: () => ({ id: `m-${++ses}` }),
    }),
    "skipped",
  );
  assert.equal(ses, 1);
});

test("overlapping workers: only the first claim calls SES", () => {
  const store = new InMemoryEmailSendClaims();
  let ses = 0;
  const results = ["t1", "t2", "t1"].map((trialAccountId) =>
    store.sendOnce({
      contactId: "c1",
      sequenceKey: "generic_softphone",
      step: 2,
      trialAccountId,
      doSend: () => ({ id: `m-${++ses}` }),
    }),
  );
  assert.deepEqual(results, ["sent", "skipped", "skipped"]);
  assert.equal(ses, 1);
});

test("SES failure marks failed and does not blindly re-send on next pass", () => {
  const store = new InMemoryEmailSendClaims();
  let ses = 0;
  assert.equal(
    store.sendOnce({
      contactId: "c1",
      sequenceKey: "signup_finish_setup",
      step: 1,
      trialAccountId: "t1",
      doSend: () => {
        ses++;
        throw new Error("SES throttle");
      },
    }),
    "failed",
  );
  assert.equal(
    store.sendOnce({
      contactId: "c1",
      sequenceKey: "signup_finish_setup",
      step: 1,
      trialAccountId: "t1",
      doSend: () => ({ id: `m-${++ses}` }),
    }),
    "skipped",
  );
  assert.equal(ses, 1);
});

test("same flaw affects every nurture sequence key (not only sessionpbx_trial)", () => {
  for (const sequenceKey of [
    "sessionpbx_trial",
    "hosted_pbx",
    "generic_softphone",
    "signup_finish_setup",
    "signup_verify_reminder",
  ] as const) {
    const store = new InMemoryEmailSendClaims();
    let ses = 0;
    assert.equal(
      store.sendOnce({
        contactId: "c1",
        sequenceKey,
        step: 1,
        trialAccountId: "t-a",
        doSend: () => ({ id: `m-${++ses}` }),
      }),
      "sent",
    );
    assert.equal(
      store.sendOnce({
        contactId: "c1",
        sequenceKey,
        step: 1,
        trialAccountId: "t-b",
        doSend: () => ({ id: `m-${++ses}` }),
      }),
      "skipped",
    );
    assert.equal(ses, 1, sequenceKey);
  }
});

test("worker route claims nurture_email_sends before SES and skips on conflict", () => {
  const src = readFileSync("src/app/api/worker/trial-nurture/route.ts", "utf8");
  const emailClaimIdx = src.indexOf("db.insert(nurtureEmailSends)");
  const sendIdx = src.indexOf("await sendEmail(");
  assert.ok(emailClaimIdx > 0 && sendIdx > emailClaimIdx, "email claim must precede SES");
  assert.match(src, /EMAIL_ALREADY_SENT_REASON/);
  assert.match(src, /reason: EMAIL_ALREADY_SENT_REASON/);
  assert.equal(EMAIL_ALREADY_SENT_REASON, "email_already_sent");
  assert.match(src, /onConflictDoNothing\(\)\s*\.returning\(\)/);
  // Stuck pending after SES must not be cleared on post-send failure.
  assert.match(src, /sesMessageId/);
  assert.match(src, /trial_nurture_skip_email_claim/);
});

test("schema + migration define unique (contact_id, sequence_key, step)", () => {
  const schema = readFileSync("src/db/schema.ts", "utf8");
  const mig = readFileSync("drizzle/0005_nurture_email_send_idempotency.sql", "utf8");
  assert.match(schema, /nurtureEmailSends/);
  assert.match(schema, /nurture_email_sends_contact_seq_step_uniq/);
  assert.match(mig, /CREATE TABLE IF NOT EXISTS nurture_email_sends/);
  assert.match(mig, /nurture_email_sends_contact_seq_step_uniq/);
  assert.match(mig, /DISTINCT ON/);
  assert.match(mig, /DELETE FROM nurture_email_sends a/);
});
