import { randomUUID } from "node:crypto";
import { env } from "../../../env.server";
import { parseShopperQuery } from "../../catalog/query";
import { LlmError, type ChatMessage, type ChatResult, type Extracted, type LlmProvider, type LlmTool } from "./types";

// LLM providers: Ollama (local, company default) and OpenAI (Chat Completions with tool calling).
// The model never receives tokens or credentials; it only sees tool names, schemas and tool results.

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}): Promise<any> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), env().LLM_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      signal: ctrl.signal,
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new LlmError(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return await res.json();
  } catch (err: any) {
    if (err instanceof LlmError) throw err;
    throw new LlmError(err?.name === "AbortError" ? "LLM timeout" : `LLM request failed: ${err?.message}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Shared by both providers: one line "SHOP: <words> | MAX: <number>" read from a message. */
const EXTRACT_INSTRUCTION = (message: string) =>
  "Turn the shopper's message into a store search.\n" +
  `Shopper: "${message.replace(/["\n\r<>|]/g, " ").slice(0, 200)}"\n` +
  "Answer with only this one line:\n" +
  "SHOP: <1-3 product words in English> | MAX: <highest price as a number, or 0>";

export function parseExtractLine(out: string): Extracted | null {
  const m = String(out || "").match(/SHOP:\s*([^|\n]+?)\s*\|\s*MAX:\s*([\d,]+)/i);
  if (!m) return null;
  const keywords = parseShopperQuery(m[1]).keywords.slice(0, 4);
  const max = Number(m[2].replace(/,/g, ""));
  return keywords.length ? { keywords, maxPrice: max > 0 ? max : null } : null;
}

// ---------------------------------------------------------------- Ollama

function ollama(): LlmProvider {
  const e = env();
  const base = e.OLLAMA_URL.replace(/\/+$/, "");
  return {
    name: "ollama",
    model: e.OLLAMA_MODEL,
    supportsTools: e.AGENT_MODE === "tools",
    async chat(messages, tools) {
      const body = {
        model: e.OLLAMA_MODEL,
        stream: false,
        keep_alive: "30m",
        options: { temperature: 0.2 },
        messages: messages.map((m) => {
          if (m.role === "tool") return { role: "tool", content: m.content, tool_name: m.name };
          if (m.role === "assistant") {
            return {
              role: "assistant",
              content: m.content ?? "",
              ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map((c) => ({ function: { name: c.name, arguments: c.arguments } })) } : {}),
            };
          }
          return { role: m.role, content: m.content };
        }),
        ...(tools.length ? { tools: tools.map((t) => ({ type: "function", function: t })) } : {}),
      };
      const out = await postJson(`${base}/api/chat`, body);
      const msg = out?.message ?? {};
      return {
        content: String(msg.content ?? ""),
        toolCalls: (msg.tool_calls ?? []).map((c: any) => ({
          id: randomUUID(),
          name: String(c?.function?.name ?? ""),
          arguments: typeof c?.function?.arguments === "string" ? safeJson(c.function.arguments) : (c?.function?.arguments ?? {}),
        })),
      };
    },
    async extract(message) {
      // miracle-e2b was trained on the raw Gemma turn format (see prompts/README.md in the repository root).
      const prompt = `<|turn>user\n${EXTRACT_INSTRUCTION(message)}<turn|>\n<|turn>model\n`;
      try {
        const out = await postJson(`${base}/api/generate`, {
          model: e.OLLAMA_MODEL,
          prompt,
          raw: true,
          stream: false,
          keep_alive: "30m",
          options: { temperature: 0.1, num_predict: 40, stop: ["<turn|>"] },
        });
        return parseExtractLine(out?.response ?? "");
      } catch {
        return null;
      }
    },
    async health() {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 2000);
        const res = await fetch(`${base}/api/tags`, { signal: ctrl.signal }).finally(() => clearTimeout(t));
        const names: string[] = ((await res.json()).models ?? []).map((m: any) => m.name);
        const found = names.some((n) => n === e.OLLAMA_MODEL || n.startsWith(`${e.OLLAMA_MODEL}:`));
        return { ok: found, detail: found ? `Ollama running, ${e.OLLAMA_MODEL} found` : `Ollama running, ${e.OLLAMA_MODEL} not found` };
      } catch {
        return { ok: false, detail: `Ollama not reachable at ${base}` };
      }
    },
  };
}

// ---------------------------------------------------------------- OpenAI

function openai(): LlmProvider {
  const e = env();
  const base = e.OPENAI_BASE_URL.replace(/\/+$/, "");
  const headers = { Authorization: `Bearer ${e.OPENAI_API_KEY ?? ""}` };
  const toApi = (m: ChatMessage) => {
    if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
    if (m.role === "assistant") {
      return {
        role: "assistant",
        content: m.content,
        ...(m.toolCalls?.length
          ? { tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments) } })) }
          : {}),
      };
    }
    return { role: m.role, content: m.content };
  };
  return {
    name: "openai",
    model: e.OPENAI_MODEL,
    supportsTools: e.AGENT_MODE !== "guided",
    async chat(messages, tools): Promise<ChatResult> {
      if (!e.OPENAI_API_KEY) throw new LlmError("OPENAI_API_KEY is not set");
      const out = await postJson(
        `${base}/chat/completions`,
        {
          model: e.OPENAI_MODEL,
          messages: messages.map(toApi),
          ...(tools.length ? { tools: tools.map((t) => ({ type: "function", function: t })), tool_choice: "auto", parallel_tool_calls: false } : {}),
          max_completion_tokens: 1200,
        },
        headers,
      );
      const msg = out?.choices?.[0]?.message ?? {};
      return {
        content: String(msg.content ?? ""),
        toolCalls: (msg.tool_calls ?? [])
          .filter((c: any) => c?.type === "function")
          .map((c: any) => ({ id: String(c.id), name: String(c.function?.name ?? ""), arguments: safeJson(c.function?.arguments) })),
      };
    },
    async extract(message) {
      if (!e.OPENAI_API_KEY) return null;
      try {
        const r = await this.chat([{ role: "user", content: EXTRACT_INSTRUCTION(message) }], []);
        return parseExtractLine(r.content);
      } catch {
        return null;
      }
    },
    async health() {
      if (!e.OPENAI_API_KEY) return { ok: false, detail: "OPENAI_API_KEY is not set" };
      return { ok: true, detail: `OpenAI ${e.OPENAI_MODEL} configured` };
    },
  };
}

// ---------------------------------------------------------------- none (rules only)

const none: LlmProvider = {
  name: "none",
  model: "rules",
  supportsTools: false,
  async chat() {
    throw new LlmError("No LLM configured");
  },
  async extract() {
    return null;
  },
  async health() {
    return { ok: true, detail: "Rules only (no LLM)" };
  },
};

function safeJson(s: unknown): Record<string, unknown> {
  if (typeof s !== "string") return {};
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

export function llm(): LlmProvider {
  switch (env().LLM_PROVIDER) {
    case "openai":
      return openai();
    case "none":
      return none;
    default:
      return ollama();
  }
}

export type { LlmTool };
