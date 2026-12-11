import assert from "node:assert/strict";
import { test } from "node:test";

const defaultBase = "https://api.openai.com/v1";
const catalogURL = "https://models.dev/api.json";
const catalog = {
  openai: {
    id: "openai", name: "OpenAI",
    models: {
      "gpt-4o-mini": {
        id: "gpt-4o-mini", name: "GPT-4o mini",
        limit: { context: 128000, output: 16384 }, cost: { input: 0.15, output: 0.60 },
      },
      "gpt-4o-mini-2024-07-18": {
        id: "gpt-4o-mini-2024-07-18", name: "GPT-4o mini Snapshot",
      },
    },
  },
  anthropic: {
    id: "anthropic", name: "Anthropic", api: "https://api.anthropic.com/v1",
    models: { "claude-3.7-sonnet": { id: "claude-3.7-sonnet", name: "Claude Sonnet", limit: { context: 200000 } } },
  },
  azure: {
    id: "azure", name: "Azure", api: "https://api.azure.example/v1",
    models: { "gpt-4o-mini": { id: "gpt-4o-mini", name: "Azure GPT", limit: { context: 64000 } } },
  },
};

let nextModule = 0;
async function setup(t, { settings = {}, models, publicCatalog = catalog, stored = new Map() }) {
  const requests = [];
  const originalHost = globalThis.host;
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.host = originalHost;
    globalThis.fetch = originalFetch;
  });
  globalThis.host = {
    setting: (key) => settings[key],
    storage: {
      get: (key) => stored.get(key),
      set: (key, value) => stored.set(key, value),
    },
  };
  globalThis.fetch = async (url, options) => {
    requests.push({ url, auth: options.headers.authorization });
    const body = url === catalogURL ? publicCatalog : models;
    if (typeof body === "function") return body(options);
    return new Response(JSON.stringify(body));
  };
  const plugin = new URL("../index.js", import.meta.url);
  plugin.searchParams.set("test", String(nextModule++));
  const { settingOptions } = await import(plugin.href);
  return { request: (key = "aiModel") => settingOptions({ key }), requests, stored };
}

test("fetches the configured endpoint and keeps its IDs while matching exact, prefixed and normalized models", async (t) => {
  const { request, requests } = await setup(t, {
    settings: { aiBaseUrl: " https://proxy.example/v1/// ", aiApiKey: "test-key" },
    models: { data: [
      { id: "gpt-4o-mini-2024-07-18" },
      { id: "anthropic/claude-3.7-sonnet" },
      { id: "openrouter/anthropic/CLAUDE_3_7_SONNET-20250219:free" },
      { id: "models/claude-3-7-sonnet-2025-02-19@latest" },
      { id: "gpt-4o-mini", owned_by: "openai" },
      { id: "private/gpt-4o-mini", owned_by: "my-proxy", name: "Private GPT" },
      { id: "private/gpt-4o-mini" },
      { id: "" }, null,
    ] },
  });
  assert.deepEqual(await request("other"), []);
  assert.deepEqual(requests, []);
  const options = await request();
  assert.deepEqual(requests, [
    { url: "https://proxy.example/v1/models", auth: "Bearer test-key" },
    { url: catalogURL, auth: undefined },
  ]);
  assert.deepEqual(options.map((o) => o.value), [
    "anthropic/claude-3.7-sonnet", "gpt-4o-mini", "gpt-4o-mini-2024-07-18",
    "models/claude-3-7-sonnet-2025-02-19@latest", "openrouter/anthropic/CLAUDE_3_7_SONNET-20250219:free",
    "private/gpt-4o-mini",
  ]);
  const byID = new Map(options.map((o) => [o.value, o]));
  assert.equal(byID.get("gpt-4o-mini-2024-07-18").label, "GPT-4o mini Snapshot");
  assert.match(byID.get("gpt-4o-mini").detail, /128K ctx.*\$0\.15\/\$0\.6/);
  for (const id of options.map((o) => o.value).filter((id) => /claude/i.test(id))) {
    assert.equal(byID.get(id).label, "Claude Sonnet");
  }
  assert.deepEqual(byID.get("private/gpt-4o-mini"), {
    value: "private/gpt-4o-mini", label: "Private GPT", detail: "my-proxy",
  });
});

test("uses the base URL to resolve duplicate catalog IDs and the default base when omitted", async (t) => {
  const { request, requests } = await setup(t, { models: ["gpt-4o-mini"] });
  assert.equal((await request())[0].label, "GPT-4o mini");
  assert.deepEqual(requests[0], { url: `${defaultBase}/models`, auth: undefined });
});

test("shows agreed model specs without provider pricing on a relay with an unknown provider", async (t) => {
  const id = "gpt-4o-mini";
  const openAIModel = catalog.openai.models[id];
  const { request } = await setup(t, {
    settings: { aiBaseUrl: "https://relay.example.com/v1" },
    models: { data: [{ id, owned_by: "system" }] },
    publicCatalog: {
      openai: catalog.openai,
      gateway: {
        id: "gateway", name: "Gateway",
        models: { [id]: { ...openAIModel, cost: { input: 0.2, output: 0.8 } } },
      },
      azure: {
        ...catalog.azure,
        models: { [id]: { ...catalog.azure.models[id], cost: { input: 0.3, output: 1.2 } } },
      },
    },
  });
  assert.deepEqual(await request(), [{ value: id, label: "GPT-4o mini", detail: "128K ctx · 16.4K out" }]);
});

test("keeps endpoint models available when the catalog fails and retries later", async (t) => {
  let calls = 0;
  const { request } = await setup(t, {
    models: { models: [{ id: "private/model", owned_by: "my-proxy" }] },
    publicCatalog: () => { calls++; throw new Error("network down"); },
  });
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await request(), [{ value: "private/model", label: "private/model", detail: "my-proxy" }]);
  }
  assert.equal(calls, 2);
});

test("keeps endpoint models available when downloading the catalog body times out", async (t) => {
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) =>
    realSetTimeout(callback, delay === 7000 ? 0 : delay, ...args));
  const { request } = await setup(t, {
    models: ["private/model"],
    publicCatalog: ({ signal }) => ({
      ok: true,
      json: () => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    }),
  });
  assert.deepEqual(await request(), [{ value: "private/model", label: "private/model", detail: "" }]);
});

test("reports model endpoint HTTP and payload errors without fetching the catalog", async (t) => {
  const answers = [new Response("", { status: 401 }), new Response("{}"), new Response("not JSON")];
  const { request, requests } = await setup(t, { models: () => answers.shift() });
  await assert.rejects(request(), /HTTP 401.*AI API key/);
  await assert.rejects(request(), /did not contain an array/);
  await assert.rejects(request(), /did not return valid JSON/);
  assert.ok(requests.every(({ url }) => url === `${defaultBase}/models`));
});

test("refreshes endpoint choices while reusing the catalog across calls and plugin restarts until expiration", async (t) => {
  const stored = new Map();
  const options = { models: { data: [{ id: "gpt-4o-mini" }] }, stored };
  let session = await setup(t, options);
  await session.request();
  await session.request();
  assert.equal(session.requests.filter(({ url }) => url === catalogURL).length, 1);
  assert.equal(session.requests.filter(({ url }) => url === `${defaultBase}/models`).length, 2);
  const restarted = await setup(t, options);
  assert.equal((await restarted.request())[0].label, "GPT-4o mini");
  assert.equal(restarted.requests.length, 1);
  for (const value of stored.values()) delete value.version;
  const oldFormat = await setup(t, options);
  assert.match((await oldFormat.request())[0].detail, /128K ctx.*OpenAI/);
  assert.equal(oldFormat.requests.filter(({ url }) => url === catalogURL).length, 1);
  for (const value of stored.values()) value.expires = 0;
  const expired = await setup(t, options);
  await expired.request();
  assert.equal(expired.requests.filter(({ url }) => url === catalogURL).length, 1);
});
