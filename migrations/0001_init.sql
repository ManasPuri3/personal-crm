-- Message receipts: dedupe by provider message id. Body is cleared after completion/expiry.
CREATE TABLE receipts (
  provider_msg_id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL,
  body TEXT,                       -- nulled on completion
  status TEXT NOT NULL DEFAULT 'queued', -- queued|claimed|done|failed
  lease_owner TEXT,
  lease_expires_at TEXT
);
-- One active confirmation per sender.
CREATE TABLE pending (
  sender TEXT PRIMARY KEY,
  kind TEXT NOT NULL,              -- confirm_event|choose_candidate|need_field
  payload_json TEXT NOT NULL,      -- structured draft, no raw message text
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
-- Every individual action is persisted before execution.
CREATE TABLE actions (
  action_id TEXT PRIMARY KEY,      -- stable: hash(job id + intent index + kind)
  job_id TEXT NOT NULL,
  kind TEXT NOT NULL,              -- attio_note|airtable_upsert|calendar_create|calendar_update|reply
  status TEXT NOT NULL,            -- planned|executing|succeeded|failed|uncertain
  provider_id TEXT,                -- attio note id, airtable record id, calendar event id
  detail TEXT,                     -- short non-sensitive result text
  updated_at TEXT NOT NULL
);
CREATE INDEX actions_job ON actions(job_id);
-- Calendar events this app created, for later reschedule lookup.
CREATE TABLE events (
  event_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  start_iso TEXT NOT NULL,
  link TEXT,
  created_at TEXT NOT NULL
);
-- Budget counters. period: 'day:YYYY-MM-DD' | 'month:YYYY-MM' | 'lifetime'
CREATE TABLE budget (
  scope TEXT NOT NULL,             -- model_calls|model_tokens|airtable_calls
  period TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, period)
);
