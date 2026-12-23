// Free test of the image-provider fallback order with fake providers.
//   cd worker && node src/test-image-fallback.mjs
// Simulates: first provider 429, second succeeds; missing keys skipped;
// all providers down gives one clear error; DeepInfra response parsing.
import assert from "node:assert";
import { parseDeepInfraImage, providerOrder, tryProviders } from "./media.mjs";

const err = (status, message) => Object.assign(new Error(message), { status });

// 1. 429 from the first provider hands over to the second.
let calls = [];
const r1 = await tryProviders(["cloudflare", "deepinfra", "fal"], async (name) => {
  calls.push(name);
  if (name === "cloudflare") throw err(429, "Cloudflare image error 429: rate limited");
  return 0.002;
}, () => true);
assert.deepEqual(calls, ["cloudflare", "deepinfra"]);
assert.equal(r1.provider, "deepinfra");
console.log("429 fallback: cloudflare -> deepinfra OK");

// 2. Providers without keys are skipped without being called.
calls = [];
const r2 = await tryProviders(["cloudflare", "deepinfra"], async (name) => { calls.push(name); return 1; },
  (name) => name === "deepinfra");
assert.deepEqual(calls, ["deepinfra"]);
assert.equal(r2.provider, "deepinfra");
console.log("missing key skipped OK");

// 3. Daily-limit message (no HTTP status) also falls back.
const r3 = await tryProviders(["cloudflare", "fal"], async (name) => {
  if (name === "cloudflare") throw new Error("Today's free image limit is used up. Please try again tomorrow.");
  return 0.003;
}, () => true);
assert.equal(r3.provider, "fal");
console.log("daily-limit fallback OK");

// 4. All down: one clear error naming every provider.
await assert.rejects(
  tryProviders(["cloudflare", "deepinfra"], async () => { throw err(503, "service unavailable"); }, () => true),
  /All image providers failed\. cloudflare:.*deepinfra:/);
console.log("all-down error OK");

// 5. A non-fallback error (bad request) stops immediately.
calls = [];
await assert.rejects(
  tryProviders(["cloudflare", "deepinfra"], async (name) => { calls.push(name); throw err(400, "bad prompt"); }, () => true),
  /bad prompt/);
assert.deepEqual(calls, ["cloudflare"]);
console.log("non-fallback error stops OK");

// 6. DeepInfra response shapes: data URI, b64_json, and empty.
const tiny = Buffer.from("hello").toString("base64");
assert.equal(parseDeepInfraImage({ images: [`data:image/jpeg;base64,${tiny}`] }).toString(), "hello");
assert.equal(parseDeepInfraImage({ data: [{ b64_json: tiny }] }).toString(), "hello");
assert.equal(parseDeepInfraImage({ images: [] }), null);
console.log("DeepInfra response parsing OK");

console.log(`provider order from env: ${providerOrder().join(",")}`);
console.log("all image fallback tests passed");
