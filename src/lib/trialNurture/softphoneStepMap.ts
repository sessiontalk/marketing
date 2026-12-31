/**
 * Softphone sequence v3 (9 emails).
 *
 * Content keys:
 *   1 provisioning | 2 qr_desktop | 3 user_management (NEW)
 *   4 push (rewritten; was push_branding at v2 step 3)
 *   5 sso (NEW) | 6 scim (NEW)
 *   7 messaging (was v2 step 4) | 8 check_in (was v2 step 5)
 *   9 trial_ending (was v2 step 6)
 *
 * v2 → v3 by content: 1→1, 2→2, 3→4, 4→7, 5→8, 6→9
 * Pre-v2 (5-email) → v3: 1→1, 2→2, 3→4, 4→8, 5→9
 *
 * Version marker: step 0 / reason softphone_seq_v3.
 * DB renumber (scripts/migrations/softphone-v3-renumber.sql + scripts/softphone-v3-renumber.ts)
 * must be invoked explicitly before claiming new steps that reuse old indices; the worker HOLDS
 * trials that still need remumber rather than mutating production rows automatically.
 *
 * Catch-up for NEW steps 3/5/6: send once on the next 1/day slot when overdue, unless
 * trial_ending (9) is already terminal — then treat 3/5/6 as done so nothing follows the ending email.
 */
export const SOFTPHONE_SEQUENCE_VERSION = 3;
export const SOFTPHONE_SEQ_MARKER_STEP = 0;
export const SOFTPHONE_SEQ_MARKER_REASON = "softphone_seq_v3";
/** Prior marker reason (v2). */
export const SOFTPHONE_SEQ_V2_MARKER_REASON = "softphone_seq_v2";

export const V2_SOFTPHONE_STEP_TO_V3: Readonly<Record<number, number>> = {
  1: 1,
  2: 2,
  3: 4,
  4: 7,
  5: 8,
  6: 9,
};

/** Pre-messaging (5-email) indices → v3. */
export const V1_SOFTPHONE_STEP_TO_V3: Readonly<Record<number, number>> = {
  1: 1,
  2: 2,
  3: 4,
  4: 8,
  5: 9,
};

/** Kept for older imports/tests that still name the v1→v2 table. */
export const LEGACY_SOFTPHONE_STEP_TO_V2: Readonly<Record<number, number>> = {
  1: 1,
  2: 2,
  3: 3,
  4: 5,
  5: 6,
};

export const SOFTPHONE_CONTENT_KEY: Readonly<Record<number, string>> = {
  1: "provisioning",
  2: "qr_desktop",
  3: "user_management",
  4: "push",
  5: "sso",
  6: "scim",
  7: "messaging",
  8: "check_in",
  9: "trial_ending",
};

/** New v3 steps that catch up for in-flight trials (never skipped after first login). */
export const SOFTPHONE_V3_NEW_STEPS: readonly number[] = [3, 5, 6];

export const SOFTPHONE_MESSAGING_CATCHUP_DEFAULT = true;

export type SoftphoneSeqVersion = 1 | 2 | 3;

export interface SoftphoneMapOpts {
  /** Explicit version from marker reason / caller. Prefer this over heuristics. */
  version?: SoftphoneSeqVersion;
  /** Marker row reason when step 0 is present (softphone_seq_v2 | softphone_seq_v3). */
  markerReason?: string | null;
  messagingCatchup?: boolean;
  /** When false, do not auto-mark new steps 3/5/6 done after ending. Default true. */
  catchupNewSteps?: boolean;
}

export function softphoneVersionFromMarker(markerReason: string | null | undefined): SoftphoneSeqVersion | null {
  if (markerReason === SOFTPHONE_SEQ_MARKER_REASON) return 3;
  if (markerReason === SOFTPHONE_SEQ_V2_MARKER_REASON) return 2;
  return null;
}

/**
 * Infer layout version from step numbers alone when no marker reason is available.
 * Ambiguous mid-sequences (e.g. [1,2,3]) are treated as v2 so old push is not mistaken for user_management.
 */
export function inferSoftphoneSeqVersion(sent: readonly number[]): SoftphoneSeqVersion {
  const raw = sent.filter((s) => s !== SOFTPHONE_SEQ_MARKER_STEP);
  if (raw.some((s) => s >= 7)) return 3;
  // Remumbered push without later mail: has 4, no old 3/5/6 slots.
  if (raw.includes(4) && !raw.includes(3) && !raw.includes(5) && !raw.includes(6)) return 3;
  // Only 1..2 or empty: identity for claiming new step 3.
  if (!raw.some((s) => s >= 3)) return 3;
  // Has 6 → v2 ending (v3 ending is 9).
  if (raw.includes(6)) return 2;
  // Has 5 without 4 → v2 check_in without messaging (legacy remap signature).
  if (raw.includes(5) && !raw.includes(4)) return 2;
  // Has 3 and/or 4 without high steps → v2 (or v1 with 4=check_in).
  // Distinguish v1: had check_in as 4 and ending as 5, never had messaging.
  // After v2 deploy, marker or step 6 usually present. Bare [1,2,3,4,5] without 6 is v1 done.
  if (raw.includes(5) && raw.includes(4) && !raw.includes(6) && !raw.some((s) => s >= 7)) {
    // Could be v1 complete (4=check_in, 5=ending) OR v2 mid (4=messaging, 5=check_in).
    // Prefer v2 (post-messaging era) — safer for current prod. Ending-as-5 is rare now.
    return 2;
  }
  if (raw.includes(3) || raw.includes(4) || raw.includes(5)) return 2;
  return 3;
}

export function resolveSoftphoneSeqVersion(sent: readonly number[], opts: SoftphoneMapOpts = {}): SoftphoneSeqVersion {
  if (opts.version) return opts.version;
  const fromMarker = softphoneVersionFromMarker(opts.markerReason);
  if (fromMarker) return fromMarker;
  return inferSoftphoneSeqVersion(sent);
}

/** @deprecated Use resolveSoftphoneSeqVersion / isSoftphoneSeqV3. */
export function isSoftphoneSeqV2(sent: readonly number[]): boolean {
  return resolveSoftphoneSeqVersion(sent) === 2;
}

export function isSoftphoneSeqV3(sent: readonly number[], opts: SoftphoneMapOpts = {}): boolean {
  return resolveSoftphoneSeqVersion(sent, opts) === 3;
}

/**
 * Map stored sent/skipped step numbers to v3 content indices + catch-up for new steps.
 * Idempotent for already-v3 lists. Strips the step-0 marker from the returned array.
 */
export function mapLegacySoftphoneSentSteps(
  sent: readonly number[],
  opts: SoftphoneMapOpts = {},
): number[] {
  const catchupNew = opts.catchupNewSteps ?? true;
  const version = resolveSoftphoneSeqVersion(sent, opts);
  const raw = sent.filter((s) => s !== SOFTPHONE_SEQ_MARKER_STEP);
  let mapped: number[];

  if (version === 3) {
    mapped = [...raw];
  } else if (version === 2) {
    mapped = raw.map((s) => V2_SOFTPHONE_STEP_TO_V3[s] ?? s);
  } else {
    mapped = raw.map((s) => V1_SOFTPHONE_STEP_TO_V3[s] ?? s);
  }

  let out = [...new Set(mapped)].filter((s) => s >= 1 && s <= 9).sort((a, b) => a - b);

  // If trial_ending already terminal, do not catch up new feature emails after it.
  if (out.includes(9) && catchupNew) {
    for (const n of SOFTPHONE_V3_NEW_STEPS) {
      if (!out.includes(n)) out.push(n);
    }
  }

  // Messaging must not follow ending either.
  if (!out.includes(7) && out.includes(9)) {
    out.push(7);
  } else if (opts.messagingCatchup === false && !out.includes(7) && out.includes(8)) {
    out.push(7);
  }

  return [...new Set(out)].filter((s) => s >= 1 && s <= 9).sort((a, b) => a - b);
}

/**
 * True when DB still has v2/v1 indices that would collide with claiming v3 steps.
 * Explicit remumber script must run before these trials can send; worker HOLDS them.
 */
export function softphoneDbNeedsRenumber(sent: readonly number[], opts: SoftphoneMapOpts = {}): boolean {
  if (resolveSoftphoneSeqVersion(sent, opts) === 3) return false;
  const raw = sent.filter((s) => s !== SOFTPHONE_SEQ_MARKER_STEP);
  return raw.some((s) => s >= 3 && s <= 6);
}
