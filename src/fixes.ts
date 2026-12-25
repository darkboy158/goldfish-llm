import type { Address } from "./address.ts";
import type { Fix, ModelInfo, ServerKind, ToolResult } from "./types.ts";

/** Ollama's documentation asks for at least this much for agents and coding tools. */
export const AGENT_SIZE = 64_000;

export function contextFix(kind: ServerKind, model: string, m: ModelInfo, limit: number, at: Address, platform: string): Fix | undefined {
  if (m.claims !== undefined && limit >= m.claims * 0.97) return undefined;
  const want = limit < AGENT_SIZE ? AGENT_SIZE : limit * 2;
  const size = Math.min(want, m.claims ?? want);
  const note = "A bigger context needs more memory. If the model gets slow or does not load, try half of this number.";
  const title = m.claims ? `Give the model ${size.toLocaleString("en-US")} tokens` : "Give the model more room";
  if (kind === "ollama") {
    const source = "https://docs.ollama.com/context-length";
    if (m.pinned) {
      const name = `${model.split(":")[0]!.split("/").pop()}-${Math.round(size / 1000)}k`;
      return {
        title, note, source: "https://docs.ollama.com/api/openai-compatibility",
        steps: [
          { text: "This model file sets its own num_ctx, so the server setting does not reach it. Make a copy with a bigger one. Put these two lines in a file called Modelfile:", command: `FROM ${model}\nPARAMETER num_ctx ${size}` },
          { text: `Then run this, and use the model name ${name}:`, command: `ollama create ${name} -f Modelfile` },
        ],
      };
    }
    const steps: Fix["steps"] = [{ text: "In the Ollama app: open Settings and move the context length slider." }];
    const local = at.self ? platform : "";
    if (local === "win32") steps.push({ text: "Or without the app, in PowerShell, after you quit Ollama:", command: `$env:OLLAMA_CONTEXT_LENGTH=${size}; ollama serve` });
    else if (local === "linux") {
      steps.push({ text: "If Ollama runs as a service, run this command and add the two lines:", command: "systemctl edit ollama.service" });
      steps.push({ text: "", command: `[Service]\nEnvironment="OLLAMA_CONTEXT_LENGTH=${size}"` });
      steps.push({ text: "Then restart it:", command: "systemctl daemon-reload && systemctl restart ollama" });
    } else steps.push({ text: "Or without the app, after you quit Ollama:", command: `OLLAMA_CONTEXT_LENGTH=${size} ollama serve` });
    return { title, steps, note, source };
  }
  if (kind === "lmstudio") {
    return {
      title, note, source: "https://lmstudio.ai/docs/cli/local-models/load",
      steps: [
        { text: "Load the model again with a bigger context:", command: `lms load ${model} --context-length ${size}` },
        { text: "To keep it after a restart: My Models, gear icon next to the model, Context Length." },
      ],
    };
  }
  if (kind === "llamacpp") {
    const many = (m.slots ?? 1) > 1;
    return {
      title, note, source: "https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md",
      steps: [
        { text: "Start llama-server again with a bigger context:", command: `llama-server -m your-model.gguf -c ${size}` },
        ...(many ? [{ text: `This server has ${m.slots} parallel slots. If you set --parallel yourself, -c is shared between them, so multiply it or use --parallel 1.` }] : []),
      ],
    };
  }
  if (kind === "vllm") {
    return {
      title, note, source: "https://docs.vllm.ai/en/latest/configuration/engine_args.html",
      steps: [{ text: "Start vLLM again with a bigger limit (64,000 is good for agents, but do not go above what the model supports):", command: `vllm serve ${model} --max-model-len ${size}` }],
    };
  }
  return { title, note, steps: [{ text: "goldfish does not know this server, so it cannot name the exact setting. Look for \"context length\", \"context size\" or \"num_ctx\" in its settings." }] };
}

export function toolFix(kind: ServerKind, model: string, t: ToolResult): Fix | undefined {
  if (t.state === "works" || t.state === "not-called") return undefined;
  const title = "Get tool calls working";
  if (kind === "ollama") {
    return {
      title, source: "https://docs.ollama.com/capabilities/tool-calling",
      steps: [{ text: "Check that this model supports tools. The list called Capabilities must contain \"tools\". If it does not, pick another model.", command: `ollama show ${model}` }],
    };
  }
  if (kind === "llamacpp") {
    return {
      title, source: "https://github.com/ggml-org/llama.cpp/blob/master/docs/function-calling.md",
      steps: [{ text: "Start llama-server with --jinja. Some models also need a tool template:", command: "llama-server -m your-model.gguf --jinja --chat-template-file your-template.jinja" }],
    };
  }
  if (kind === "vllm") {
    return {
      title, source: "https://docs.vllm.ai/en/latest/features/tool_calling.html",
      steps: [{ text: "Start vLLM with a tool parser that fits your model. The page below lists which one:", command: `vllm serve ${model} --enable-auto-tool-choice --tool-call-parser hermes` }],
    };
  }
  if (kind === "lmstudio") {
    return {
      title, source: "https://lmstudio.ai/docs/developer/openai-compat/tools",
      steps: [{ text: "LM Studio could not read the call that the model wrote. Pick a model that was trained for tool use. Small models often write calls in a wrong format." }],
    };
  }
  return { title, steps: [{ text: "Try another model that supports tools, or look for \"tool call parser\" in the server's settings." }] };
}
