import type { Channel, MessageRole } from "@prisma/client";
import { systemDb } from "../../db.server";
import { randomId } from "../security/identity";
import type { ChatMessage } from "./llm/types";

// Conversations and messages. Ids are random (they work like a session key for the buyer's browser or agent).
// Messages are deleted when the conversation expires (merchant setting messageRetentionDays; 30 days default).

const MAX_MESSAGE_CHARS = 8000;
const DEFAULT_RETENTION_DAYS = 30;

export async function openConversation(opts: {
  conversationId?: string | null;
  merchantId?: string | null;
  platformKey: string;
  channel: Channel;
  locale?: string | null;
}) {
  const now = new Date();
  if (opts.conversationId) {
    const c = await systemDb.conversation.findUnique({ where: { id: opts.conversationId } });
    // Only continue a conversation of the same store and surface that has not expired.
    if (c && c.merchantId === (opts.merchantId ?? null) && c.channel === opts.channel && c.expiresAt > now) {
      await systemDb.conversation.update({ where: { id: c.id }, data: { lastActivityAt: now } });
      return c;
    }
  }
  let retentionDays = DEFAULT_RETENTION_DAYS;
  if (opts.merchantId) {
    const s = await systemDb.merchantSetting.findUnique({ where: { merchantId: opts.merchantId }, select: { messageRetentionDays: true } });
    retentionDays = s?.messageRetentionDays ?? DEFAULT_RETENTION_DAYS;
  }
  const platform = await systemDb.aiPlatform.findUnique({ where: { key: opts.platformKey }, select: { id: true } });
  return systemDb.conversation.create({
    data: {
      id: randomId("conv"),
      merchantId: opts.merchantId ?? null,
      platformId: platform?.id ?? null,
      channel: opts.channel,
      locale: opts.locale ?? null,
      expiresAt: new Date(now.getTime() + Math.max(1, retentionDays) * 24 * 3600 * 1000),
    },
  });
}

export async function addMessage(conversationId: string, role: MessageRole, content: string, tool?: { name: string; callId?: string }) {
  await systemDb.message.create({
    data: {
      conversationId,
      role,
      content: content.slice(0, MAX_MESSAGE_CHARS),
      toolName: tool?.name ?? null,
      toolCallId: tool?.callId ?? null,
    },
  });
}

/** Recent turns for the model: user and assistant text only (tool results are summarised by the assistant). */
export async function recentHistory(conversationId: string, turns = 12): Promise<ChatMessage[]> {
  const rows = await systemDb.message.findMany({
    where: { conversationId, role: { in: ["USER", "ASSISTANT"] } },
    orderBy: { createdAt: "desc" },
    take: turns * 2,
  });
  return rows
    .reverse()
    .map((r) => (r.role === "USER" ? { role: "user" as const, content: r.content } : { role: "assistant" as const, content: r.content }));
}

/** Last output of a tool in this conversation (guided mode: "add the 2nd one" reads the last search). */
export async function lastToolOutput<T = any>(conversationId: string, toolNames: string[]): Promise<{ name: string; data: T } | null> {
  const row = await systemDb.message.findFirst({
    where: { conversationId, role: "TOOL", toolName: { in: toolNames } },
    orderBy: { createdAt: "desc" },
  });
  if (!row) return null;
  try {
    return { name: row.toolName!, data: JSON.parse(row.content) as T };
  } catch {
    return null;
  }
}

/** Maintenance job: delete expired conversations (messages cascade). */
export async function deleteExpiredConversations() {
  const r = await systemDb.conversation.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  return r.count;
}
