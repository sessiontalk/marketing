/**
 * Per-(contact, sequence, step) send idempotency for trial nurture.
 *
 * Root cause (31 Dec 2026): trial_nurture_steps is unique only on (trial_account_id, step).
 * One contact can hold multiple trial_accounts (separate SessionCloud app_ids / projects),
 * and each enrolment independently claims and sends the same sequence copy — e.g.
 * sessionpbx_trial step 4 twice ~1–2h apart as the BATCH 50 queue rotates (cron every 10 min).
 *
 * This module is the pure decision layer. The worker inserts a nurture_email_sends row
 * (status pending) before SES; sent|pending|failed all block another send for that key.
 */
import type { SequenceKey } from "./schedule";

export type EmailSendClaimStatus = "pending" | "sent" | "failed";

export const EMAIL_ALREADY_SENT_REASON = "email_already_sent";

export interface EmailSendClaimRow {
  contactId: string;
  sequenceKey: SequenceKey | string;
  step: number;
  status: EmailSendClaimStatus;
  trialAccountId?: string | null;
  sesMessageId?: string | null;
}

/** True when an existing claim must block SES (pending, sent, or failed — no blind retry). */
export function blocksEmailSend(existing: Pick<EmailSendClaimRow, "status"> | null | undefined): boolean {
  if (!existing) return false;
  return existing.status === "pending" || existing.status === "sent" || existing.status === "failed";
}

/**
 * In-memory claim store used by unit tests to prove one SES send across duplicate
 * enrolments, overlapping workers, and a failed post-send DB update.
 */
export class InMemoryEmailSendClaims {
  readonly rows = new Map<string, EmailSendClaimRow>();

  static key(contactId: string, sequenceKey: string, step: number): string {
    return `${contactId}\0${sequenceKey}\0${step}`;
  }

  /**
   * Insert-before-send: returns the new pending row, or null when a blocking row already exists.
   * Mirrors INSERT … ON CONFLICT DO NOTHING RETURNING.
   */
  tryClaim(input: {
    contactId: string;
    sequenceKey: string;
    step: number;
    trialAccountId: string;
  }): EmailSendClaimRow | null {
    const k = InMemoryEmailSendClaims.key(input.contactId, input.sequenceKey, input.step);
    const existing = this.rows.get(k);
    if (blocksEmailSend(existing)) return null;
    const row: EmailSendClaimRow = {
      contactId: input.contactId,
      sequenceKey: input.sequenceKey,
      step: input.step,
      status: "pending",
      trialAccountId: input.trialAccountId,
      sesMessageId: null,
    };
    this.rows.set(k, row);
    return row;
  }

  markSent(contactId: string, sequenceKey: string, step: number, sesMessageId: string): void {
    const k = InMemoryEmailSendClaims.key(contactId, sequenceKey, step);
    const row = this.rows.get(k);
    if (!row) return;
    row.status = "sent";
    row.sesMessageId = sesMessageId;
  }

  markFailed(contactId: string, sequenceKey: string, step: number): void {
    const k = InMemoryEmailSendClaims.key(contactId, sequenceKey, step);
    const row = this.rows.get(k);
    if (!row) return;
    row.status = "failed";
  }

  /**
   * Simulate the worker send path for one trial enrolment.
   * Returns "sent" | "skipped" | "failed".
   */
  sendOnce(input: {
    contactId: string;
    sequenceKey: string;
    step: number;
    trialAccountId: string;
    /** Throws after claim to simulate SES / post-send errors. */
    doSend: () => { id: string };
    /** When true, claim succeeds and SES returns but markSent is skipped (post-send update failed). */
    dropPostSendUpdate?: boolean;
  }): "sent" | "skipped" | "failed" {
    const claimed = this.tryClaim(input);
    if (!claimed) return "skipped";
    try {
      const r = input.doSend();
      if (!input.dropPostSendUpdate) this.markSent(input.contactId, input.sequenceKey, input.step, r.id);
      return "sent";
    } catch {
      this.markFailed(input.contactId, input.sequenceKey, input.step);
      return "failed";
    }
  }
}
