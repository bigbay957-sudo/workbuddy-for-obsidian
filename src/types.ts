export type WorkMode = "search" | "ask" | "work" | "plan";

/**
 * 单轮对话的资源消耗，来自 CLI 经 ACP 下发的 usage_update 通知与 prompt 响应 usage。
 * credit 是 WorkBuddy 积分（CLI cost.amount，currency 为空串），token 字段为会话累计值。
 */
export interface UsageInfo {
  /** 本轮消耗积分（CLI cost.amount） */
  credit?: number;
  /** 当前上下文已用 token（usage_update.used） */
  usedTokens?: number;
  /** 上下文窗口大小（usage_update.size） */
  contextSize?: number;
  /** 累计输入 token */
  inputTokens?: number;
  /** 累计输出 token */
  outputTokens?: number;
  /** 累计总 token */
  totalTokens?: number;
}

/** 思考过程（reasoning）使用的语言：zh = 强制简体中文，model = 跟随模型默认 */
export type ThoughtLanguage = "zh" | "model";

export interface QuickAction {
  name: string;
  prompt: string;
}

export interface WorkBuddySettings {
  cliPath: string;
  model: string;
  permissionMode: "default" | "acceptEdits" | "plan" | "dontAsk" | "auto" | "bypassPermissions";
  autoApprovePermissions: boolean;
  autoAttachActiveNote: boolean;
  autoAttachSelection: boolean;
  maxContextChars: number;
  themeColor: string;
  systemPrompt: string;
  customQuickActions: QuickAction[];
  showToolCalls: boolean;
  thoughtFontSize: number;
  bodyFontSize: number;
  bodyFontFamily: "sans" | "theme";
  thoughtLanguage: ThoughtLanguage;
  thoughtExpanded: boolean;
  settingsVersion: number;
}

export const SETTINGS_VERSION = 5;

export const DEFAULT_SETTINGS: WorkBuddySettings = {
  cliPath: "",
  model: "",
  permissionMode: "bypassPermissions",
  autoApprovePermissions: true,
  autoAttachActiveNote: true,
  autoAttachSelection: true,
  maxContextChars: 40_000,
  themeColor: "#2f6fec",
  systemPrompt: "",
  customQuickActions: [],
  showToolCalls: false,
  thoughtFontSize: 11,
  bodyFontSize: 13,
  bodyFontFamily: "sans",
  thoughtLanguage: "zh",
  thoughtExpanded: true,
  settingsVersion: SETTINGS_VERSION
};

export interface AttachedContext {
  path: string;
  content: string;
  selection?: string;
  kind?: "note" | "selection" | "file" | "folder" | "tag" | "heading";
  heading?: string;
}

export type RuntimeStatus = "disconnected" | "connecting" | "ready" | "working" | "error";

export interface ModelOption {
  value: string;
  name: string;
  description?: string | null;
}

export interface ConfigOptionState {
  id: string;
  name: string;
  category: string;
  currentValue: string;
  options: ModelOption[];
}

export interface PromptImage {
  data: string;
  mimeType: string;
  name?: string;
}

export type RuntimeEvent =
  | { type: "status"; status: RuntimeStatus; detail?: string }
  | { type: "agent-text"; text: string }
  | { type: "thought"; text: string }
  | { type: "tool"; id: string; title: string; status?: string; detail?: string }
  | { type: "plan"; text: string }
  | { type: "usage"; text: string; usage?: UsageInfo }
  | { type: "turn-stop"; reason: string; usage?: UsageInfo }
  | { type: "config-options"; options: ConfigOptionState[] }
  /**
   * kind 用于让 UI 区分错误类型：
   * - auth：CLI 登录失效，需要引导重新登录（渲染登录/重连按钮 + Notice）
   * - refusal：内容/权限层面的正常拒绝
   * - general / undefined：其它执行失败
   */
  | { type: "error"; message: string; kind?: "auth" | "refusal" | "general" };

export interface PermissionChoice {
  optionId: string;
}

export interface PermissionPrompt {
  toolName: string;
  title: string;
  rawInput: unknown;
  options: Array<{ optionId: string; name: string; kind: string }>;
}
