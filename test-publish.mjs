#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { publishProject, servePublishedRequest } from "./src/publish.js";

const bucket = "mainboss-workspaces";
const objects = new Map();
const originalFetch = globalThis.fetch;

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const requestBucket = parts.shift();
  const key = parts.join("/");
  const method = init.method || "GET";

  if (requestBucket !== bucket) return new Response("wrong bucket", { status: 404 });

  if (method === "PUT") {
    const body = new Uint8Array(await new Response(init.body).arrayBuffer());
    objects.set(key, body);
    return new Response(null, { status: 200, headers: { etag: '"' + sha256(body) + '"' } });
  }

  if (method === "GET") {
    const body = objects.get(key);
    return body
      ? new Response(body, { status: 200 })
      : new Response("Not found", { status: 404 });
  }

  if (method === "DELETE") {
    objects.delete(key);
    return new Response(null, { status: 204 });
  }

  return new Response("unsupported method", { status: 405 });
};

const env = {
  B2_ACCESS_KEY_ID: "test-access",
  B2_SECRET_ACCESS_KEY: "test-secret",
  B2_ENDPOINT: "https://s3.us-east-005.backblazeb2.com",
  B2_BUCKET: bucket,
  B2_REGION: "us-east-005",
  B2_PREFIX: "projects",
  SITES_DOMAIN: "sites.bilt.app",
};

async function main() {
  try {
    const projectId = "demo-123";
    const html = new TextEncoder().encode("<!doctype html><title>Bilt publish test</title><h1>Live</h1>");
    const digest = sha256(html);
    const workspaceRoot = "projects/" + projectId + "/workspace";
    const objectKey = workspaceRoot + "/objects/" + digest;
    objects.set(objectKey, html);
    objects.set(
      workspaceRoot + "/manifest.json",
      new TextEncoder().encode(JSON.stringify({
        schema_version: 1,
        project_id: projectId,
        files: {
          "index.html": { key: objectKey, sha256: digest, size: html.byteLength },
        },
      })),
    );

    const published = await publishProject(env, { projectId });
    assert.equal(published.ok, true);
    assert.equal(published.projectId, projectId);
    assert.equal(published.files, 1);
    assert.equal(published.url, "https://demo-123.sites.bilt.app/");
    assert.ok(objects.has("sites/" + projectId + "/current.json"));
    console.log("PASS: publishProject writes an immutable release and switches the current pointer");

    const response = await servePublishedRequest(
      new Request(published.url),
      env,
    );
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Bilt publish test/);
    assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
    console.log("PASS: published root request serves index.html from B2");

    const cached = await servePublishedRequest(
      new Request(published.url, { headers: { "if-none-match": '"' + digest + '"' } }),
      env,
    );
    assert.equal(cached.status, 304);
    console.log("PASS: matching ETag returns 304");

    const head = await servePublishedRequest(
      new Request(published.url, { method: "HEAD" }),
      env,
    );
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String(html.byteLength));
    assert.equal(await head.text(), "");
    console.log("PASS: HEAD returns headers without a response body");

    const traversal = await servePublishedRequest(
      new Request("https://demo-123.sites.bilt.app/%2e%2e%2fprivate"),
      env,
    );
    assert.equal(traversal.status, 404);
    console.log("PASS: encoded path traversal is rejected");

    const unrelated = await servePublishedRequest(
      new Request("https://api.bilt.app/health"),
      env,
    );
    assert.equal(unrelated, null);
    console.log("PASS: non-site hostnames are left to the API router");

    await assert.rejects(
      () => publishProject(env, { projectId: "../private" }),
      /projectId must be a lowercase DNS-safe identifier/
    );
    console.log("PASS: unsafe project IDs are rejected");

    console.log("ALL PUBLISH TESTS PASSED");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
