import { accessSync, constants, existsSync, readdirSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join, dirname, resolve, delimiter } from "node:path";
import { Readable, Writable } from "node:stream";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as acp from "@agentclientprotocol/sdk";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import type {
  ClientConnection,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionId
} from "@agentclientprotocol/sdk";
import { AUTH_RECOVERY_HINT, describeTurnRefusal, looksLikeAuthFailure } from "./auth-hint";
import { normalizeSessionUpdate } from "./event-normalizer";
import { chooseAutomaticPermission } from "./permissions";
import type {
  ConfigOptionState,
  ModelOption,
  PermissionChoice,
  PermissionPrompt,
  PromptImage,
  RuntimeEvent,
  UsageInfo,
  WorkBuddySettings,
  WorkMode
} from "../types";

type SettingsProvider = () => WorkBuddySettings;
type PermissionHandler = (prompt: PermissionPrompt) => Promise<PermissionChoice | null>;

export class WorkBuddyClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private connection: ClientConnection | null = null;
  private sessionId: SessionId | null = null;
  private listeners = new Set<(event: RuntimeEvent) => void>();
  private permissionHandler: PermissionHandler | null = null;
  private mode: WorkMode = "ask";
  private stderrTail = "";
  private prompting = false;
  /** 本轮是否产生过任何流式输出（文本/思考/工具/计划）——用于区分「静默拒绝」与正常拒绝 */
  private turnHadOutput = false;
  /** 本轮累计的资源消耗（usage_update 通知 + prompt 响应 usage） */
  private turnUsage: UsageInfo = {};

  constructor(
    private readonly getSettings: SettingsProvider,
    private readonly cwd: string,
    /** 由调用方传入真实插件版本（main.ts 传 this.manifest.version） */
    private readonly pluginVersion: string
  ) {}

  onEvent(listener: (event: RuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setPermissionHandler(handler: PermissionHandler | null): void {
    this.permissionHandler = handler;
  }

  setMode(mode: WorkMode): void {
    this.mode = mode;
  }

  async connect(): Promise<void> {
    if (this.connection && !this.connection.signal.aborted) return;
    this.emit({ type: "status", status: "connecting", detail: "正在启动 WorkBuddy…" });

    const settings = this.getSettings();
    const executable = resolveWorkBuddyExecutable(settings.cliPath);
    if (!executable) {
      throw new Error("未找到 codebuddy。请在插件设置中填写 CLI 路径，或先执行 npm install -g @tencent-ai/codebuddy-code。 ");
    }

    const cliArgs = ["--acp", "--permission-mode", settings.permissionMode];
    if (settings.model.trim()) cliArgs.push("--model", settings.model.trim());

    // Windows 上直接 spawn npm 生成的 .cmd 会触发 EINVAL；改用 Node 执行 CLI 的 JS 入口。
    // 该解析不硬编码任何本机路径，换电脑后依然可用。
    const { command, prefixArgs } = resolveSpawnCommand(executable);
    this.child = spawn(command, [...prefixArgs, ...cliArgs], {
      cwd: this.cwd,
      env: withLocalBinOnPath(process.env),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });

    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-4_000);
    });
    this.child.on("error", (error) => this.fail(error));
    this.child.on("exit", (code, signal) => {
      if (this.connection?.signal.aborted) return;
      this.connection = null;
      this.sessionId = null;
      this.emit({
        type: "status",
        status: "disconnected",
        detail: `WorkBuddy 已退出（${signal ?? code ?? "unknown"}）`
      });
    });

    const output = Writable.toWeb(this.child.stdin) as WritableStream<Uint8Array>;
    const input = Readable.toWeb(this.child.stdout) as ReadableStream<Uint8Array>;
    const app = acp
      .client({ name: "workbuddy-for-obsidian" })
      .onRequest(acp.methods.client.session.requestPermission, (ctx) =>
        this.handlePermission(ctx.params)
      )
      .onNotification(acp.methods.client.session.update, (ctx) => {
        const event = normalizeSessionUpdate(ctx.params);
        if (!event) return;
        // 累积本轮消耗：usage_update 通知会在 turn 内多次到达，逐字段合并（后值覆盖前值）
        if (event.type === "usage" && event.usage && this.prompting) {
          this.turnUsage = { ...this.turnUsage, ...event.usage };
        }
        // 过滤 CLI 启动期间的 banner 文本：仅在 prompt 轮次内接受 agent 文本输出
        if (event.type === "agent-text" && !this.prompting) return;
        // usage 通知不直接抛给 UI（在 turn-stop 时统一带出），避免刷屏
        if (event.type === "usage") return;
        if (this.prompting) this.turnHadOutput = true;
        this.emit(event);
      });

    this.connection = app.connect(acp.ndJsonStream(output, input));
    this.connection.closed.catch((error) => this.fail(error));

    try {
      await this.connection.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          plan: {},
          // 告诉 CLI 本客户端支持「主 agent 选择」：CLI 会在 configOptions 里
          // 返回 { id:"agent", category:"agent", type:"select" }，供专家列表消费。
          _meta: { "codebuddy.ai": { mainAgentSupport: true } }
        } as acp.ClientCapabilities,
        clientInfo: { name: "WorkBuddy for Obsidian+", version: this.pluginVersion }
      });
      await this.createSession();
      this.emit({ type: "status", status: "ready", detail: "WorkBuddy 已连接" });
    } catch (error) {
      this.cleanupProcess();
      this.fail(error);
      throw error;
    }
  }

  async newSession(): Promise<void> {
    if (!this.connection) {
      await this.connect();
      return;
    }
    await this.createSession();
    this.emit({ type: "status", status: "ready", detail: "已新建会话" });
  }

  private async createSession(): Promise<void> {
    const result = await this.connection!.agent.request(acp.methods.agent.session.new, {
      cwd: this.cwd,
      mcpServers: []
    });
    this.sessionId = result.sessionId;
    this.emit({ type: "config-options", options: extractConfigOptions(result.configOptions) });
  }

  async prompt(text: string, images: PromptImage[] = []): Promise<void> {
    await this.connect();
    if (!this.sessionId) await this.newSession();
    this.prompting = true;
    this.turnHadOutput = false;
    this.turnUsage = {};
    this.emit({ type: "status", status: "working", detail: "WorkBuddy 正在工作" });
    try {
      const blocks: ContentBlock[] = [];
    if (text.trim()) blocks.push({ type: "text", text });
    for (const image of images) {
      blocks.push({ type: "image", data: image.data, mimeType: image.mimeType });
    }
    const promptBlocks: ContentBlock[] = blocks.length ? blocks : [{ type: "text", text: "" }];
      const result = await this.connection!.agent.request(acp.methods.agent.session.prompt, {
        sessionId: this.sessionId!,
        prompt: promptBlocks
      });
      // 合并 prompt 响应里的 usage（若 ACP 提供了），与通知里的 usage_update 互补
      const respUsage = (result as { usage?: Record<string, unknown> }).usage;
      if (respUsage) {
        const parsed: UsageInfo = {};
        if (typeof respUsage.totalTokens === "number") parsed.totalTokens = respUsage.totalTokens;
        if (typeof respUsage.inputTokens === "number") parsed.inputTokens = respUsage.inputTokens;
        if (typeof respUsage.outputTokens === "number") parsed.outputTokens = respUsage.outputTokens;
        this.turnUsage = { ...this.turnUsage, ...parsed };
      }
      this.emit({ type: "turn-stop", reason: result.stopReason, usage: this.turnUsage });
      // stopReason="refusal" 是正常 resolve 的：CLI 拒绝执行时不抛异常。
      // 早期版本在这里一律提示「本轮完成」，于是登录失效时用户只看到「发出去没反应」。
      if (result.stopReason === "refusal") {
        const verdict = describeTurnRefusal({ hadOutput: this.turnHadOutput, stderrTail: this.stderrTail });
        this.emit({ type: "error", kind: verdict.kind, message: verdict.message });
        this.emit({
          type: "status",
          status: "error",
          detail: verdict.kind === "auth" ? "CLI 登录已失效，请重新登录" : "本轮被拒绝执行"
        });
      } else {
        this.emit({ type: "status", status: "ready", detail: "本轮完成" });
      }
    } catch (error) {
      this.fail(error);
      throw error;
    } finally {
      this.prompting = false;
    }
  }

  async setConfigOption(configId: string, value: string, silent = false): Promise<void> {
    if (!this.connection || !this.sessionId) return;
    try {
      const result = await this.connection.agent.request(
        acp.methods.agent.session.setConfigOption,
        {
          sessionId: this.sessionId,
          configId,
          value
        }
      );
      this.emit({ type: "config-options", options: extractConfigOptions(result.configOptions) });
    } catch (error) {
      // silent 模式用于默认值对齐（如默认切到 auto），失败不弹错误，避免打断会话
      if (!silent) this.fail(error);
    }
  }

  async cancel(): Promise<void> {
    if (!this.connection || !this.sessionId) return;
    await this.connection.agent.notify(acp.methods.agent.session.cancel, {
      sessionId: this.sessionId
    });
    this.emit({ type: "status", status: "ready", detail: "已请求停止" });
  }

  disconnect(): void {
    this.cleanupProcess();
    this.emit({ type: "status", status: "disconnected", detail: "已断开" });
  }

  private async handlePermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    // _meta 在 ACP schema 里本来就是 Record<string, unknown> | null | undefined，无需断言
    const meta = params.toolCall._meta;
    // _meta 的取值类型是 unknown，必须显式收敛成 string，直接 String(...) 会触发 no-base-to-string
    const metaToolName = meta?.["codebuddy.ai/toolName"];
    const prompt: PermissionPrompt = {
      toolName: typeof metaToolName === "string" && metaToolName ? metaToolName : params.toolCall.name ?? "tool",
      title: params.toolCall.title ?? "工具操作",
      rawInput: params.toolCall.rawInput,
      options: params.options.map((option) => ({
        optionId: option.optionId,
        name: option.name,
        kind: option.kind
      }))
    };

    const autoApprove =
      this.getSettings().autoApprovePermissions ||
      this.getSettings().permissionMode === "bypassPermissions";
    const automatic = chooseAutomaticPermission(this.mode, prompt, autoApprove);
    if (automatic) return { outcome: { outcome: "selected", optionId: automatic } };
    if (!this.permissionHandler) return { outcome: { outcome: "cancelled" } };

    const choice = await this.permissionHandler(prompt);
    return choice
      ? { outcome: { outcome: "selected", optionId: choice.optionId } }
      : { outcome: { outcome: "cancelled" } };
  }

  private emit(event: RuntimeEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private fail(error: unknown): void {
    const raw = error instanceof Error ? error.message : String(error);
    // 认证失败单独分类：UI 会据此渲染「在终端登录 / 重新连接」按钮并弹 Notice
    if (looksLikeAuthFailure(raw) || looksLikeAuthFailure(this.stderrTail)) {
      this.emit({
        type: "error",
        kind: "auth",
        message: `WorkBuddy CLI 登录已失效，服务器拒绝了请求。请${AUTH_RECOVERY_HINT}，然后点「我已登录，重新连接」。`
      });
      this.emit({ type: "status", status: "error", detail: "CLI 登录已失效，请重新登录" });
      return;
    }
    const stderrHint = this.stderrTail.trim() ? "；请检查 WorkBuddy 登录状态或插件设置" : "";
    this.emit({ type: "error", kind: "general", message: `${raw}${stderrHint}` });
    this.emit({ type: "status", status: "error", detail: "连接或执行失败" });
  }

  private cleanupProcess(): void {
    this.connection?.close();
    this.connection = null;
    this.sessionId = null;
    if (this.child && !this.child.killed) this.child.kill("SIGTERM");
    this.child = null;
  }
}

export function resolveWorkBuddyExecutable(configuredPath: string): string | null {
  const candidates = [
    configuredPath.trim(),
    join(homedir(), ".local", "bin", "codebuddy"),
    "/opt/homebrew/bin/codebuddy",
    "/usr/local/bin/codebuddy",
    "codebuddy",
    "cbc"
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (!candidate.includes("/")) return candidate;
    if (!existsSync(candidate)) continue;
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

function withLocalBinOnPath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const paths = [join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  const next: NodeJS.ProcessEnv = { ...env, PATH: `${paths.join(delimiter)}:${env.PATH ?? ""}` };
  // CLI 原生技能扫描根是 codebuddyHome/skills（~/.codebuddy/skills），而 WorkBuddy 桌面端的
  // 技能实际装在 ~/.workbuddy/skills。通过 CLI 官方扩展变量把后者注入扫描根，
  // 使 Skill 工具能按名解析到这些技能（否则模型只能 fallback 直接 Read SKILL.md）。
  // 追加而非覆盖，保留用户可能已有的自定义值。
  const workbuddySkills = join(homedir(), ".workbuddy", "skills");
  const existing = next.CODEBUDDY_SESSION_SKILL_DIRS?.trim();
  next.CODEBUDDY_SESSION_SKILL_DIRS = existing
    ? `${existing}${delimiter}${workbuddySkills}`
    : workbuddySkills;
  return next;
}

/**
 * 解析真正可 spawn 的命令。
 * - 非 Windows：原样返回（Unix 的 codebuddy 是可执行脚本，可直接 spawn）。
 * - Windows 且入口是 .cmd/.bat：npm 的 .cmd 入口无法被 Node 的 spawn 直接执行（EINVAL），
 *   改为用当前 Node（process.execPath）执行 CLI 包里的 bin/codebuddy（纯 JS）。
 * - 其它情况：原样返回。
 *
 * 本函数不硬编码用户名/版本号，换电脑或升级 Node 后仍可工作。
 */
function resolveSpawnCommand(executable: string): { command: string; prefixArgs: string[] } {
  if (platform() !== "win32") return { command: executable, prefixArgs: [] };
  const isCmd = /\.(cmd|bat)$/i.test(executable);
  const jsEntry = findCliJsEntry(executable);
  if (jsEntry) {
    // 关键：在 Obsidian 里 process.execPath 是 Obsidian.exe(Electron)，不能执行 JS 入口，
    // 必须用与 CLI 同版本目录下的真实 node.exe（与原插件一致）。找不到时再回退 process.execPath。
    const nodeExe = findNodeExecutable(jsEntry);
    return { command: nodeExe ?? process.execPath, prefixArgs: [jsEntry] };
  }
  // 找不到 JS 入口但配置的是 .cmd：仍交给 Node 执行该文件（多数 npm 入口本质是 shell 脚本，
  // 直接执行会失败；此时给出原 .cmd 让上层报错更直观）。
  if (isCmd) {
    const nodeExe = findNodeExecutable(executable);
    return { command: nodeExe ?? process.execPath, prefixArgs: [executable] };
  }
  return { command: executable, prefixArgs: [] };
}

/**
 * 由 CLI 入口路径上溯到其所属的 node 版本目录，返回同目录下的 node.exe。
 * 目录结构：<...>/node/versions/<ver>/node_modules/@tencent-ai/codebuddy-code/bin/codebuddy
 * 目标：      <...>/node/versions/<ver>/node.exe
 * 这样换电脑、升级 Node 后无需硬编码用户名/版本号。
 */
function findNodeExecutable(entryPath: string): string | null {
  try {
    let dir = dirname(entryPath.replace(/\\/g, "/"));
    // 上溯最多 8 层，找到含有 node_modules 且其下挂着 @tencent-ai 的 node 版本根目录
    for (let i = 0; i < 8; i++) {
      const nodeExe = join(dir, "node.exe");
      // 该层本身就是版本目录（同级有 node_modules 且 node.exe 存在）
      if (existsSync(nodeExe) && existsSync(join(dir, "node_modules"))) return nodeExe;
      // 也在 versions/<ver> 的直接子层查找（兼容入口更深的情况）
      const parent = dirname(dir);
      if (existsSync(join(parent, "node.exe")) && existsSync(join(parent, "node_modules"))) {
        return join(parent, "node.exe");
      }
      dir = parent;
    }
    return null;
  } catch {
    return null;
  }
}

/** 由 .cmd 入口路径反推 npm 全局包里的 bin/codebuddy JS 文件 */
function findCliJsEntry(cmdPath: string): string | null {
  try {
    const normalized = cmdPath.replace(/\\/g, "/");
    const marker = "/node_modules/@tencent-ai/codebuddy-code/";
    let pkgRoot: string | null = null;
    const idx = normalized.toLowerCase().indexOf(marker.toLowerCase());
    if (idx >= 0) {
      pkgRoot = resolve(normalized.slice(0, idx + marker.length).replace(/\//g, "\\"));
    } else {
      // 兜底：从 ~/.workbuddy/binaries/node/versions/*/node_modules/@tencent-ai/codebuddy-code
      const home = homedir().replace(/\\/g, "/");
      const versionsRoot = `${home}/.workbuddy/binaries/node/versions`;
      if (!existsSync(versionsRoot)) return null;
      for (const v of readdirSync(versionsRoot)) {
        const candidate = join(versionsRoot, v, "node_modules", "@tencent-ai", "codebuddy-code");
        if (existsSync(join(candidate, "bin", "codebuddy"))) {
          pkgRoot = candidate;
          break;
        }
      }
    }
    if (!pkgRoot) return null;
    const js = join(pkgRoot, "bin", "codebuddy");
    return existsSync(js) ? js : null;
  } catch {
    return null;
  }
}

/**
 * 把 ACP 的 SessionConfigOption[] 折叠成前端可用的 ConfigOptionState[]。
 * 只保留 select 类型（含模型选择），options 可能是平铺选项或分组，统一扁平化。
 */
function extractConfigOptions(raw: unknown): ConfigOptionState[] {
  if (!Array.isArray(raw)) return [];
  const result: ConfigOptionState[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const opt = entry as Record<string, unknown>;
    if (opt.type !== "select") continue;
    if (typeof opt.id !== "string" || typeof opt.currentValue !== "string") continue;
    result.push({
      id: opt.id,
      name: typeof opt.name === "string" ? opt.name : opt.id,
      category: typeof opt.category === "string" ? opt.category : "",
      currentValue: opt.currentValue,
      options: flattenSelectOptions(opt.options)
    });
  }
  return result;
}

function flattenSelectOptions(raw: unknown): ModelOption[] {
  if (!Array.isArray(raw)) return [];
  const out: ModelOption[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.value === "string" && typeof e.name === "string") {
      out.push({ value: e.value, name: e.name, description: typeof e.description === "string" ? e.description : null });
    } else if (Array.isArray(e.options)) {
      for (const sub of e.options) {
        if (sub && typeof sub === "object") {
          const s = sub as Record<string, unknown>;
          if (typeof s.value === "string" && typeof s.name === "string") {
            out.push({ value: s.value, name: s.name, description: typeof s.description === "string" ? s.description : null });
          }
        }
      }
    }
  }
  return out;
}
