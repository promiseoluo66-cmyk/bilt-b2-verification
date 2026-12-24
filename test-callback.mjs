#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import worker from "./src/index.js";

const originalFetch = globalThis.fetch;
const objects = new Map();
const secret = "test-callback-secret-0123456789-abcdefghijklmnopqrstuvwxyz";
const taskId = "123e4567-e89b-42d3-a456-426614174000";
const html = new TextEncoder().encode("<!doctype html><title>Callback publish</title><h1>Live</h1>");
const digest = createHash("sha256").update(html).digest("hex");
const workspaceRoot = "projects/" + taskId + "/workspace";
const objectKey = workspaceRoot + "/objects/" + digest;

objects.set(objectKey, html);
objects.set(workspaceRoot + "/manifest.json", new TextEncoder().encode(JSON.stringify({
  schema_version: 1,
  project_id: taskId,
  files: {
    "index.html": { key: objectKey, sha256: digest, size: html.byteLength },
  },
})));

const task = {
  id: taskId,
  user_id: "usr_test",
  status: "dispatched",
  result_url: null,
  reserved_tokens: 1000,
  reserved_cost_usd: 0.0005,
  spend_date: new Date().toISOString().slice(0, 10),
};
let usageEvent = null;
let publishWrites = 0;

const DB = {
  prepare(sql) {
    let values = [];
    return {
      sql,
      bind(...args) { values = args; this.values = args; return this; },
      async first() {
        if (sql.includes("SELECT id, user_id, status, result_url FROM tasks")) return { ...task };
        if (sql.includes("SELECT total_tokens FROM usage_events")) return usageEvent ? { total_tokens: usageEvent.total_tokens } : null;
        if (sql.includes("SELECT spend_date FROM tasks")) return { spend_date: task.spend_date };
        if (sql.includes("SELECT reserved_tokens, reserved_cost_usd, spend_date")) {
          return {
            reserved_tokens: task.reserved_tokens,
            reserved_cost_usd: task.reserved_cost_usd,
            spend_date: task.spend_date,
          };
        }
        if (sql.includes("SELECT status, result_url FROM tasks")) return { status: task.status, result_url: task.result_url };
        throw new Error("Unexpected D1 first query: " + sql);
      },
      async run() {
        if (sql.includes("SET status = 'running'")) {
          task.status = "running";
          return { meta: { changes: 1 } };
        }
        if (sql.includes("SET status = 'completed'")) {
          task.status = "completed";
          task.result_url = values[0];
          return { meta: { changes: 1 } };
        }
        if (sql.includes("UPDATE users")) return { meta: { changes: 1 } };
        throw new Error("Unexpected D1 run query: " + sql);
      },
    };
  },
  async batch(statements) {
    const firstSql = statements[0]?.sql || "";
    if (firstSql.includes("llm_calls_used = llm_calls_used +")) {
      const args = statements[0].values || [];
      // This fake captures the usage row from the subsequent INSERT statement.
      const insertArgs = statements[1].values || [];
      usageEvent = { id: insertArgs[0], total_tokens: insertArgs[5] };
      return statements.map(() => ({ meta: { changes: 1 } }));
    }
    if (firstSql.includes("SET reserved_tokens = 0")) {
      task.reserved_tokens = 0;
      task.reserved_cost_usd = 0;
      return statements.map(() => ({ meta: { changes: 1 } }));
    }
    throw new Error("Unexpected D1 batch");
  },
};

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const bucket = parts.shift();
  const key = parts.join("/");
  if (bucket !== "mainboss-workspaces") return new Response("wrong bucket", { status: 404 });
  const method = init.method || "GET";
  if (method === "PUT") {
    const body = new Uint8Array(await new Response(init.body).arrayBuffer());
    objects.set(key, body);
    publishWrites += 1;
    return new Response(null, { status: 200 });
  }
  if (method === "GET") {
    const body = objects.get(key);
    return body ? new Response(body, { status: 200 }) : new Response("Not found", { status: 404 });
  }
  if (method === "DELETE") {
    objects.delete(key);
    return new Response(null, { status: 204 });
  }
  return new Response("unsupported", { status: 405 });
};

async function main() {
  const env = {
    DB,
    RATE_LIMIT: {},
    BILT_CALLBACK_SECRET: secret,
    MAX_COST_PER_1M_TOKENS_USD: "0.50",
    B2_ACCESS_KEY_ID: "test-access",
    B2_SECRET_ACCESS_KEY: "test-secret",
    B2_ENDPOINT: "https://s3.us-east-005.backblazeb2.com",
    B2_BUCKET: "mainboss-workspaces",
    B2_REGION: "us-east-005",
    B2_PREFIX: "projects",
    SITES_DOMAIN: "sites.bilt.app",
  };
  const report = {
    task_id: taskId,
    status: "completed",
    commit_sha: "0123456789abcdef0123456789abcdef01234567",
    tokens_used: 500,
    llm_calls_used: 2,
    verification_summary: { steps_done: 4, steps_total: 4, steps_failed: 0 },
    summary: "All steps verified.",
  };
  const request = () => new Request("https://api.bilt.app/internal/callback/task", {
    method: "POST",
    headers: {
      authorization: "Bearer " + secret,
      "content-type": "application/json",
      "x-bilt-task-id": taskId,
      "idempotency-key": "bilt-task:" + taskId + ":completed",
    },
    body: JSON.stringify(report),
  });

  try {
    const response = await worker.fetch(request(), env);
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.status, "completed");
    assert.equal(payload.liveUrl, "https://" + taskId + ".sites.bilt.app/");
    assert.equal(task.status, "completed");
    assert.equal(task.result_url, payload.liveUrl);
    assert.equal(usageEvent.total_tokens, 500);
    assert.equal(task.reserved_tokens, 0);
    assert.equal(publishWrites, 2);
    console.log("PASS: authenticated verified completion publishes B2 workspace and records live URL");

    const duplicate = await worker.fetch(request(), env);
    const duplicatePayload = await duplicate.json();
    assert.equal(duplicate.status, 200);
    assert.equal(duplicatePayload.idempotent, true);
    assert.equal(publishWrites, 2);
    console.log("PASS: duplicate terminal callback is idempotent and does not publish a second release");

    console.log("ALL CALLBACK INTEGRATION TESTS PASSED");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
