#!/usr/bin/env node
import assert from "node:assert/strict";
import worker from "./src/index.js";

const env = {
  DB: { prepare() { throw new Error("DB should not be queried by these unauthenticated cases"); } },
  RATE_LIMIT: {},
  BILT_CALLBACK_SECRET: "test-callback-secret-0123456789-abcdefghijklmnopqrstuvwxyz",
  SITES_DOMAIN: "bilt.app",
};

async function run() {
  const health = await worker.fetch(new Request("https://api.bilt.app/health"), env);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).status, "healthy");
  console.log("PASS: public health endpoint");

  const options = await worker.fetch(new Request("https://api.bilt.app/v1/tasks", { method: "OPTIONS" }), env);
  assert.equal(options.status, 204);
  console.log("PASS: CORS preflight");

  const me = await worker.fetch(new Request("https://api.bilt.app/v1/me"), env);
  assert.equal(me.status, 401);
  console.log("PASS: account endpoint requires bearer authentication");

  const createTask = await worker.fetch(new Request("https://api.bilt.app/v1/tasks", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: "Build a site" }),
  }), env);
  assert.equal(createTask.status, 401);
  console.log("PASS: task submission requires bearer authentication");

  const badCallback = await worker.fetch(new Request("https://api.bilt.app/internal/callback/task", {
    method: "POST",
    headers: {
      authorization: "Bearer wrong-secret",
      "content-type": "application/json",
    },
    body: "{}",
  }), env);
  assert.equal(badCallback.status, 401);
  console.log("PASS: terminal callback rejects invalid shared secret");

  const malformedCallback = await worker.fetch(new Request("https://api.bilt.app/internal/callback/task", {
    method: "POST",
    headers: {
      authorization: "Bearer " + env.BILT_CALLBACK_SECRET,
      "content-type": "application/json",
    },
    body: "{}",
  }), env);
  assert.equal(malformedCallback.status, 400);
  console.log("PASS: terminal callback validates report contract before database access");

  const missing = await worker.fetch(new Request("https://api.bilt.app/no-such-endpoint"), env);
  assert.equal(missing.status, 404);
  console.log("PASS: unknown API route returns 404");

  const cors = await worker.fetch(new Request("https://api.bilt.app/health", {
    headers: { origin: "https://app.bilt.app" },
  }), env);
  assert.equal(cors.headers.get("access-control-allow-origin"), "*");
  console.log("PASS: native/web client CORS header");

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("existing origin response", { status: 200 });
  try {
    const passthrough = await worker.fetch(new Request("https://www.bilt.app/"), env);
    assert.equal(passthrough.status, 200);
    assert.equal(await passthrough.text(), "existing origin response");
    console.log("PASS: reserved www hostname is forwarded to its existing origin");
  } finally {
    globalThis.fetch = originalFetch;
  }

  console.log("ALL INDEX ROUTER TESTS PASSED");
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
