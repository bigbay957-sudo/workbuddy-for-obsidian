import {
  ItemView,
  Menu,
  MarkdownRenderer,
  MarkdownView,
  Modal,
  Notice,
  TFile,
  getAllTags,
  normalizePath,
  setIcon,
  type EditorPosition,
  type WorkspaceLeaf
} from "obsidian";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type WorkBuddyPlugin from "../main";
import {
  addClosedChat,
  buildChatMarkdown,
  buildFullTaskMarkdown,
  selectMessages,
  type StoredChatMessage,
  type StoredSelection,
  type StoredToolActivity,
  type StoredWorkBuddyTask,
  type WorkBuddyWorkspaceState
} from "../core/chat-persistence";
import {
  contextReferenceKey,
  extractHeadingSection,
  isReadableTextExtension,
  type StoredContextReference
} from "../core/context-reference";
import { openLoginTerminal } from "../core/cli-login";
import { WORKBUDDY_ICON_ID } from "../core/workbuddy-icon";
import { buildUniqueUploadPath, canUploadLocalFile, sanitizeFileName } from "../core/local-upload";
import { recommendRelatedNotes, type NoteSignals } from "../core/related-notes";
import { MAX_WORKBUDDY_TASKS, canAddWorkBuddyTask } from "../core/task-pages";
import { buildWorkBuddyPrompt } from "../core/prompt-builder";
import { buildThoughtLanguageInstruction } from "../core/thought-language";
import {
  dedupeSources,
  extractSourceReferences,
  type StoredSourceReference
} from "../core/source-links";
import type { WorkBuddyClient } from "../core/workbuddy-client";
import { filterWorkTemplates, type WorkTemplate } from "../core/work-templates";
import { DEFAULT_SETTINGS, type AttachedContext, type ConfigOptionState, type PromptImage, type QuickAction, type RuntimeEvent, type RuntimeStatus, type UsageInfo, type WorkMode } from "../types";
import { ContextSuggestModal, type ContextSuggestItem } from "./context-suggest-modal";
import { RelatedNotesModal } from "./context-management-modals";
import { PermissionModal } from "./permission-modal";
import { applyThoughtFontSize } from "./display-settings";
import { MODEL_SELECT_WIDTH_VAR, computeModelSelectWidth, measureTextWidth } from "./model-select-width";
import { SelectorModal, type SelectorItem } from "./selector-modal";
import { scanLocalSkills, buildSkillInstruction, type LocalSkill } from "../core/skill-scanner";
import { scanLocalExperts, buildExpertInstruction, type LocalExpert } from "../core/agent-scanner";
import {
  ChatHistoryModal,
  ConfirmTaskCloseModal,
  DiffPreviewModal,
  SaveChatModal,
  TaskNameModal
} from "./task-modals";

export const WORKBUDDY_VIEW_TYPE = "workbuddy-for-obsidian-chat";

const BUILTIN_QUICK_ACTIONS: QuickAction[] = [
  { name: "正式润色", prompt: "请把以下内容改写为正式、得体的书面表达，保持原意、事实和数据不变：" },
  { name: "口语润色", prompt: "请把以下内容改写为更自然、口语化的表达，保持原意、事实和数据不变：" },
  { name: "一键翻译", prompt: "请把以下内容翻译为英文（如果已是英文则翻译为中文），保留格式、术语和专有名词：" },
  { name: "代码审查", prompt: "请审查以下代码，指出潜在的 bug、性能问题、安全隐患和可读性建议，并给出改进版本：" },
  { name: "笔记整理", prompt: "请把以下笔记内容整理为层次分明、结构清晰的笔记，保留所有关键信息，补充缺失的层级标题：" }
];

interface SelectionSnapshot extends StoredSelection {
  view?: MarkdownView;
}

interface WorkBuddyTask {
  id: string;
  title: string;
  runtime: WorkBuddyClient;
  status: RuntimeStatus;
  statusDetail: string;
  messagesEl: HTMLElement;
  inputDraft: string;
  messages: StoredChatMessage[];
  attachedFiles: Map<string, TFile>;
  contextReferences: Map<string, StoredContextReference>;
  toolEls: Map<string, HTMLElement>;
  selectionSnapshot: SelectionSnapshot | null;
  currentTurnSelection: SelectionSnapshot | null;
  currentAssistantBody: HTMLElement | null;
  currentAssistantText: string;
  currentTurnSources: StoredSourceReference[];
  currentTurnTools: Map<string, StoredToolActivity>;
  /** 本轮资源消耗，turn-stop 时固化到助手消息 */
  currentTurnUsage: UsageInfo;
  pendingImages: PromptImage[];
  configOptions: ConfigOptionState[];
  /** 用户在本任务中手动选过的模型 value；未选过则默认 Auto */
  modelChoice: string | null;
  /** 用户显式选中的技能（可多选）；选中后注入到每一轮提示词，直到再次切换或清除 */
  activeSkills: LocalSkill[];
  /** 用户显式选中的专家（单选）；以 systemPrompt 注入方式生效，不走 CLI 主 Agent 切换 */
  activeExpert: LocalExpert | null;
  needsHistoryContext: boolean;
  unsubscribeRuntime: () => void;
}

export class WorkBuddyChatView extends ItemView {
  private readonly mode: WorkMode = "work";
  private tasks: WorkBuddyTask[] = [];
  private activeTaskId = "";
  private nextTaskId = 1;
  /** 已排入下一帧的滚动请求（按任务 id）—— 流式 delta 一帧可能来好几个，
   *  同一帧内只滚一次，否则平滑滚动会被反复打断、反而追不上内容 */
  private readonly pendingScrolls = new Set<string>();
  private messagesHostEl!: HTMLElement;
  private taskTabsEl!: HTMLElement;
  private addTaskButton!: HTMLButtonElement;
  private selectionCloseButton: HTMLButtonElement | null = null;
  private closeTaskButton!: HTMLButtonElement;
  private inputEl!: HTMLTextAreaElement;
  private statusEl!: HTMLElement;
  private sendButton!: HTMLButtonElement;
  private stopButton!: HTMLButtonElement;
  private contextEl!: HTMLElement;
  private relatedButton!: HTMLButtonElement;
  private slashMenuEl!: HTMLElement;
  private imagePreviewEl!: HTMLElement;
  private modelSelectWrap!: HTMLElement;
  private modelSelectEl!: HTMLSelectElement;
  private quickActionsButton!: HTMLButtonElement;
  private quickActionsPopover!: HTMLElement;
  private plusButton!: HTMLButtonElement;
  private plusPopover!: HTMLElement;
  private documentClickHandler: ((event: MouseEvent) => void) | null = null;
  private lastMarkdownView: MarkdownView | null = null;
  private closedChats: StoredWorkBuddyTask[] = [];
  private persistTimer: number | null = null;
  private messageSequence = 1;
  private selectionCaptureTimer: number | null = null;

  constructor(leaf: WorkspaceLeaf, private readonly plugin: WorkBuddyPlugin) {
    super(leaf);
  }

  getViewType(): string {
    return WORKBUDDY_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "WorkBuddy";
  }

  getIcon(): string {
    return WORKBUDDY_ICON_ID;
  }

  async onOpen(): Promise<void> {
    const container = this.containerEl.children[1] as HTMLElement;
    container.empty();
    container.addClass("workbuddy-view");
    this.applyThemeColor();
    this.applyDisplaySettings();

    this.renderHeader(container);
    this.renderTaskBar(container);
    this.messagesHostEl = container.createDiv({ cls: "workbuddy-messages-host" });
    this.renderComposer(container);
    const saved = this.plugin.getWorkspaceState();
    this.nextTaskId = saved.nextTaskId;
    this.closedChats = saved.closedChats;
    for (const storedTask of saved.tasks) await this.addTask(false, storedTask);
    if (this.tasks.length === 0) await this.addTask(false);
    else this.switchTask(saved.activeTaskId || this.tasks[0]!.id);

    const onSelectionChange = (): void => {
      if (this.selectionCaptureTimer !== null) window.clearTimeout(this.selectionCaptureTimer);
      this.selectionCaptureTimer = window.setTimeout(() => {
        this.selectionCaptureTimer = null;
        this.captureSelection();
      }, 30);
    };
    document.addEventListener("selectionchange", onSelectionChange);
    this.register(() => document.removeEventListener("selectionchange", onSelectionChange));
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        if (leaf?.view instanceof MarkdownView) this.lastMarkdownView = leaf.view;
        this.captureSelection();
        this.refreshRelatedCount();
      })
    );
    this.registerEvent(
      this.app.metadataCache.on("changed", (file) => {
        if (file.path === this.getSourceView()?.file?.path) this.refreshRelatedCount();
      })
    );
    this.captureSelection();
    this.refreshRelatedCount();

    this.documentClickHandler = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (this.quickActionsPopover && !this.quickActionsPopover.hidden &&
          !this.quickActionsPopover.contains(target) && !this.quickActionsButton?.contains(target)) {
        this.quickActionsPopover.hidden = true;
      }
      if (this.plusPopover && !this.plusPopover.hidden &&
          !this.plusPopover.contains(target) && !this.plusButton?.contains(target)) {
        this.plusPopover.hidden = true;
      }
    };
    document.addEventListener("mousedown", this.documentClickHandler, true);
  }

  async onClose(): Promise<void> {
    if (this.selectionCaptureTimer !== null) window.clearTimeout(this.selectionCaptureTimer);
    if (this.persistTimer !== null) window.clearTimeout(this.persistTimer);
    if (this.documentClickHandler) {
      document.removeEventListener("mousedown", this.documentClickHandler, true);
      this.documentClickHandler = null;
    }
    await this.persistWorkspace();
    for (const task of this.tasks) {
      task.unsubscribeRuntime();
      task.runtime.setPermissionHandler(null);
      task.runtime.disconnect();
    }
    this.tasks = [];
  }

  public async addTask(showNotice = true, storedTask?: StoredWorkBuddyTask): Promise<void> {
    if (!canAddWorkBuddyTask(this.tasks.length)) {
      new Notice("最多只能同时打开 " + MAX_WORKBUDDY_TASKS + " 个 WorkBuddy 任务");
      return;
    }

    const runtime = this.plugin.createRuntime();
    runtime.setMode(this.mode);
    runtime.setPermissionHandler((prompt) =>
      new Promise((resolve) => new PermissionModal(this.app, prompt, resolve).open())
    );

    const taskId = storedTask?.id ?? "task-" + this.nextTaskId++;
    const messagesEl = this.messagesHostEl.createDiv({ cls: "workbuddy-messages" });
    const attachedFiles = new Map<string, TFile>();
    for (const path of storedTask?.attachedPaths ?? []) {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile) attachedFiles.set(file.path, file);
    }
    const task: WorkBuddyTask = {
      id: taskId,
      title: storedTask?.title ?? String(this.tasks.length + 1),
      runtime,
      status: "disconnected",
      statusDetail: "尚未连接",
      messagesEl,
      inputDraft: storedTask?.inputDraft ?? "",
      messages: storedTask?.messages.map(cloneMessage) ?? [],
      attachedFiles,
      contextReferences: new Map((storedTask?.contextReferences ?? []).map((reference) => [contextReferenceKey(reference), { ...reference }])),
      toolEls: new Map(),
      selectionSnapshot: null,
      currentTurnSelection: null,
      currentAssistantBody: null,
      currentAssistantText: "",
      currentTurnSources: [],
      currentTurnTools: new Map(),
      currentTurnUsage: {},
      pendingImages: [],
      configOptions: [],
      modelChoice: null,
      activeSkills: [],
      activeExpert: null,
      needsHistoryContext: Boolean(storedTask?.messages.length),
      unsubscribeRuntime: () => undefined
    };
    task.unsubscribeRuntime = runtime.onEvent((event) => void this.handleRuntimeEvent(task, event));
    this.tasks.push(task);
    if (task.messages.length > 0) await this.renderStoredMessages(task);
    else this.renderWelcome(task);
    this.switchTask(task.id);

    if (showNotice) new Notice("已新增任务 " + task.title);
    this.schedulePersist();
    // 预热连接：让模型/权限等 config options 尽早到达，打开页面就能看到模型下拉
    void runtime.connect().catch(() => {
      // 静默失败：保留 disconnected 状态，由占位文案提示；用户发送时会重试
    });
  }

  private renderHeader(container: HTMLElement): void {
    const header = container.createDiv({ cls: "workbuddy-header" });
    const brand = header.createDiv({ cls: "workbuddy-brand" });
    const icon = brand.createSpan({ cls: "workbuddy-brand-icon" });
    setIcon(icon, WORKBUDDY_ICON_ID);
    brand.createSpan({ text: "WorkBuddy", cls: "workbuddy-brand-title" });
    this.statusEl = header.createDiv({ cls: "workbuddy-status" });

    const settings = header.createEl("button", {
      cls: "clickable-icon workbuddy-icon-button",
      attr: { "aria-label": "打开设置" }
    });
    setIcon(settings, "settings");
    settings.addEventListener("click", (event) => {
      const menu = new Menu();
      const hasPrompt = this.plugin.settings.systemPrompt.trim().length > 0;
      menu.addItem((item) =>
        item
          .setTitle(hasPrompt ? "人设（已设置）" : "人设（常驻指令）")
          .setIcon(hasPrompt ? "badge-check" : "user")
          .onClick(() => this.openSystemPromptEditor())
      );
      menu.addSeparator();
      menu.addItem((item) =>
        item
          .setTitle("插件设置")
          .setIcon("settings-2")
          .onClick(() => {
            const appWithSettings = this.app as typeof this.app & { setting?: { open(): void; openTabById(id: string): void } };
            appWithSettings.setting?.open();
            appWithSettings.setting?.openTabById(this.plugin.manifest.id);
          })
      );
      menu.showAtMouseEvent(event);
    });
  }

  private renderTaskBar(container: HTMLElement): void {
    const taskBar = container.createDiv({ cls: "workbuddy-task-bar" });
    this.taskTabsEl = taskBar.createDiv({ cls: "workbuddy-task-tabs" });
    this.addTaskButton = taskBar.createEl("button", {
      cls: "clickable-icon workbuddy-add-task",
      attr: { "aria-label": "新增 WorkBuddy 任务", title: "新增 WorkBuddy 任务" }
    });
    setIcon(this.addTaskButton, "square-plus");
    this.addTaskButton.addEventListener("click", () => void this.addTask());

    // 选区引用一旦存在，就不再显示在 pill 区，而是用顶栏这个 × 让它一眼可见、一键撤掉
    this.selectionCloseButton = taskBar.createEl("button", {
      cls: "clickable-icon workbuddy-selection-close",
      attr: { "aria-label": "移除选区引用", title: "移除选区引用" }
    });
    setIcon(this.selectionCloseButton, "x");
    this.selectionCloseButton.hidden = true;
    this.selectionCloseButton.addEventListener("click", () => {
      const task = this.getActiveTask();
      if (task?.selectionSnapshot) this.clearSelectionContext(task);
    });
  }

  private renderTaskTabs(): void {
    if (!this.taskTabsEl) return;
    this.taskTabsEl.empty();
    for (const task of this.tasks) {
      const tab = this.taskTabsEl.createDiv({ cls: "workbuddy-task-tab" });
      tab.toggleClass("is-active", task.id === this.activeTaskId);
      tab.toggleClass("is-working", task.status === "working" || task.status === "connecting");
      tab.toggleClass("is-error", task.status === "error");
      const button = tab.createEl("button", {
        text: task.title,
        cls: "workbuddy-task-tab-label",
        attr: {
          "aria-label": "切换到 WorkBuddy 任务 " + task.title,
          title: task.title + (task.status === "working" ? " · 正在工作" : "")
        }
      });
      button.addEventListener("click", () => this.switchTask(task.id));
      button.addEventListener("dblclick", () => this.renameTask(task));
      tab.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        const menu = new Menu();
        menu.addItem((item) => item.setTitle("重命名任务").setIcon("pencil").onClick(() => this.renameTask(task)));
        menu.addItem((item) => item.setTitle("保存聊天记录").setIcon("save").onClick(() => {
          this.switchTask(task.id);
          this.openSaveChat();
        }));
        menu.addItem((item) => item.setTitle("任务历史").setIcon("history").onClick(() => this.openHistory()));
        menu.addSeparator();
        menu.addItem((item) => item.setTitle("关闭任务").setIcon("x").onClick(() => this.requestCloseTask(task)));
        menu.showAtMouseEvent(event);
      });
    }

    const atLimit = !canAddWorkBuddyTask(this.tasks.length);
    this.addTaskButton.disabled = atLimit;
    this.addTaskButton.setAttribute(
      "title",
      atLimit ? "已达到 " + MAX_WORKBUDDY_TASKS + " 个任务上限" : "新增 WorkBuddy 任务"
    );
  }

  private switchTask(taskId: string): void {
    const current = this.getActiveTask();
    if (current && this.inputEl) current.inputDraft = this.inputEl.value;

    const next = this.tasks.find((task) => task.id === taskId);
    if (!next) return;
    this.activeTaskId = next.id;
    for (const task of this.tasks) task.messagesEl.hidden = task.id !== next.id;
    if (this.inputEl) this.inputEl.value = next.inputDraft;
    this.refreshSlashMenu();
    this.renderTaskTabs();
    this.refreshContextPills();
    this.refreshActiveStatus();
    this.renderImagePreview(next);
    this.refreshModelSelector();
    this.scrollToBottom(next);
    this.schedulePersist();
  }

  private renderComposer(container: HTMLElement): void {
    const composer = container.createDiv({ cls: "workbuddy-composer" });
    const contextRow = composer.createDiv({ cls: "workbuddy-composer-context-row" });
    this.contextEl = contextRow.createDiv({ cls: "workbuddy-context" });
    const taskActions = contextRow.createDiv({ cls: "workbuddy-composer-task-actions" });
    this.closeTaskButton = taskActions.createEl("button", {
      cls: "clickable-icon workbuddy-task-action",
      attr: { "aria-label": "关闭当前任务", title: "关闭当前任务" }
    });
    setIcon(this.closeTaskButton, "x");
    this.closeTaskButton.addEventListener("click", () => {
      const task = this.getActiveTask();
      if (task) this.requestCloseTask(task);
    });

    this.slashMenuEl = composer.createDiv({ cls: "workbuddy-slash-menu" });
    this.slashMenuEl.hidden = true;

    this.imagePreviewEl = composer.createDiv({ cls: "workbuddy-image-preview" });
    this.imagePreviewEl.hidden = true;

    this.inputEl = composer.createEl("textarea", {
      cls: "workbuddy-input",
      attr: { placeholder: "描述要让 WorkBuddy 完成的工作…  粘贴/拖入图片可直接分析；# 编辑常驻指令", rows: "3" }
    });
    this.inputEl.addEventListener("input", () => {
      const task = this.getActiveTask();
      if (task) task.inputDraft = this.inputEl.value;
      const value = this.inputEl.value;
      if (/(^|\s)@$/.test(value)) {
        this.inputEl.value = value.slice(0, -1);
        if (task) task.inputDraft = this.inputEl.value;
        this.openContextPicker();
      }
      if (/^#/.test(value)) {
        this.inputEl.value = "";
        if (task) task.inputDraft = "";
        this.openSystemPromptEditor();
      }
      this.refreshSlashMenu();
      this.schedulePersist();
    });
    this.inputEl.addEventListener("paste", (event) => this.handleImagePaste(event));
    this.inputEl.addEventListener("dragover", (event) => {
      if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
    });
    this.inputEl.addEventListener("drop", (event) => this.handleImageDrop(event));
    this.inputEl.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !this.slashMenuEl.hidden) {
        event.preventDefault();
        this.slashMenuEl.hidden = true;
        return;
      }
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        if (!this.slashMenuEl.hidden) {
          const first = this.slashMenuEl.querySelector<HTMLButtonElement>("button");
          if (first) {
            event.preventDefault();
            first.click();
            return;
          }
        }
        event.preventDefault();
        void this.send();
      }
    });

    const toolbar = composer.createDiv({ cls: "workbuddy-composer-toolbar" });
    const leadingTools = toolbar.createDiv({ cls: "workbuddy-composer-leading" });

    this.modelSelectWrap = leadingTools.createDiv({ cls: "workbuddy-model-select" });
    this.modelSelectEl = this.modelSelectWrap.createEl("select", { cls: "workbuddy-model-select-input dropdown" });
    this.modelSelectEl.disabled = true;
    this.modelSelectEl.createEl("option", { text: "Auto", value: "" });
    this.modelSelectEl.addEventListener("change", () => void this.onModelChange());

    const attach = toolbar.createEl("button", { text: "@ 资料", cls: "workbuddy-secondary-button" });
    attach.addEventListener("click", () => this.openContextPicker());

    this.relatedButton = toolbar.createEl("button", { text: "关联资料", cls: "workbuddy-secondary-button" });
    this.relatedButton.addEventListener("click", () => this.openRelatedNotes());

    // 「+」按钮：二级菜单只保留「专家」「技能」两项，无图标、纯文字
    this.plusButton = toolbar.createEl("button", { text: "+", cls: "workbuddy-secondary-button workbuddy-plus-toggle" });
    this.plusButton.setAttribute("aria-label", "添加专家或技能");
    this.plusButton.title = "添加专家或技能";
    this.plusButton.addEventListener("click", (event) => {
      event.stopPropagation();
      this.togglePlusMenu();
    });

    const actions = toolbar.createDiv({ cls: "workbuddy-send-actions" });
    this.quickActionsButton = actions.createEl("button", {
      text: "快捷",
      cls: "workbuddy-secondary-button workbuddy-quick-actions-toggle",
      attr: { "aria-label": "快捷指令", title: "快捷指令（带选区）" }
    });
    this.quickActionsButton.addEventListener("click", (event) => {
      event.stopPropagation();
      this.toggleQuickActions();
    });
    this.stopButton = actions.createEl("button", { text: "停止", cls: "workbuddy-stop-button", attr: { "aria-label": "停止" } });
    this.stopButton.hidden = true;
    this.stopButton.addEventListener("click", () => void this.getActiveTask()?.runtime.cancel());
    this.sendButton = actions.createEl("button", { text: "发送", cls: "mod-cta workbuddy-send-button" });
    this.sendButton.addEventListener("click", () => void this.send());

    this.quickActionsPopover = composer.createDiv({ cls: "workbuddy-quick-actions-popover" });
    this.quickActionsPopover.hidden = true;

    this.plusPopover = composer.createDiv({ cls: "workbuddy-plus-popover" });
    this.plusPopover.hidden = true;
  }

  private openContextPicker(): void {
    new ContextSuggestModal(this.app, (item) => this.addContextItem(item)).open();
  }

  private addContextItem(item: ContextSuggestItem): void {
    const task = this.getActiveTask();
    if (!task) return;
    if (item.kind === "upload") {
      void this.uploadLocalFiles(task);
      return;
    }
    if (item.kind === "file") {
      task.attachedFiles.set(item.file.path, item.file);
    } else {
      const reference: StoredContextReference = item.kind === "folder"
        ? { id: `folder:${item.path}`, kind: "folder", label: item.label, path: item.path }
        : item.kind === "tag"
          ? { id: `tag:${item.tag}`, kind: "tag", label: item.label, tag: item.tag }
          : {
              id: `heading:${item.file.path}#${item.heading}`,
              kind: "heading",
              label: item.label,
              path: item.file.path,
              heading: item.heading,
              level: item.level
            };
      task.contextReferences.set(reference.id, reference);
    }
    this.refreshContextPills();
    this.inputEl.focus();
    this.schedulePersist();
  }

  private async uploadLocalFiles(task: WorkBuddyTask): Promise<void> {
    const dialog = getElectronDialog();
    if (!dialog) {
      new Notice("当前 Obsidian 环境无法打开系统文件选择器");
      return;
    }
    try {
      const result = await dialog.showOpenDialog({
        title: "选择要添加到 WorkBuddy 的本地文件",
        buttonLabel: "添加资料",
        properties: ["openFile", "multiSelections"]
      });
      if (result.canceled || result.filePaths.length === 0) return;
      await this.ensureFolder("WorkBuddy");
      await this.ensureFolder("WorkBuddy/Uploads");
      let imported = 0;
      const skipped: string[] = [];
      for (const sourcePath of result.filePaths) {
        try {
          const contents = await readFile(sourcePath);
          if (!canUploadLocalFile(contents.byteLength)) {
            skipped.push(`${basename(sourcePath)}（超过 200MB）`);
            continue;
          }
          const vaultPath = buildUniqueUploadPath(
            basename(sourcePath),
            (path) => Boolean(this.app.vault.getAbstractFileByPath(path))
          );
          const file = await this.app.vault.createBinary(vaultPath, Uint8Array.from(contents).buffer);
          task.attachedFiles.set(file.path, file);
          imported++;
        } catch (error) {
          skipped.push(`${basename(sourcePath)}（${readError(error)}）`);
        }
      }
      this.refreshContextPills();
      this.schedulePersist();
      if (imported > 0) new Notice(`已上传并引用 ${imported} 个本地文件`);
      if (skipped.length > 0) new Notice(`以下文件未上传：${skipped.join("、")}`, 10_000);
    } catch (error) {
      new Notice("上传本地文件失败：" + readError(error), 8_000);
    }
  }

  private openRelatedNotes(): void {
    const source = this.getSourceView()?.file ?? this.app.workspace.getActiveFile();
    if (!source || source.extension !== "md") {
      new Notice("请先打开一篇 Markdown 笔记");
      return;
    }
    const all = this.app.vault.getMarkdownFiles().map((file) => this.buildNoteSignals(file));
    const current = all.find((item) => item.path === source.path);
    if (!current) return;
    new RelatedNotesModal(
      this.app,
      source.path,
      recommendRelatedNotes(current, all, 8),
      (path) => this.attachRelatedNote(path),
      (path) => void this.openVaultPath(path)
    ).open();
  }

  private refreshRelatedCount(): void {
    if (!this.relatedButton) return;
    const source = this.getSourceView()?.file ?? this.app.workspace.getActiveFile();
    if (!source || source.extension !== "md") {
      this.relatedButton.setText("关联资料");
      this.relatedButton.disabled = true;
      return;
    }
    const all = this.app.vault.getMarkdownFiles().map((file) => this.buildNoteSignals(file));
    const current = all.find((item) => item.path === source.path);
    const count = current ? recommendRelatedNotes(current, all, 8).length : 0;
    this.relatedButton.setText(count ? `关联资料 ${count}` : "关联资料");
    this.relatedButton.disabled = false;
    this.relatedButton.title = count ? `发现 ${count} 篇本地关联笔记` : "查看当前笔记的关联资料";
  }

  private buildNoteSignals(file: TFile): NoteSignals {
    const cache = this.app.metadataCache.getFileCache(file);
    const links = [...(cache?.links ?? []), ...(cache?.embeds ?? [])]
      .map((link) => this.app.metadataCache.getFirstLinkpathDest(link.link, file.path)?.path)
      .filter((path): path is string => Boolean(path));
    return {
      path: file.path,
      title: file.basename,
      tags: getAllTags(cache ?? {}) ?? [],
      headings: cache?.headings?.map((heading) => heading.heading) ?? [],
      links
    };
  }

  private attachRelatedNote(path: string): void {
    const task = this.getActiveTask();
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!task || !(file instanceof TFile)) return;
    task.attachedFiles.set(path, file);
    this.refreshContextPills();
    this.schedulePersist();
    new Notice(`已添加关联资料：${path}`);
  }

  private async openVaultPath(path: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) await this.app.workspace.getLeaf(true).openFile(file);
  }

  private refreshSlashMenu(): void {
    if (!this.slashMenuEl) return;
    const value = this.inputEl.value.trimStart();
    if (!value.startsWith("/") || value.includes("\n")) {
      this.slashMenuEl.hidden = true;
      return;
    }
    const templates = filterWorkTemplates(value);
    this.slashMenuEl.empty();
    if (templates.length === 0) {
      this.slashMenuEl.hidden = true;
      return;
    }
    for (const template of templates) {
      const button = this.slashMenuEl.createEl("button", { cls: "workbuddy-slash-item" });
      const main = button.createDiv();
      main.createSpan({ text: "/" + template.name, cls: "workbuddy-slash-name" });
      main.createSpan({ text: template.description, cls: "workbuddy-slash-description" });
      button.addEventListener("click", () => this.applyWorkTemplate(template));
    }
    this.slashMenuEl.hidden = false;
  }

  private applyWorkTemplate(template: WorkTemplate): void {
    const task = this.getActiveTask();
    this.inputEl.value = template.prompt;
    if (task) task.inputDraft = template.prompt;
    this.slashMenuEl.hidden = true;
    this.inputEl.focus();
    this.schedulePersist();
  }

  private renderWelcome(task: WorkBuddyTask): void {
    const welcome = task.messagesEl.createDiv({ cls: "workbuddy-welcome" });
    const icon = welcome.createDiv({ cls: "workbuddy-welcome-icon" });
    setIcon(icon, WORKBUDDY_ICON_ID);
    welcome.createEl("h3", { text: "WorkBuddy 任务 " + task.title });
    welcome.createEl("p", { text: "选中笔记内容并描述任务；首次发送时才会连接 WorkBuddy。" });
  }

  private async send(): Promise<void> {
    const task = this.getActiveTask();
    const input = this.inputEl.value.trim();
    if (!task || task.status === "working" || task.status === "connecting") return;
    const images = [...task.pendingImages];
    if (!input && images.length === 0) return;

    this.captureSelection();
    this.appendUserMessage(task, input || (images.length ? `（发送了 ${images.length} 张图片）` : ""));
    this.inputEl.value = "";
    task.inputDraft = "";
    task.pendingImages = [];
    this.renderImagePreview(task);
    const contexts = await this.collectContexts(task);
    task.currentTurnSources = dedupeSources(contexts.map((context) => ({
      kind: "vault" as const,
      label: context.heading ? `${context.path}#${context.heading}` : context.path,
      path: context.path,
      heading: context.heading
    }))).slice(0, 20);
    task.currentTurnSelection = task.selectionSnapshot ? { ...task.selectionSnapshot } : null;
    let prompt = buildWorkBuddyPrompt(input, this.mode, contexts, this.plugin.settings.maxContextChars);
    const systemPrompt = this.plugin.settings.systemPrompt.trim();
    if (systemPrompt) {
      prompt = `以下是用户的常驻指令，请在本次及后续对话中遵循：\n${systemPrompt}\n\n${prompt}`;
    }
    // 显式选中的专家：以 systemPrompt 注入方式让模型以该专家身份/工作流执行。
    // 走提示词通道而非 CLI setConfigOption(agent)，因为 CLI 2.184.0 未实现该 configId 的 set。
    if (task.activeExpert) {
      prompt = `${buildExpertInstruction(task.activeExpert)}\n\n${prompt}`;
    }
    // 显式选中的技能（可多选）：置于常驻指令之后、正文之前，提示模型本轮遵循这些技能工作流。
    // 技能正文由 CLI 的 Skill 工具按需加载（渐进式披露），这里只做「显式指定」。
    if (task.activeSkills.length > 0) {
      const skillInstructions = task.activeSkills.map(buildSkillInstruction).join("\n\n---\n\n");
      prompt = `${skillInstructions}\n\n${prompt}`;
    }
    // 思考语言约束放在最前面：CLI 侧无对应参数，只能靠提示词压制模型用英文推理的默认习惯
    const thoughtInstruction = buildThoughtLanguageInstruction(this.plugin.settings.thoughtLanguage);
    if (thoughtInstruction) prompt = `${thoughtInstruction}\n\n${prompt}`;
    if (task.needsHistoryContext) {
      const history = buildHistoryContext(task.messages.slice(0, -1));
      if (history) prompt += "\n\n以下是这个恢复任务的历史对话，请延续上下文：\n" + history;
      task.needsHistoryContext = false;
    }
    task.currentAssistantText = "";
    task.currentTurnTools.clear();
    task.currentAssistantBody = this.appendAssistantMessage(task);
    // 在回复卡片顶部显示本轮显式生效的专家/技能，让「技能确实在用」对用户可见
    const assistantCard = task.currentAssistantBody.parentElement;
    if (assistantCard) this.renderTurnBadges(assistantCard, task);
    task.runtime.setMode(this.mode);

    try {
      await task.runtime.prompt(prompt, images);
    } catch (error) {
      new Notice("WorkBuddy 执行失败：" + readError(error), 8_000);
    }
  }

  private async collectContexts(task: WorkBuddyTask): Promise<AttachedContext[]> {
    const result: AttachedContext[] = [];
    const seen = new Set<string>();
    let remaining = Math.max(1_000, this.plugin.settings.maxContextChars);
    const append = (context: AttachedContext): boolean => {
      const key = context.kind === "selection"
        ? `selection:${context.path}`
        : `source:${context.path}#${context.heading ?? ""}`;
      if (seen.has(key)) return remaining > 0;
      if (remaining <= 0) return false;
      seen.add(key);
      const content = context.content.slice(0, remaining);
      result.push({
        ...context,
        content,
        selection: context.selection?.slice(0, remaining)
      });
      remaining -= content.length;
      return remaining > 0;
    };
    const sourceView = this.getSourceView();
    const selected = this.plugin.settings.autoAttachSelection ? task.selectionSnapshot : null;

    if (selected) {
      append({
        path: selected.path,
        content: selected.text,
        selection: selected.text,
        kind: "selection"
      });
    }
    for (const file of task.attachedFiles.values()) {
      if (remaining <= 0) break;
      if (isReadableTextExtension(file.extension)) {
        append({ path: file.path, content: await this.app.vault.cachedRead(file), kind: file.extension === "md" ? "note" : "file" });
      } else {
        append({
          path: file.path,
          content: `用户附加了文件“${file.path}”。请在需要时使用 WorkBuddy 文件工具读取和分析这个路径。`,
          kind: "file"
        });
      }
    }
    for (const reference of task.contextReferences.values()) {
      if (reference.kind === "heading" && reference.path && reference.heading) {
        const file = this.app.vault.getAbstractFileByPath(reference.path);
        if (!(file instanceof TFile)) continue;
        const content = extractHeadingSection(await this.app.vault.cachedRead(file), reference.heading, reference.level);
        append({ path: file.path, content: content || `未找到标题：${reference.heading}`, kind: "heading", heading: reference.heading });
        continue;
      }
      if (reference.kind === "folder" && reference.path) {
        const prefix = reference.path.endsWith("/") ? reference.path : reference.path + "/";
        for (const file of this.app.vault.getMarkdownFiles().filter((candidate) => candidate.path.startsWith(prefix)).slice(0, 50)) {
          if (remaining <= 0) break;
          append({ path: file.path, content: await this.app.vault.cachedRead(file), kind: "folder" });
        }
        continue;
      }
      if (reference.kind === "tag" && reference.tag) {
        for (const file of this.app.vault.getMarkdownFiles()) {
          if (remaining <= 0) break;
          const tags = getAllTags(this.app.metadataCache.getFileCache(file) ?? {}) ?? [];
          if (!tags.includes(reference.tag)) continue;
          append({ path: file.path, content: await this.app.vault.cachedRead(file), kind: "tag" });
          if (result.length >= 50) break;
        }
      }
    }
    if (this.plugin.settings.autoAttachActiveNote && sourceView?.file && !selected && remaining > 0) {
      const content = await this.app.vault.cachedRead(sourceView.file);
      append({ path: sourceView.file.path, content, kind: "note" });
    }
    return result;
  }

  private appendUserMessage(task: WorkBuddyTask, text: string): void {
    task.messages.push({ id: this.nextMessageId(), role: "user", text, createdAt: Date.now() });
    this.renderUserMessage(task, text);
    this.schedulePersist();
  }

  private renderUserMessage(task: WorkBuddyTask, text: string): void {
    const message = task.messagesEl.createDiv({ cls: "workbuddy-message is-user" });
    message.createDiv({ text, cls: "workbuddy-message-body" });
    this.scrollToBottom(task);
  }

  private appendAssistantMessage(task: WorkBuddyTask): HTMLElement {
    const message = task.messagesEl.createDiv({ cls: "workbuddy-message is-assistant" });
    const label = message.createDiv({ cls: "workbuddy-message-label" });
    label.createSpan({ text: "WorkBuddy" });
    const body = message.createDiv({ cls: "workbuddy-message-body is-streaming" });
    body.setText("正在思考…");
    this.scrollToBottom(task);
    return body;
  }

  private async renderStoredMessages(task: WorkBuddyTask): Promise<void> {
    for (const message of task.messages) {
      if (message.role === "user") {
        this.renderUserMessage(task, message.text);
        continue;
      }
      const wrapper = task.messagesEl.createDiv({ cls: "workbuddy-message is-assistant" });
      const label = wrapper.createDiv({ cls: "workbuddy-message-label" });
      label.createSpan({ text: "WorkBuddy" });
      const body = wrapper.createDiv({ cls: "workbuddy-message-body" });
      await MarkdownRenderer.render(this.app, message.text, body, message.selection?.path ?? "", this);
      this.linkifyVaultFiles(body);
      this.renderToolActivities(wrapper, message.toolActivities ?? []);
      this.renderSources(wrapper, message.sources ?? []);
      this.renderResponseActions(task, wrapper, message.text, message.selection ?? null);
      this.renderUsage(wrapper, message.usage);
    }
  }

  private async handleRuntimeEvent(task: WorkBuddyTask, event: RuntimeEvent): Promise<void> {
    switch (event.type) {
      case "status":
        this.setTaskStatus(task, event.status, event.detail ?? "");
        break;
      case "agent-text":
        if (!task.currentAssistantBody) task.currentAssistantBody = this.appendAssistantMessage(task);
        task.currentAssistantText += event.text;
        // 用户正在回答区里拖选文本时，既不要重写 DOM 也不要自动滚到底，
        // 否则选区会被清空、滚动位置也会被抢走。
        if (!selectionWithin(window.getSelection(), task.currentAssistantBody).trim()) {
          task.currentAssistantBody.setText(task.currentAssistantText);
          this.scrollToBottom(task);
        }
        break;
      case "thought":
        this.appendThought(task, event.text);
        break;
      case "tool":
        this.renderTool(task, event);
        break;
      case "plan":
        this.appendPlan(task, event.text);
        break;
      case "turn-stop":
        if (event.usage) task.currentTurnUsage = { ...task.currentTurnUsage, ...event.usage };
        await this.finalizeAssistant(task, event.reason);
        break;
      case "config-options":
        task.configOptions = event.options;
        this.refreshModelSelector();
        break;
      case "error":
        this.appendError(task, event.message, event.kind);
        break;
      case "usage":
        // usage_update 逐条到达时实时合并；最终显示以 turn-stop 固化值为准
        if (event.usage) task.currentTurnUsage = { ...task.currentTurnUsage, ...event.usage };
        break;
    }
  }

  private setTaskStatus(task: WorkBuddyTask, status: RuntimeStatus, detail: string): void {
    task.status = status;
    task.statusDetail = detail || status;
    this.renderTaskTabs();
    if (task.id === this.activeTaskId) this.refreshActiveStatus();
  }

  private refreshActiveStatus(): void {
    const task = this.getActiveTask();
    if (!this.statusEl || !task) return;
    this.statusEl.empty();
    this.statusEl.createSpan({ cls: "workbuddy-status-dot is-" + task.status });
    this.statusEl.createSpan({ text: task.statusDetail });
    const isWorking = task.status === "working";
    if (this.sendButton) {
      this.sendButton.hidden = isWorking;
      this.sendButton.disabled = task.status === "connecting";
    }
    if (this.stopButton) this.stopButton.hidden = !isWorking;
    if (this.closeTaskButton) this.closeTaskButton.disabled = isWorking || task.status === "connecting";
  }

  private appendThought(task: WorkBuddyTask, text: string): void {
    let thought = task.messagesEl.querySelector<HTMLDetailsElement>(".workbuddy-thought.is-current");
    if (!thought) {
      thought = task.messagesEl.createEl("details", { cls: "workbuddy-thought is-current" });
      // 默认展开：思考过程不再需要每次手点。仅创建时设置一次 ——
      // 之后用户手动折叠不会被流式刷新重新顶开（该元素全程复用，不再重建）。
      thought.open = this.plugin.settings.thoughtExpanded;
      thought.createEl("summary", { text: "思考过程" });
      thought.createEl("pre");
    }
    const pre = thought.querySelector("pre");
    if (pre) {
      pre.textContent = (pre.textContent ?? "") + text;
      // 思考内容超过 180px 后转为 pre 内部滚动，新文字会被截在滚动条下方，
      // 必须把 pre 自己也滚到底，否则页面上看不到最新生成的部分。
      pre.scrollTop = pre.scrollHeight;
    }
    // 折叠态下新内容不可见，跟着滚只会把回答顶出视野。
    if (!thought.open) return;
    // 用户正在消息区拖选时不要抢走选区与滚动位置（与 agent-text 一致）。
    if (selectionWithin(window.getSelection(), task.messagesEl).trim()) return;
    this.scrollToBottom(task);
  }

  private renderTool(task: WorkBuddyTask, event: Extract<RuntimeEvent, { type: "tool" }>): void {
    this.captureSources(task, `${event.title}\n${event.detail ?? ""}`);
    const previous = task.currentTurnTools.get(event.id);
    task.currentTurnTools.set(event.id, {
      id: event.id,
      title: event.title,
      status: event.status,
      detail: event.detail,
      createdAt: previous?.createdAt ?? Date.now()
    });
    // 用户未开启"显示工具调用"时，跳过 UI 渲染（仍记录到 task.currentTurnTools 供 history 使用）
    if (!this.plugin.settings.showToolCalls) {
      this.scrollToBottom(task);
      return;
    }
    let card = task.toolEls.get(event.id);
    if (!card) {
      card = task.messagesEl.createDiv({ cls: "workbuddy-tool" });
      task.toolEls.set(event.id, card);
    }
    card.empty();
    const icon = card.createSpan({ cls: "workbuddy-tool-icon" });
    setIcon(icon, "wrench");
    const main = card.createDiv({ cls: "workbuddy-tool-main" });
    main.createDiv({ text: event.title, cls: "workbuddy-tool-title" });
    main.createDiv({ text: event.status ?? "运行中", cls: "workbuddy-tool-status" });
    if (event.detail) main.createEl("pre", { text: event.detail });
    this.scrollToBottom(task);
  }

  private appendPlan(task: WorkBuddyTask, text: string): void {
    const card = task.messagesEl.createDiv({ cls: "workbuddy-plan" });
    card.createEl("strong", { text: "计划" });
    card.createEl("pre", { text });
  }

  private appendError(task: WorkBuddyTask, message: string, kind?: "auth" | "refusal" | "general"): void {
    const card = task.messagesEl.createDiv({ cls: kind === "auth" ? "workbuddy-error is-auth" : "workbuddy-error" });
    card.createDiv({ text: message });
    if (kind !== "auth") {
      this.scrollToBottom(task);
      return;
    }

    // 登录失效不能只写一行红字：给出「去登录」和「已登录，重连」两个动作，
    // 否则用户不知道该在哪儿敲 /login，也不知道重连要杀掉旧子进程。
    const actions = card.createDiv({ cls: "workbuddy-error-actions" });
    const loginButton = actions.createEl("button", { text: "在终端登录", cls: "mod-cta" });
    loginButton.addEventListener("click", () => {
      if (!openLoginTerminal(this.plugin.settings.cliPath)) {
        new Notice("无法自动打开终端，请手动运行 codebuddy 后输入 /login", 10_000);
      }
    });
    const reconnectButton = actions.createEl("button", { text: "我已登录，重新连接" });
    reconnectButton.addEventListener("click", () => void this.reconnectRuntime(task));
    new Notice("WorkBuddy CLI 登录已失效：请在终端执行 /login 后重试", 12_000);
    this.scrollToBottom(task);
  }

  /** 登录状态变了：必须杀掉旧子进程重新拉起，否则继续复用内存里的过期 token */
  private async reconnectRuntime(task: WorkBuddyTask): Promise<void> {
    task.runtime.disconnect();
    this.setTaskStatus(task, "connecting", "正在重新连接…");
    try {
      await task.runtime.connect();
      new Notice("WorkBuddy 已重新连接");
    } catch (error) {
      this.setTaskStatus(task, "error", "重新连接失败");
      new Notice("重新连接失败：" + readError(error), 8_000);
    }
  }

  private async finalizeAssistant(task: WorkBuddyTask, reason: string): Promise<void> {
    task.messagesEl.querySelector(".workbuddy-thought.is-current")?.removeClass("is-current");
    const body = task.currentAssistantBody;
    const text = task.currentAssistantText;
    if (!body) {
      task.currentAssistantText = "";
      task.currentTurnSelection = null;
      task.currentTurnSources = [];
      task.currentTurnTools.clear();
      return;
    }
    body.removeClass("is-streaming");
    body.empty();
    if (text) {
      const sourcePath = task.currentTurnSelection?.path ?? this.app.workspace.getActiveFile()?.path ?? "";
      await MarkdownRenderer.render(this.app, text, body, sourcePath, this);
      this.linkifyVaultFiles(body);
    } else {
      body.setText("本轮结束：" + reason);
    }
    if (/cancel|interrupt|stop/i.test(reason)) {
      body.createDiv({ cls: "workbuddy-stopped-hint", text: "已停止" });
    }
    const message = body.parentElement ?? body;
    const sources = dedupeSources([
      ...task.currentTurnSources,
      ...extractSourceReferences(text, this.app.vault.getFiles().map((file) => file.path))
    ]).slice(0, 20);
    const storedMessage: StoredChatMessage | null = text ? {
      id: this.nextMessageId(),
      role: "assistant",
      text,
      createdAt: Date.now(),
      selection: serializeSelection(task.currentTurnSelection),
      sources,
      toolActivities: [...task.currentTurnTools.values()].map((activity) => ({ ...activity })),
      usage: { ...task.currentTurnUsage }
    } : null;
    this.renderToolActivities(message, storedMessage?.toolActivities ?? []);
    this.renderSources(message, sources);
    this.renderResponseActions(task, message, text, task.currentTurnSelection);
    this.renderUsage(message, task.currentTurnUsage);
    if (storedMessage) task.messages.push(storedMessage);
    task.currentAssistantBody = null;
    task.currentAssistantText = "";
    task.currentTurnSelection = null;
    task.currentTurnSources = [];
    task.currentTurnTools.clear();
    task.currentTurnUsage = {};
    this.scrollToBottom(task);
    this.schedulePersist();
  }

  private renderResponseActions(
    task: WorkBuddyTask,
    message: HTMLElement,
    text: string,
    selection: SelectionSnapshot | null
  ): void {
    if (!text) return;
    const actions = message.createDiv({ cls: "workbuddy-response-actions" });
    this.createAction(actions, "copy", "复制", () => void navigator.clipboard.writeText(text));
    this.createAction(actions, "text-cursor-input", "插入", () => this.insertIntoEditor(text, selection));
    if (selection) {
      this.createAction(actions, "replace", "替换原选区", () =>
        this.replaceCapturedSelection(task, text, selection)
      );
    }
    this.createAction(actions, "file-plus", "保存为笔记", () => void this.saveAsNote(text));
  }

  /**
   * 在回复卡片顶部显示本轮显式生效的专家/技能标签。
   * 技能正文由 CLI Skill 工具在会话内加载，默认无 UI 反馈；此标签让「技能/专家在用」可见。
   */
  private renderTurnBadges(message: HTMLElement, task: WorkBuddyTask): void {
    const badges: string[] = [];
    if (task.activeExpert) badges.push(`专家 · ${task.activeExpert.name}`);
    if (task.activeSkills.length > 0) {
      badges.push(`技能 · ${task.activeSkills.map((s) => s.name).join(" / ")}`);
    }
    if (badges.length === 0) return;
    const bar = document.createElement("div");
    bar.className = "workbuddy-turn-badges";
    for (const text of badges) {
      const span = document.createElement("span");
      span.className = "workbuddy-turn-badge";
      span.textContent = text;
      bar.appendChild(span);
    }
    // 插到消息正文之前（label 之后），让标签出现在回复顶部
    const body = task.currentAssistantBody;
    if (body && body.parentElement === message) message.insertBefore(bar, body);
    else message.appendChild(bar);
  }

  /**
   * 在助手回复底部渲染本轮资源消耗（积分/token）。
   * 数据来自 CLI 经 ACP 下发的 usage_update；无数据时完全不渲染，避免显示假数字。
   */
  private renderUsage(message: HTMLElement, usage: UsageInfo | undefined): void {
    if (!usage) return;
    const parts: string[] = [];
    if (typeof usage.credit === "number" && usage.credit > 0) {
      parts.push(`共消耗 ◇ ${usage.credit.toFixed(2)}`);
    }
    if (typeof usage.totalTokens === "number" && usage.totalTokens > 0) {
      parts.push(`Tokens ${usage.totalTokens.toLocaleString()}`);
    } else {
      if (typeof usage.inputTokens === "number" && usage.inputTokens > 0) {
        parts.push(`输入 ${usage.inputTokens.toLocaleString()}`);
      }
      if (typeof usage.outputTokens === "number" && usage.outputTokens > 0) {
        parts.push(`输出 ${usage.outputTokens.toLocaleString()}`);
      }
    }
    if (parts.length === 0) return;
    const bar = message.createDiv({ cls: "workbuddy-usage-bar" });
    bar.createSpan({ text: parts.join("  ·  "), cls: "workbuddy-usage-text" });
    bar.setAttribute("title", "数据来自 WorkBuddy CLI 经 ACP 下发的 usage 统计（会话累计值）");
  }

  private renderToolActivities(message: HTMLElement, activities: StoredToolActivity[]): void {
    if (activities.length === 0 || !this.plugin.settings.showToolCalls) return;
    const details = message.createEl("details", { cls: "workbuddy-tool-history" });
    details.createEl("summary", { text: `工具操作 · ${activities.length}` });
    for (const activity of activities) {
      const row = details.createDiv({ cls: "workbuddy-tool-history-row" });
      row.createSpan({ text: activity.title });
      if (activity.status) row.createSpan({ text: activity.status, cls: "workbuddy-history-meta" });
      if (activity.detail) row.createEl("pre", { text: activity.detail });
    }
  }

  private captureSources(task: WorkBuddyTask, text: string): void {
    task.currentTurnSources = dedupeSources([
      ...task.currentTurnSources,
      ...extractSourceReferences(text, this.app.vault.getFiles().map((file) => file.path))
    ]).slice(0, 20);
  }

  private renderSources(message: HTMLElement, sources: StoredSourceReference[]): void {
    if (sources.length === 0) return;
    const details = message.createEl("details", { cls: "workbuddy-sources" });
    details.createEl("summary", { text: `参考来源 · ${sources.length}` });
    const list = details.createDiv({ cls: "workbuddy-source-list" });
    for (const source of sources) {
      const button = list.createEl("button", { cls: "workbuddy-source-link" });
      const icon = button.createSpan();
      setIcon(icon, source.kind === "web" ? "external-link" : "file-text");
      button.createSpan({ text: source.label });
      button.addEventListener("click", () => void this.openSource(source));
    }
  }

  private async openSource(source: StoredSourceReference): Promise<void> {
    if (source.kind === "web" && source.url) {
      window.open(source.url, "_blank", "noopener");
      return;
    }
    if (!source.path) return;
    const file = this.app.vault.getAbstractFileByPath(source.path);
    if (!(file instanceof TFile)) {
      new Notice("来源文件已不存在：" + source.path);
      return;
    }
    const leaf = this.app.workspace.getLeaf(true);
    await leaf.openFile(file);
    if (!(leaf.view instanceof MarkdownView)) return;
    let line = source.line ? Math.max(0, source.line - 1) : undefined;
    if (source.heading) {
      line = this.app.metadataCache.getFileCache(file)?.headings?.find((heading) => heading.heading === source.heading)?.position.start.line ?? line;
    }
    if (line === undefined) return;
    const position = { line, ch: 0 };
    leaf.view.editor.setCursor(position);
    leaf.view.editor.scrollIntoView({ from: position, to: position }, true);
  }

  private createAction(parent: HTMLElement, iconName: string, label: string, action: () => void): HTMLButtonElement {
    const button = parent.createEl("button", { cls: "clickable-icon", attr: { "aria-label": label } });
    setIcon(button, iconName);
    button.addEventListener("click", action);
    return button;
  }

  private insertIntoEditor(text: string, selection: SelectionSnapshot | null): void {
    const capturedView = selection && selection.view?.file?.path === selection.path ? selection.view : null;
    const view = capturedView || (selection && this.findViewByPath(selection.path)) || this.getSourceView();
    if (!view) {
      new Notice("请先打开一个 Markdown 笔记");
      return;
    }
    const cursor = selection?.to ?? view.editor.getCursor("to");
    view.editor.replaceRange(text, cursor);
    view.editor.focus();
    new Notice("已插入：" + (view.file?.path ?? "当前笔记"));
  }

  private replaceCapturedSelection(
    task: WorkBuddyTask,
    text: string,
    selection: SelectionSnapshot
  ): void {
    const capturedView = selection.view?.file?.path === selection.path ? selection.view : null;
    const view = capturedView || this.findViewByPath(selection.path);
    if (!view || !selection.from || !selection.to) {
      new Notice("该选区来自阅读视图，已用于引用，但无法按原位置直接替换");
      return;
    }
    const currentText = view.editor.getRange(selection.from, selection.to);
    if (currentText !== selection.text) {
      new Notice("原选区内容已经变化，为避免误覆盖，本次没有替换", 6_000);
      return;
    }
    new DiffPreviewModal(this.app, selection.text, text, () => {
      const latestText = view.editor.getRange(selection.from!, selection.to!);
      if (latestText !== selection.text) {
        new Notice("原选区内容已经变化，为避免误覆盖，本次没有替换", 6_000);
        return;
      }
      // replaceRange 的 to 参数本身可选，这里不需要非空断言（lint: no-unnecessary-type-assertion）
      view.editor.replaceRange(text, selection.from!, selection.to);
      view.editor.focus();
      if (task.selectionSnapshot?.path === selection.path && task.selectionSnapshot.text === selection.text) {
        task.selectionSnapshot = null;
        if (task.id === this.activeTaskId) this.refreshContextPills();
      }
      new Notice("已替换原选区");
    }).open();
  }

  private async saveAsNote(text: string): Promise<void> {
    const folder = "WorkBuddy";
    if (!this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder);
    const stamp = new Date().toISOString().replaceAll(":", "-").slice(0, 19);
    const path = normalizePath(folder + "/WorkBuddy-" + stamp + ".md");
    const file = await this.app.vault.create(path, text);
    await this.app.workspace.getLeaf(true).openFile(file);
    new Notice("已保存：" + path);
  }

  private refreshContextPills(): void {
    if (!this.contextEl) return;
    if (this.selectionCloseButton) {
      this.selectionCloseButton.hidden = !this.getActiveTask()?.selectionSnapshot;
    }
    this.contextEl.empty();
    const task = this.getActiveTask();
    if (!task) return;

    const selected = this.plugin.settings.autoAttachSelection ? task.selectionSnapshot : null;
    if (selected) {
      const card = this.contextEl.createDiv({ cls: "workbuddy-selection-card" });
      const header = card.createDiv({ cls: "workbuddy-selection-header" });
      const title = header.createDiv({ cls: "workbuddy-selection-title" });
      title.createSpan({ text: "已引用选区 · " + selected.text.trim().length + "字" });
      title.createSpan({ text: selected.path, cls: "workbuddy-selection-path" });
      const remove = header.createEl("button", {
        text: "×",
        cls: "workbuddy-selection-remove",
        attr: { "aria-label": "移除选区引用", title: "移除选区引用" }
      });
      remove.addEventListener("click", () => this.clearSelectionContext(task));
      card.createDiv({ text: selected.text.trim(), cls: "workbuddy-selection-content" });
    } else if (this.plugin.settings.autoAttachActiveNote) {
      const source = this.getSourceView();
      const pill = this.contextEl.createSpan({ cls: "workbuddy-context-pill is-active-note" });
      pill.createSpan({ text: source?.file ? "当前笔记 · " + source.file.basename : "当前笔记" });
      // 取消链接：把设置里的自动附带当前笔记关掉，避免每次发消息都悄悄带上整篇笔记
      pill
        .createEl("button", { text: "×", attr: { "aria-label": "取消链接当前笔记", title: "取消链接当前笔记" } })
        .addEventListener("click", () => void this.unlinkActiveNote());
    }

    for (const file of task.attachedFiles.values()) {
      const pill = this.contextEl.createSpan({ cls: "workbuddy-context-pill" });
      pill.createSpan({ text: `${file.extension === "md" ? "笔记" : "文件"} · ${file.name}` });
      const remove = pill.createEl("button", { text: "×", attr: { "aria-label": "移除 " + file.path } });
      remove.addEventListener("click", () => {
        task.attachedFiles.delete(file.path);
        if (task.id === this.activeTaskId) this.refreshContextPills();
        this.schedulePersist();
      });
    }
    for (const reference of task.contextReferences.values()) {
      const pill = this.contextEl.createSpan({ cls: "workbuddy-context-pill" });
      pill.createSpan({ text: contextReferenceLabel(reference) });
      const remove = pill.createEl("button", { text: "×", attr: { "aria-label": "移除 " + reference.label } });
      remove.addEventListener("click", () => {
        task.contextReferences.delete(reference.id);
        if (task.id === this.activeTaskId) this.refreshContextPills();
        this.schedulePersist();
      });
    }
  }

  /** 取消「自动附带当前笔记」：写设置 + 重画 pill（异步动作包成方法，避免 addEventListener 直接挂 async） */
  private async unlinkActiveNote(): Promise<void> {
    this.plugin.settings.autoAttachActiveNote = false;
    await this.plugin.saveSettings();
    this.refreshContextPills();
    new Notice("已取消链接当前笔记，可在设置中重新开启");
  }

  private clearSelectionContext(task: WorkBuddyTask): void {
    const selected = task.selectionSnapshot;
    const view = selected && selected.view?.file?.path === selected.path ? selected.view : null;
    if (selected?.to && view?.editor.getSelection() === selected.text) view.editor.setCursor(selected.to);
    task.selectionSnapshot = null;
    if (task.id === this.activeTaskId) this.refreshContextPills();
  }

  private captureSelection(): boolean {
    const task = this.getActiveTask();
    if (!task) return false;
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (activeView?.file) this.lastMarkdownView = activeView;

    const candidates = uniqueViews([
      activeView,
      this.lastMarkdownView,
      ...this.app.workspace.getLeavesOfType("markdown").map((leaf) =>
        leaf.view instanceof MarkdownView ? leaf.view : null
      )
    ]);
    for (const view of candidates) {
      if (!view.file) continue;
      const text = view.editor.getSelection();
      if (!text.trim()) continue;
      this.lastMarkdownView = view;
      task.selectionSnapshot = {
        path: view.file.path,
        text,
        from: view.editor.getCursor("from"),
        to: view.editor.getCursor("to"),
        view
      };
      this.refreshContextPills();
      return true;
    }

    const domSelection = window.getSelection();
    const anchor = domSelection?.anchorNode;
    const anchorEl = anchor instanceof Element ? anchor : anchor?.parentElement;
    const domText = domSelection?.toString() ?? "";
    const isNoteContent = anchorEl?.closest(".markdown-preview-view, .markdown-source-view, .canvas-node-content");
    if (domText.trim() && isNoteContent && !anchorEl?.closest(".workbuddy-view")) {
      const source = activeView ?? this.lastMarkdownView ?? candidates[0];
      if (source?.file) {
        this.lastMarkdownView = source;
        task.selectionSnapshot = { path: source.file.path, text: domText, view: source };
        this.refreshContextPills();
        return true;
      }
    }
    return false;
  }

  public async runSelectionQuickAction(
    prompt: string,
    view: MarkdownView,
    text: string,
    from: EditorPosition,
    to: EditorPosition,
    sendImmediately: boolean
  ): Promise<void> {
    if (!text.trim()) {
      new Notice("请先选中一段文字");
      return;
    }
    if (this.tasks.length === 0) await this.addTask(false);
    const task = this.getActiveTask();
    if (!task || !view.file) return;
    this.lastMarkdownView = view;
    task.selectionSnapshot = { path: view.file.path, text, from, to, view };
    this.refreshContextPills();
    this.inputEl.value = prompt;
    task.inputDraft = prompt;
    if (sendImmediately) await this.send();
    else this.inputEl.focus();
  }

  private renameTask(task: WorkBuddyTask): void {
    new TaskNameModal(this.app, task.title, (name) => {
      task.title = name;
      this.renderTaskTabs();
      this.schedulePersist();
    }).open();
  }

  private requestCloseTask(task: WorkBuddyTask): void {
    if (task.status === "working" || task.status === "connecting") {
      new Notice("请先停止当前任务再关闭");
      return;
    }
    if (task.messages.length === 0) this.closeTask(task);
    else new ConfirmTaskCloseModal(this.app, task.title, () => this.closeTask(task)).open();
  }

  private closeTask(task: WorkBuddyTask): void {
    const index = this.tasks.indexOf(task);
    if (index < 0) return;
    const wasActive = task.id === this.activeTaskId;
    this.closedChats = addClosedChat(this.closedChats, this.snapshotTask(task));
    task.unsubscribeRuntime();
    task.runtime.setPermissionHandler(null);
    task.runtime.disconnect();
    task.messagesEl.remove();
    this.tasks.splice(index, 1);
    if (this.tasks.length === 0) {
      void this.addTask(false);
    } else if (wasActive) {
      this.switchTask(this.tasks[Math.min(index, this.tasks.length - 1)]!.id);
    }
    this.renderTaskTabs();
    this.schedulePersist();
  }

  private openSaveChat(): void {
    const task = this.getActiveTask();
    if (!task || task.messages.length === 0) {
      new Notice("当前任务还没有可保存的聊天记录");
      return;
    }
    new SaveChatModal(this.app, task.title, task.messages, (title, selectedIds) => {
      void this.saveSelectedChat(title, task.messages, selectedIds);
    }).open();
  }

  private async saveSelectedChat(
    title: string,
    messages: StoredChatMessage[],
    selectedIds: ReadonlySet<string>
  ): Promise<void> {
    const selected = selectMessages(messages, selectedIds);
    if (selected.length === 0) return;
    await this.ensureFolder("WorkBuddy");
    await this.ensureFolder("WorkBuddy/Chats");
    const baseName = sanitizeFileName(title, 80) || "WorkBuddy聊天记录";
    let path = normalizePath(`WorkBuddy/Chats/${baseName}.md`);
    let suffix = 2;
    while (this.app.vault.getAbstractFileByPath(path)) {
      path = normalizePath(`WorkBuddy/Chats/${baseName}-${suffix++}.md`);
    }
    const file = await this.app.vault.create(path, buildChatMarkdown(title, selected));
    await this.app.workspace.getLeaf(true).openFile(file);
    new Notice(`已保存 ${selected.length} 条聊天记录：${path}`);
  }

  private openHistory(): void {
    const openTasks = this.tasks.map((task) => ({ task: this.snapshotTask(task), isOpen: true }));
    const closedTasks = this.closedChats.map((task) => ({ task, isOpen: false }));
    new ChatHistoryModal(
      this.app,
      [...openTasks, ...closedTasks].sort((a, b) => b.task.updatedAt - a.task.updatedAt),
      (chat) => this.switchTask(chat.id),
      (chat) => void this.restoreClosedChat(chat),
      (chat) => void this.exportFullTask(chat)
    ).open();
  }

  private async exportFullTask(task: StoredWorkBuddyTask): Promise<void> {
    await this.ensureFolder("WorkBuddy");
    await this.ensureFolder("WorkBuddy/Chats");
    const baseName = sanitizeFileName(task.title + "-完整记录", 80) || "WorkBuddy完整记录";
    let path = normalizePath(`WorkBuddy/Chats/${baseName}.md`);
    let suffix = 2;
    while (this.app.vault.getAbstractFileByPath(path)) {
      path = normalizePath(`WorkBuddy/Chats/${baseName}-${suffix++}.md`);
    }
    const file = await this.app.vault.create(path, buildFullTaskMarkdown(task));
    await this.app.workspace.getLeaf(true).openFile(file);
    new Notice(`已导出完整任务：${path}`);
  }

  private async restoreClosedChat(chat: StoredWorkBuddyTask): Promise<void> {
    if (!canAddWorkBuddyTask(this.tasks.length)) {
      new Notice("请先关闭一个任务页再恢复历史任务");
      return;
    }
    this.closedChats = this.closedChats.filter((item) => item.id !== chat.id);
    const restored = this.tasks.some((task) => task.id === chat.id)
      ? { ...chat, id: "task-" + this.nextTaskId++ }
      : chat;
    await this.addTask(false, restored);
    this.schedulePersist();
    new Notice("已恢复任务：“" + restored.title + "”");
  }

  private snapshotTask(task: WorkBuddyTask): StoredWorkBuddyTask {
    if (task.id === this.activeTaskId && this.inputEl) task.inputDraft = this.inputEl.value;
    return {
      id: task.id,
      title: task.title,
      inputDraft: task.inputDraft,
      attachedPaths: [...task.attachedFiles.keys()],
      contextReferences: [...task.contextReferences.values()].map((reference) => ({ ...reference })),
      messages: task.messages.map(cloneMessage),
      updatedAt: Date.now()
    };
  }

  private schedulePersist(): void {
    if (this.persistTimer !== null) window.clearTimeout(this.persistTimer);
    this.persistTimer = window.setTimeout(() => {
      this.persistTimer = null;
      void this.persistWorkspace();
    }, 350);
  }

  private async persistWorkspace(): Promise<void> {
    const state: WorkBuddyWorkspaceState = {
      activeTaskId: this.activeTaskId,
      nextTaskId: this.nextTaskId,
      tasks: this.tasks.map((task) => this.snapshotTask(task)),
      closedChats: this.closedChats
    };
    await this.plugin.saveWorkspaceState(state);
  }

  private async ensureFolder(path: string): Promise<void> {
    if (!this.app.vault.getAbstractFileByPath(path)) await this.app.vault.createFolder(path);
  }

  private nextMessageId(): string {
    return `message-${Date.now()}-${this.messageSequence++}`;
  }

  private getActiveTask(): WorkBuddyTask | null {
    return this.tasks.find((task) => task.id === this.activeTaskId) ?? null;
  }

  private getSourceView(): MarkdownView | null {
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (active?.file) {
      this.lastMarkdownView = active;
      return active;
    }
    if (this.lastMarkdownView?.file) return this.lastMarkdownView;
    const leaf = this.app.workspace.getLeavesOfType("markdown").find((candidate) =>
      candidate.view instanceof MarkdownView && Boolean(candidate.view.file)
    );
    return leaf?.view instanceof MarkdownView ? leaf.view : null;
  }

  private findViewByPath(path: string): MarkdownView | null {
    for (const task of this.tasks) {
      if (task.selectionSnapshot?.view?.file?.path === path) return task.selectionSnapshot.view;
    }
    if (this.lastMarkdownView?.file?.path === path) return this.lastMarkdownView;
    const leaf = this.app.workspace.getLeavesOfType("markdown").find(
      (candidate) => candidate.view instanceof MarkdownView && candidate.view.file?.path === path
    );
    return leaf?.view instanceof MarkdownView ? leaf.view : null;
  }

  private scrollToBottom(task: WorkBuddyTask): void {
    // 合并同一帧内的重复请求：思考 / 回答的流式 delta 可能一帧来好几个，
    // 逐个触发平滑滚动会互相打断，最终位置反而落后于最新内容。
    if (this.pendingScrolls.has(task.id)) return;
    this.pendingScrolls.add(task.id);
    // 弹出窗口（popout）里全局 requestAnimationFrame 属于别的 window，必须显式走 window.
    window.requestAnimationFrame(() => {
      this.pendingScrolls.delete(task.id);
      task.messagesEl.scrollTo({ top: task.messagesEl.scrollHeight, behavior: "smooth" });
    });
  }

  private applyThemeColor(): void {
    const color = this.plugin.settings.themeColor || DEFAULT_SETTINGS.themeColor;
    // setCssProps 是 Obsidian 推荐的动态样式入口（写 CSS 自定义属性）；
    // 直接赋值 element.style.* 会被审核 lint 判为 no-static-styles-assignment。
    this.containerEl.setCssProps({ "--wb-blue": color });
  }

  private applyDisplaySettings(): void {
    applyThoughtFontSize(this.plugin.settings.thoughtFontSize);
  }

  private openSystemPromptEditor(): void {
    const modal = new Modal(this.app);
    modal.titleEl.setText("常驻指令（人设）");
    modal.contentEl.createEl("p", {
      cls: "workbuddy-modal-desc",
      text: "对所有对话生效。留空则不附加。每次发送时自动拼接到任务前。"
    });
    const textarea = modal.contentEl.createEl("textarea", { cls: "workbuddy-system-prompt-textarea" });
    textarea.value = this.plugin.settings.systemPrompt;
    textarea.rows = 6;
    const actions = modal.contentEl.createDiv({ cls: "workbuddy-modal-actions" });
    const save = actions.createEl("button", { text: "保存", cls: "mod-cta" });
    // 事件处理器必须是「返回 void」的：直接把 async 函数塞进去会让 Promise 无处安放，
    // 审核 lint 会报 no-misused-promises。改写成 `() => void fn()` 显式丢弃 Promise。
    const saveSystemPrompt = async (): Promise<void> => {
      this.plugin.settings.systemPrompt = textarea.value;
      await this.plugin.saveSettings();
      modal.close();
    };
    save.addEventListener("click", () => void saveSystemPrompt());
    const clearSystemPrompt = async (): Promise<void> => {
      textarea.value = "";
      this.plugin.settings.systemPrompt = "";
      await this.plugin.saveSettings();
      modal.close();
    };
    actions.createEl("button", { text: "清空" }).addEventListener("click", () => void clearSystemPrompt());
    modal.open();
  }

  /** 「+」二级菜单：只含「专家」「技能」两项，纯文字无图标 */
  private togglePlusMenu(): void {
    if (!this.plusPopover) return;
    const willShow = this.plusPopover.hidden;
    this.plusPopover.hidden = !willShow;
    if (!willShow) return;
    this.plusPopover.empty();
    // 定位到「+」按钮正上方：水平对齐按钮左缘、垂直贴按钮上缘，均限制在 composer 可视范围内
    const composerEl = this.plusPopover.closest(".workbuddy-composer");
    if (composerEl) {
      const composerRect = composerEl.getBoundingClientRect();
      const btnRect = this.plusButton.getBoundingClientRect();
      const popW = this.plusPopover.offsetWidth;
      const maxLeft = Math.max(4, composerRect.width - popW - 4);
      const left = Math.max(4, Math.min(btnRect.left - composerRect.left, maxLeft));
      this.plusPopover.style.left = `${left}px`;
      // 底边落在按钮上缘之上 6px（bottom 是相对 composer 下缘计算）
      const bottom = Math.max(4, composerRect.bottom - btnRect.top + 6);
      this.plusPopover.style.bottom = `${bottom}px`;
    }
    const expertItem = this.plusPopover.createEl("button", {
      cls: "workbuddy-plus-item",
      text: "专家"
    });
    expertItem.addEventListener("click", (event) => {
      event.stopPropagation();
      this.plusPopover.hidden = true;
      this.openExpertPicker();
    });
    const skillItem = this.plusPopover.createEl("button", {
      cls: "workbuddy-plus-item",
      text: "技能"
    });
    skillItem.addEventListener("click", (event) => {
      event.stopPropagation();
      this.plusPopover.hidden = true;
      this.openSkillPicker();
    });
  }

  /**
   * 专家选择器（方案 A）：扫描 ~/.codebuddy/agents/*.md，选中后把该专家的
   * systemPrompt 正文注入提示词。不走 CLI 的 setConfigOption(agent)——CLI 2.184.0
   * 未实现该 configId 的 set 处理，调用会抛 Unknown config option → Internal error。
   * 专家单选；再次选中已选项 = 取消。
   */
  private openExpertPicker(): void {
    const experts = scanLocalExperts();
    if (experts.length === 0) {
      new Notice("未找到专家。请确认 ~/.codebuddy/agents/*.md 存在（WorkBuddy 自定义专家）。", 6_000);
      return;
    }
    const task = this.getActiveTask();
    const items: SelectorItem[] = experts.map((e) => ({
      id: e.id,
      name: e.name,
      description: e.description,
      badge: task?.activeExpert?.id === e.id ? "已选" : undefined
    }));
    new SelectorModal(this.app, "选择专家（Expert）", items, (picked) => {
      const chosen = experts.find((e) => e.id === picked.id);
      if (!chosen) return;
      const target = this.getActiveTask() ?? task;
      if (!target) return;
      if (target.activeExpert?.id === chosen.id) {
        target.activeExpert = null;
        new Notice(`已取消专家：${chosen.name}`);
      } else {
        target.activeExpert = chosen;
        new Notice(`已选用专家：${chosen.name}（后续每轮以其人格与工作流执行）`);
      }
      this.schedulePersist();
    }, task?.activeExpert?.id).open();
  }

  /** 技能选择器（多选）：扫描本地技能目录，勾选后注入本轮及后续提示词 */
  private openSkillPicker(): void {
    const skills = scanLocalSkills();
    if (skills.length === 0) {
      new Notice("未找到本地技能。请确认 WorkBuddy 桌面端技能目录 ~/.workbuddy/skills 存在。", 6_000);
      return;
    }
    const task = this.getActiveTask();
    const selectedIds = new Set((task?.activeSkills ?? []).map((s) => s.id));
    const items: SelectorItem[] = skills.map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      badge: selectedIds.has(s.id) ? "已选" : undefined
    }));
    new SelectorModal(this.app, "选择技能（Skill·可多选）", items, {
      multiSelect: true,
      selectedIds: [...selectedIds],
      onConfirm: (picked) => {
        const target = this.getActiveTask() ?? task;
        if (!target) return;
        target.activeSkills = picked
          .map((p) => skills.find((s) => s.id === p.id))
          .filter((s): s is LocalSkill => Boolean(s));
        const names = target.activeSkills.map((s) => s.name);
        new Notice(
          names.length
            ? `已选技能（${names.length}）：${names.join("、")}`
            : "已清空技能选择",
          5_000
        );
        this.schedulePersist();
      }
    }).open();
  }

  private toggleQuickActions(): void {
    if (!this.quickActionsPopover) return;
    const willShow = this.quickActionsPopover.hidden;
    this.quickActionsPopover.hidden = !willShow;
    if (willShow) this.renderQuickActionsList();
  }

  private renderQuickActionsList(): void {
    if (!this.quickActionsPopover) return;
    this.quickActionsPopover.empty();
    const builtin = BUILTIN_QUICK_ACTIONS;
    const custom = this.plugin.settings.customQuickActions.filter((a) => a.name.trim() || a.prompt.trim());
    const all: Array<QuickAction & { builtin: boolean }> = [
      ...builtin.map((a) => ({ ...a, builtin: true })),
      ...custom.map((a) => ({ ...a, builtin: false }))
    ];
    if (all.length === 0) {
      this.quickActionsPopover.createDiv({
        cls: "workbuddy-quick-actions-empty",
        text: "暂无指令，去设置添加自定义项。"
      });
    }
    for (const action of all) {
      const item = this.quickActionsPopover.createEl("button", {
        cls: "workbuddy-quick-actions-item" + (action.builtin ? " is-builtin" : " is-custom"),
        attr: { title: action.prompt }
      });
      item.createSpan({ cls: "workbuddy-quick-actions-label", text: action.name });
      if (!action.builtin) {
        item.createSpan({ cls: "workbuddy-quick-actions-tag", text: "自定义" });
      }
      item.addEventListener("click", () => {
        this.quickActionsPopover.hidden = true;
        void this.runQuickAction(action.prompt, true);
      });
    }
    const manage = this.quickActionsPopover.createEl("button", {
      cls: "workbuddy-quick-actions-manage",
      text: "管理自定义指令…"
    });
    manage.addEventListener("click", () => {
      this.quickActionsPopover.hidden = true;
      const appAny = this.app as unknown as {
        setting?: { open: () => void; openTabById: (id: string) => void };
        commands?: { executeCommandById: (id: string) => void };
      };
      if (appAny.setting) {
        try {
          appAny.setting.open();
          appAny.setting.openTabById(this.plugin.manifest.id);
          return;
        } catch {
          /* fall through to command */
        }
      }
      appAny.commands?.executeCommandById("app:open-settings");
    });
  }

  public async runQuickAction(prompt: string, withSelection: boolean): Promise<void> {
    if (this.tasks.length === 0) await this.addTask(false);
    const task = this.getActiveTask();
    if (!task) return;
    let finalInput = prompt;
    if (withSelection) {
      const view = this.lastMarkdownView;
      const sel = view?.editor?.getSelection().trim() ?? "";
      if (sel) finalInput = `${prompt}\n\n引用内容：\n${sel}`;
    }
    this.inputEl.value = finalInput;
    task.inputDraft = finalInput;
    await this.send();
  }

  private refreshModelSelector(): void {
    if (!this.modelSelectEl) return;
    const task = this.getActiveTask();
    const modelOption = task?.configOptions.find((opt) => opt.category === "model" && opt.options.length > 0);
    this.modelSelectEl.empty();
    // 始终显示：即便 configOptions 还没到达也给一个占位选项，让用户看到模型选择入口
    this.modelSelectWrap.hidden = false;

    if (!modelOption) {
      this.modelSelectEl.disabled = true;
      const placeholder = this.modelSelectorPlaceholder(task);
      this.modelSelectEl.createEl("option", { text: placeholder.text, value: "" });
      this.modelSelectWrap.title = placeholder.title;
      this.modelSelectEl.dataset.configId = "";
      this.fitModelSelectWidth();
      return;
    }

    this.modelSelectEl.disabled = false;
    this.modelSelectWrap.title = "切换 WorkBuddy 模型";
    // 默认选中 Auto（与 WorkBuddy 内的 auto 模式对齐），用户手动选过则尊重其选择
    const preferred = task?.modelChoice ?? "auto";
    const autoOption = modelOption.options.find((option) => option.value.toLowerCase() === "auto");
    const autoValue = autoOption?.value ?? "auto";
    const preferredValue =
      preferred.toLowerCase() === "auto"
        ? autoValue
        : modelOption.options.some((option) => option.value === preferred)
          ? preferred
          : autoValue;
    // CLI 不带 auto 选项时顶部补一个
    if (!autoOption) {
      this.modelSelectEl.createEl("option", {
        text: "Auto",
        value: "auto",
        attr: preferredValue === "auto" ? { selected: "true" } : undefined
      });
    }
    // CLI 偶尔会返回重复项（同名 Hy3 对应两个完全不同的 value），按 lowercase value + name 双键去重
    const seenKeys = new Set<string>(autoOption ? [] : ["auto"]);
    const seenNames = new Set<string>(autoOption ? [] : ["auto"]);
    for (const option of modelOption.options) {
      const dedupeKey = option.value.toLowerCase();
      const nameKey = option.name.trim().toLowerCase();
      if (seenKeys.has(dedupeKey) || seenNames.has(nameKey)) continue;
      seenKeys.add(dedupeKey);
      seenNames.add(nameKey);
      this.modelSelectEl.createEl("option", {
        text: option.value.toLowerCase() === "auto" ? "Auto" : option.name,
        value: option.value,
        attr: option.value === preferredValue ? { selected: "true" } : undefined
      });
    }
    this.modelSelectEl.dataset.configId = modelOption.id;
    this.fitModelSelectWidth();
    // 用户没手动选过、而 CLI 当前值不是 auto 时，静默把会话切到 auto，让实际模型与显示一致
    if (!task?.modelChoice && modelOption.currentValue.toLowerCase() !== autoValue.toLowerCase() && task) {
      void task.runtime.setConfigOption(modelOption.id, autoValue, true);
    }
  }

  private modelSelectorPlaceholder(task: WorkBuddyTask | null): { text: string; title: string } {
    if (!task) return { text: "Auto", title: "暂无任务" };
    switch (task.status) {
      case "connecting":
        return { text: "连接中…", title: "WorkBuddy 正在连接，加载模型列表" };
      case "error":
        return { text: "连接失败", title: "WorkBuddy 连接失败，发送消息时会自动重试" };
      case "disconnected":
        return { text: "Auto", title: "默认自动选择模型；首次发送时会自动连接 WorkBuddy 并加载模型列表" };
      default:
        return { text: "Auto", title: "默认自动选择模型；WorkBuddy 模型列表加载中" };
    }
  }

  /**
   * 按当前选中的模型名调整下拉宽度：长名字能完整显示，并顺势把右侧的
   * 「@ 资料 / 关联资料」推过去；名字短时回落到 CSS 的 min-width。
   * 用离屏 span 按 select 的实际计算字体量文字 —— 比 canvas measureText 更贴近真实排版，
   * 而且即便字体串没解析出来，span 也会继承界面字体（与 select 同源），不会量偏。
   */
  private fitModelSelectWidth(): void {
    const select = this.modelSelectEl;
    if (!select) return;
    const label = (select.selectedOptions[0] ?? select.options[0])?.textContent?.trim() ?? "";
    // 悬停时用原生 tooltip 兜底：即便触及 240px 上限被裁，也能看全名字
    select.title = label;
    if (!label) {
      // 清掉实测宽度，回落到 styles.css 里的 min-width
      select.setCssProps({ [MODEL_SELECT_WIDTH_VAR]: "" });
      return;
    }
    const textWidth = measureTextWidth(label, window.getComputedStyle(select).font);
    // 宽度走 CSS 自定义属性（styles.css: `width: var(--wb-model-select-width, auto)`）：
    // 直接写 select.style.width 会被审核 lint 判为 no-static-styles-assignment。
    select.setCssProps({ [MODEL_SELECT_WIDTH_VAR]: `${computeModelSelectWidth(textWidth)}px` });
  }

  private async onModelChange(): Promise<void> {
    const task = this.getActiveTask();
    const configId = this.modelSelectEl.dataset.configId;
    if (!task || !configId) return;
    const value = this.modelSelectEl.value;
    if (!value) return;
    task.modelChoice = value;
    await task.runtime.setConfigOption(configId, value);
    this.fitModelSelectWidth();
  }

  private handleImagePaste(event: ClipboardEvent): void {
    const files = event.clipboardData?.files;
    if (!files || files.length === 0) return;
    const task = this.getActiveTask();
    if (!task) return;
    let handled = false;
    for (const file of Array.from(files)) {
      if (file.type.startsWith("image/")) {
        if (!handled) event.preventDefault();
        handled = true;
        void this.addPendingImage(task, file);
      }
    }
  }

  private handleImageDrop(event: DragEvent): void {
    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) return;
    const images = Array.from(files).filter((file) => file.type.startsWith("image/"));
    if (images.length === 0) return;
    event.preventDefault();
    const task = this.getActiveTask();
    if (!task) return;
    for (const file of images) void this.addPendingImage(task, file);
  }

  private async addPendingImage(task: WorkBuddyTask, file: File): Promise<void> {
    try {
      const data = await readImageAsBase64(file);
      task.pendingImages.push({ data, mimeType: file.type, name: file.name });
      this.renderImagePreview(task);
    } catch {
      new Notice("无法读取图片：" + file.name, 6_000);
    }
  }

  private renderImagePreview(task: WorkBuddyTask): void {
    if (!this.imagePreviewEl) return;
    this.imagePreviewEl.empty();
    if (task.pendingImages.length === 0) {
      this.imagePreviewEl.hidden = true;
      return;
    }
    this.imagePreviewEl.hidden = false;
    for (let index = 0; index < task.pendingImages.length; index++) {
      const image = task.pendingImages[index]!;
      const chip = this.imagePreviewEl.createDiv({ cls: "workbuddy-image-chip" });
      const img = chip.createEl("img", { attr: { src: `data:${image.mimeType};base64,${image.data}`, alt: image.name ?? "图片" } });
      img.loading = "lazy";
      const remove = chip.createEl("button", { text: "×", cls: "workbuddy-image-remove", attr: { "aria-label": "移除图片" } });
      const currentIndex = index;
      remove.addEventListener("click", () => {
        task.pendingImages.splice(currentIndex, 1);
        this.renderImagePreview(task);
      });
    }
  }

  private linkifyVaultFiles(body: HTMLElement): void {
    const files = this.app.vault.getFiles();
    if (files.length === 0) return;
    const byName = new Map<string, string[]>();
    for (const file of files) {
      const list = byName.get(file.name) ?? [];
      list.push(file.path);
      byName.set(file.name, list);
    }
    const names = [...byName.keys()].filter((name) => name.length >= 3).sort((a, b) => b.length - a.length);
    if (names.length === 0) return;
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (parent.closest("a, code, pre, .workbuddy-source-link, .workbuddy-inline-file-link")) return NodeFilter.FILTER_REJECT;
        return node.nodeValue && node.nodeValue.trim().length >= 3 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    const targets: Array<{ node: Text; name: string }> = [];
    let current = walker.nextNode();
    while (current) {
      if (current.nodeType === Node.TEXT_NODE) {
        const textNode = current as Text;
        for (const name of names) {
          if (textNode.nodeValue && textNode.nodeValue.includes(name)) {
            targets.push({ node: textNode, name });
            break;
          }
        }
      }
      current = walker.nextNode();
    }
    for (const { node, name } of targets) {
      const value = node.nodeValue ?? "";
      const paths = byName.get(name) ?? [];
      const fragment = createFragment();
      let lastIndex = 0;
      const lower = value.toLowerCase();
      const needle = name.toLowerCase();
      let pos = lower.indexOf(needle);
      while (pos !== -1) {
        if (pos > lastIndex) fragment.appendChild(document.createTextNode(value.slice(lastIndex, pos)));
        const link = createEl("a");
        link.textContent = name;
        link.className = "workbuddy-inline-file-link internal-link";
        link.setAttribute("href", "#");
        const targetPath = paths[0]!;
        link.addEventListener("click", (event) => {
          event.preventDefault();
          void this.openVaultPath(targetPath);
        });
        fragment.appendChild(link);
        lastIndex = pos + name.length;
        pos = lower.indexOf(needle, lastIndex);
      }
      if (lastIndex < value.length) fragment.appendChild(document.createTextNode(value.slice(lastIndex)));
      node.parentNode?.replaceChild(fragment, node);
    }
  }
}

/** 判断节点是否落在 root 内。选区的 anchor/focus 可能是文本节点，需要先归一到元素 */
function isNodeInside(node: Node | null | undefined, root: HTMLElement | null): boolean {
  if (!node || !root) return false;
  // 弹窗场景下 Element 构造器可能来自另一个 window，instanceOf 是 Obsidian 的跨窗口安全写法
  const el = node.instanceOf(Element) ? node : node.parentElement;
  return Boolean(el && root.contains(el));
}

/**
 * 取「落在 root 内的原生选区文本」。
 * 只要 anchor 或 focus 有一端在 root 内就算命中——反向拖选时 anchor 会在外侧。
 * 返回空串表示当前没有选中这段内容（未选中 / 已折叠 / 选的是别处）。
 */
function selectionWithin(sel: Selection | null, root: HTMLElement | null): string {
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed || !root) return "";
  if (!isNodeInside(sel.anchorNode, root) && !isNodeInside(sel.focusNode, root)) return "";
  return sel.toString();
}

function uniqueViews(views: Array<MarkdownView | null>): MarkdownView[] {
  return [...new Set(views.filter((view): view is MarkdownView => Boolean(view)))];
}

function serializeSelection(selection: SelectionSnapshot | null): StoredSelection | undefined {
  if (!selection) return undefined;
  return {
    path: selection.path,
    text: selection.text,
    from: selection.from ? { ...selection.from } : undefined,
    to: selection.to ? { ...selection.to } : undefined
  };
}

function cloneMessage(message: StoredChatMessage): StoredChatMessage {
  return {
    ...message,
    selection: message.selection
      ? {
          ...message.selection,
          from: message.selection.from ? { ...message.selection.from } : undefined,
          to: message.selection.to ? { ...message.selection.to } : undefined
        }
      : undefined,
    sources: message.sources?.map((source) => ({ ...source })),
    toolActivities: message.toolActivities?.map((activity) => ({ ...activity }))
  };
}

function buildHistoryContext(messages: StoredChatMessage[], maxChars = 12_000): string {
  const chunks: string[] = [];
  let length = 0;
  for (const message of [...messages].reverse()) {
    const chunk = `${message.role === "user" ? "用户" : "WorkBuddy"}：${message.text}`;
    if (length + chunk.length > maxChars && chunks.length > 0) break;
    chunks.unshift(chunk.slice(0, Math.max(0, maxChars - length)));
    length += chunk.length;
  }
  return chunks.join("\n\n");
}

function contextReferenceLabel(reference: StoredContextReference): string {
  if (reference.kind === "folder") return `文件夹 · ${reference.path ?? reference.label}`;
  if (reference.kind === "tag") return `标签 · ${reference.tag ?? reference.label}`;
  return `标题 · ${reference.path ?? ""}#${reference.heading ?? reference.label}`;
}

function readError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface WorkBuddyNativeDialog {
  showOpenDialog(options: {
    title: string;
    buttonLabel: string;
    properties: Array<"openFile" | "multiSelections">;
  }): Promise<{ canceled: boolean; filePaths: string[] }>;
}

/** Electron 注入在渲染进程 window 上的 CommonJS require */
type NodeRequireFn = (id: string) => unknown;

function getElectronDialog(): WorkBuddyNativeDialog | null {
  try {
    // 不能写 `require("electron")`：审核 lint 的 @typescript-eslint/no-require-imports
    // 会直接判错。改从 window 上取 Electron 注入的 require，行为完全一致。
    const nodeRequire = (window as Window & { require?: NodeRequireFn }).require;
    if (typeof nodeRequire !== "function") return null;
    const electron = nodeRequire("electron") as {
      dialog?: WorkBuddyNativeDialog;
      remote?: { dialog?: WorkBuddyNativeDialog };
    };
    return electron.dialog ?? electron.remote?.dialog ?? null;
  } catch {
    return null;
  }
}

function readImageAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== "string") {
        reject(new Error("无法读取图片"));
        return;
      }
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}
