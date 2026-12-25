import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!/^[a-f0-9]{32}$/i.test(accountId || "")) throw new Error("CLOUDFLARE_ACCOUNT_ID is missing or invalid.");
if (!process.env.CLOUDFLARE_API_TOKEN) throw new Error("CLOUDFLARE_API_TOKEN is missing.");

const wrangler = ["--yes", "wrangler@4.177.0"];
function run(args) {
  return execFileSync("npx", [...wrangler, ...args], {
    encoding: "utf8",
    env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: accountId },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
function parseJson(output, label) {
  const start = output.indexOf("[");
  const objectStart = output.indexOf("{");
  const index = start < 0 ? objectStart : objectStart < 0 ? start : Math.min(start, objectStart);
  if (index < 0) throw new Error(`Could not find JSON in ${label} output.`);
  return JSON.parse(output.slice(index));
}
function rows(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return [];
  for (const key of ["result", "results", "databases", "namespaces", "queues"]) {
    if (Array.isArray(value[key])) return value[key];
  }
  return [];
}
function findByName(output, label, predicate) {
  return rows(parseJson(output, label)).find(predicate) || null;
}
function createAndFind(listArgs, createArgs, label, predicate, getId) {
  let item = findByName(run(listArgs), `${label} list`, predicate);
  if (!item) {
    run(createArgs);
    item = findByName(run(listArgs), `${label} list after create`, predicate);
  }
  const id = item && getId(item);
  if (!id) throw new Error(`Could not resolve ID for ${label}; refusing to continue.`);
  return id;
}

const d1Id = createAndFind(
  ["d1", "list", "--json"], ["d1", "create", "bilt-db"], "D1 bilt-db",
  item => item.name === "bilt-db", item => item.uuid || item.id,
);
const kvId = createAndFind(
  ["kv", "namespace", "list", "--json"], ["kv", "namespace", "create", "RATE_LIMIT"], "KV RATE_LIMIT",
  item => item.title === "RATE_LIMIT" || item.name === "RATE_LIMIT", item => item.id || item.namespace_id,
);
const queueId = createAndFind(
  ["queues", "list", "--json"], ["queues", "create", "bilt-task-dispatch"], "Queue bilt-task-dispatch",
  item => item.queue_name === "bilt-task-dispatch" || item.name === "bilt-task-dispatch",
  item => item.queue_id || item.id || item.queue_name || item.name,
);
if (!/^[a-f0-9-]{36}$/i.test(d1Id)) throw new Error("Cloudflare returned an invalid D1 UUID.");
if (!/^[a-f0-9]{32}$/i.test(kvId)) throw new Error("Cloudflare returned an invalid KV namespace ID.");
if (queueId !== "bilt-task-dispatch") throw new Error("Queue name verification failed.");

let config = readFileSync("wrangler.toml", "utf8");
config = config.replace(/database_id = "[^"]+"/, `database_id = "${d1Id}"`);
config = config.replace(/^id = "[^"]+"/m, `id = "${kvId}"`);
writeFileSync("wrangler.toml", config);
console.log("Provisioned and verified D1, KV, and Queue resources.");
console.log(`D1 database ID: ${d1Id}`);
console.log(`KV namespace ID: ${kvId}`);
console.log(`Queue: ${queueId}`);
