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

## Headless use

You can run pi with a DeepInfra model and no person at the keyboard, for
example from a container or a CI job with a fresh agent directory each run:

```bash
echo "Summarize the open issues" | pi --mode json -p --no-session \
  --model deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1017
```

Print mode and JSON mode never refresh model catalogs from the network, and
`pi update --models` does not load extensions, so neither can fill an empty
model store with DeepInfra's models. When the store has no DeepInfra models,
the models have to come from the extension itself. It downloads the catalog as
pi loads it, which pi waits for before it looks up `--model`. The first attempt
waits at most 5 seconds and a second one at most 15. If both fail, the extension
prints the reason to stderr and pi reports the model as not found.

That download registers every model that passes the requirements in
[What gets registered](#what-gets-registered), without the `include` and
`exclude` settings, because pi cannot read settings that early. It stays in
memory and is not written to the model store. Pi's first network refresh, in
an interactive or RPC session, writes the filtered list as usual. The download is
saved to the [shared cache](#choosing-a-model), so later starts within six
hours read it from there instead of downloading again. A start with an older
cache makes one attempt to download, and uses the older list if that fails.
With `PI_OFFLINE` set or `--offline`, the extension uses the cache whatever its
age and never downloads.

A container that runs pi this way needs:

- Node 24 or later, which this package requires.
- `DEEPINFRA_API_KEY` in the environment.
- HTTPS access to `api.deepinfra.com`, for the catalog and for the requests.
- The extension, either installed with `pi install` or as a copy of this
  repository on disk. A local copy needs no `npm install`: the extension has
  no runtime dependencies. List it by absolute path under `packages` in the
  agent directory's `settings.json`, or pass the path with `-e`:

```json
{
  "packages": ["/opt/pi-deepinfra"]
}
```

A writable cache directory (`$XDG_CACHE_HOME`, or `~/.cache`, or
`~/Library/Caches` on macOS) is optional.
Without one, every start downloads the catalog.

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

The provider and the skill share a cache in `pi-deepinfra` under
`$XDG_CACHE_HOME`, which defaults to `~/.cache`, or to `~/Library/Caches`
on macOS.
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

The extension registers active text-generation models that carry the `openai`
tag and the `tools` tag. It excludes deprecated and replaced entries and
non-chat models such as image, video, audio, and embedding models. Pi sends
tool definitions on every request, so DeepInfra rejects requests to models that
lack tool support.

On each model refresh the extension fetches `https://api.deepinfra.com/models/list`, converts DeepInfra's per-token pricing into pi's per-million-token cost fields, and persists the result to pi's model store. The catalog is available offline after the first network refresh. Before that, a start with an empty store downloads the catalog for that run, as [Headless use](#headless-use) describes.

DeepInfra publishes a list price per token and a `discount` that is the fraction off it, and its model pages show both figures with the discounted one as the price today. The extension registers the discounted price, and multiplies the cache rate by that discounted input price, which is how DeepInfra computes it.

Every model is registered with `supportsDeveloperRole: false`. DeepInfra's OpenAI-compatible endpoint accepts only the `system`, `user`, `assistant`, and `tool` roles, and without the override pi sends the system prompt as a `developer` message on reasoning models, which DeepInfra rejects with HTTP 422.

## Narrowing the model list

To narrow the models that pass the requirements above and appear in `/model`,
set `include` and `exclude` under `deepinfra` in
`~/.pi/agent/settings.json`, or in the `settings.json` of the directory
that `PI_CODING_AGENT_DIR` names, or in a project's `.pi/settings.json`,
which overrides the agent directory's:

```json
{
  "deepinfra": {
    "include": ["zdr", "multimodal"],
    "exclude": ["fp4"]
  }
}
```

A token is a DeepInfra tag, like `tools`, `multimodal`, or `reasoning`, matched
exactly against the catalog. An unknown key under `deepinfra`, or a token that
matches no tag in the catalog, fails the model refresh with an error rather
than registering nothing. `zdr` is the one token that is not a tag: it means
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
refresh, once a session exists. A start with nothing stored shows the whole
unfiltered list, as [Headless use](#headless-use) describes.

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
