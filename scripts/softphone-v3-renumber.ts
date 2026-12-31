/**
 * Softphone nurture v3 in-flight remumber (6 → 9 steps).
 *
 * DO NOT run against production unless explicitly requested. Default is dry-run.
 *
 * Usage:
 *   npx tsx scripts/softphone-v3-renumber.ts           # dry-run: print plan + SQL path
 *   npx tsx scripts/softphone-v3-renumber.ts --apply   # execute remumber via DATABASE_URL
 *
 * What it does (mirrors scripts/migrations/softphone-v3-renumber.sql):
 * - Maps stored step numbers by content identity: 3→4 (push), 4→7 (messaging),
 *   5→8 (check_in), 6→9 (trial_ending). Steps 1–2 unchanged.
 * - Frees slots 3, 5, 6 for the new user-management / SSO / SCIM emails.
 * - Stamps step 0 / reason softphone_seq_v3 on every generic_softphone trial.
 *
 * After remumber, the worker catch-up path sends any overdue NEW emails (3/5/6)
 * one per day (existing lastSentAt / 24h guard). Trials that already received
 * trial_ending never get the new emails (mapLegacySoftphoneSentSteps marks them done).
 * Trials that already received the old push/branding email are treated as having
 * received push (step 4) and do not get the rewritten push again.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const APPLY = process.argv.includes("--apply");
const SQL_PATH = resolve(__dirname, "migrations/softphone-v3-renumber.sql");

async function applyRenumber(databaseUrl: string) {
  const { neon } = await import("@neondatabase/serverless");
  const sql = neon(databaseUrl);

  // Park old 3..6 (skip trials that already have v3 steps >= 7).
  await sql`
    UPDATE trial_nurture_steps AS s
    SET step = s.step + 100
    FROM trial_accounts AS t
    WHERE s.trial_account_id = t.id
      AND t.product = 'generic_softphone'
      AND s.step IN (3, 4, 5, 6)
      AND NOT EXISTS (
        SELECT 1 FROM trial_nurture_steps x
        WHERE x.trial_account_id = t.id AND x.step >= 7
      )`;

  await sql`
    UPDATE trial_nurture_steps AS s
    SET step = 4
    FROM trial_accounts AS t
    WHERE s.trial_account_id = t.id AND t.product = 'generic_softphone' AND s.step = 103`;

  await sql`
    UPDATE trial_nurture_steps AS s
    SET step = 7
    FROM trial_accounts AS t
    WHERE s.trial_account_id = t.id AND t.product = 'generic_softphone' AND s.step = 104`;

  await sql`
    UPDATE trial_nurture_steps AS s
    SET step = 8
    FROM trial_accounts AS t
    WHERE s.trial_account_id = t.id AND t.product = 'generic_softphone' AND s.step = 105`;

  await sql`
    UPDATE trial_nurture_steps AS s
    SET step = 9
    FROM trial_accounts AS t
    WHERE s.trial_account_id = t.id AND t.product = 'generic_softphone' AND s.step = 106`;

  await sql`
    INSERT INTO trial_nurture_steps (trial_account_id, step, status, reason)
    SELECT t.id, 0, 'skipped', 'softphone_seq_v3'
    FROM trial_accounts AS t
    WHERE t.product = 'generic_softphone'
    ON CONFLICT (trial_account_id, step) DO UPDATE
    SET reason = EXCLUDED.reason
    WHERE trial_nurture_steps.reason IS DISTINCT FROM EXCLUDED.reason`;
}

async function main() {
  console.log(JSON.stringify({
    level: "info",
    msg: "softphone_v3_renumber",
    apply: APPLY,
    sqlPath: SQL_PATH,
    note: APPLY
      ? "Executing remumber against DATABASE_URL"
      : "Dry-run only. Pass --apply to execute. Does not run against prod unless DATABASE_URL points there.",
  }));

  if (!APPLY) {
    console.log(readFileSync(SQL_PATH, "utf8"));
    process.exit(0);
  }

  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is required for --apply");
    process.exit(1);
  }

  await applyRenumber(url);
  console.log(JSON.stringify({ level: "info", msg: "softphone_v3_renumber_done" }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
