const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
const apiToken = process.env.CLOUDFLARE_API_TOKEN;
if (!/^[a-f0-9]{32}$/i.test(accountId || "")) throw new Error("CLOUDFLARE_ACCOUNT_ID is missing or invalid.");
if (!apiToken) throw new Error("CLOUDFLARE_API_TOKEN is missing.");

const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}`;
async function get(path) {
  const response = await fetch(base + path, {
    headers: { Authorization: `Bearer ${apiToken}` },
  });
  const raw = await response.text();
  let data;
  try { data = JSON.parse(raw); }
  catch { throw new Error(`Non-JSON Cloudflare response (HTTP ${response.status}) for ${path}: ${raw.slice(0, 1000)}`); }
  if (!response.ok || data.success === false) {
    const errors = (data.errors || []).map(e => `${e.code}: ${e.message}`).join("; ");
    throw new Error(`Cloudflare API error (HTTP ${response.status}) for ${path}: ${errors || raw.slice(0, 1000)}`);
  }
  return data.result || [];
}

const [d1, kv, queues] = await Promise.all([
  get("/d1/database?name=bilt-db"),
  get("/storage/kv/namespaces?per_page=1000"),
  get("/queues?name=bilt-task-dispatch&per_page=500"),
]);
const db = d1.find(x => x.name === "bilt-db");
const ns = kv.find(x => x.title === "RATE_LIMIT");
const queue = queues.find(x => x.queue_name === "bilt-task-dispatch");

console.log(`D1 bilt-db: ${db ? `EXISTS (${db.uuid})` : "NOT FOUND"}`);
console.log(`KV RATE_LIMIT: ${ns ? `EXISTS (${ns.id})` : "NOT FOUND"}`);
console.log(`Queue bilt-task-dispatch: ${queue ? `EXISTS (${queue.queue_id})` : "NOT FOUND"}`);
console.log("Preflight is read-only: no Cloudflare resources were created, changed, or deleted.");
