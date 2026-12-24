#!/usr/bin/env node
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { deleteObject, getObject, putObject } from "./src/s3.js";
import { publishProject } from "./src/publish.js";

const required = ["B2_ACCESS_KEY_ID", "B2_SECRET_ACCESS_KEY"];
for (const name of required) {
  if (!process.env[name]) throw new Error("Missing required GitHub Actions secret: " + name);
}

const env = {
  B2_ACCESS_KEY_ID: process.env.B2_ACCESS_KEY_ID,
  B2_SECRET_ACCESS_KEY: process.env.B2_SECRET_ACCESS_KEY,
  B2_ENDPOINT: "https://s3.us-east-005.backblazeb2.com",
  B2_BUCKET: "mainboss-workspaces",
  B2_REGION: "us-east-005",
  B2_PREFIX: "projects",
  SITES_DOMAIN: "bilt.app",
};

const projectId = "smoke-" + randomUUID();
const root = "projects/" + projectId + "/workspace";
const html = new TextEncoder().encode(
  "<!doctype html><html><head><title>Bilt live route smoke test</title></head><body><h1>Bilt public hosting is live</h1></body></html>",
);
const digest = createHash("sha256").update(html).digest("hex");
const objectKey = root + "/objects/" + digest;
const sourceManifestKey = root + "/manifest.json";
const pointerKey = "sites/" + projectId + "/current.json";
let releaseManifestKey = null;

async function cleanup() {
  const pointer = await getObject(env, pointerKey);
  if (pointer) {
    try {
      const data = await pointer.json();
      if (typeof data.manifest_key === "string") releaseManifestKey = data.manifest_key;
    } catch {}
  }
  for (const key of [pointerKey, releaseManifestKey, sourceManifestKey, objectKey]) {
    if (!key) continue;
    await deleteObject(env, key);
  }
}

async function main() {
  try {
    await putObject(env, objectKey, html, { contentType: "text/html; charset=utf-8" });
    await putObject(
      env,
      sourceManifestKey,
      JSON.stringify({
        schema_version: 1,
        project_id: projectId,
        files: {
          "index.html": { key: objectKey, sha256: digest, size: html.byteLength },
        },
      }),
      { contentType: "application/json; charset=utf-8" },
    );

    const published = await publishProject(env, { projectId });
    releaseManifestKey = "sites/" + projectId + "/releases/" + published.releaseId + "/manifest.json";
    assert.equal(published.ok, true);
    console.log("Published temporary test site:", published.url);

    const response = await fetch(published.url, { signal: AbortSignal.timeout(20_000) });
    assert.equal(response.status, 200, "Wildcard Worker route must return HTTP 200");
    assert.match(await response.text(), /Bilt public hosting is live/);
    assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
    console.log("PASS: public wildcard hostname resolved and the deployed Worker served HTML from B2");

    const conditional = await fetch(published.url, {
      headers: { "if-none-match": '"' + digest + '"' },
      signal: AbortSignal.timeout(20_000),
    });
    assert.equal(conditional.status, 304);
    console.log("PASS: public site ETag validation");

    console.log("LIVE SITE ROUTE TEST PASSED");
  } finally {
    await cleanup();
    console.log("PASS: temporary B2 smoke-test objects removed");
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
