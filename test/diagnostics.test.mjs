import assert from "node:assert/strict";
import test from "node:test";

import { toRow } from "../skills/deepinfra-models/scripts/catalog.mjs";
import { catalogAnomalies, joinAnomalies, summarize } from "../skills/deepinfra-models/scripts/diagnostics.mjs";

function row(overrides = {}) {
  return toRow({
    model_name: "example/model",
    type: "text-generation",
    tags: ["openai", "tools"],
    max_tokens: 131_072,
    pricing: { cents_per_input_token: 9e-6, cents_per_output_token: 1.8e-5 },
    is_partner: false,
    description: "",
    ...overrides,
  });
}

function kinds(findings) {
  return findings.map((finding) => finding.kind);
}

test("reports nothing about a clean catalog", () => {
  assert.deepEqual(catalogAnomalies([row()]), []);
});

test("reports a context window that came from the default", () => {
  const findings = catalogAnomalies([row({ max_tokens: null })]);

  assert.deepEqual(kinds(findings), ["context-fallback"]);
});

test("reports a model priced at zero", () => {
  const findings = catalogAnomalies([row({ pricing: undefined })]);

  assert.deepEqual(kinds(findings), ["zero-price"]);
});

test("groups hybrid reasoning models into one finding", () => {
  const hybrids = [
    row({ model_name: "a/one", tags: ["openai", "tools", "reasoning", "non-reasoning"] }),
    row({ model_name: "a/two", tags: ["openai", "tools", "reasoning", "non-reasoning"] }),
  ];
  const findings = catalogAnomalies(hybrids);

  assert.deepEqual(kinds(findings), ["hybrid-reasoning"]);
  assert.equal(findings[0].subject, "2 models");
});

test("reports a cache rate above one as unexpected", () => {
  const findings = catalogAnomalies([
    row({ pricing: { cents_per_input_token: 9e-6, rate_per_input_token_cached: 1.5 } }),
  ]);

  assert.deepEqual(kinds(findings), ["cache-costlier-than-input"]);
});

test("reports a discount outside the fraction range", () => {
  const findings = catalogAnomalies([
    row({ pricing: { cents_per_input_token: 9e-6, discount: 30 } }),
  ]);

  assert.deepEqual(kinds(findings), ["discount-out-of-range"]);
});

test("reports nothing when every model joins a score", () => {
  const findings = joinAnomalies([row()], [{ name: "example/model", score: 1 }]);

  assert.deepEqual(findings, []);
});

test("groups a family that shares one benchmark name", () => {
  const models = [
    row({ model_name: "deepseek-ai/DeepSeek-V4-Flash" }),
    row({ model_name: "deepseek-ai/DeepSeek-V4-Flash-0731" }),
  ];
  const findings = joinAnomalies(models, [{ name: "DeepSeek-V4-Flash", score: 1 }]);

  assert.deepEqual(kinds(findings), ["shared-score"]);
  assert.equal(findings[0].subject, "2 models");
});

// A family of two ids that never joined a score has nothing to share; reporting
// it would contradict the ranking, which marks no such family with `~`.
test("stays quiet about a family that never joined a score", () => {
  const models = [row({ model_name: "a/one" }), row({ model_name: "a/one-0731" })];
  const findings = joinAnomalies(models, [{ name: "some-other-model", score: 1 }]);

  assert.deepEqual(kinds(findings), []);
});

// An effort word on the source side is one the matcher could strip, so it stays
// a near-miss. `it` survives here because the source spells it space-separated
// (`Gemma 4 31B IT`), which normalization does not strip.
test("reports a near-miss for a suffix the matcher could strip", () => {
  const findings = joinAnomalies(
    [row({ model_name: "google/gemma-4-31B-it" })],
    [{ name: "Gemma 4 31B IT", score: 1 }],
  );

  assert.deepEqual(kinds(findings), ["near-miss"]);
  assert.match(findings[0].subject, /on the source name/);
  assert.match(findings[0].hint, /stripping "it" from the source name/);
});

// A version digit, a size tier, or a plain word separates two different models;
// no normalization rule would strip it, so reporting it as a near-miss would
// teach the reader to merge models that are genuinely distinct.
test("stays quiet about suffixes that separate distinct models", () => {
  const models = [
    row({ model_name: "deepseek-ai/DeepSeek-V3.2" }),
    row({ model_name: "Muse/Muse-Glimmer-30B" }),
    row({ model_name: "Qwen/Qwen3.8-Flash-Next" }),
  ];
  const scores = [
    { name: "deepseek-v3", score: 1 },
    { name: "muse-glimmer", score: 1 },
    { name: "qwen3.8-flash", score: 1 },
  ];

  assert.deepEqual(kinds(joinAnomalies(models, scores)), []);
});

test("stays quiet when the names are unrelated rather than near", () => {
  const findings = joinAnomalies(
    [row({ model_name: "deepseek-ai/DeepSeek-V4-Flash" })],
    [{ name: "claude-opus-5", score: 1 }],
  );

  assert.deepEqual(findings, []);
});

test("counts findings by kind with the most common first", () => {
  const findings = [{ kind: "a" }, { kind: "b" }, { kind: "a" }];

  assert.deepEqual(summarize(findings), [["a", 2], ["b", 1]]);
});
