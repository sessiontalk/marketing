-- Softphone nurture v3 step remumber (6-email → 9-email).
-- DO NOT RUN automatically. Apply once BEFORE enabling v3 sends for in-flight trials
-- (or run scripts/softphone-v3-renumber.ts --apply). The worker HOLDS trials that still
-- need this remumber rather than mutating rows itself.
--
-- Old v2: 1 provisioning, 2 qr_desktop, 3 push_branding, 4 messaging, 5 check_in, 6 trial_ending
-- New v3: 1 provisioning, 2 qr_desktop, 3 user_management (NEW), 4 push (rewritten),
--         5 sso (NEW), 6 scim (NEW), 7 messaging, 8 check_in, 9 trial_ending
--
-- Content mapping: 1→1, 2→2, 3→4, 4→7, 5→8, 6→9
-- Marker: step 0 / reason softphone_seq_v3
--
-- Only rows for generic_softphone trials. Order matters (unique (trial_account_id, step)).
-- Trials that already have steps >= 7 are left alone (already v3).

BEGIN;

-- Park old 3..6 out of the way (skip trials that already look remumbered).
UPDATE trial_nurture_steps AS s
SET step = s.step + 100
FROM trial_accounts AS t
WHERE s.trial_account_id = t.id
  AND t.product = 'generic_softphone'
  AND s.step IN (3, 4, 5, 6)
  AND NOT EXISTS (
    SELECT 1 FROM trial_nurture_steps x
    WHERE x.trial_account_id = t.id AND x.step >= 7
  );

-- Place into v3 content slots.
UPDATE trial_nurture_steps AS s
SET step = 4
FROM trial_accounts AS t
WHERE s.trial_account_id = t.id AND t.product = 'generic_softphone' AND s.step = 103;

UPDATE trial_nurture_steps AS s
SET step = 7
FROM trial_accounts AS t
WHERE s.trial_account_id = t.id AND t.product = 'generic_softphone' AND s.step = 104;

UPDATE trial_nurture_steps AS s
SET step = 8
FROM trial_accounts AS t
WHERE s.trial_account_id = t.id AND t.product = 'generic_softphone' AND s.step = 105;

UPDATE trial_nurture_steps AS s
SET step = 9
FROM trial_accounts AS t
WHERE s.trial_account_id = t.id AND t.product = 'generic_softphone' AND s.step = 106;

-- Stamp / upgrade every softphone trial marker to softphone_seq_v3.
INSERT INTO trial_nurture_steps (trial_account_id, step, status, reason)
SELECT t.id, 0, 'skipped', 'softphone_seq_v3'
FROM trial_accounts AS t
WHERE t.product = 'generic_softphone'
ON CONFLICT (trial_account_id, step) DO UPDATE
SET reason = EXCLUDED.reason
WHERE trial_nurture_steps.reason IS DISTINCT FROM EXCLUDED.reason;

COMMIT;
