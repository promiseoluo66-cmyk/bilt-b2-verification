/**
 * Bilt static-site publisher and single-Worker site serving.
 *
 * A project workspace is stored by sub-agent-1 as a B2 manifest plus
 * content-addressed objects:
 *   <B2_PREFIX>/<project_id>/workspace/manifest.json
 *   <B2_PREFIX>/<project_id>/workspace/objects/<sha256>
 *
 * Publishing copies the validated manifest into an immutable release and
 * switches one small current.json pointer only after the release is durable.
 * The site's files are not duplicated in B2.
 *
 * Required var:
 *   SITES_DOMAIN=bilt.app
 *
 * Project URLs use one-level hostnames: <project_id>.bilt.app. The wildcard
 * route also receives api.bilt.app; reserved service hostnames fall through
 * to the API router.
 */

import { getObject, putObject } from "./s3.js";

const MAX_MANIFEST_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 10_000;
const MAX_TOTAL_BYTES = 250 * 1024 * 1024;
const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$|^[a-z0-9]$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const RELEASE_PATTERN = /^[a-f0-9-]{36}$/;
const RESERVED_SUBDOMAINS = new Set([
  "api", "www", "app", "admin", "status", "mail", "support", "docs",
  "assets", "cdn", "blog", "billing", "auth", "dashboard", "static",
]);
const EXCLUDED_PARTS = new Set([
  ".git", "__pycache__", ".pytest_cache", ".mypy_cache", ".venv", "venv",
  "node_modules", ".next", "dist", "build", ".cache", ".turbo", "coverage",
  ".terraform", ".aws", ".ssh", ".gnupg",
]);
const SENSITIVE_NAMES = new Set([
  ".env", ".env.local", ".env.production", ".envrc", ".npmrc", ".pypirc",
  ".netrc", "credentials.json", "secrets.json", "id_rsa", "id_ed25519",
]);
const SAFE_ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template"]);
const SENSITIVE_SUFFIXES = new Set([".pem", ".key", ".p12", ".pfx"]);
const MIME_TYPES = Object.freeze({
  ".avif": "image/avif",
  ".css": "text/css; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".xml": "application/xml; charset=utf-8",
});

function requiredString(value, name) {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(name + " is required.");
  }
  return value.trim();
}

function projectIdValue(value) {
  const projectId = requiredString(value, "projectId");
  if (!PROJECT_ID_PATTERN.test(projectId)) {
    throw new TypeError("projectId must be a lowercase DNS-safe identifier (1-63 characters).");
  }
  return projectId;
}

function storagePrefix(env) {
  const prefix = String(env.B2_PREFIX || "projects").replace(/^\/+|\/+$/g, "");
  const parts = prefix.split("/");
  if (!parts.length || parts.some((part) => !/^[A-Za-z0-9._-]+$/.test(part) || part === "." || part === "..")) {
    throw new TypeError("B2_PREFIX contains an unsafe path segment.");
  }
  return parts.join("/");
}

function sitesDomain(env) {
  const domain = requiredString(env.SITES_DOMAIN, "SITES_DOMAIN").toLowerCase();
  let parsed;
  try {
    parsed = new URL("https://" + domain);
  } catch {
    throw new TypeError("SITES_DOMAIN must be a hostname such as sites.bilt.app.");
  }
  if (
    parsed.hostname !== domain ||
    parsed.host !== domain ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    parsed.username ||
    parsed.password
  ) {
    throw new TypeError("SITES_DOMAIN must be a bare hostname without a scheme, port, path, or credentials.");
  }
  return domain;
}

function isSensitivePath(path) {
  const name = path.split("/").pop().toLowerCase();
  if (SENSITIVE_NAMES.has(name) || name.startsWith("credentials.") || name.startsWith("secrets.")) {
    return true;
  }
  if (name.startsWith(".env.") && !SAFE_ENV_TEMPLATES.has(name)) return true;
  const dot = name.lastIndexOf(".");
  return dot >= 0 && SENSITIVE_SUFFIXES.has(name.slice(dot));
}

function safeRelativePath(value) {
  if (typeof value !== "string" || !value || value.includes("\0") || value.includes("\\")) {
    throw new TypeError("Workspace manifest contains an invalid file path.");
  }
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value)) {
    throw new TypeError("Workspace manifest contains an absolute file path.");
  }
  const parts = value.split("/");
  if (
    parts.some((part) => !part || part === "." || part === ".." || EXCLUDED_PARTS.has(part)) ||
    isSensitivePath(value)
  ) {
    throw new TypeError("Workspace manifest contains a protected or unsafe file path.");
  }
  return value;
}

async function readJsonObject(env, key, maxBytes = MAX_MANIFEST_BYTES) {
  const response = await getObject(env, key);
  if (response === null) return null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxBytes) {
    throw new Error("B2 JSON object exceeds the allowed size.");
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error("B2 JSON object is not valid UTF-8 JSON.");
  }
}

function validateManifest(document, projectId, workspaceRoot) {
  if (
    !document ||
    typeof document !== "object" ||
    document.schema_version !== 1 ||
    document.project_id !== projectId ||
    !document.files ||
    typeof document.files !== "object" ||
    Array.isArray(document.files)
  ) {
    throw new Error("B2 workspace manifest has an unsupported schema or project identity.");
  }

  const paths = Object.keys(document.files);
  if (paths.length === 0) throw new Error("The project workspace is empty.");
  if (paths.length > MAX_FILES) throw new Error("The project contains too many files to publish.");

  const files = Object.create(null);
  let totalBytes = 0;
  for (const rawPath of paths) {
    const path = safeRelativePath(rawPath);
    const entry = document.files[rawPath];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("Workspace manifest contains an invalid file entry.");
    }
    if (!SHA256_PATTERN.test(entry.sha256 || "")) {
      throw new Error("Workspace manifest contains an invalid file digest.");
    }
    if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > 25 * 1024 * 1024) {
      throw new Error("Workspace manifest contains an invalid file size.");
    }
    const expectedKey = workspaceRoot + "/objects/" + entry.sha256;
    if (entry.key !== expectedKey) {
      throw new Error("Workspace manifest contains an object key outside this project.");
    }
    totalBytes += entry.size;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new Error("The project exceeds the 250 MiB publishing limit.");
    }
    files[path] = {
      key: expectedKey,
      sha256: entry.sha256,
      size: entry.size,
    };
  }

  const pathSet = new Set(paths);
  for (const path of pathSet) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      if (pathSet.has(parts.slice(0, i).join("/"))) {
        throw new Error("Workspace manifest contains a file/directory path conflict.");
      }
    }
  }
  if (!files["index.html"]) {
    throw new Error("A publishable website must contain a root index.html file.");
  }

  return {
    schema_version: 1,
    project_id: projectId,
    files,
    total_bytes: totalBytes,
  };
}

/**
 * Publish a completed project workspace.
 *
 * Call only after the task has reached its verified completed state and after
 * authenticating/authorizing the project owner in the API router.
 */
export async function publishProject(env, input) {
  if (!env) throw new TypeError("Worker environment is required.");
  const projectId = projectIdValue(input && input.projectId);
  const domain = sitesDomain(env);
  const prefix = storagePrefix(env);
  const workspaceRoot = prefix + "/" + projectId + "/workspace";
  const sourceManifestKey = workspaceRoot + "/manifest.json";

  const sourceManifest = await readJsonObject(env, sourceManifestKey);
  if (!sourceManifest) throw new Error("Project workspace manifest was not found in B2.");

  const manifest = validateManifest(sourceManifest, projectId, workspaceRoot);
  const releaseId = crypto.randomUUID();
  const publishedAt = new Date().toISOString();
  const releaseManifestKey = "sites/" + projectId + "/releases/" + releaseId + "/manifest.json";
  const currentPointerKey = "sites/" + projectId + "/current.json";

  const releaseManifest = {
    schema_version: 1,
    project_id: projectId,
    release_id: releaseId,
    published_at: publishedAt,
    files: manifest.files,
  };

  // Immutable release manifest is written first. current.json is the commit
  // point, so a failed write cannot expose a partial release.
  await putObject(
    env,
    releaseManifestKey,
    JSON.stringify(releaseManifest),
    { contentType: "application/json; charset=utf-8" },
  );
  await putObject(
    env,
    currentPointerKey,
    JSON.stringify({
      schema_version: 1,
      project_id: projectId,
      release_id: releaseId,
      manifest_key: releaseManifestKey,
      published_at: publishedAt,
    }),
    { contentType: "application/json; charset=utf-8" },
  );

  return {
    ok: true,
    projectId,
    releaseId,
    files: Object.keys(manifest.files).length,
    bytes: manifest.total_bytes,
    publishedAt,
    url: "https://" + projectId + "." + domain + "/",
  };
}

async function loadPublishedManifest(env, projectId) {
  const pointerKey = "sites/" + projectId + "/current.json";
  const pointer = await readJsonObject(env, pointerKey, 16 * 1024);
  if (!pointer) return null;

  const expectedManifestKey =
    "sites/" + projectId + "/releases/" + pointer.release_id + "/manifest.json";
  if (
    pointer.schema_version !== 1 ||
    pointer.project_id !== projectId ||
    !RELEASE_PATTERN.test(pointer.release_id || "") ||
    pointer.manifest_key !== expectedManifestKey
  ) {
    throw new Error("Published-site pointer is invalid.");
  }

  const manifest = await readJsonObject(env, expectedManifestKey);
  if (
    !manifest ||
    manifest.schema_version !== 1 ||
    manifest.project_id !== projectId ||
    manifest.release_id !== pointer.release_id ||
    !manifest.files ||
    typeof manifest.files !== "object" ||
    Array.isArray(manifest.files)
  ) {
    throw new Error("Published-site release manifest is invalid.");
  }
  return manifest;
}

function contentType(path) {
  const dot = path.lastIndexOf(".");
  const extension = dot >= 0 ? path.slice(dot).toLowerCase() : "";
  return MIME_TYPES[extension] || "application/octet-stream";
}

function requestPath(pathname) {
  let raw = pathname.replace(/^\/+/, "");
  if (!raw || raw.endsWith("/")) raw += "index.html";
  const segments = raw.split("/").map((part) => {
    let decoded;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      throw new TypeError("Invalid URL path encoding.");
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      throw new TypeError("Invalid URL path.");
    }
    return decoded;
  });
  return safeRelativePath(segments.join("/"));
}

function siteResponse(body, status, headers = {}) {
  return new Response(body, {
    status,
    headers: {
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
      "permissions-policy": "camera=(), microphone=(), geolocation=()",
      ...headers,
    },
  });
}

/**
 * Serve a request for <project_id>.<SITES_DOMAIN>.
 *
 * Returns null when the hostname is not a Bilt project hostname, allowing the
 * API router to continue handling api.bilt.app and the Worker service URL.
 */
export async function servePublishedRequest(request, env) {
  if (!env || !env.SITES_DOMAIN) return null;
  const domain = sitesDomain(env);
  const url = new URL(request.url);
  const suffix = "." + domain;
  const hostname = url.hostname.toLowerCase();
  if (!hostname.endsWith(suffix)) return null;

  const projectId = hostname.slice(0, -suffix.length);
  if (projectId.includes(".") || RESERVED_SUBDOMAINS.has(projectId)) return null;
  if (!PROJECT_ID_PATTERN.test(projectId)) {
    return siteResponse("Not found", 404, { "content-type": "text/plain; charset=utf-8" });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return siteResponse("Method not allowed", 405, {
      "allow": "GET, HEAD",
      "content-type": "text/plain; charset=utf-8",
    });
  }

  let path;
  try {
    path = requestPath(url.pathname);
  } catch {
    return siteResponse("Not found", 404, { "content-type": "text/plain; charset=utf-8" });
  }

  const manifest = await loadPublishedManifest(env, projectId);
  // No release pointer: let the router fall through to the existing origin.
  // This prevents the wildcard Worker route from breaking unrelated subdomains.
  if (!manifest) return null;

  let entry = Object.hasOwn(manifest.files, path) ? manifest.files[path] : null;
  if (!entry && !path.split("/").pop().includes(".")) {
    entry = Object.hasOwn(manifest.files, "index.html") ? manifest.files["index.html"] : null;
    path = "index.html";
  }
  if (
    !entry ||
    !SHA256_PATTERN.test(entry.sha256 || "") ||
    entry.key !== storagePrefix(env) + "/" + projectId + "/workspace/objects/" + entry.sha256
  ) {
    return siteResponse("Not found", 404, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    });
  }

  const etag = '"' + entry.sha256 + '"';
  if (request.headers.get("if-none-match") === etag) {
    return siteResponse(null, 304, {
      etag,
      "cache-control": path === "index.html" ? "no-cache" : "public, max-age=300",
    });
  }

  const object = await getObject(env, entry.key);
  if (!object) {
    return siteResponse("Published file is missing.", 502, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    });
  }

  const headers = {
    "content-type": contentType(path),
    "content-length": String(entry.size),
    etag,
    "cache-control": path === "index.html" ? "no-cache" : "public, max-age=300",
  };
  if (request.method === "HEAD") {
    await object.body?.cancel();
    return siteResponse(null, 200, headers);
  }
  return siteResponse(object.body, 200, headers);
}
