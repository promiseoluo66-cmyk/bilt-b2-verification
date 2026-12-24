#!/usr/bin/env node
/**
 * Real Backblaze B2 round-trip smoke test for src/s3.js.
 *
 * Requires Node.js 20+ and these environment variables:
 * B2_ACCESS_KEY_ID, B2_SECRET_ACCESS_KEY, B2_ENDPOINT, B2_BUCKET, B2_REGION
 *
 * This test writes and deletes exactly one uniquely named object under:
 * users/_smoke_/test-s3/
 */
import { randomUUID } from "node:crypto";
import {
  putObject,
  getObject,
  listObjects,
  deleteObject,
} from "./src/s3.js";

const required = [
  "B2_ACCESS_KEY_ID",
  "B2_SECRET_ACCESS_KEY",
  "B2_ENDPOINT",
  "B2_BUCKET",
  "B2_REGION",
];

function pass(step) {
  console.log(`PASS: ${step}`);
}

function fail(step, error) {
  console.error(`FAIL: ${step} — ${error instanceof Error ? error.message : String(error)}`);
}

async function main() {
  for (const name of required) {
    if (!process.env[name]) {
      throw new Error(`Missing environment variable: ${name}`);
    }
  }

  const env = {
    B2_ACCESS_KEY_ID: process.env.B2_ACCESS_KEY_ID,
    B2_SECRET_ACCESS_KEY: process.env.B2_SECRET_ACCESS_KEY,
    B2_ENDPOINT: process.env.B2_ENDPOINT,
    B2_BUCKET: process.env.B2_BUCKET,
    B2_REGION: process.env.B2_REGION,
  };

  const key = `users/_smoke_/test-s3/${randomUUID()}.bin`;
  const expected = new Uint8Array([
    0x42, 0x69, 0x6c, 0x74, 0x2d, 0x42, 0x32, 0x2d,
    0x53, 0x69, 0x67, 0x56, 0x34, 0x2d, 0x73, 0x6d,
    0x6f, 0x6b, 0x65, 0x2d, 0x76, 0x31, 0x0a, 0x00,
    0xff, 0x7f,
  ]);
  let objectMayExist = false;
  let failed = false;

  try {
    await putObject(env, key, expected, {
      contentType: "application/octet-stream",
    });
    objectMayExist = true;
    pass("putObject uploaded the test object");

    const response = await getObject(env, key);
    if (!(response instanceof Response)) {
      throw new Error("getObject did not return a Response for an existing object");
    }
    const actual = new Uint8Array(await response.arrayBuffer());
    if (
      actual.length !== expected.length ||
      actual.some((byte, index) => byte !== expected[index])
    ) {
      throw new Error(`byte mismatch (expected ${expected.length}, received ${actual.length})`);
    }
    pass("getObject returned the exact uploaded bytes");

    const listing = await listObjects(env, { prefix: "users/_smoke_/test-s3/" });
    if (typeof listing !== "string" || !listing.includes(key)) {
      throw new Error("ListObjectsV2 response did not contain this test object's key");
    }
    pass("listObjects found the test object under the smoke-test prefix");

    await deleteObject(env, key);
    objectMayExist = false;
    pass("deleteObject removed the test object");

    const missing = await getObject(env, key);
    if (missing !== null) {
      if (missing instanceof Response) await missing.body?.cancel();
      throw new Error("getObject should return null after deletion");
    }
    pass("getObject returned null after deletion");
  } catch (error) {
    failed = true;
    fail("B2 round-trip", error);
  } finally {
    if (objectMayExist) {
      try {
        await deleteObject(env, key);
        pass("cleanup deleted the remaining smoke-test object");
      } catch (cleanupError) {
        failed = true;
        fail("cleanup", cleanupError);
      }
    }
  }

  if (failed) process.exitCode = 1;
  else console.log("ALL B2 SMOKE TESTS PASSED");
}

main().catch((error) => {
  fail("configuration/startup", error);
  process.exitCode = 1;
});
