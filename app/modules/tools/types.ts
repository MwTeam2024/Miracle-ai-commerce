import type { Channel } from "@prisma/client";
import type { z } from "zod";
import type { SurfaceKey } from "../merchants/access.server";
import type { Scope } from "../oauth/oauth";
import type { BuyerAuth } from "../oauth/tokens.server";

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
  /** The buyer, from a verified OAuth access token (our MCP endpoints). Never from tool arguments. */
  auth?: BuyerAuth | null;
  /**
   * How buyers log in on this surface. "oauth": our /mcp endpoints (a tool that needs a buyer asks the AI app to log
   * them in). "none": no login possible here (store-domain MCP through the app proxy). Unset: buyer login does not
   * apply (store chat widget, gateway REST API for trusted partners, link pages).
   */
  buyerLogin?: "oauth" | "none";
};

export type ToolDef<S extends z.ZodTypeAny = z.ZodTypeAny> = {
  name: string;
  title: string;
  description: string;
  input: S;
  /** Changes something (cart, checkout): stricter rate limits, never retried by agents automatically. */
  write: boolean;
  /**
   * OAuth scope the tool needs. Tools with a scope other than stores:discover / products:read act for a buyer: on
   * surfaces with buyer login (our MCP endpoints) they need the buyer logged in to the store.
   */
  scope: Scope;
  /** Only shown where buyers can log in (the buyer's own profile). */
  buyerOnly?: boolean;
  /** Called by our card in the chat after the buyer taps, never by a model: listed on MCP with app-only visibility. */
  cardOnly?: boolean;
  run(input: z.infer<S>, ctx: ToolContext): Promise<unknown>;
  /** Short summary of the output for agent_actions (no personal data). */
  summarize?(output: any): Record<string, unknown>;
};

export type ToolResult =
  | { ok: true; data: unknown }
  | { ok: false; error: { code: string; message: string; hint?: string; details?: unknown } };
