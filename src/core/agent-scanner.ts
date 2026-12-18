import { readdirSync, readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** 一个本地专家（CLI 自定义 agent）的最小元信息 + 正文 */
export interface LocalExpert {
  /** 文件名（不含 .md），也是 CLI 的 subagent_type 标识 */
  id: string;
  /** frontmatter.name，缺省用 id */
  name: string;
  /** frontmatter.description，列表展示用 */
  description: string;
  /** frontmatter 之后的正文 = 该专家的 systemPrompt */
  systemPrompt: string;
  /** agent .md 绝对路径 */
  path: string;
}

/**
 * 团队团员是给主理人用 subagent_type 派单的 subagent，
 * 方案 A（提示词注入）下单独选中它们没有意义，且会干扰主专家列表，故过滤。
 * 三个主专家：research-paper-expert / light-rd-expert / research-paper-team。
 */
const TEAM_MEMBER_PREFIXES = ["rpt-"];

function isTeamMember(id: string): boolean {
  return TEAM_MEMBER_PREFIXES.some((prefix) => id.startsWith(prefix));
}

/**
 * 扫描 CLI 自定义 agent 目录 ~/.codebuddy/agents/*.md。
 * 只读取 frontmatter（name/description）与正文，不对正文做任何改写。
 */
export function scanLocalExperts(): LocalExpert[] {
  const dir = join(homedir(), ".codebuddy", "agents");
  if (!existsSync(dir)) return [];
  let files: string[];
  try {
    files = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".md"))
      .map((e) => e.name);
  } catch {
    return [];
  }
  const experts: LocalExpert[] = [];
  for (const file of files) {
    const id = file.replace(/\.md$/i, "");
    if (isTeamMember(id)) continue;
    const path = join(dir, file);
    const parsed = parseAgentMd(path);
    if (!parsed) continue;
    experts.push({
      id,
      name: parsed.name || id,
      description: parsed.description,
      systemPrompt: parsed.systemPrompt,
      path
    });
  }
  experts.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  return experts;
}

/** 解析 agent md：拆出 frontmatter 的 name/description 与其后的 systemPrompt 正文 */
function parseAgentMd(
  filePath: string
): { name: string; description: string; systemPrompt: string } | null {
  try {
    const text = readFileSync(filePath, "utf8");
    const normalized = text.replace(/^\uFEFF/, "");
    if (!normalized.startsWith("---")) return null;
    const end = normalized.indexOf("\n---", 3);
    if (end < 0) return null;
    const fm = normalized.slice(3, end);
    let name = "";
    let description = "";
    for (const line of fm.split(/\r?\n/)) {
      const m = /^\s*(name|description)\s*:\s*(.*)$/.exec(line);
      if (!m || !m[2]) continue;
      let value = m[2].trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (m[1] === "name") name = value;
      else description = value;
    }
    const systemPrompt = normalized.slice(end + 4).trim();
    return { name, description, systemPrompt };
  } catch {
    return null;
  }
}

/**
 * 构造专家注入指令：把专家的 systemPrompt 正文交给当前会话，
 * 让模型以该专家身份/工作流执行。绕开 CLI 不支持的 setConfigOption(agent)。
 */
export function buildExpertInstruction(expert: LocalExpert): string {
  const lines = [
    `本轮起，请以如下专家的身份与工作流执行所有任务，严格遵循其人格定义、铁律与流程，直到用户切换或取消该专家。`,
    `专家名称：${expert.name}（标识：${expert.id}）`,
    "===== 专家 systemPrompt 正文开始 =====",
    expert.systemPrompt,
    "===== 专家 systemPrompt 正文结束 =====",
    "若上述正文要求通过 Skill 工具按名调用某些技能，请照其宣告执行；技能正文由 Skill 工具按需加载。",
    "专家正文与本轮用户指令冲突时，以用户本轮明确指令为准，但仍保持该专家的专业口径与质量门禁。"
  ];
  return lines.join("\n");
}
