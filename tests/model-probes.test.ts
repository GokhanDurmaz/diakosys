/**
 * Provider probe tests: the SSRF guard, bounded HTTP behaviour (timeout, size
 * cap, redirect refusal), payload parsing, inference probing, and credential
 * redaction in every error path. No real network is used: each fetch is a
 * scripted fake transport.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ProbeError,
  checkConnectivity,
  discoverModelsFromPayload,
  isBlockedHost,
  joinEndpoint,
  parseModelIds,
  probeInference,
  validateProviderBaseUrl,
  type ProbeTransport,
} from "../src/provider-probes.ts";

function jsonFetch(payload: unknown, init: { status?: number; headers?: Record<string, string>; text?: string; delayMs?: number } = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, requestInit: RequestInit) => {
    calls.push({ url, init: requestInit });
    if (init.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, init.delayMs));
    return new Response(init.text ?? JSON.stringify(payload), {
      status: init.status ?? 200,
      headers: { "content-type": "application/json", ...(init.headers ?? {}) },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function failingFetch(error: Error): typeof fetch {
  return () => Promise.reject(error);
}

// ---------------------------------------------------------------- SSRF guard

void test("SSRF guard allows loopback, LAN/Tailscale and public inference hosts", () => {
  for (const allowed of [
    "http://100.111.93.73:8080/v1", // Tailscale LAN inference server
    "http://127.0.0.1:8080/v1",
    "http://localhost:11434/v1",
    "http://192.168.1.20:1234/v1",
    "https://api.openai.com/v1",
    "https://openrouter.ai/api/v1",
  ]) {
    const url = validateProviderBaseUrl(allowed);
    assert.ok(url instanceof URL, `${allowed} accepted`);
  }
});

void test("SSRF guard blocks cloud metadata and link-local destinations", () => {
  for (const blocked of [
    "http://169.254.169.254/latest/meta-data/", // AWS/GCP metadata IP
    "http://[fe80::1]:8080/v1", // IPv6 link-local
    "http://0.0.0.0/v1",
    "http://metadata.google.internal/v1",
    "http://metadata/v1",
    "http://[::ffff:169.254.169.254]:80/v1", // IPv4-mapped metadata
  ]) {
    assert.throws(() => validateProviderBaseUrl(blocked), (err: unknown) =>
      err instanceof ProbeError && err.category === "blocked-destination",
    `${blocked} blocked`);
  }
  assert.equal(isBlockedHost("169.254.169.254"), true);
  assert.equal(isBlockedHost("100.111.93.73"), false);
  assert.equal(isBlockedHost("8.8.8.8"), false);
});

void test("SSRF guard rejects non-http protocols, embedded credentials and non-URLs", () => {
  for (const bad of ["ftp://host/v1", "file:///etc/passwd", "not a url", "http://user:pass@host/v1", "http:///v1"]) {
    assert.throws(() => validateProviderBaseUrl(bad), (err: unknown) =>
      err instanceof ProbeError && err.category === "invalid-url",
    `${bad} rejected`);
  }
});

void test("joinEndpoint normalizes slashes so /models and /chat/completions never double up", () => {
  assert.equal(joinEndpoint("http://h:1/v1", "models"), "http://h:1/v1/models");
  assert.equal(joinEndpoint("http://h:1/v1/", "/models"), "http://h:1/v1/models");
});

// ----------------------------------------------------------------- fetching

void test("checkConnectivity fetches /models with auth and parses OpenAI-style ids", async () => {
  const { fetchImpl, calls } = jsonFetch({ data: [{ id: "qwen3-32b" }, { id: "llama3-8b" }, { id: "qwen3-32b" }] });
  const result = await checkConnectivity("http://127.0.0.1:9/v1", "sk-test-abcdefghij", { fetch: fetchImpl });
  assert.deepEqual(result.modelIds, ["qwen3-32b", "llama3-8b"]);
  assert.equal(result.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "http://127.0.0.1:9/v1/models");
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers.authorization, "Bearer sk-test-abcdefghij");
  assert.equal(calls[0]!.init.redirect, "error", "redirects are refused");
});

void test("checkConnectivity accepts plain {models:[...]} and string lists", () => {
  assert.deepEqual(parseModelIds({ models: ["a", "b"] }), ["a", "b"]);
  assert.deepEqual(parseModelIds(["x"]), ["x"]);
  assert.throws(() => parseModelIds({}), (err: unknown) => err instanceof ProbeError && err.category === "malformed");
  assert.throws(() => parseModelIds({ data: [{ noId: 1 }] }), ProbeError, "usable ids required");
});

void test("connectivity errors are categorized: auth, not-found, rate-limit, server, malformed", async () => {
  const cases: { status: number; category: string }[] = [
    { status: 401, category: "auth" },
    { status: 403, category: "auth" },
    { status: 404, category: "not-found" },
    { status: 429, category: "rate-limit" },
    { status: 500, category: "server" },
    { status: 400, category: "malformed" },
  ];
  for (const { status, category } of cases) {
    const { fetchImpl } = jsonFetch({}, { status });
    await assert.rejects(
      checkConnectivity("http://h/v1", null, { fetch: fetchImpl }),
      (err: unknown) => err instanceof ProbeError && err.category === category,
      `HTTP ${status} → ${category}`,
    );
  }
  const bad = jsonFetch(undefined, { text: "<html>not json</html>" });
  await assert.rejects(
    checkConnectivity("http://h/v1", null, { fetch: bad.fetchImpl }),
    (err: unknown) => err instanceof ProbeError && err.category === "malformed",
  );
});

void test("network failures map to network; refusals map to timeout", async () => {
  await assert.rejects(
    checkConnectivity("http://h/v1", null, { fetch: failingFetch(new Error("fetch failed: ECONNREFUSED")) }),
    (err: unknown) => err instanceof ProbeError && err.category === "network",
  );
  const never = ((_url: unknown, init: RequestInit) =>
    new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("The operation was aborted")));
    })) as unknown as typeof fetch;
  await assert.rejects(
    checkConnectivity("http://h/v1", null, { fetch: never, timeoutMs: 60 }),
    (err: unknown) => err instanceof ProbeError && err.category === "timeout",
    "hung fetch times out",
  );
});

void test("oversized responses are refused before parsing", async () => {
  const declared = jsonFetch({ data: [{ id: "a" }] }, { headers: { "content-length": String(5 * 1024 * 1024) } });
  await assert.rejects(
    checkConnectivity("http://h/v1", null, { fetch: declared.fetchImpl }),
    (err: unknown) => err instanceof ProbeError && err.category === "too-large",
  );
  const huge = jsonFetch(undefined, { text: `${JSON.stringify({ data: [{ id: "a" }] })}${" ".repeat(3 * 1024 * 1024)}` });
  await assert.rejects(
    checkConnectivity("http://h/v1", null, { fetch: huge.fetchImpl }),
    (err: unknown) => err instanceof ProbeError && err.category === "too-large",
  );
});

// ---------------------------------------------------------------- discovery

void test("discoverModelsFromPayload extracts only reported metadata", () => {
  const discovered = discoverModelsFromPayload({
    data: [
      { id: "qwen3-32b", name: "Qwen3 32B", context_length: 32768, supported_modalities: ["text", "image"], metadata: { owned_by: "local" } },
      { id: "plain" },
    ],
  });
  assert.equal(discovered.length, 2);
  assert.deepEqual(discovered[0], {
    providerModelId: "qwen3-32b",
    displayName: "Qwen3 32B",
    contextWindow: 32768,
    capabilities: ["text", "image"],
    metadata: { owned_by: "local" },
  });
  assert.deepEqual(discovered[1], {
    providerModelId: "plain",
    displayName: null,
    contextWindow: null,
    capabilities: null,
    metadata: null,
  });
});

// ---------------------------------------------------------------- inference

void test("probeInference sends one tiny generation and reports measured metrics only", async () => {
  const { fetchImpl, calls } = jsonFetch(
    {
      choices: [{ message: { content: "pong" } }],
      usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
      model: "qwen3-32b",
    },
    { delayMs: 5 },
  );
  const result = await probeInference("http://h/v1", "qwen3-32b", "sk-key-abcdefghijklmn", { fetch: fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(result.modelUsed, "qwen3-32b");
  assert.equal(result.ttftMs, null, "TTFT is never fabricated for non-streaming probes");
  assert.ok(result.tokensPerSec !== null && result.tokensPerSec > 0);
  assert.equal(calls[0]!.url, "http://h/v1/chat/completions");
  const body = JSON.parse(String(calls[0]!.init.body as string)) as Record<string, unknown>;
  assert.equal(body.model, "qwen3-32b");
  assert.equal(body.max_tokens, 1, "probe is cost-bounded");
  assert.equal(body.stream, false);
});

void test("probeInference rejects responses without choices as malformed", async () => {
  const { fetchImpl } = jsonFetch({ result: true });
  await assert.rejects(
    probeInference("http://h/v1", "m", null, { fetch: fetchImpl }),
    (err: unknown) => err instanceof ProbeError && err.category === "malformed",
  );
});

void test("probe errors never contain credentials", async () => {
  const transport: ProbeTransport = {
    fetch: failingFetch(new Error("fetch failed while sending api_key=sk-sup3rsecret0987654321 Authorization: Bearer sk-sup3rsecret0987654321")),
  };
  await assert.rejects(
    probeInference("http://h/v1", "m", "sk-sup3rsecret0987654321", transport),
    (err: unknown) => {
      assert.ok(err instanceof ProbeError);
      assert.ok(!err.message.includes("sk-sup3rsecret0987654321"), `redacted: ${err.message}`);
      return true;
    },
  );
});
