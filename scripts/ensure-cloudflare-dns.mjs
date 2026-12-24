#!/usr/bin/env node
/**
 * Ensure the wildcard DNS record required by the Bilt Worker route exists.
 * Never overwrites an existing record with a different type or target.
 */
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!token) throw new Error("CLOUDFLARE_API_TOKEN is required.");

const API = "https://api.cloudflare.com/client/v4";
const headers = {
  authorization: "Bearer " + token,
  "content-type": "application/json",
};

async function api(path, options = {}) {
  const response = await fetch(API + path, {
    ...options,
    headers: { ...headers, ...(options.headers || {}) },
  });
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error("Cloudflare API returned a non-JSON response (HTTP " + response.status + ").");
  }
  if (!response.ok || payload.success !== true) {
    const messages = Array.isArray(payload.errors)
      ? payload.errors.map(item => String(item.message || item.code || "unknown")).join("; ")
      : "request failed";
    throw new Error("Cloudflare API error (HTTP " + response.status + "): " + messages);
  }
  return payload.result;
}

async function main() {
  const zones = await api("/zones?name=bilt.app&status=active");
  const matches = Array.isArray(zones) ? zones.filter(zone => zone.name === "bilt.app" && zone.status === "active") : [];
  if (matches.length !== 1) {
    throw new Error("An active bilt.app zone was not found in the Cloudflare account used by this token.");
  }
  const zoneId = matches[0].id;

  // Exact DNS records override wildcard DNS. If api.bilt.app already exists,
  // it must be proxied so the Worker route can receive its requests.
  const apiRecords = await api(
    "/zones/" + zoneId + "/dns_records?name=" + encodeURIComponent("api.bilt.app"),
  );
  if (Array.isArray(apiRecords) && apiRecords.some(record => record.proxied !== true)) {
    throw new Error("An existing api.bilt.app DNS record is DNS-only. Enable Cloudflare proxying before deploying the Worker route; no DNS record was changed.");
  }

  const wildcardName = "*.bilt.app";
  const records = await api(
    "/zones/" + zoneId + "/dns_records?name=" + encodeURIComponent(wildcardName),
  );
  const existing = Array.isArray(records) ? records : [];
  if (existing.length > 0) {
    const exact = existing.length === 1 &&
      existing[0].type === "AAAA" &&
      existing[0].content === "100::" &&
      existing[0].proxied === true;
    if (!exact) {
      throw new Error("A conflicting DNS record already exists for *.bilt.app. It was not modified.");
    }
    console.log("PASS: wildcard DNS record already exists and is proxied.");
    return;
  }

  await api("/zones/" + zoneId + "/dns_records", {
    method: "POST",
    body: JSON.stringify({
      type: "AAAA",
      name: wildcardName,
      content: "100::",
      ttl: 1,
      proxied: true,
      comment: "Bilt wildcard project-site Worker route",
    }),
  });

  const verify = await api(
    "/zones/" + zoneId + "/dns_records?name=" + encodeURIComponent(wildcardName),
  );
  const created = Array.isArray(verify) ? verify : [];
  if (
    created.length !== 1 ||
    created[0].type !== "AAAA" ||
    created[0].content !== "100::" ||
    created[0].proxied !== true
  ) {
    throw new Error("Cloudflare did not return the expected proxied wildcard DNS record after creation.");
  }
  console.log("PASS: created proxied wildcard DNS record *.bilt.app.");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
