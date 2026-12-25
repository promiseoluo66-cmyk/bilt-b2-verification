-- Bilt initial D1 schema.
-- Apply with: npx wrangler d1 execute bilt-db --remote --file=./migrations.sql
-- Keep this file as the source schema. Do not store credentials here.

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE,
  device_id TEXT UNIQUE,
  token_hash TEXT UNIQUE,
  token_prefix TEXT,
  plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'starter', 'pro', 'max')),
  is_owner INTEGER NOT NULL DEFAULT 0 CHECK (is_owner IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'deleted')),
  token_quota_month INTEGER NOT NULL DEFAULT 200000 CHECK (token_quota_month >= 0),
  tokens_used_month INTEGER NOT NULL DEFAULT 0 CHECK (tokens_used_month >= 0),
  month_key TEXT NOT NULL DEFAULT (strftime('%Y-%m', 'now')),
  free_task_used INTEGER NOT NULL DEFAULT 0 CHECK (free_task_used IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_users_plan_status ON users(plan, status);
CREATE INDEX IF NOT EXISTS idx_users_device_id ON users(device_id);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'dispatched', 'running', 'completed', 'failed', 'cancelled', 'blocked')),
  task_type TEXT NOT NULL CHECK (task_type IN ('tiny', 'small', 'heavy')),
  prompt TEXT NOT NULL,
  max_llm_calls INTEGER NOT NULL CHECK (max_llm_calls > 0),
  llm_calls_used INTEGER NOT NULL DEFAULT 0 CHECK (llm_calls_used >= 0),
  max_tokens INTEGER NOT NULL CHECK (max_tokens > 0),
  tokens_used INTEGER NOT NULL DEFAULT 0 CHECK (tokens_used >= 0),
  reserved_tokens INTEGER NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
  reserved_cost_usd REAL NOT NULL DEFAULT 0 CHECK (reserved_cost_usd >= 0),
  spend_date TEXT NOT NULL DEFAULT (date('now')),
  result_url TEXT,
  external_task_id TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  started_at TEXT,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_tasks_user_created ON tasks(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_user_status ON tasks(user_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_queue ON tasks(status, created_at);

CREATE TABLE IF NOT EXISTS usage_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  total_tokens INTEGER NOT NULL CHECK (total_tokens >= 0),
  cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_usage_user_created ON usage_events(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_usage_task ON usage_events(task_id);

CREATE TABLE IF NOT EXISTS daily_spend (
  spend_date TEXT PRIMARY KEY,
  spent_usd REAL NOT NULL DEFAULT 0 CHECK (spent_usd >= 0),
  reserved_usd REAL NOT NULL DEFAULT 0 CHECK (reserved_usd >= 0),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS runtime_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT OR IGNORE INTO runtime_settings(key, value) VALUES ('daily_spend_cap_usd', '50');

-- A task reservation is admitted only if the global daily ceiling can cover it.
-- The ceiling is copied onto the task at reservation time so a later config
-- change cannot retroactively alter an in-flight reservation.
CREATE TRIGGER IF NOT EXISTS tasks_before_insert_spend_guard
BEFORE INSERT ON tasks
BEGIN
  INSERT OR IGNORE INTO daily_spend(spend_date, spent_usd, reserved_usd)
  VALUES (NEW.spend_date, 0, 0);
  SELECT CASE
    WHEN (
      SELECT spent_usd + reserved_usd + NEW.reserved_cost_usd
      FROM daily_spend WHERE spend_date = NEW.spend_date
    ) > CAST(COALESCE(NULLIF((SELECT value FROM runtime_settings WHERE key = 'daily_spend_cap_usd'), ''), '50') AS REAL)
    THEN RAISE(ABORT, 'daily_spend_cap_exceeded')
  END;
END;

CREATE TRIGGER IF NOT EXISTS tasks_after_insert_reserve_spend
AFTER INSERT ON tasks
WHEN NEW.reserved_cost_usd > 0
BEGIN
  UPDATE daily_spend
  SET reserved_usd = reserved_usd + NEW.reserved_cost_usd,
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE spend_date = NEW.spend_date;
END;

-- Keep task counters within their immutable dispatch budgets.
CREATE TRIGGER IF NOT EXISTS tasks_before_usage_update
BEFORE UPDATE OF llm_calls_used, tokens_used ON tasks
WHEN NEW.llm_calls_used > NEW.max_llm_calls OR NEW.tokens_used > NEW.max_tokens
BEGIN
  SELECT RAISE(ABORT, 'task_budget_exceeded');
END;

-- Every actual usage write must preserve the global daily spend ceiling.
CREATE TRIGGER IF NOT EXISTS daily_spend_before_update_guard
BEFORE UPDATE OF spent_usd, reserved_usd ON daily_spend
WHEN NEW.spent_usd + NEW.reserved_usd > OLD.spent_usd + OLD.reserved_usd
 AND NEW.spent_usd + NEW.reserved_usd > CAST(
   COALESCE(NULLIF((SELECT value FROM runtime_settings WHERE key = 'daily_spend_cap_usd'), ''), '50')
   AS REAL
 )
BEGIN
  SELECT RAISE(ABORT, 'daily_spend_cap_exceeded');
END;
