import { readdirSync, readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** 一个本地技能的最小元信息（取自 SKILL.md 的 YAML frontmatter） */
export interface LocalSkill {
  /** 目录名，也是 CLI Skill 工具的调用标识 */
  id: string;
  /** frontmatter.name，缺省时用 id */
  name: string;
  /** frontmatter.description，用于列表展示与语义提示 */
  description: string;
  /** SKILL.md 绝对路径 */
  path: string;
}

/**
 * 扫描 WorkBuddy 桌面端共用的技能目录。
 * 优先级：settings 指定的额外目录 > ~/.workbuddy/skills > ~/.codebuddy/skills。
 * 只读 frontmatter，不加载正文——正文由 CLI 的 Skill 工具在会话内按需加载。
 */
export function scanLocalSkills(extraDirs: string[] = []): LocalSkill[] {
  const home = homedir();
  const dirs = [
    ...extraDirs.map((d) => d.trim()).filter(Boolean),
    join(home, ".workbuddy", "skills"),
    join(home, ".codebuddy", "skills")
  ];
  const seen = new Set<string>();
  const skills: LocalSkill[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      continue;
    }
    for (const id of entries) {
      if (seen.has(id)) continue;
      const skillMd = join(dir, id, "SKILL.md");
      if (!existsSync(skillMd)) continue;
      const parsed = parseFrontmatter(skillMd);
      seen.add(id);
      skills.push({
        id,
        name: parsed.name || id,
        description: parsed.description || "",
        path: skillMd
      });
    }
  }
  skills.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  return skills;
}

/** 极简 YAML frontmatter 解析：只取顶层 name/description，支持单引号/双引号/无引号 */
function parseFrontmatter(filePath: string): { name: string; description: string } {
  const empty = { name: "", description: "" };
  try {
    const text = readFileSync(filePath, "utf8");
    if (!text.startsWith("---")) return empty;
    const end = text.indexOf("\n---", 3);
    if (end < 0) return empty;
    const fm = text.slice(3, end);
    const result = { ...empty };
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
      // YAML 折叠标量（>- / > / |）后续行不解析，仅取首行占位
      if (value === ">" || value === "|-" || value === "|") value = "";
      if (m[1] === "name") result.name = value;
      else result.description = value;
    }
    return result;
  } catch {
    return empty;
  }
}

/**
 * 构造技能注入指令：告诉 CLI 本轮显式使用某技能。
 * 依赖 CLI 的渐进式披露机制——模型看到技能名后会经 Skill 工具加载正文。
 */
export function buildSkillInstruction(skill: LocalSkill): string {
  const lines = [
    "本轮请显式使用以下 WorkBuddy 技能来完成任务，遵循其 SKILL.md 定义的工作流与规则：",
    `技能名称：${skill.name}（标识：${skill.id}）`
  ];
  if (skill.description) lines.push(`技能用途：${skill.description}`);
  lines.push(`技能定义文件：${skill.path}`);
  lines.push(
    "若当前会话的 REPL 提供 Skill 工具，请通过 await Skill({ skill: \"" + skill.id + "\" }) 加载该技能正文后执行；",
    "若无 Skill 工具但技能目录可读，请读取上述 SKILL.md 及其引用的 references/ 文件后，严格按其工作流执行。"
  );
  return lines.join("\n");
}
