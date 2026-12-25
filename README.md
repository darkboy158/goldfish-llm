# goldfish-llm

Find out how much of your prompt a local model server really reads, and whether it drops the rest without telling you.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/output-dark.png">
  <img src="docs/output-light.png" width="808" alt="Output of goldfish-llm. Headline: Goldfish. This server reads 4,096 tokens, then forgets. The model claims 262,144 tokens, the server is set to 4,096, it really reads 4,096. Two bars show which part of a long chat and of a long system prompt was lost. Below is the fix for Ollama.">
</picture>

*A real run of the command, against a simulated Ollama with its 4,096 token default. `npm run picture` makes it again.*

```
npx github:darkboy158/goldfish-llm http://localhost:11434 --model qwen3
```

You need Node 20 or newer. Nothing else is installed.

> **Not yet tested on a real model server.** All results so far come from simulated servers, written from the source
> code and documentation of the real ones. See [How it was tested](#how-it-was-tested).

## Why

You connect a coding agent to a local model and it seems stupid. It forgets its instructions and ignores your files.
Often the model is fine. The model can read 262,144 tokens, but the server is set to 4,096 and throws the rest away.
You get no error, only a bad answer.

## What it shows

- **Three numbers:** what the model claims, what the server is set to, what it really reads.
- **What gets lost** when a prompt is too long: the oldest messages, the middle, or the start of the instructions.
  It tests a long chat, and one very long system prompt, which is how a coding agent starts.
- **How it fails:** the server cuts in silence, returns an error, answers with nothing, or breaks.
- **Who is to blame:** the server that cut the prompt, or a model too weak to remember it.
- **One tool call:** does it come back in a form that an agent can run?
- **The fix** for your server, as a setting or a command, with a link to the documentation.

It knows Ollama, LM Studio, llama.cpp server and vLLM. Other servers with an OpenAI-compatible address work too, but
then it cannot name the exact setting.

## How to use it

```
goldfish-llm http://localhost:11434 --model qwen3     Ollama
goldfish-llm http://localhost:1234                    LM Studio. Without --model it lists the models
goldfish-llm http://localhost:8080 --json             llama.cpp, as JSON for scripts
goldfish-llm http://localhost:8000 --max 70000        vLLM, with prompts up to 70,000 tokens
```

| Option | |
| --- | --- |
| `--max <tokens>` | Largest prompt to send. Normal is 36,700, enough to test a 32k setting. |
| `--full` | Test up to the server's own setting, with no time limit. |
| `--no-tools` | Skip the tool call. |
| `--key-env <NAME>` | Name of the environment variable with the API key. Without it, `GOLDFISH_API_KEY` is used. |
| `--yes` | Do not ask before testing an address on the internet. |
| `--wait <seconds>` | Longest silence to accept. Normal is 300. |
| `--json`, `--ascii`, `--no-color` | Other ways to print the result. |

Exit codes: `0` nothing wrong found, `1` a problem was found, `2` unclear, `3` the test could not run.

**It is careful with your server and your money.** It sends requests only to the address you give, and follows no
redirects. It changes no settings. If the address is on the internet, or the model runs in a cloud, it says how many
tokens the test can use and asks first. If the server is slow, it says so and stops growing the prompt.

## How it works

goldfish hides five random codes in a long prompt and asks the model to repeat them. They sit at the start of the
system prompt, in the first and second message, in the middle, and next to the question. The code next to the question
is the control. If it is missing too, the model did not answer properly, and the other codes prove nothing.

Then it compares three things:

1. which codes came back
2. how many tokens the server says it read
3. what the server says about its own setting

It blames the server only when two of them agree, or when the token count alone proves the cut. When they disagree, it
says "unclear" and tells you why.

## What it cannot do

- **It cannot tell a lying server from a weak model in every case.** If the server also counts the
  tokens that it threw away, and it names a wrong setting or the model is very weak, goldfish believes the server and
  blames the model.
- **Without token counts, sizes are estimates.** They can be off by half. The report says so.
- **It does not measure how smart the model is.** A model can read everything and still give bad answers.
- **It tests one tool call,** the simplest one. A pass does not mean that long agent sessions work.
- **A normal run stops at 36,700 tokens.** "Nothing lost" means: up to the size it prints.
- **For LM Studio, part of its behaviour is a guess,** because its source is closed and the documentation does not say
  what the OpenAI address does with a prompt that is too long. [SOURCES.md](docs/SOURCES.md) marks the guesses.

## How it was tested

Everything below ran on 25 December 2026 on Windows with Node 24, **against simulated servers only**. No real Ollama,
LM Studio, llama.cpp or vLLM was used. macOS, Linux and Node 20 were not tried.

**62 tests** (`npm test`), all pass. They cover servers that cut the start, the middle or the end, return an error, stop
or crash, count tokens wrong, only stream, never stream, need a key or are slow. They also cover healthy servers and
weak models, which must not be blamed.

**Random servers** (`npm run holdout -- 77 1500`), made by a generator that mixes server, size, model, tokenizer and
faults. Two of its ways to cut a prompt exist nowhere else in the project.

| | Servers | Right | Careful: said "unclear", but the answer could be found | Wrong |
| --- | --- | --- | --- | --- |
| Seed 20261225, first try | 300 | 244 | 50 | 6 |
| Seed 20270101, after fixes | 300 | 286 | 12 | 2 |
| Seed 20270102, final version | 300 | 291 | 9 | 0 |
| Seed 77, final version | 1,500 | **1,463** | **32** | **5** |

Each set was new when it was used. The misses in the first two were then used to fix the tool, and seeds 1 to 7 were
used for tuning in between. Most of the 50 in the
first set came from a mistake in one simulated server, not in goldfish, and two mistakes in the answer key were
corrected. The prompts are random, so a new run can differ by a few.

The 5 wrong ones: four times the server counted tokens that it had thrown away, and goldfish blamed the model. Once the
server gave no token count, the verdict was right, but the size was 43% too low.

If you run goldfish on a real server, an issue with your `--json` output would help a lot. It contains the model name
and the address you typed, but no key.

## Try it without a model

```
git clone https://github.com/darkboy158/goldfish-llm
cd goldfish-llm
npm install
npm run sim -- ollama --port 11500
```

Then, in a second terminal in the same folder:

```
node dist/cli.js http://localhost:11500
```

Instead of `ollama` you can start `ollama-vision`, `ollama-good`, `lmstudio`, `llamacpp`, `vllm`, `weak` or `liar`.
`npm run gallery` prints the report for ten different servers.

## Sources

[docs/SOURCES.md](docs/SOURCES.md) lists the code and documentation behind every statement, and other tools that look at
related questions.

## Credit

Designed by Haji Gadirov, built with Claude Code. [MIT licence](LICENSE).
