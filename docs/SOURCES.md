# Where the facts come from

Everything goldfish says about a server, and every rule in the simulated servers (`test/sims/`), comes from
the pages and source files below. All of them were read on 25 December 2026. Links to source code point to
the exact version that was read, so they do not change.

No real model server was used so far. The last section lists what is a guess.

## Ollama

Source: version [`74d2531`](https://github.com/ollama/ollama/tree/74d2531df97827c4dad9e3fd1d4954eadd41d9c4) of the main branch.

**The default size depends on the graphics memory.** 4,096 tokens below 23 GiB, 32,768 from 23 GiB, 262,144
from 47 GiB.
[routes.go, line 2638](https://github.com/ollama/ollama/blob/74d2531df97827c4dad9e3fd1d4954eadd41d9c4/server/routes.go#L2638-L2649).
`OLLAMA_CONTEXT_LENGTH` changes it. A `num_ctx` inside the model file wins over both.

**A long chat loses its oldest messages.** Ollama drops messages from the front until the rest fits. It always
keeps system messages and the last message. The only trace is a debug line in the log.
[prompt.go, `chatPrompt`](https://github.com/ollama/ollama/blob/74d2531df97827c4dad9e3fd1d4954eadd41d9c4/server/prompt.go#L32-L96).
Models that use the template inside their GGUF file go through a twin of this function,
[`truncateNativeChatMessages`](https://github.com/ollama/ollama/blob/74d2531df97827c4dad9e3fd1d4954eadd41d9c4/server/routes.go#L3668).

This decides where goldfish puts its codes. A code in the system prompt or next to the question survives the
cut, and a test that only looks there would say "nothing lost".

**What if the system prompt and the last message alone are too long?** This is how a coding agent starts, and
there are three different answers, depending on the model:

| Model | What happens |
| --- | --- |
| Uses an Ollama template, no vision part | The text is cut again, now by tokens. Ollama keeps the first 4 or 5 tokens and the newest ones, and cuts down to about **half** of the context. The start of the system prompt is gone. The answer has status 200. The server log has one warning, `truncating input prompt`. |
| Has a vision part, or is from the deepseek2 family | Error 400, "the prompt is longer than the context length currently available to the model" |
| Uses the template inside the GGUF file | The request goes to llama-server, which returns error 400, "request (N tokens) exceeds the available context size (M tokens)" |

Code: [`completionPromptForRequest`](https://github.com/ollama/ollama/blob/74d2531df97827c4dad9e3fd1d4954eadd41d9c4/llm/llama_server.go#L313-L366),
[`supportsContextShift`](https://github.com/ollama/ollama/blob/74d2531df97827c4dad9e3fd1d4954eadd41d9c4/server/sched.go#L188-L204),
[`chatModeForModel`](https://github.com/ollama/ollama/blob/74d2531df97827c4dad9e3fd1d4954eadd41d9c4/server/routes.go#L3017).

**An agent cannot change this through the OpenAI address.** The documentation says so: the OpenAI API has no way
to set the context size, and the way out is a new model file with `PARAMETER num_ctx`.
[OpenAI compatibility](https://docs.ollama.com/api/openai-compatibility).

**The fix.** [Context length](https://docs.ollama.com/context-length) describes the slider in the app and
`OLLAMA_CONTEXT_LENGTH=64000 ollama serve`. It asks for at least 64,000 tokens for agents and coding tools, which is
where goldfish takes its number from. The [FAQ](https://docs.ollama.com/faq) describes how to set variables on
Windows, macOS and Linux.

**What goldfish reads.** `/api/show` has the model's claim (`<architecture>.context_length`) and a pinned `num_ctx`.
`/api/ps` has `context_length`, the size in use now. It is read after goldfish's own first request, because a
request can load the model again with a different size.

**The token count is the count after the cut**, with tokens from the cache included
([`promptEvalCount`](https://github.com/ollama/ollama/blob/74d2531df97827c4dad9e3fd1d4954eadd41d9c4/llm/llama_server.go#L1788)).

People who ran into this: ollama issues [#4967](https://github.com/ollama/ollama/issues/4967),
[#7043](https://github.com/ollama/ollama/issues/7043), [#14259](https://github.com/ollama/ollama/issues/14259).

## llama.cpp server

Source: version [`0376b39`](https://github.com/ggml-org/llama.cpp/tree/0376b39f91ade6d482b3a863771cb18114c6fa9e) of the master branch.

- A prompt that does not fit is never cut. It gets error 400 with the type `exceed_context_size_error` and both
  sizes. [server-context.cpp, line 4461](https://github.com/ggml-org/llama.cpp/blob/0376b39f91ade6d482b3a863771cb18114c6fa9e/tools/server/server-context.cpp#L4461-L4469).
- `--context-shift` is off by default and only matters while the answer is written.
- `/props` shows the size in use (`default_generation_settings.n_ctx`) and the number of slots. `/v1/models` shows the
  model's claim (`n_ctx_train`).
- The fix is `-c`. With `--parallel` the size is shared between the slots.
  [Server README](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md).
- Tool calls: [function calling](https://github.com/ggml-org/llama.cpp/blob/master/docs/function-calling.md).

## vLLM

Source: version [`a29e776`](https://github.com/vllm-project/vllm/tree/a29e776ce1705c3976f375441aec6cb2afed8f1f) of the main branch.

- A prompt that does not fit gets error 400, with one of two sentences:
  [`get_max_tokens`](https://github.com/vllm-project/vllm/blob/a29e776ce1705c3976f375441aec6cb2afed8f1f/vllm/entrypoints/serve/utils/api_utils.py#L247) or
  [`params.py`](https://github.com/vllm-project/vllm/blob/a29e776ce1705c3976f375441aec6cb2afed8f1f/vllm/renderers/params.py#L468).
- It cuts only when the request asks for it (`truncate_prompt_tokens`). goldfish does not ask.
- `/v1/models` shows `max_model_len`, the size in use. It does not show what the model could do.
- The fix is `--max-model-len`. [Engine arguments](https://docs.vllm.ai/en/latest/configuration/engine_args.html).
- Tool calls need `--enable-auto-tool-choice` and `--tool-call-parser`.
  [Tool calling](https://docs.vllm.ai/en/latest/features/tool_calling.html).

## LM Studio

LM Studio is not open source, so its behaviour cannot be read in code.

What the documentation says ([docs](https://lmstudio.ai/docs)):

- There are three policies for a context that is full: stop at the limit, cut the middle (keep the system prompt and
  the first user message), and a rolling window.
- `lms load <model> --context-length N` loads a model with another size.
  [lms load](https://lmstudio.ai/docs/cli/local-models/load).
- When a tool call cannot be read, its text stays in the normal answer.
  [Tools](https://lmstudio.ai/docs/developer/openai-compat/tools).
- `/api/v1/models` shows `max_context_length` and the size of the loaded model.

What it does **not** say: which policy the OpenAI address uses, and how much room is kept for the answer.

What people report:

- "request (4166 tokens) exceeds the available context size (4096 tokens)", and that the policy switch has no effect
  since version 0.4.0: [bug tracker #1620](https://github.com/lmstudio-ai/lmstudio-bug-tracker/issues/1620)
- wrong answers without any error: [#1806](https://github.com/lmstudio-ai/lmstudio-bug-tracker/issues/1806)
- a context made smaller without a message: [#2212](https://github.com/lmstudio-ai/lmstudio-bug-tracker/issues/2212)
- "The number of tokens to keep from the initial prompt is greater than the context length":
  [zed #33938](https://github.com/zed-industries/zed/issues/33938)

## What is a guess

- **LM Studio:** the simulated versions follow the documentation and the reports above. The real program may behave
  differently, and different versions may differ from each other.
- **Room for the answer:** the simulated "cut the middle" and "rolling window" leave 256 tokens free. The number is
  made up.
- **Tokenizers:** the simulated servers split text with a few invented rules. goldfish measures the real rule on the
  first two prompts, so it should not matter. No real tokenizer was tested.
- **Weak models:** the simulated ones forget in simple ways, for example everything older than 1,500 tokens. Real
  models forget in less tidy ways.
- **Other servers** that speak the same protocol were not studied at all.

## Tools that look at related questions

- [ctxprobe](https://github.com/rhc98/ctxprobe) measures how far into a long context a model still pays attention. It
  stops with a message when it sees that the server cuts.
- [llm-context-probe](https://github.com/PsiClawOps/llm-context-probe) searches the largest prompt that a paid
  provider accepts, by reading its errors.
- [local-llm-doctor](https://github.com/Carinoasd/local-llm-doctor) finds out why a local model is slow.
