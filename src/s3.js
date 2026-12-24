/** Temporary verification copy of bilt-backend/src/s3.js.
 * Source SHA: 31a5ecfe724249241d0aa73b63d178d0b1002c06
 * Keep this test-only repository free of credentials.
 */
/**
 * Backblaze B2 S3-compatible object storage adapter.
 *
 * Uses AWS Signature Version 4 with Web Crypto so the Worker does not need
 * Node APIs or a third-party signing dependency.
 *
 * Required Worker secrets:
 *   B2_ACCESS_KEY_ID
 *   B2_SECRET_ACCESS_KEY
 *
 * Required vars:
 *   B2_ENDPOINT=https://s3.us-east-005.backblazeb2.com
 *   B2_BUCKET=mainboss-workspaces
 *   B2_REGION=us-east-005
 */

const encoder = new TextEncoder();

function required(value, name) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Missing required B2 configuration: ${name}`);
  }
  return value.trim();
}

function hex(bytes) {
  return [...new Uint8Array(bytes)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function toArrayBuffer(value) {
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  }
  return value;
}

async function sha256(value) {
  const bytes = typeof value === "string" ? encoder.encode(value) : toArrayBuffer(value);
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}

async function hmac(key, value, output = "raw") {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(value));
  return output === "hex" ? hex(signature) : new Uint8Array(signature);
}

async function signingKey(secret, date, region) {
  const dateKey = await hmac(encoder.encode(`AWS4${secret}`), date);
  const regionKey = await hmac(dateKey, region);
  const serviceKey = await hmac(regionKey, "s3");
  return hmac(serviceKey, "aws4_request");
}

function encodePathSegment(segment) {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function canonicalPath(bucket, key) {
  const encodedBucket = encodePathSegment(bucket);
  if (!key) return `/${encodedBucket}`;
  const encodedKey = key.split("/").map(encodePathSegment).join("/");
  return `/${encodedBucket}/${encodedKey}`;
}

function canonicalQuery(params = {}) {
  return Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null)
    .flatMap(([key, value]) => {
      const values = Array.isArray(value) ? value : [value];
      return values.map((item) => [encodePathSegment(key), encodePathSegment(String(item))]);
    })
    .sort(([ak, av], [bk, bv]) => ak.localeCompare(bk) || av.localeCompare(bv))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
}

function amzDate(now = new Date()) {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { timestamp: iso, date: iso.slice(0, 8) };
}

function normalizeHeaders(headers) {
  return Object.entries(headers)
    .map(([key, value]) => [key.toLowerCase(), String(value).trim().replace(/\s+/g, " ")])
    .sort(([a], [b]) => a.localeCompare(b));
}

async function signedRequest(env, method, key, options = {}) {
  const endpoint = required(env.B2_ENDPOINT, "B2_ENDPOINT").replace(/\/+$/, "");
  const bucket = required(env.B2_BUCKET, "B2_BUCKET");
  const region = required(env.B2_REGION, "B2_REGION");
  const accessKey = required(env.B2_ACCESS_KEY_ID, "B2_ACCESS_KEY_ID");
  const secretKey = required(env.B2_SECRET_ACCESS_KEY, "B2_SECRET_ACCESS_KEY");

  const url = new URL(endpoint);
  if (url.protocol !== "https:") throw new Error("B2_ENDPOINT must use HTTPS");
  if (url.pathname !== "/" ) throw new Error("B2_ENDPOINT must not include a path");
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("B2_ENDPOINT must not contain credentials, query, or fragment");
  }

  const path = canonicalPath(bucket, key);
  const query = canonicalQuery(options.query);
  const requestUrl = `${url.origin}${path}${query ? `?${query}` : ""}`;
  const body = options.body ?? undefined;
  const payloadHash = options.payloadHash ?? (body === undefined ? await sha256("") : await sha256(body));
  const { timestamp, date } = amzDate(options.now);

  const headers = {
    host: url.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": timestamp,
    ...(options.headers || {}),
  };
  const normalized = normalizeHeaders(headers);
  const canonicalHeaders = normalized.map(([name, value]) => `${name}:${value}\n`).join("");
  const signedHeaders = normalized.map(([name]) => name).join(";");
  const canonicalRequest = [
    method,
    path,
    query,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${date}/${region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    timestamp,
    scope,
    await sha256(canonicalRequest),
  ].join("\n");
  const keyBytes = await signingKey(secretKey, date, region);
  const signature = await hmac(keyBytes, stringToSign, "hex");

  const authorization = [
    "AWS4-HMAC-SHA256",
    `Credential=${accessKey}/${scope}`,
    `SignedHeaders=${signedHeaders}`,
    `Signature=${signature}`,
  ].join(" ");

  const fetchHeaders = new Headers(options.headers || {});
  fetchHeaders.set("x-amz-content-sha256", payloadHash);
  fetchHeaders.set("x-amz-date", timestamp);
  fetchHeaders.set("Authorization", authorization);

  return fetch(requestUrl, {
    method,
    headers: fetchHeaders,
    body: method === "GET" || method === "HEAD" || method === "DELETE" ? undefined : body,
    signal: options.signal,
  });
}

async function assertSuccess(response, operation) {
  if (response.ok) return response;
  const detail = (await response.text()).slice(0, 1000);
  throw new Error(`B2 ${operation} failed (HTTP ${response.status}): ${detail}`);
}

function validateObjectKey(key) {
  if (typeof key !== "string" || !key || key.startsWith("/") || key.includes("\\") ||
      key.split("/").some((part) => part === "." || part === "..")) {
    throw new TypeError("B2 object key must be a non-empty relative path without dot segments");
  }
  return key;
}

/**
 * Upload an object.
 * @returns {{ key: string, etag: string|null }}
 */
export async function putObject(env, key, body, options = {}) {
  validateObjectKey(key);
  if (body === undefined || body === null) throw new TypeError("B2 object body is required");

  const headers = {
    "content-type": options.contentType || "application/octet-stream",
    ...(options.metadata || {}),
  };
  const response = await assertSuccess(
    await signedRequest(env, "PUT", key, { body, headers, signal: options.signal }),
    "PutObject",
  );
  return { key, etag: response.headers.get("etag") };
}

/**
 * Download an object. Caller owns and must consume/cancel the returned body.
 * @returns {Response}
 */
export async function getObject(env, key, options = {}) {
  validateObjectKey(key);
  const response = await signedRequest(env, "GET", key, { signal: options.signal });
  // A missing object is a normal lookup result, not a storage failure.
  if (response.status === 404) return null;
  return assertSuccess(response, "GetObject");
}

/** Check whether an object exists. Returns false only for a genuine 404. */
export async function headObject(env, key, options = {}) {
  validateObjectKey(key);
  const response = await signedRequest(env, "HEAD", key, { signal: options.signal });
  if (response.status === 404) return false;
  await assertSuccess(response, "HeadObject");
  return true;
}

/** Delete an object. S3 DeleteObject is idempotent for missing keys. */
export async function deleteObject(env, key, options = {}) {
  validateObjectKey(key);
  await assertSuccess(
    await signedRequest(env, "DELETE", key, { signal: options.signal }),
    "DeleteObject",
  );
  return true;
}

/**
 * List objects under a prefix using ListObjectsV2.
 * Returns parsed XML as text to avoid a heavyweight XML dependency.
 */
export async function listObjects(env, options = {}) {
  const prefix = options.prefix ?? "";
  if (typeof prefix !== "string" || prefix.startsWith("/") || prefix.includes("\\")) {
    throw new TypeError("B2 prefix must be a relative path");
  }
  const query = {
    "list-type": "2",
    ...(prefix ? { prefix } : {}),
    ...(options.continuationToken ? { "continuation-token": options.continuationToken } : {}),
    ...(options.maxKeys ? { "max-keys": Math.min(1000, Math.max(1, Number(options.maxKeys))) } : {}),
  };
  const response = await assertSuccess(
    await signedRequest(env, "GET", "", { query, signal: options.signal }),
    "ListObjectsV2",
  );
  return response.text();
}

/** Build the canonical B2 workspace object key for a task state file. */
export function workspaceObjectKey(userId, taskId, relativePath) {
  for (const [value, name] of [[userId, "userId"], [taskId, "taskId"], [relativePath, "relativePath"]]) {
    if (typeof value !== "string" || !value.trim()) throw new TypeError(`${name} is required`);
  }
  const safeSegment = (value, name) => {
    if (value.includes("/") || value.includes("\\") || value === "." || value === "..") {
      throw new TypeError(`${name} must be a single path segment`);
    }
    return value;
  };
  const safePath = relativePath.split("/");
  if (safePath.some((part) => !part || part === "." || part === ".." || part.includes("\\"))) {
    throw new TypeError("relativePath contains an invalid path segment");
  }
  return `users/${safeSegment(userId, "userId")}/${safeSegment(taskId, "taskId")}/workspace/${safePath.join("/")}`;
}
