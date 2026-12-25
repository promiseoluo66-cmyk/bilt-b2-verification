const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
const apiToken = process.env.CLOUDFLARE_API_TOKEN;
if (!/^[a-f0-9]{32}$/i.test(accountId || "")) {
  throw new Error("CLOUDFLARE_ACCOUNT_ID is missing or invalid.");
}
if (!apiToken) throw new Error("CLOUDFLARE_API_TOKEN is missing.");

const apiBase = `https://api.cloudflare.com/client/v4/accounts/${accountId}`;

async function cloudflareRequest(path, { method = "GET", body } = {}) {
  const response = await fetch(`${apiBase}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  const raw = await response.text();
  let payload;
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(`Cloudflare API returned non-JSON (HTTP ${response.status}) for ${method} ${path}: ${raw.slice(0, 1200)}`);
  }

  if (!response.ok || payload.success === false) {
    const details = (payload.errors || []).map(e => `${e.code}: ${e.message}`).join("; ");
    throw new Error(`Cloudflare API failed (HTTP ${response.status}) for ${method} ${path}: ${details || raw.slice(0, 1200)}`);
  }
  return payload.result;
}

async function ensureResource({ label, listPath, createPath, createBody, matches, getId }) {
  const list = await cloudflareRequest(listPath);
  let item = (Array.isArray(list) ? list : []).find(matches);

  if (!item) {
    // Prefer the create response when it contains the resource. Some Cloudflare
    // list endpoints can lag briefly behind a successful create operation.
    const created = await cloudflareRequest(createPath, { method: "POST", body: createBody });
    if (created && matches(created)) item = created;

    // Fall back to bounded polling before declaring creation unsuccessful.
    for (let attempt = 0; !item && attempt < 6; attempt++) {
      const refreshed = await cloudflareRequest(listPath);
      item = (Array.isArray(refreshed) ? refreshed : []).find(matches);
      if (!item && attempt < 5) {
        await new Promise(resolve => setTimeout(resolve, 500 * (2 ** attempt)));
      }
    }
  }

  const id = item && getId(item);
  if (!id) throw new Error(`Could not find or verify ${label} after listing/creation. No configuration was written.`);
  console.log(`Verified ${label}.`);
  return id;
}

// Use the Cloudflare REST API directly. Wrangler's KV namespace list does not
// support --json, and parsing its human-readable terminal output is fragile.
const d1Id = await ensureResource({
  label: "D1 database bilt-db",
  listPath: "/d1/database?name=bilt-db",
  createPath: "/d1/database",
  createBody: { name: "bilt-db" },
  matches: item => item.name === "bilt-db",
  getId: item => item.uuid || item.id,
});

const kvId = await ensureResource({
  label: "KV namespace RATE_LIMIT",
  listPath: "/storage/kv/namespaces?per_page=1000",
  createPath: "/storage/kv/namespaces",
  createBody: { title: "RATE_LIMIT" },
  matches: item => item.title === "RATE_LIMIT",
  getId: item => item.id,
});

const queueId = await ensureResource({
  label: "Queue bilt-task-dispatch",
  listPath: "/queues?name=bilt-task-dispatch&per_page=500",
  createPath: "/queues",
  createBody: { queue_name: "bilt-task-dispatch" },
  matches: item => item.queue_name === "bilt-task-dispatch",
  getId: item => item.queue_id || item.id,
});

if (!/^[a-f0-9-]{36}$/i.test(d1Id)) throw new Error("Cloudflare returned an invalid D1 UUID.");
if (!/^[a-f0-9]{32}$/i.test(kvId)) throw new Error("Cloudflare returned an invalid KV namespace ID.");
if (!queueId) throw new Error("Cloudflare did not return a Queue ID.");

let config = (await import("node:fs")).readFileSync("wrangler.toml", "utf8");
config = config.replace(/database_id = "[^"]+"/, `database_id = "${d1Id}"`);
config = config.replace(/^id = "[^"]+"/m, `id = "${kvId}"`);
(await import("node:fs")).writeFileSync("wrangler.toml", config);

console.log("Cloudflare resource IDs written to wrangler.toml.");
console.log(`D1 database ID: ${d1Id}`);
console.log(`KV namespace ID: ${kvId}`);
console.log(`Queue name verified: bilt-task-dispatch (ID: ${queueId})`);
