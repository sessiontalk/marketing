-- NOT APPLIED automatically. Apply in a controlled window after reviewing the pre-dedupe.
-- Per-(contact, sequence, step) claim so duplicate trial_accounts cannot double-send the
-- same nurture email (incident 31 Dec 2026: sessionpbx_trial step 4 twice ~1h50m apart).

CREATE TABLE IF NOT EXISTS nurture_email_sends (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contact_id uuid NOT NULL REFERENCES contacts(id),
  sequence_key varchar(40) NOT NULL,
  step integer NOT NULL,
  status varchar(20) NOT NULL,
  trial_account_id uuid REFERENCES trial_accounts(id),
  ses_message_id varchar(255),
  error_message varchar(255),
  created_at timestamp DEFAULT now(),
  updated_at timestamp DEFAULT now()
);

-- Backfill from existing per-trial step rows that actually emailed (sent/sending).
-- DISTINCT ON keeps the earliest row per (contact, sequence, step) so the unique index succeeds.
INSERT INTO nurture_email_sends (
  contact_id, sequence_key, step, status, trial_account_id, ses_message_id, created_at, updated_at
)
SELECT DISTINCT ON (
  ta.contact_id,
  CASE
    WHEN ta.product IN ('teams_phone', 'teams_business') THEN 'sessionpbx_trial'
    ELSE ta.product
  END,
  s.step
)
  ta.contact_id,
  CASE
    WHEN ta.product IN ('teams_phone', 'teams_business') THEN 'sessionpbx_trial'
    ELSE ta.product
  END AS sequence_key,
  s.step,
  CASE WHEN s.status = 'sending' THEN 'pending' ELSE 'sent' END AS status,
  ta.id AS trial_account_id,
  s.ses_message_id,
  s.created_at,
  COALESCE(s.created_at, now())
FROM trial_nurture_steps s
JOIN trial_accounts ta ON ta.id = s.trial_account_id
WHERE s.status IN ('sent', 'sending')
  AND s.step > 0
  AND ta.product IN (
    'teams_phone', 'teams_business', 'hosted_pbx', 'generic_softphone',
    'signup_finish_setup', 'signup_verify_reminder'
  )
ORDER BY
  ta.contact_id,
  CASE
    WHEN ta.product IN ('teams_phone', 'teams_business') THEN 'sessionpbx_trial'
    ELSE ta.product
  END,
  s.step,
  s.created_at ASC NULLS LAST,
  s.id ASC;

-- Pre-dedupe safety: if anything slipped past DISTINCT ON, keep earliest and drop the rest
-- before creating the unique index.
DELETE FROM nurture_email_sends a
USING nurture_email_sends b
WHERE a.contact_id = b.contact_id
  AND a.sequence_key = b.sequence_key
  AND a.step = b.step
  AND a.id > b.id;

CREATE UNIQUE INDEX IF NOT EXISTS nurture_email_sends_contact_seq_step_uniq
  ON nurture_email_sends (contact_id, sequence_key, step);

CREATE INDEX IF NOT EXISTS nurture_email_sends_contact_idx
  ON nurture_email_sends (contact_id);
