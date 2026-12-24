/**
 * Device registration and bearer-token authentication for Bilt.
 *
 * Registration is intentionally device-based for the v1 Android client.
 * The client must generate and persist a cryptographically random UUID v4
 * before calling /auth/register. The bearer token is returned once; only its
 * SHA-256 hash is stored in D1.
 */

const DEVICE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BEARER_PATTERN = /^Bearer (bilt_[A-Za-z0-9_-]{43})$/;
const REGISTRATION_WINDOW_SECONDS = 600;
const REGISTRATION_LIMIT = 5;
const MAX_REGISTRATION_BODY_BYTES = 1024;

function jsonResponse(payload, status = 200, headers = {}) {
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

function errorResponse(code, message, status) {
  return jsonResponse({ ok: false, error: { code, message } }, status);
}

function encodeBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomBytes(length) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), byte =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function consumeRegistrationLimit(env, request) {
  if (!env?.RATE_LIMIT) return false;

  const ipAddress = request.headers.get("CF-Connecting-IP") || "unknown";
  const ipDigest = await sha256Hex(ipAddress);
  const key = `auth-register:v1:${ipDigest}`;
  const now = Math.floor(Date.now() / 1000);

  try {
    const raw = await env.RATE_LIMIT.get(key);
    let state = raw ? JSON.parse(raw) : null;

    if (
      !state ||
      !Number.isSafeInteger(state.windowStartedAt) ||
      !Number.isSafeInteger(state.count) ||
      state.count < 0 ||
      now - state.windowStartedAt >= REGISTRATION_WINDOW_SECONDS ||
      now < state.windowStartedAt
    ) {
      state = { windowStartedAt: now, count: 0 };
    }

    if (state.count >= REGISTRATION_LIMIT) return false;

    state.count += 1;
    await env.RATE_LIMIT.put(key, JSON.stringify(state), {
      expirationTtl: REGISTRATION_WINDOW_SECONDS,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Register a device and issue its first bearer token.
 *
 * Request JSON: { "device_id": "<UUID v4>" }
 * A device_id can be registered only once. Re-registration never rotates a
 * token because doing so without proof of possession would permit account
 * takeover by anyone who knows the device_id.
 */
export async function registerDevice(request, env) {
  if (request.method !== "POST") {
    return errorResponse("method_not_allowed", "Use POST for device registration.", 405);
  }

  if (!env?.DB || !env?.RATE_LIMIT) {
    return errorResponse("service_unavailable", "Registration is temporarily unavailable.", 503);
  }

  const contentType = request.headers.get("content-type") || "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return errorResponse("unsupported_media_type", "Send a JSON request body.", 415);
  }

  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > MAX_REGISTRATION_BODY_BYTES) {
    return errorResponse("request_too_large", "The registration request is too large.", 413);
  }

  let body;
  try {
    const rawBody = await request.text();
    if (new TextEncoder().encode(rawBody).byteLength > MAX_REGISTRATION_BODY_BYTES) {
      return errorResponse("request_too_large", "The registration request is too large.", 413);
    }
    body = JSON.parse(rawBody);
  } catch {
    return errorResponse("invalid_json", "The registration request must contain valid JSON.", 400);
  }

  const deviceId = typeof body?.device_id === "string"
    ? body.device_id.trim().toLowerCase()
    : "";

  if (!DEVICE_ID_PATTERN.test(deviceId)) {
    return errorResponse("invalid_device_id", "A valid UUID v4 device_id is required.", 400);
  }

  const allowed = await consumeRegistrationLimit(env, request);
  if (!allowed) {
    return errorResponse("registration_rate_limited", "Registration is temporarily unavailable. Try again later.", 429);
  }

  const token = `bilt_${encodeBase64Url(randomBytes(32))}`;
  const tokenHash = await sha256Hex(token);
  const userId = `usr_${crypto.randomUUID()}`;
  const tokenPrefix = token.slice(0, 14);

  try {
    const result = await env.DB.prepare(
      `INSERT INTO users (
         id, device_id, token_hash, token_prefix, plan, status,
         token_quota_month, tokens_used_month, month_key
       )
       VALUES (
         ?, ?, ?, ?, 'free', 'active',
         200000, 0, strftime('%Y-%m', 'now')
       )`,
    ).bind(userId, deviceId, tokenHash, tokenPrefix).run();

    if (!result.meta?.changes) {
      return errorResponse("registration_failed", "The device could not be registered.", 503);
    }
  } catch (error) {
    const message = String(error?.message || "");
    if (
      message.includes("UNIQUE constraint failed: users.device_id") ||
      message.includes("UNIQUE constraint failed: users.token_hash")
    ) {
      return errorResponse("device_already_registered", "This device is already registered.", 409);
    }
    throw error;
  }

  return jsonResponse({
    ok: true,
    user: {
      id: userId,
      plan: "free",
      status: "active",
      creditsMonthly: 200000,
      freeTasksRemaining: 1,
    },
    token,
    tokenType: "Bearer",
  }, 201);
}

/**
 * Resolve a bearer token to an active user.
 *
 * Returns the user row with credential fields excluded, or null when the
 * request has no valid active-user credential. Database failures propagate
 * so the router can return a service error rather than treating an outage as
 * an unauthenticated request.
 */
export async function authenticateRequest(request, env) {
  if (!env?.DB) throw new Error("D1 database binding is unavailable.");

  const authorization = request.headers.get("authorization") || "";
  const match = BEARER_PATTERN.exec(authorization);
  if (!match) return null;

  const tokenHash = await sha256Hex(match[1]);
  const user = await env.DB.prepare(
    `SELECT
       id, email, device_id, plan, is_owner, status,
       token_quota_month, tokens_used_month, month_key, free_task_used,
       created_at, updated_at
     FROM users
     WHERE token_hash = ?
     LIMIT 1`,
  ).bind(tokenHash).first();

  if (!user || user.status !== "active") return null;

  return {
    id: user.id,
    email: user.email,
    deviceId: user.device_id,
    plan: user.is_owner ? "max" : user.plan,
    isOwner: Boolean(user.is_owner),
    status: user.status,
    tokenQuotaMonth: Number(user.token_quota_month),
    tokensUsedMonth: Number(user.tokens_used_month),
    monthKey: user.month_key,
    freeTaskUsed: Boolean(user.free_task_used),
    createdAt: user.created_at,
    updatedAt: user.updated_at,
  };
}

/**
 * Convenience response for protected routes. The router can instead call
 * authenticateRequest directly when it needs custom error handling.
 */
export async function requireUser(request, env) {
  const user = await authenticateRequest(request, env);
  if (!user) {
    return {
      ok: false,
      response: errorResponse("unauthorized", "A valid bearer token is required.", 401),
    };
  }
  return { ok: true, user };
}
