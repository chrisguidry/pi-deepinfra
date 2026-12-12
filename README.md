# pi-deepinfra

[![CI](https://github.com/chrisguidry/pi-deepinfra/actions/workflows/ci.yml/badge.svg)](https://github.com/chrisguidry/pi-deepinfra/actions/workflows/ci.yml)

A [pi](https://pi.dev) extension that registers [DeepInfra](https://deepinfra.com)
as a model provider. It reads the available models from DeepInfra's catalog.

## Install

```bash
pi install git:github.com/chrisguidry/pi-deepinfra
```

Restart pi, or run `/reload`, after installing.

## Setup

Set the `DEEPINFRA_API_KEY` environment variable to your DeepInfra token.

```bash
export DEEPINFRA_API_KEY=...
```

If you prefer to keep the key out of the environment, set it in `~/.pi/agent/models.json` under the `deepinfra` provider instead. The value uses pi's built-in config resolution: a literal, an env var reference, or a leading command whose stdout is the key. This is how you pull a secret from a vault, for example 1Password CLI:

```jsonc
{
  "providers": {
    "deepinfra": {
      "apiKey": "!op read 'op://Applications/DeepInfra/credential'"
    }
  }
}
```

If `DEEPINFRA_API_KEY` is set, it wins over the `models.json` entry, because extension-registered config takes precedence in pi. Unset the variable to use the `models.json` key.

## Use

Open the model picker with `/model` (or `Ctrl+P`). Pi refreshes catalogs, and the DeepInfra models appear. With no key configured the models load but stay hidden, like other providers.

## Choosing a model

The package ships a [skill](skills/deepinfra-models/SKILL.md) for questions about which model to use. Ask pi "what's the cheapest model here with vision?" or "which model is the best value for coding right now?", or ask it to pick the model for a subagent, and it runs the bundled script rather than guessing from stale memory:

```bash
node skills/deepinfra-models/scripts/models.mjs --vision --max-price 0.3 --sort price
node skills/deepinfra-models/scripts/models.mjs score --source arena --limit 15
node skills/deepinfra-models/scripts/models.mjs show GLM-5.3-Flash
```

When you compare scores per dollar, the prices come from DeepInfra.
Scores come from Arena's published leaderboard or Epoch AI's benchmark
CSV. Neither benchmark needs an API key. They cover different parts of
the catalog, so the script lists models it couldn't score.

The provider and the skill share a cache in `$XDG_CACHE_HOME/pi-deepinfra`.
Whenever the extension refreshes the model list, it saves the raw
catalog there. The skill can then read it without another download.
It caches benchmark data for six hours and uses an ETag to check
whether Epoch's data has changed. Each run reports the sources it
used. Pass `--refresh` to ignore the cache.

The script reports uncertain model matches, context windows based on defaults,
and suspect prices. Run it with `--diagnose` to see the evidence and a
suggested fix for each report.

```bash
node skills/deepinfra-models/scripts/models.mjs score --source epoch --diagnose
```

The script matches DeepInfra model IDs to benchmark names at query
time. It uses matching rules so you don't have to maintain a list of
names or aliases as new models appear. [The reference](skills/deepinfra-models/reference.md)
explains how the script calculates prices, what the tags mean, and
how each source structures its data.

## What gets registered

The extension registers active text-generation models that support tool
calls. It excludes deprecated and replaced entries and non-chat models such
as image, video, audio, and embedding models. Pi sends tool definitions on
every request, so DeepInfra rejects requests to models that lack tool support.

On each model refresh the extension fetches `https://api.deepinfra.com/models/list`, converts DeepInfra's per-token pricing into pi's per-million-token cost fields, and persists the result to pi's model store. The catalog is available offline after the first refresh.

DeepInfra publishes a list price per token and a `discount` that is the fraction off it, and its model pages show both figures with the discounted one as the price today. The extension registers the discounted price, and multiplies the cache rate by that discounted input price, which is how DeepInfra computes it.

Every model is registered with `supportsDeveloperRole: false`. DeepInfra's OpenAI-compatible endpoint accepts only the `system`, `user`, `assistant`, and `tool` roles, and without the override pi sends the system prompt as a `developer` message on reasoning models, which DeepInfra rejects with HTTP 422.

## Narrowing the model list

To narrow the models that pass the requirements above and appear in `/model`,
set `include` and `exclude` under `deepinfra` in
`~/.pi/agent/settings.json`:

```json
{
  "deepinfra": {
    "include": ["zdr", "multimodal"],
    "exclude": ["fp4"]
  }
}
```

A token is a DeepInfra tag, like `tools`, `multimodal`, or `reasoning`, matched
exactly against the catalog. `zdr` is the one token that is not a tag: it means
DeepInfra-hosted (zero retention), and reads true when the catalog's `zdr`
field is set and otherwise for non-partner models.

`include` is a conjunction: every token must match, or the model is dropped.
`exclude` is a disjunction: any matching token drops the model. Absent or empty
lists mean no constraint. The models pi registers are filtered before
registration, so a dropped model never reaches `/model`, and the bundled skill
applies the same filter and reports how many models it hid.

pi cannot read settings until a session exists, so a start that only restores
the stored models (print mode, `--list-models`, `PI_OFFLINE`) shows whatever
subset the last network refresh stored. The filter is applied on that network
refresh, once a session exists.

## Thinking levels

Pi's thinking levels map to the OpenAI-style `reasoning_effort` parameter, which DeepInfra validates against the full scale: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`, each measurably different. Every reasoning model gets all of them in the picker. A model counts as reasoning when the catalog tags it `reasoning` or `can-disable-reasoning`: DeepInfra records some models only as the latter, sometimes beside a stale `non-reasoning`, and those still take the full scale. Models tagged `can-disable-reasoning` in the catalog also get an explicit `off` level that sends `reasoning_effort: "none"` and turns reasoning off. Other reasoning models produce reasoning output no matter what the request asks for, so the extension hides `off` on those models.

The catalog does not publish a context window. The extension uses each model's `max_tokens` as its context window, because DeepInfra sets `max_tokens` to the model's context length. That is the only size signal the endpoint exposes.

## Tuning individual models

The default output cap is 16,384 tokens and the context window comes from the catalog. To correct a specific model, add a `modelOverrides` entry keyed by `deepinfra/<model-id>` in `models.json`. For example, to raise the output cap on a long-context model:

```jsonc
{
  "modelOverrides": {
    "deepinfra/deepseek-ai/DeepSeek-R1": {
      "maxTokens": 32768
    }
  }
}
```

## Development

```bash
npm install
npm run check   # type-check
npm test        # unit tests (Node 24+)
```

Install the local checkout for a quick test:

```bash
pi install /path/to/pi-deepinfra
```

## License

MIT
