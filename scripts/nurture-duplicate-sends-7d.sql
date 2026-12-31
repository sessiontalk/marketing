-- READ-ONLY. Do NOT run against production from this agent environment.
-- Lists contacts who received the same nurture sequence step more than once
-- between 2026-12-24 and 2026-12-31 (inclusive, UTC).
--
-- Primary source: trial_nurture_steps (per-trial) joined to contacts via trial_accounts.
-- After migration 0005, nurture_email_sends is the per-email claim table; the second
-- query uses activities (SES MessageId in body) as a cross-check when steps lack ids.
--
-- Equivalent authenticated API (per contact, not a bulk duplicate report):
--   GET /api/crm/contacts?q=rsksolutionbd@gmail.com
--   GET /api/crm/contacts/{id}/activities
-- Activities with performed_by = 'trial-nurture' include "SES MessageId …" in body.
-- There is no /api/crm/ or /api/worker/ GET that returns trial_nurture_steps / send_logs
-- as a send-history report across contacts.

-- 1) Duplicate (contact, sequence, step) from trial_nurture_steps in the window
WITH sequenced AS (
  SELECT
    c.id AS contact_id,
    c.email,
    ta.id AS trial_account_id,
    ta.app_id,
    ta.product,
    CASE
      WHEN ta.product IN ('teams_phone', 'teams_business') THEN 'sessionpbx_trial'
      ELSE ta.product
    END AS sequence_key,
    s.step,
    s.status,
    s.ses_message_id,
    s.created_at AS sent_at
  FROM trial_nurture_steps s
  JOIN trial_accounts ta ON ta.id = s.trial_account_id
  JOIN contacts c ON c.id = ta.contact_id
  WHERE s.status IN ('sent', 'sending')
    AND s.step > 0
    AND s.created_at >= TIMESTAMPTZ '2026-12-24 00:00:00+00'
    AND s.created_at <  TIMESTAMPTZ '2027-01-01 00:00:00+00'
),
dup_keys AS (
  SELECT contact_id, sequence_key, step
  FROM sequenced
  GROUP BY contact_id, sequence_key, step
  HAVING COUNT(*) > 1
)
SELECT
  s.email,
  s.sequence_key,
  s.step,
  s.trial_account_id,
  s.app_id,
  s.product,
  s.status,
  s.ses_message_id,
  s.sent_at
FROM sequenced s
JOIN dup_keys d
  ON d.contact_id = s.contact_id
 AND d.sequence_key = s.sequence_key
 AND d.step = s.step
ORDER BY s.email, s.sequence_key, s.step, s.sent_at;

-- 2) Same window via CRM activities (includes SES MessageId text from the worker)
--    Useful when correlating inbox MessageIds like 010b01a2ca8afe31… / 010b01a2caefb528…
WITH nurture_acts AS (
  SELECT
    c.email,
    a.id AS activity_id,
    a.subject,
    a.body,
    a.performed_at,
    substring(a.body FROM 'SES MessageId ([A-Za-z0-9-]+)') AS ses_message_id,
    substring(a.subject FROM 'Trial nurture ([^ ]+) step') AS sequence_key,
    (substring(a.subject FROM 'step ([0-9]+)'))::int AS step
  FROM activities a
  JOIN contacts c ON c.id = a.contact_id
  WHERE a.performed_by = 'trial-nurture'
    AND a.type = 'email'
    AND a.performed_at >= TIMESTAMPTZ '2026-12-24 00:00:00+00'
    AND a.performed_at <  TIMESTAMPTZ '2027-01-01 00:00:00+00'
),
dup_acts AS (
  SELECT email, sequence_key, step
  FROM nurture_acts
  WHERE sequence_key IS NOT NULL AND step IS NOT NULL
  GROUP BY email, sequence_key, step
  HAVING COUNT(*) > 1
)
SELECT
  n.email,
  n.sequence_key,
  n.step,
  n.ses_message_id,
  n.performed_at,
  n.subject,
  n.activity_id
FROM nurture_acts n
JOIN dup_acts d
  ON d.email = n.email
 AND d.sequence_key = n.sequence_key
 AND d.step = n.step
ORDER BY n.email, n.sequence_key, n.step, n.performed_at;
