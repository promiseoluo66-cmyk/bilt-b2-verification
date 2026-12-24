/**
 * Server-side quota and spend enforcement.
 *
 * D1 is the durable authority for monthly credits, task admission, per-task
 * budgets and the global spend ceiling. KV provides the plan-aware token
 * bucket requested in DECISIONS.md. KV read/modify/write is not atomic across
 * simultaneous isolates, so D1 remains the hard quota and budget backstop.
 */

import { getPlan, getTaskBudget } from "./plans.js";

const MONTH_FORMAT = /^\d{4}-\d{2}$/;

function nowIso(now = new Date()) {
  return now.toISOString();
}

function monthKey(now = new Date()) {
  return now.toISOString().slice(0, 7);
}

function utcDay(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function asPositiveInt(value, name) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new TypeError(`${name} must be a positive safe integer.`);
  }
  return number;
}

function asNonNegativeNumber(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new TypeError(`${name} must be a non-negative number.`);
  }
  return number;
}

function jsonError(code, message, status = 400, extra = {}) {
  return {
    ok: false,
    status,
    error: { code, message, ...extra },
  };
}

export function getDailySpendCap(env) {
  const cap = Number(env.DAILY_SPEND_CAP_USD ?? 50);
  if (!Number.isFinite(cap) || cap <= 0) {
    throw new Error("DAILY_SPEND_CAP_USD must be a positive number.");
  }
  return cap;
}

export function getMaxCostPerMillionTokens(env) {
  const rate = Number(env.MAX_COST_PER_1M_TOKENS_USD ?? 0.5);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error("MAX_COST_PER_1M_TOKENS_USD must be a positive number.");
  }
  return rate;
}

/**
 * Plan-aware KV token bucket.
 * Fail closed if KV is unavailable or contains malformed state.
 */
export async function consumeRateLimit(env, user, options = {}) {
  if (!env?.RATE_LIMIT) {
    return jsonError("rate_limiter_unavailable", "Requests are temporarily unavailable.", 503);
  }

  const plan = getPlan(user.plan);
  const capacity = plan.requestsPerMinute;
  const refillPerMs = capacity / 60_000;
  const now = Number(options.now ?? Date.now());
  const key = `rate:v1:${user.id}:${plan.id}`;

  try {
    const raw = await env.RATE_LIMIT.get(key);
    let state = raw ? JSON.parse(raw) : { tokens: capacity, updatedAt: now };

    if (
      !state ||
      !Number.isFinite(state.tokens) ||
      !Number.isFinite(state.updatedAt) ||
      state.tokens < 0
    ) {
      return jsonError("rate_limiter_state_invalid", "Requests are temporarily unavailable.", 503);
    }

    const elapsed = Math.max(0, now - state.updatedAt);
    const available = Math.min(capacity, state.tokens + elapsed * refillPerMs);

    if (available < 1) {
      const retryAfter = Math.max(1, Math.ceil((1 - available) / refillPerMs / 1000));
      return jsonError("rate_limited", "Too many requests. Please try again shortly.", 429, {
        retryAfterSeconds: retryAfter,
      });
    }

    await env.RATE_LIMIT.put(
      key,
      JSON.stringify({ tokens: available - 1, updatedAt: now }),
      { expirationTtl: 180 },
    );
    return { ok: true };
  } catch {
    return jsonError("rate_limiter_unavailable", "Requests are temporarily unavailable.", 503);
  }
}

/**
 * Reset the monthly display counter when UTC month changes. The authoritative
 * quota calculation below also sums usage_events and active reservations, so
 * a stale cached counter cannot grant additional credits.
 */
export async function rollMonthlyUsage(db, userId, now = new Date()) {
  const key = monthKey(now);
  if (!MONTH_FORMAT.test(key)) throw new Error("Invalid month key.");

  await db.prepare(
    `UPDATE users
       SET tokens_used_month = 0,
           month_key = ?,
           updated_at = ?
     WHERE id = ? AND month_key <> ?`,
  ).bind(key, nowIso(now), userId, key).run();
}

/**
 * Reserve a task before dispatch. A single INSERT..SELECT is used so quota
 * and daily task checks are evaluated atomically by D1 at write time.
 *
 * taskType: tiny | small | heavy
 */
export async function reserveTask(env, input) {
  const { DB: db } = env;
  if (!db) return jsonError("database_unavailable", "Service temporarily unavailable.", 503);

  const userId = String(input.userId ?? "");
  const taskId = String(input.taskId ?? "");
  const prompt = String(input.prompt ?? "").trim();
  const taskType = String(input.taskType ?? "small");
  if (!userId || !taskId || !prompt) {
    return jsonError("invalid_task", "A task ID, user and prompt are required.");
  }
  if (!["tiny", "small", "heavy"].includes(taskType)) {
    return jsonError("invalid_task_type", "This task type is not supported.");
  }

  await rollMonthlyUsage(db, userId);
  await db.prepare(
    "UPDATE runtime_settings SET value = ?, updated_at = ? WHERE key = 'daily_spend_cap_usd'",
  ).bind(String(getDailySpendCap(env)), nowIso()).run();

  const user = await db.prepare(
    "SELECT id, plan, is_owner, status, token_quota_month, month_key FROM users WHERE id = ?",
  ).bind(userId).first();

  if (!user || user.status !== "active") {
    return jsonError("account_unavailable", "This account is not available.", 403);
  }

  const plan = getPlan(user.plan);
  if (taskType === "heavy" && !plan.allowsHeavyTasks) {
    return jsonError("upgrade_required", "Upgrade your plan to run heavy tasks.", 402);
  }

  const budget = getTaskBudget(user.plan, taskType);
  const requestedMaxTokens = input.maxTokens == null
    ? budget.maxTokens
    : asPositiveInt(input.maxTokens, "maxTokens");
  const requestedMaxCalls = input.maxLlmCalls == null
    ? budget.maxLlmCalls
    : asPositiveInt(input.maxLlmCalls, "maxLlmCalls");

  if (
    !budget ||
    requestedMaxTokens > budget.maxTokens ||
    requestedMaxCalls > budget.maxLlmCalls
  ) {
    return jsonError("task_budget_exceeded", "The requested task exceeds your plan limits.", 402);
  }

  const dailySpendCap = getDailySpendCap(env);
  const maxCostPerMillion = getMaxCostPerMillionTokens(env);
  const reservedCost = Number(((requestedMaxTokens / 1_000_000) * maxCostPerMillion).toFixed(8));
  const month = monthKey();
  const day = utcDay();

  try {
    // This INSERT is the admission gate. The task row also triggers an atomic
    // reservation against daily_spend; the trigger aborts if the global cap
    // would be exceeded.
    const result = await db.prepare(
      `INSERT INTO tasks (
         id, user_id, status, task_type, prompt,
         max_llm_calls, max_tokens, reserved_tokens, reserved_cost_usd, spend_date
       )
       SELECT ?, u.id, 'queued', ?, ?, ?, ?, ?, ?, ?
       FROM users u
       WHERE u.id = ?
         AND u.status = 'active'
         AND (
           u.is_owner = 1
           OR (
             u.month_key = ?
             AND u.tokens_used_month
               + COALESCE((
                   SELECT SUM(t.reserved_tokens)
                   FROM tasks t
                   WHERE t.user_id = u.id
                     AND t.status IN ('queued', 'dispatched', 'running')
                     AND substr(t.created_at, 1, 7) = ?
                 ), 0)
               + ? <= u.token_quota_month
           )
         )
         AND (
           u.is_owner = 1
           OR u.plan = 'free'
           OR (
             (? = 'heavy' AND (
               SELECT COUNT(*) FROM tasks t
               WHERE t.user_id = u.id
                 AND t.task_type = 'heavy'
                 AND t.created_at >= datetime('now', 'start of day')
             ) < ?
             )
             OR
             (? <> 'heavy' AND (
               SELECT COUNT(*) FROM tasks t
               WHERE t.user_id = u.id
                 AND t.task_type IN ('tiny', 'small')
                 AND t.created_at >= datetime('now', 'start of day')
             ) < ?
             )
           )
         )
         AND (
           u.is_owner = 1
           OR u.plan <> 'free'
           OR (
             ? <> 'heavy'
             AND u.free_task_used = 0
             AND NOT EXISTS (
               SELECT 1 FROM tasks t
               WHERE t.user_id = u.id
                 AND t.task_type IN ('tiny', 'small')
             )
           )
         )`,
    ).bind(
      taskId, taskType, prompt, requestedMaxCalls, requestedMaxTokens,
      requestedMaxTokens, reservedCost, day, userId, month, month,
      requestedMaxTokens, taskType, plan.heavyTasksPerDay,
      taskType, plan.smallTasksPerDay, taskType,
    ).run();

    if (!result.meta?.changes) {
      const usage = await getUsage(db, userId);
      if (!user.is_owner && usage.remainingCredits < requestedMaxTokens) {
        return jsonError("credit_quota_exceeded", "You've reached your monthly AI credit limit.", 402, {
          remainingCredits: usage.remainingCredits,
        });
      }
      if (user.plan === "free") {
        return jsonError("free_task_used", "Your free task has already been used. Upgrade to build more.", 402);
      }
      return jsonError("daily_task_limit", "You've reached your daily task limit.", 429);
    }

    if (user.plan === "free" && !user.is_owner) {
      await db.prepare(
        "UPDATE users SET free_task_used = 1, updated_at = ? WHERE id = ?",
      ).bind(nowIso(), userId).run();
    }

    return {
      ok: true,
      task: {
        id: taskId,
        taskType,
        maxLlmCalls: requestedMaxCalls,
        maxTokens: requestedMaxTokens,
        reservedCostUsd: reservedCost,
        dailySpendCapUsd: dailySpendCap,
      },
    };
  } catch (error) {
    const message = String(error?.message ?? "");
    if (message.includes("daily_spend_cap_exceeded")) {
      return jsonError("daily_spend_cap_reached", "Task intake is temporarily paused. Please try again later.", 503);
    }
    if (message.includes("UNIQUE constraint")) {
      return jsonError("task_already_exists", "This task has already been submitted.", 409);
    }
    throw error;
  }
}

export async function getUsage(db, userId) {
  const user = await db.prepare(
    `SELECT id, plan, is_owner, token_quota_month, tokens_used_month, month_key
     FROM users WHERE id = ?`,
  ).bind(userId).first();

  if (!user) return null;
  if (user.is_owner) {
    return {
      plan: "max",
      quota: Number.MAX_SAFE_INTEGER,
      used: 0,
      reserved: 0,
      remainingCredits: Number.MAX_SAFE_INTEGER,
    };
  }

  const currentMonth = monthKey();
  const row = await db.prepare(
    `SELECT
       COALESCE((
         SELECT SUM(total_tokens) FROM usage_events
         WHERE user_id = ? AND substr(created_at, 1, 7) = ?
       ), 0) AS used,
       COALESCE((
         SELECT SUM(reserved_tokens) FROM tasks
         WHERE user_id = ?
           AND status IN ('queued', 'dispatched', 'running')
           AND substr(created_at, 1, 7) = ?
       ), 0) AS reserved`,
  ).bind(userId, currentMonth, userId, currentMonth).first();

  const quota = Number(user.token_quota_month);
  const used = Number(row?.used ?? 0);
  const reserved = Number(row?.reserved ?? 0);
  return {
    plan: user.plan,
    quota,
    used,
    reserved,
    remainingCredits: Math.max(0, quota - used - reserved),
  };
}

/**
 * Record usage only while the task has remaining call/token budget.
 * The conditional task UPDATE is the authoritative per-task guard.
 */
export async function recordTaskUsage(db, input) {
  const calls = asPositiveInt(input.calls ?? 1, "calls");
  const inputTokens = asNonNegativeNumber(input.inputTokens ?? 0, "inputTokens");
  const outputTokens = asNonNegativeNumber(input.outputTokens ?? 0, "outputTokens");
  const totalTokens = input.totalTokens == null
    ? inputTokens + outputTokens
    : asNonNegativeNumber(input.totalTokens, "totalTokens");
  const costUsd = asNonNegativeNumber(input.costUsd ?? 0, "costUsd");
  if (totalTokens !== inputTokens + outputTokens) {
    return jsonError("invalid_usage", "Token usage totals do not match.");
  }

  const taskId = String(input.taskId ?? "");
  const userId = String(input.userId ?? "");
  const eventId = String(input.eventId ?? crypto.randomUUID());
  if (!taskId || !userId) return jsonError("invalid_usage", "Task and user are required.");

  await rollMonthlyUsage(db, userId);

  const task = await db.prepare(
    "SELECT spend_date FROM tasks WHERE id = ? AND user_id = ?",
  ).bind(taskId, userId).first();
  if (!task) return jsonError("task_not_found", "Task not found.", 404);

  try {
    // D1 batch runs in one transaction. changes() gates every following
    // statement on the conditional task-budget update succeeding.
    const results = await db.batch([
      db.prepare(
        `UPDATE tasks
           SET llm_calls_used = llm_calls_used + ?,
               tokens_used = tokens_used + ?,
               reserved_tokens = MAX(0, reserved_tokens - ?),
               reserved_cost_usd = MAX(0, reserved_cost_usd - ?)
         WHERE id = ? AND user_id = ?
           AND status IN ('dispatched', 'running')
           AND llm_calls_used + ? <= max_llm_calls
           AND tokens_used + ? <= max_tokens`,
      ).bind(calls, totalTokens, totalTokens, costUsd, taskId, userId, calls, totalTokens),
      db.prepare(
        `INSERT INTO usage_events
          (id, user_id, task_id, input_tokens, output_tokens, total_tokens, cost_usd)
         SELECT ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1`,
      ).bind(eventId, userId, taskId, inputTokens, outputTokens, totalTokens, costUsd),
      db.prepare(
        `UPDATE users
           SET tokens_used_month = tokens_used_month + ?,
               updated_at = ?
         WHERE id = ? AND month_key = ? AND changes() = 1`,
      ).bind(totalTokens, nowIso(), userId, monthKey()),
      db.prepare(
        `UPDATE daily_spend
           SET spent_usd = spent_usd + ?,
               reserved_usd = MAX(0, reserved_usd - ?),
               updated_at = ?
         WHERE spend_date = ? AND changes() = 1`,
      ).bind(costUsd, costUsd, nowIso(), task.spend_date ?? utcDay()),
    ]);

    if (!results[0]?.meta?.changes) {
      return jsonError("task_budget_exceeded", "This task has reached its execution budget.", 402);
    }
    if (!results[1]?.meta?.changes || !results[2]?.meta?.changes || !results[3]?.meta?.changes) {
      throw new Error("Usage ledger did not commit every accounting row.");
    }
  } catch (error) {
    if (String(error?.message ?? "").includes("daily_spend_cap_exceeded")) {
      return jsonError("daily_spend_cap_reached", "Task execution paused because the daily spend limit was reached.", 503);
    }
    throw new Error("Usage ledger transaction failed; stop the task and reconcile.", { cause: error });
  }

  return { ok: true, calls, totalTokens, costUsd };
}

/**
 * Release unused task reservation at terminal state. Call exactly once when
 * a task completes, fails or is cancelled.
 */
export async function releaseTaskReservation(db, taskId, userId) {
  const task = await db.prepare(
    `SELECT reserved_tokens, reserved_cost_usd, spend_date
     FROM tasks WHERE id = ? AND user_id = ?`,
  ).bind(taskId, userId).first();

  if (!task) return jsonError("task_not_found", "Task not found.", 404);

  // Clear the task reservation first. The following statement is gated by
  // changes() so concurrent/retried terminal callbacks cannot release it twice.
  await db.batch([
    db.prepare(
      `UPDATE tasks
         SET reserved_tokens = 0,
             reserved_cost_usd = 0,
             completed_at = COALESCE(completed_at, ?)
       WHERE id = ? AND user_id = ?
         AND (reserved_cost_usd > 0 OR reserved_tokens > 0)`,
    ).bind(nowIso(), taskId, userId),
    db.prepare(
      `UPDATE daily_spend
         SET reserved_usd = MAX(0, reserved_usd - ?),
             updated_at = ?
       WHERE spend_date = ? AND changes() = 1`,
    ).bind(
      Number(task.reserved_cost_usd ?? 0),
      nowIso(),
      task.spend_date ?? utcDay(),
    ),
  ]);

  return { ok: true };
}

/**
 * Check the global spend circuit breaker. This is a defensive read for
 * observability; task admission itself is guarded by the D1 insert trigger.
 */
export async function checkDailySpend(db, capUsd = 50, now = new Date()) {
  const cap = asNonNegativeNumber(capUsd, "capUsd");
  const row = await db.prepare(
    "SELECT spent_usd, reserved_usd FROM daily_spend WHERE spend_date = ?",
  ).bind(utcDay(now)).first();

  const spent = Number(row?.spent_usd ?? 0);
  const reserved = Number(row?.reserved_usd ?? 0);
  return {
    allowed: spent + reserved < cap,
    spentUsd: spent,
    reservedUsd: reserved,
    capUsd: cap,
    remainingUsd: Math.max(0, cap - spent - reserved),
  };
}
