import type { Channel } from "@prisma/client";
import type { z } from "zod";
import type { SurfaceKey } from "../merchants/access.server";

// Commerce tools (spec section 8). Every AI surface (our chat widget, our MCP server, the gateway REST API,
// the LLM agent) calls the same tools through executeTool() in registry.server.ts.

export type ToolContext = {
  surface: SurfaceKey;
  channel: Channel;
  /** Fixed store (store widget, store MCP). Empty = every store this surface may reach. */
  merchantId?: string | null;
  conversationId?: string | null;
  ip?: string;
  /** Who called (API key name, MCP client name), for the audit trail. */
  actor?: string | null;
};

export type ToolDef<S extends z.ZodTypeAny = z.ZodTypeAny> = {
  name: string;
  title: string;
  description: string;
  input: S;
  /** Changes something (cart, checkout): stricter rate limits, never retried by agents automatically. */
  write: boolean;
  run(input: z.infer<S>, ctx: ToolContext): Promise<unknown>;
  /** Short summary of the output for agent_actions (no personal data). */
  summarize?(output: any): Record<string, unknown>;
};

export type ToolResult =
  | { ok: true; data: unknown }
  | { ok: false; error: { code: string; message: string; hint?: string; details?: unknown } };
