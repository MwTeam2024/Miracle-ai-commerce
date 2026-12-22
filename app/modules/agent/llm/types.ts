// Provider-independent LLM interface (spec section 5: "AI abstraction: provider-independent LLM service").

export type ToolCall = { id: string; name: string; arguments: Record<string, unknown> };

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export type LlmTool = { name: string; description: string; parameters: Record<string, unknown> };

export type ChatResult = { content: string; toolCalls: ToolCall[] };

/** What a model may add to a shopper message in guided mode: product words and a budget. Nothing else. */
export type Extracted = { keywords: string[]; maxPrice: number | null };

export interface LlmProvider {
  name: string;
  model: string;
  /** Reliable tool calling (used for "tools" agent mode). */
  supportsTools: boolean;
  chat(messages: ChatMessage[], tools: LlmTool[]): Promise<ChatResult>;
  /** Guided mode: read product words and budget from a message. null = could not (rules are used). */
  extract(message: string): Promise<Extracted | null>;
  health(): Promise<{ ok: boolean; detail: string }>;
}

export class LlmError extends Error {}
