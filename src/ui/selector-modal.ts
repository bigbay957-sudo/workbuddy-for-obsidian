import { Modal, type App } from "obsidian";

/** 选择器的一行数据 */
export interface SelectorItem {
  id: string;
  name: string;
  description: string;
  /** 行尾标签，如「当前」「技能」 */
  badge?: string;
}

export interface SelectorOptions {
  /** 多选模式：点行切换勾选、不自动关闭；底部显示确定按钮 */
  multiSelect?: boolean;
  /** 多选模式下初始勾选的 id 集合 */
  selectedIds?: string[];
  /** 单选回调（保持原行为） */
  onPick?: (item: SelectorItem) => void;
  /** 多选回调：确定时一次性返回所有勾选行 */
  onConfirm?: (items: SelectorItem[]) => void;
  /** 单选模式下当前项 id（用于显示「当前」标签） */
  currentId?: string;
}

/**
 * 通用可搜索、可滚动选择器弹窗。
 * 专家与技能列表共用：顶部搜索框 + 过滤后的条目列表 + 滚动。
 * 支持单选（点即选、立即关闭）与多选（勾选 + 确定）两种模式。
 */
export class SelectorModal extends Modal {
  private query = "";
  private listEl!: HTMLElement;
  private emptyEl!: HTMLElement;
  private filtered: SelectorItem[] = [];
  private checked: Set<string>;

  constructor(
    app: App,
    private readonly titleText: string,
    private readonly items: SelectorItem[],
    onPickOrOptions: ((item: SelectorItem) => void) | SelectorOptions = {},
    private readonly legacyCurrentId?: string
  ) {
    super(app);
    // 兼容旧调用：第 4 参为函数 = 单选；为对象 = 新选项
    if (typeof onPickOrOptions === "function") {
      this.opts = { onPick: onPickOrOptions, currentId: legacyCurrentId };
    } else {
      this.opts = onPickOrOptions;
    }
    this.checked = new Set(this.opts.selectedIds ?? []);
  }

  private readonly opts: SelectorOptions;

  private get multi(): boolean {
    return this.opts.multiSelect === true;
  }

  onOpen(): void {
    this.modalEl.addClass("workbuddy-selector-modal");
    this.titleEl.setText(this.titleText);

    const searchWrap = this.contentEl.createDiv({ cls: "workbuddy-selector-search" });
    const input = searchWrap.createEl("input", {
      type: "text",
      cls: "workbuddy-selector-input",
      attr: { placeholder: "搜索名称或描述…", autocomplete: "off", spellcheck: "false" }
    });
    input.addEventListener("input", () => {
      this.query = input.value.trim().toLowerCase();
      this.renderList();
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && this.filtered.length > 0) {
        event.preventDefault();
        const first = this.filtered[0];
        if (!first) return;
        if (this.multi) {
          this.toggle(first.id);
          this.renderList();
        } else {
          this.pick(first);
        }
      }
    });

    this.listEl = this.contentEl.createDiv({ cls: "workbuddy-selector-list" });
    this.emptyEl = this.contentEl.createDiv({
      cls: "workbuddy-empty-hint",
      text: "没有匹配的条目。"
    });
    this.emptyEl.hidden = true;

    this.renderList();

    if (this.multi) {
      const footer = this.contentEl.createDiv({ cls: "workbuddy-selector-footer" });
      const countEl = footer.createSpan({ cls: "workbuddy-selector-count" });
      const updateCount = () => countEl.setText(`已选 ${this.checked.size} 项`);
      updateCount();
      this.updateCountFn = updateCount;
      const cancel = footer.createEl("button", { text: "取消" });
      cancel.addEventListener("click", () => this.close());
      const confirm = footer.createEl("button", { text: "确定", cls: "mod-cta" });
      confirm.addEventListener("click", () => this.confirm());
    }

    window.setTimeout(() => input.focus(), 0);
  }

  private updateCountFn: (() => void) | null = null;

  private renderList(): void {
    this.listEl.empty();
    this.filtered = this.items.filter((item) => {
      if (!this.query) return true;
      return (
        item.name.toLowerCase().includes(this.query) ||
        item.id.toLowerCase().includes(this.query) ||
        (item.description || "").toLowerCase().includes(this.query)
      );
    });
    this.emptyEl.hidden = this.filtered.length > 0;
    for (const item of this.filtered) {
      const row = this.listEl.createEl("button", {
        cls: "workbuddy-selector-item" + (this.multi && this.checked.has(item.id) ? " is-checked" : "")
      });
      const head = row.createDiv({ cls: "workbuddy-selector-item-head" });
      if (this.multi) {
        const box = head.createSpan({ cls: "workbuddy-selector-checkbox" });
        box.setText(this.checked.has(item.id) ? "✓" : "");
      }
      head.createSpan({ cls: "workbuddy-selector-name", text: item.name });
      if (!this.multi && item.badge) {
        head.createSpan({ cls: "workbuddy-selector-badge", text: item.badge });
      } else if (!this.multi && item.id === this.opts.currentId) {
        head.createSpan({ cls: "workbuddy-selector-badge", text: "当前" });
      }
      if (item.description) {
        row.createDiv({ cls: "workbuddy-selector-desc", text: item.description });
      }
      row.createDiv({ cls: "workbuddy-selector-id", text: item.id });
      row.addEventListener("click", () => {
        if (this.multi) {
          this.toggle(item.id);
          this.renderList();
        } else {
          this.pick(item);
        }
      });
    }
  }

  private toggle(id: string): void {
    if (this.checked.has(id)) this.checked.delete(id);
    else this.checked.add(id);
    this.updateCountFn?.();
  }

  private pick(item: SelectorItem): void {
    this.close();
    this.opts.onPick?.(item);
  }

  private confirm(): void {
    const selected = this.items.filter((item) => this.checked.has(item.id));
    this.close();
    this.opts.onConfirm?.(selected);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
