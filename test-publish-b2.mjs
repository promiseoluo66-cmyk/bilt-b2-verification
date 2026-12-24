#!/usr/bin/env node
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { deleteObject, getObject, putObject } from "./src/s3.js";
import { publishProject, servePublishedRequest } from "./src/publish.js";

const required = [
  "B2_ACCESS_KEY_ID",
  "B2_SECRET_ACCESS_KEY",
  "B2_ENDPOINT",
  "B2_BUCKET",
  "B2_REGION",
];

async function main() {
  for (const name of required) {
    if (!process.env[name]) throw new Error("Missing environment variable: " + name);
  }

  const env = {
    B2_ACCESS_KEY_ID: process.env.B2_ACCESS_KEY_ID,
    B2_SECRET_ACCESS_KEY: process.env.B2_SECRET_ACCESS_KEY,
    B2_ENDPOINT: process.env.B2_ENDPOINT,
    B2_BUCKET: process.env.B2_BUCKET,
    B2_REGION: process.env.B2_REGION,
    B2_PREFIX: "projects",
    SITES_DOMAIN: "sites.bilt.app",
  };

  const projectId = "smoke-" + randomUUID();
  const workspaceRoot = "projects/" + projectId + "/workspace";
  const html = new TextEncoder().encode(
    "<!doctype html><title>Bilt live publish test</title><h1>Published from B2</h1>",
  );
  const digest = createHash("sha256").update(html).digest("hex");
  const objectKey = workspaceRoot + "/objects/" + digest;
  const sourceManifestKey = workspaceRoot + "/manifest.json";
  let releaseManifestKey = null;
  const pointerKey = "sites/" + projectId + "/current.json";
  const cleanupKeys = [pointerKey, sourceManifestKey, objectKey];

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
    assert.equal(published.ok, true);
    assert.equal(published.files, 1);
    assert.equal(published.url, "https://" + projectId + ".sites.bilt.app/");
    console.log("PASS: publishProject read the workspace manifest and wrote a release to real B2");

    const pointerResponse = await getObject(env, pointerKey);
    assert.ok(pointerResponse instanceof Response);
    const pointer = await pointerResponse.json();
    releaseManifestKey = pointer.manifest_key;
    cleanupKeys.push(releaseManifestKey);
    assert.equal(pointer.project_id, projectId);
    assert.equal(pointer.release_id, published.releaseId);
    console.log("PASS: current release pointer is readable from real B2");

    const response = await servePublishedRequest(new Request(published.url), env);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Published from B2/);
    console.log("PASS: static-site serving returned the exact published HTML from real B2");
  } finally {
    const failures = [];
    for (const key of cleanupKeys) {
      try {
        await deleteObject(env, key);
      } catch (error) {
        failures.push(key + ": " + (error instanceof Error ? error.message : String(error)));
      }
    }
    if (failures.length) {
      throw new Error("B2 publish smoke-test cleanup failed: " + failures.join("; "));
    }
    console.log("PASS: B2 publish smoke-test objects cleaned up");
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
