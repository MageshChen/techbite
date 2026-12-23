import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/src/index.mjs";

const origin = "https://mageshchen.github.io";
let requestId = 0;

function request(path = "/discover", body = '{"technology":"Google Antigravity"}', headers = {}) {
  return new Request(`https://worker.example${path}`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json", "CF-Connecting-IP": `test-${++requestId}`, ...headers },
    body,
  });
}

test("rejects requests from an unconfigured origin", async () => {
  const response = await worker.fetch(new Request("https://worker.example/discover", {
    method: "POST",
    headers: { Origin: "https://attacker.example", "Content-Type": "application/json" },
    body: '{"technology":"React"}',
  }), { ALLOWED_ORIGIN: origin });
  assert.equal(response.status, 403);
});

test("supports a configured-origin preflight and applies an isolate rate limit", async () => {
  const preflight = await worker.fetch(new Request("https://worker.example/discover", {
    method: "OPTIONS",
    headers: { Origin: origin },
  }), { ALLOWED_ORIGIN: origin });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), origin);

  const originalFetch = globalThis.fetch;
  let upstreamCalls = 0;
  globalThis.fetch = async () => {
    upstreamCalls += 1;
    return new Response('{"items":[]}', { status: 200 });
  };
  try {
    let response;
    for (let index = 0; index < 13; index += 1) {
      response = await worker.fetch(request("/discover", '{"technology":"sample"}', {
        "CF-Connecting-IP": "worker-rate-limit-test",
      }), { ALLOWED_ORIGIN: origin });
    }
    assert.equal(response.status, 429);
    assert.equal(upstreamCalls, 12);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("rejects invalid and oversized request bodies", async () => {
  const invalid = await worker.fetch(request("/discover", "not-json"), { ALLOWED_ORIGIN: origin });
  assert.equal(invalid.status, 400);
  const oversized = await worker.fetch(request("/discover", JSON.stringify({ technology: "a".repeat(5000) })), { ALLOWED_ORIGIN: origin });
  assert.equal(oversized.status, 413);
});

test("uses a fixed GitHub API destination and marks repositories unverified", async () => {
  const originalFetch = globalThis.fetch;
  let calledUrl;
  globalThis.fetch = async (url, options) => {
    calledUrl = String(url);
    assert.equal(options.redirect, "error");
    return new Response(JSON.stringify({
      items: [{
        full_name: "google/antigravity",
        html_url: "https://github.com/google/antigravity",
        description: "An AI coding agent",
      }],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const response = await worker.fetch(request(), { ALLOWED_ORIGIN: origin });
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(new URL(calledUrl).hostname, "api.github.com");
    assert.equal(result.sources[0].verified, false);
    assert.match(result.verificationStatus, /ownership unverified/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("reports invalid upstream data and exhausted free quota safely", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('{"items":"wrong"}', { status: 200 });
    const malformed = await worker.fetch(request(), { ALLOWED_ORIGIN: origin });
    assert.equal(malformed.status, 502);
    assert.equal((await malformed.json()).error, "invalid_discovery_response");

    globalThis.fetch = async () => new Response("{}", { status: 429 });
    const quota = await worker.fetch(request(), { ALLOWED_ORIGIN: origin });
    assert.equal(quota.status, 503);
    assert.equal((await quota.json()).error, "discovery_quota_exhausted");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("never fetches user-supplied URLs and rejects malformed terms", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return new Response('{"items":[]}', { status: 200 }); };
  try {
    const invalid = await worker.fetch(request("/discover", '{"technology":"https://127.0.0.1/"}'), { ALLOWED_ORIGIN: origin });
    assert.equal(invalid.status, 400);
    assert.equal(calls, 0);
    const wrongPath = await worker.fetch(request("/proxy", '{"url":"https://127.0.0.1/"}'), { ALLOWED_ORIGIN: origin });
    assert.equal(wrongPath.status, 404);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
