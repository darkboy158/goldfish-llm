import type { Chat, Message } from "./chat.ts";
import type { Reply, ToolResult } from "./types.ts";

const TOOLS = [{
  type: "function",
  function: {
    name: "read_file",
    description: "Read a text file from the project and return its content.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Path of the file, for example src/main.py" } },
      required: ["path"],
    },
  },
}];

const ASK: Message[] = [
  { role: "system", content: "You are a coding agent. You cannot see files yourself. Use the read_file tool to read them." },
  { role: "user", content: "Read the file notes/todo.txt now." },
];

export async function checkTools(chat: Chat): Promise<ToolResult> {
  const room = chat.room;
  chat.room = Math.max(room, 400);
  try {
    let result = judgeTool(await chat.send(ASK, TOOLS));
    // Small models sometimes just talk. Ask twice before saying so.
    if (result.state === "not-called") result = judgeTool(await chat.send(ASK, TOOLS));
    if (chat.stream && ["printed-as-text", "broken-arguments", "failed"].includes(result.state)) {
      chat.stream = false;
      const whole = judgeTool(await chat.send(ASK, TOOLS));
      chat.stream = true;
      if (whole.state === "works") {
        return { state: "only-without-streaming", detail: "The call is correct without streaming, but broken with streaming. Most agents use streaming." };
      }
    }
    return result;
  } finally {
    chat.room = room;
  }
}

export function judgeTool(r: Reply): ToolResult {
  if (r.error) return { state: r.error.kind === "tools" || r.status === 400 ? "refused" : "failed", detail: r.error.message };
  if (r.broke) return { state: "failed", detail: r.broke };
  const calls = r.toolCalls.filter(Boolean);
  const call = calls.find((c) => c.name === "read_file") ?? calls[0];
  if (!call) {
    const t = r.text + r.thinking;
    const printed = /read_file/.test(r.text)
      && /<\/?tool_call|<\|?tool|<function|\[TOOL_CALLS\]|"(arguments|parameters|name)"\s*:/.test(r.text);
    if (printed) return { state: "printed-as-text", detail: "The model asked for the tool, but the call arrived as plain text. An agent cannot run it." };
    return { state: "not-called", detail: t.trim() ? "The model answered with words and did not ask for the tool." : "The model sent an empty answer." };
  }
  if (call.name !== "read_file") return { state: "broken-arguments", detail: `The call has the wrong tool name: "${call.name ?? ""}".` };
  let args: any;
  try { args = JSON.parse(call.args); } catch {
    return { state: "broken-arguments", detail: "The arguments of the call are not valid JSON." };
  }
  if (typeof args?.path !== "string" || !args.path.includes("todo.txt")) {
    return { state: "broken-arguments", detail: "The call came back without the file path we asked for." };
  }
  return { state: "works", detail: "The call came back correctly formed." };
}
