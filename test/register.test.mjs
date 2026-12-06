import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import registerDeepInfra from "../index.ts";
import { stubFetch } from "./stub-fetch.mjs";

// The settings-filter refresh test writes the catalog cache, so keep it out of
// the real one.
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "pi-deepinfra-register-cache-"));

function registeredProvider(t, envValue, getSettings) {
  const original = process.env.DEEPINFRA_API_KEY;
  if (envValue === undefined) {
    delete process.env.DEEPINFRA_API_KEY;
  } else {
    process.env.DEEPINFRA_API_KEY = envValue;
  }
  t.after(() => {
    if (original === undefined) {
      delete process.env.DEEPINFRA_API_KEY;
    } else {
      process.env.DEEPINFRA_API_KEY = original;
    }
  });

  let registered;
  registerDeepInfra({
    registerProvider: (id, config) => {
      registered = { id, config };
    },
    ...(getSettings ? { getSettings } : {}),
  });
  return registered;
}

test("registers the deepinfra provider", (t) => {
  const { id, config } = registeredProvider(t, undefined);
  assert.equal(id, "deepinfra");
  assert.equal(config.baseUrl, "https://api.deepinfra.com/v1/openai");
  assert.equal(config.api, "openai-completions");
});

test("registers the env var reference when DEEPINFRA_API_KEY is set", (t) => {
  const { config } = registeredProvider(t, "dik-test");
  assert.equal(config.apiKey, "$DEEPINFRA_API_KEY");
});

test("registers no apiKey when DEEPINFRA_API_KEY is not set", (t) => {
  const { config } = registeredProvider(t, undefined);
  assert.equal("apiKey" in config, false);
});

// The default export reads the filter from settings at refresh time rather than
// at load time, so the registered refreshModels is where a settings change
// lands. The stub calls it with a filtered setting and verifies only the
// matching model is published.
test("the registered refreshModels reads the include filter from settings", async (t) => {
  stubFetch(t, async () => ({
    ok: true,
    json: async () => [
      { model_name: "lab/plain", type: "text-generation", tags: ["openai", "tools"], max_tokens: 131072 },
      { model_name: "lab/vision", type: "text-generation", tags: ["openai", "tools", "multimodal"], max_tokens: 131072 },
    ],
  }));
  const { config } = registeredProvider(t, undefined, () => ({
    deepinfra: { include: ["multimodal"], exclude: [] },
  }));
  const published = [];

  const models = await config.refreshModels({
    allowNetwork: true,
    signal: new AbortController().signal,
    stored: undefined,
    publish: async (publication) => {
      published.push(publication);
      return true;
    },
  });

  assert.deepEqual(models.map((model) => model.id), ["lab/vision"]);
  assert.deepEqual(published[0].persist.models.map((model) => model.id), ["lab/vision"]);
});
