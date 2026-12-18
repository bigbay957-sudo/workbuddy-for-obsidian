import type { SessionNotification } from "@agentclientprotocol/sdk";
import type { RuntimeEvent, UsageInfo } from "../types";

export function normalizeSessionUpdate(notification: SessionNotification): RuntimeEvent | null {
  const update = notification.update;

  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      return update.content.type === "text" ? { type: "agent-text", text: update.content.text } : null;
    case "agent_thought_chunk":
      return update.content.type === "text" ? { type: "thought", text: update.content.text } : null;
    case "tool_call":
      return {
        type: "tool",
        id: update.toolCallId,
        title: update.title,
        status: update.status
      };
    case "tool_call_update":
      return {
        type: "tool",
        id: update.toolCallId,
        title: update.title ?? "工具调用",
        status: update.status ?? undefined,
        detail: summarizeUnknown(update.rawOutput ?? update.rawInput)
      };
    case "plan":
      return { type: "plan", text: summarizeUnknown(update) ?? "计划已更新" };
    case "plan_update":
      return { type: "plan", text: summarizeUnknown(update) ?? "计划已更新" };
    case "usage_update": {
      const usage = parseUsageUpdate(update);
      return { type: "usage", text: formatUsageText(usage), usage };
    }
    default:
      return null;
  }
}

/** 从 ACP usage_update 通知中解析消耗信息。CLI 的 cost.amount 即积分（credit），currency 常为空串。 */
function parseUsageUpdate(update: unknown): UsageInfo {
  const obj = (update ?? {}) as Record<string, unknown>;
  const usage: UsageInfo = {};
  if (typeof obj.used === "number") usage.usedTokens = obj.used;
  if (typeof obj.size === "number") usage.contextSize = obj.size;
  const cost = obj.cost as Record<string, unknown> | null | undefined;
  if (cost && typeof cost.amount === "number") usage.credit = cost.amount;
  // CLI 会在 _meta 里附带 usageByCategory 等明细，尝试提取 token 累计值
  const meta = obj._meta as Record<string, unknown> | null | undefined;
  const detail = findUsageDetail(meta);
  if (detail) {
    if (typeof detail.inputTokens === "number") usage.inputTokens = detail.inputTokens;
    if (typeof detail.outputTokens === "number") usage.outputTokens = detail.outputTokens;
    if (typeof detail.totalTokens === "number") usage.totalTokens = detail.totalTokens;
  }
  return usage;
}

/** 在嵌套 _meta 中寻找含 token 字段的对象（CLI key 可能带命名空间前缀） */
function findUsageDetail(value: unknown, depth = 0): Record<string, unknown> | null {
  if (!value || depth > 4 || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  if (typeof obj.totalTokens === "number" || typeof obj.inputTokens === "number") return obj;
  for (const v of Object.values(obj)) {
    const found = findUsageDetail(v, depth + 1);
    if (found) return found;
  }
  return null;
}

function formatUsageText(usage: UsageInfo): string {
  const parts: string[] = [];
  if (usage.credit !== undefined) parts.push(`共消耗 ◇${usage.credit.toFixed(2)}`);
  if (usage.totalTokens !== undefined) parts.push(`tokens ${usage.totalTokens.toLocaleString()}`);
  else if (usage.usedTokens !== undefined) parts.push(`上下文 ${usage.usedTokens.toLocaleString()} tokens`);
  return parts.join(" · ");
}

function summarizeUnknown(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value.slice(0, 2_000);
  try {
    return JSON.stringify(value).slice(0, 2_000);
  } catch {
    // 走到这里说明 value 是循环引用等无法序列化的结构。
    // 不能用 String(value)：对象会被字符串化成无信息量的 "[object Object]"（lint: no-base-to-string）。
    return `[无法序列化的 ${typeof value}]`;
  }
}
