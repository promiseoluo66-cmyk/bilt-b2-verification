/**
 * Bilt Worker API router.
 * Public: /health, /auth/register, /v1/me, /v1/tasks, /v1/tasks/:id
 * Internal: /internal/callback/task
 *
 * A project is published only after main-boss sends an authenticated,
 * verified completed report. The task UUID is also the B2 project ID.
 */
import { registerDevice, authenticateRequest } from "./auth.js";
import { dispatchTask } from "./github.js";
import {
  consumeRateLimit, getUsage, recordTaskUsage, releaseTaskReservation, reserveTask,
} from "./limits.js";
import { getPlan } from "./plans.js";
import { publishProject, servePublishedRequest } from "./publish.js";

const MAX_JSON_BODY_BYTES = 20 * 1024;
const TASK_ID_PATTERN = /^[A-Za-z0-9-]{8,80}$/;
const CALLBACK_PATH = "/internal/callback/task";
const CALLBACK_URL = "https://api.bilt.app/internal/callback/task";
const TERMINAL_STATUSES = new Set(["completed", "blocked", "failed", "cancelled"]);
const PASSTHROUGH_SUBDOMAINS = new Set([
  "www", "app", "admin", "status", "mail", "support", "docs", "assets",
  "cdn", "blog", "dashboard", "static",
]);

function json(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...headers,
    },
  });
}

function corsHeaders(request, env) {
  const origin = request.headers.get("origin");
  const configured = String(env.ALLOWED_ORIGINS || "").split(",").map(v => v.trim()).filter(Boolean);
  const allowOrigin = !origin ? null : configured.length === 0 ? "*" : configured.includes(origin) ? origin : null;
  const headers = {
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "Authorization, Content-Type, Idempotency-Key",
    "access-control-max-age": "86400",
  };
  if (allowOrigin) headers["access-control-allow-origin"] = allowOrigin;
  if (allowOrigin && allowOrigin !== "*") headers.vary = "Origin";
  return headers;
}

function withCors(response, request, env) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders(request, env))) headers.set(key, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function error(code, message, status = 400, extra = {}) {
  return json({ ok: false, error: { code, message, ...extra } }, status);
}

async function readJson(request, maxBytes = MAX_JSON_BODY_BYTES) {
  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    return { ok: false, response: error("request_too_large", "The request body is too large.", 413) };
  }
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > maxBytes) {
    return { ok: false, response: error("request_too_large", "The request body is too large.", 413) };
  }
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, response: error("invalid_json", "The request body must contain valid JSON.") };
  }
}

function isJson(request) {
  return (request.headers.get("content-type") || "").toLowerCase().includes("application/json");
}

async function requireUser(request, env) {
  let user;
  try {
    user = await authenticateRequest(request, env);
  } catch {
    return { ok: false, response: error("service_unavailable", "Authentication is temporarily unavailable.", 503) };
  }
  if (!user) return { ok: false, response: error("unauthorized", "A valid bearer token is required.", 401) };
  return { ok: true, user };
}

function limitsResponse(result) {
  return json({ ok: false, error: result.error }, result.status || 400);
}

async function handleMe(request, env) {
  const auth = await requireUser(request, env);
  if (!auth.ok) return auth.response;
  const usage = await getUsage(env.DB, auth.user.id);
  if (!usage) return error("account_unavailable", "This account is not available.", 403);
  const plan = getPlan(auth.user.plan);
  return json({
    ok: true,
    user: {
      id: auth.user.id,
      plan: auth.user.plan,
      status: auth.user.status,
      isOwner: auth.user.isOwner,
      creditsMonthly: usage.quota,
      creditsUsed: usage.used,
      creditsReserved: usage.reserved,
      creditsRemaining: usage.remainingCredits,
      smallTasksPerDay: plan.smallTasksPerDay,
      heavyTasksPerDay: plan.heavyTasksPerDay,
    },
  });
}

async function handleCreateTask(request, env) {
  const auth = await requireUser(request, env);
  if (!auth.ok) return auth.response;

  const rate = await consumeRateLimit(env, auth.user);
  if (!rate.ok) return limitsResponse(rate);
  if (!isJson(request)) return error("unsupported_media_type", "Send a JSON request body.", 415);

  const parsed = await readJson(request);
  if (!parsed.ok) return parsed.response;
  const prompt = typeof parsed.value?.prompt === "string" ? parsed.value.prompt.trim() : "";
  const taskType = parsed.value?.task_type ?? "small";
  if (!prompt || prompt.length > 10_000) {
    return error("invalid_prompt", "A prompt between 1 and 10,000 characters is required.");
  }
  if (!["tiny", "small", "heavy"].includes(taskType)) {
    return error("invalid_task_type", "Task type must be tiny, small or heavy.");
  }
  if (typeof env.BILT_CALLBACK_SECRET !== "string" || env.BILT_CALLBACK_SECRET.length < 32) {
    return error("service_not_configured", "Task dispatch is temporarily unavailable.", 503);
  }

  const taskId = crypto.randomUUID();
  const reservation = await reserveTask(env, {
    userId: auth.user.id, taskId, prompt, taskType,
  });
  if (!reservation.ok) return limitsResponse(reservation);

  let dispatch;
  try {
    dispatch = await dispatchTask(env, {
      taskId,
      projectId: taskId,
      prompt,
      taskType,
      maxTokens: reservation.task.maxTokens,
      maxLlmCalls: reservation.task.maxLlmCalls,
      workspacePrefix: "projects",
      callbackUrl: CALLBACK_URL,
    });
  } catch (cause) {
    await env.DB.prepare(
      "UPDATE tasks SET status = 'failed', error_code = 'dispatch_failed' WHERE id = ? AND user_id = ? AND status = 'queued'",
    ).bind(taskId, auth.user.id).run();
    await releaseTaskReservation(env.DB, taskId, auth.user.id);
    console.error("bilt_task_dispatch_failed", String(cause?.message || cause).slice(0, 300));
    return error("dispatch_failed", "The task could not be started. Reserved credits have been released.", 502);
  }

  await env.DB.prepare(
    "UPDATE tasks SET status = 'dispatched', external_task_id = ?, started_at = COALESCE(started_at, ?) WHERE id = ? AND user_id = ? AND status = 'queued'",
  ).bind(dispatch.taskId, new Date().toISOString(), taskId, auth.user.id).run();

  return json({
    ok: true,
    task: { id: taskId, status: "dispatched", taskType, projectId: taskId },
  }, 202);
}

async function handleTaskStatus(request, env, taskId) {
  const auth = await requireUser(request, env);
  if (!auth.ok) return auth.response;
  if (!TASK_ID_PATTERN.test(taskId)) return error("task_not_found", "Task not found.", 404);

  const task = await env.DB.prepare(
    "SELECT id, status, task_type, result_url, error_code, created_at, started_at, completed_at FROM tasks WHERE id = ? AND user_id = ? LIMIT 1",
  ).bind(taskId, auth.user.id).first();
  if (!task) return error("task_not_found", "Task not found.", 404);

  return json({
    ok: true,
    task: {
      id: task.id,
      status: task.status,
      taskType: task.task_type,
      liveUrl: task.status === "completed" ? task.result_url : null,
      errorCode: task.error_code,
      createdAt: task.created_at,
      startedAt: task.started_at,
      completedAt: task.completed_at,
    },
  });
}

async function constantTimeSecretMatch(expected, supplied) {
  if (typeof expected !== "string" || typeof supplied !== "string" || !expected || !supplied) return false;
  const encoder = new TextEncoder();
  const values = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
    crypto.subtle.digest("SHA-256", encoder.encode(supplied)),
  ]);
  const a = new Uint8Array(values[0]);
  const b = new Uint8Array(values[1]);
  let difference = expected.length ^ supplied.length;
  for (let i = 0; i < a.length; i += 1) difference |= a[i] ^ b[i];
  return difference === 0;
}

function nonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

async function handleTerminalCallback(request, env) {
  const secret = env.BILT_CALLBACK_SECRET;
  if (typeof secret !== "string" || secret.length < 32) {
    return error("callback_not_configured", "Callback authentication is unavailable.", 503);
  }
  const match = /^Bearer (.+)$/.exec(request.headers.get("authorization") || "");
  if (!match || !(await constantTimeSecretMatch(secret, match[1]))) {
    return error("unauthorized", "A valid callback credential is required.", 401);
  }
  if (!isJson(request)) return error("unsupported_media_type", "Send a JSON request body.", 415);

  const parsed = await readJson(request, 16 * 1024);
  if (!parsed.ok) return parsed.response;
  const report = parsed.value;
  const taskId = typeof report?.task_id === "string" ? report.task_id : "";
  const status = report?.status;
  if (
    !TASK_ID_PATTERN.test(taskId) ||
    request.headers.get("x-bilt-task-id") !== taskId ||
    request.headers.get("idempotency-key") !== "bilt-task:" + taskId + ":" + status ||
    !["completed", "blocked"].includes(status) ||
    !nonNegativeInteger(report.tokens_used) ||
    !nonNegativeInteger(report.llm_calls_used) ||
    typeof report.summary !== "string" ||
    !report.verification_summary ||
    typeof report.verification_summary !== "object" ||
    Array.isArray(report.verification_summary)
  ) {
    return error("invalid_callback", "The terminal task report is invalid.");
  }
  if (report.tokens_used > 0 && report.llm_calls_used === 0) {
    return error("invalid_callback", "The task usage report is inconsistent.");
  }

  const task = await env.DB.prepare(
    "SELECT id, user_id, status, result_url FROM tasks WHERE id = ? LIMIT 1",
  ).bind(taskId).first();
  if (!task) return error("task_not_found", "Task not found.", 404);
  if (TERMINAL_STATUSES.has(task.status)) {
    return json({
      ok: true, taskId, status: task.status,
      liveUrl: task.status === "completed" ? task.result_url : null,
      idempotent: true,
    });
  }
  if (!["queued", "dispatched", "running"].includes(task.status)) {
    return error("task_state_conflict", "The task is not eligible for terminal completion.", 409);
  }

  if (status === "blocked") {
    const released = await releaseTaskReservation(env.DB, taskId, task.user_id);
    if (!released.ok) return limitsResponse(released);
    await env.DB.prepare(
      "UPDATE tasks SET status = 'blocked', error_code = 'worker_blocked', completed_at = COALESCE(completed_at, ?) WHERE id = ? AND status IN ('queued', 'dispatched', 'running')",
    ).bind(new Date().toISOString(), taskId).run();
    return json({ ok: true, taskId, status: "blocked", liveUrl: null });
  }

  const verification = report.verification_summary;
  if (
    !nonNegativeInteger(verification.steps_done) ||
    !nonNegativeInteger(verification.steps_total) ||
    !nonNegativeInteger(verification.steps_failed) ||
    verification.steps_total < 1 ||
    verification.steps_done !== verification.steps_total ||
    verification.steps_failed !== 0
  ) {
    return error("verification_failed", "The task did not pass its completion checks.", 409);
  }

  await env.DB.prepare(
    "UPDATE tasks SET status = 'running', started_at = COALESCE(started_at, ?) WHERE id = ? AND status IN ('queued', 'dispatched', 'running')",
  ).bind(new Date().toISOString(), taskId).run();

  const eventId = "terminal-" + taskId;
  const existingUsage = await env.DB.prepare(
    "SELECT total_tokens FROM usage_events WHERE id = ? LIMIT 1",
  ).bind(eventId).first();
  if (existingUsage && Number(existingUsage.total_tokens) !== report.tokens_used) {
    return error("usage_conflict", "The task usage report does not match recorded usage.", 409);
  }

  if (!existingUsage && (report.tokens_used > 0 || report.llm_calls_used > 0)) {
    const rate = Number(env.MAX_COST_PER_1M_TOKENS_USD ?? 0.5);
    if (!Number.isFinite(rate) || rate <= 0) {
      return error("service_not_configured", "Usage accounting is temporarily unavailable.", 503);
    }
    const usage = await recordTaskUsage(env.DB, {
      taskId,
      userId: task.user_id,
      eventId,
      calls: report.llm_calls_used,
      inputTokens: 0,
      outputTokens: report.tokens_used,
      totalTokens: report.tokens_used,
      costUsd: Number(((report.tokens_used / 1_000_000) * rate).toFixed(8)),
    });
    if (!usage.ok) return limitsResponse(usage);
  }

  let published;
  try {
    published = await publishProject(env, { projectId: taskId });
  } catch (cause) {
    console.error("bilt_publish_failed", taskId, String(cause?.message || cause).slice(0, 300));
    return error("publish_failed", "The project is complete but publishing is temporarily unavailable.", 503);
  }

  const released = await releaseTaskReservation(env.DB, taskId, task.user_id);
  if (!released.ok) return limitsResponse(released);

  const completedAt = new Date().toISOString();
  const updated = await env.DB.prepare(
    "UPDATE tasks SET status = 'completed', result_url = ?, error_code = NULL, completed_at = COALESCE(completed_at, ?) WHERE id = ? AND user_id = ? AND status = 'running'",
  ).bind(published.url, completedAt, taskId, task.user_id).run();

  if (!updated.meta?.changes) {
    const current = await env.DB.prepare(
      "SELECT status, result_url FROM tasks WHERE id = ? LIMIT 1",
    ).bind(taskId).first();
    if (current?.status === "completed") {
      return json({ ok: true, taskId, status: "completed", liveUrl: current.result_url, idempotent: true });
    }
    return error("task_state_conflict", "The task could not be finalized.", 409);
  }

  return json({
    ok: true,
    taskId,
    status: "completed",
    liveUrl: published.url,
    releaseId: published.releaseId,
  });
}

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (request.method === "OPTIONS") return new Response(null, { status: 204 });

  if (env.SITES_DOMAIN) {
    const site = await servePublishedRequest(request, env);
    if (site) return site;
  }
  if (path === "/health" && request.method === "GET") {
    return json({ ok: true, service: "bilt-backend", status: "healthy" });
  }
  if (path === "/auth/register" && request.method === "POST") return registerDevice(request, env);
  if (path === "/v1/me" && request.method === "GET") return handleMe(request, env);
  if (path === "/v1/tasks" && request.method === "POST") return handleCreateTask(request, env);

  const match = /^\/v1\/tasks\/([^/]+)$/.exec(path);
  if (match && request.method === "GET") {
    let taskId;
    try { taskId = decodeURIComponent(match[1]); }
    catch { return error("task_not_found", "Task not found.", 404); }
    return handleTaskStatus(request, env, taskId);
  }
  if (path === CALLBACK_PATH && request.method === "POST") return handleTerminalCallback(request, env);

  // The wildcard route also sees other first-level subdomains. Preserve any
  // existing origin for reserved hosts such as www.bilt.app instead of
  // returning a Bilt API 404 for traffic that belongs to another site.
  if (env.SITES_DOMAIN) {
    const hostname = url.hostname.toLowerCase();
    const suffix = "." + String(env.SITES_DOMAIN).toLowerCase();
    if (hostname.endsWith(suffix)) {
      const label = hostname.slice(0, -suffix.length);
      const projectSlug = /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$|^[a-z0-9]$/;
      if (label.includes(".") || PASSTHROUGH_SUBDOMAINS.has(label) || !projectSlug.test(label)) {
        return fetch(request);
      }
    }
  }
  return error("not_found", "Endpoint not found.", 404);
}

export default {
  async fetch(request, env) {
    try {
      return withCors(await route(request, env), request, env);
    } catch (cause) {
      console.error("bilt_request_failed", String(cause?.message || cause).slice(0, 500));
      return withCors(error("internal_error", "The request could not be completed. Please try again.", 500), request, env);
    }
  },
};
