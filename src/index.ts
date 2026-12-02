// dsh-skill-audit — 技能审核的自动触发器（host 层执行，不经 ctx.shell，因此不受沙箱限制）。
//
// 为什么必须是插件，而不是 hooks 桥接：
//   @deepseek-ai/dsh-hooks-claude-code 通过 `ctx.shell` 运行钩子命令。当宿主没有可用的沙箱
//   runner 时（执行器按设计 fail-closed、绝不静默降级，表现为 `SANDBOX_UNAVAILABLE`），钩子
//   命令根本无法启动 —— 钩子配置配得再对也没用。本插件在 harness 进程内用 `ctx.subprocess`
//   （host 层）直接跑审核脚本，绕开该限制；这也是官方对"没有 Claude Code 对应物的定制行为"
//   给出的推荐形态。
//
// 两条通道：
//   1) `tools/post-execute` 自动触发（写入**之后**，审的是新内容）：
//        · write / edit 命中 <DSH_HOME>/skills/<技能>/ → 只审该技能
//        · 调用形态为「整批改写」的工具（参数 mode 为 restore / backup）→ 全量（整批覆盖 / 入库前）
//        · pwsh 等 shell，命令行同时含 skills 与写操作迹象 → 全量
//   2) `skill_audit` 工具 —— agent 可主动定向或全量审核。
//
// 审核逻辑不在本插件内（单一真源），按优先级三选一：
//   1) config.auditScript（显式；指定了却不存在 → 直接报错，不静默回落）
//   2) 用户态技能 <DSH_HOME>/skills/skill-audit/scripts/audit-skills.ps1 —— 可选覆盖位
//   3) 包内 <pkg>/skill/scripts/audit-skills.ps1 —— 随版本发布的真源
//
// 分层（2026-09-17 定）：**常改的**与**不常改的**分开住，各自只有一个真源。
//   · 技能正文（边界、触发规则、判据表、豁免与扩展点契约）+ **判据引擎** → 都在**包内**：
//     正文由运行时注册提供，引擎即包内那份脚本。开发态（把本包 link 进 profile）下改它们
//     立即生效，但要发版才对他人生效——**因此不再有"包内 vs 技能根"两份引擎可以分叉**。
//   · 机器专属规则 → **本地**扩展技能的 audit_extension（改完即生效，永远不必发版）。
// 注意包内引擎与技能正文**在不同时机生效**：引擎是每次审核现读的文件（改完即生效，不必重启），
// 而技能正文只在插件启动注册时读一次（改完要重启 dsh）。
// 用户态那一档仍然保留：某台机器若想用自己的引擎（或想覆盖包内判据），放一份在那即可；
// 若放的是**完整技能**（含 SKILL.md），则连注册都让位——层级是 project > runtime > user，
// 无条件注册会遮蔽它（硬约束，见 registerFallbackSkill）。
// 引擎缺失时工具报明确错误、自动触发静默跳过（不打扰正常写文件）。

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
// 类型侧引入 subprocess 服务声明（扩展 Context.subprocess 类型；编译时擦除）
import type {} from '@deepseek-ai/dsh-subprocess'
import { evaluateEditGuard, sessionIdOf } from './edit-guard.js'
import type { EditGuardConfig } from './edit-guard.js'

// Plugin display name, shown in loader diagnostics.
export const name = 'tool-skill-audit'

// 'skills' 必须在 inject 里声明，**不能靠"读了再判空"**：cordis 对未在 inject 声明过的
// 服务属性直接抛错，而不是返回 undefined（报错形如
// `cannot get property "skills" without inject` → `plugin tree failed to load`，
// 即整个插件装载失败、进程起不来），
// 于是 registerFallbackSkill 里 `skills === undefined` 的兜底根本到不了。
// 代价：cordis 4 的 inject 只有**必需**语义（没有 required/optional 之分），本插件会等
// skills 服务就绪才 apply。本项目里无风险——skills 由 `@deepseek-ai/dsh-base` 提供
// （实测 web / headless 两个 profile 都基于它），而本 bundle 排在 bundles 末尾。
// 备选：cordis 另有 `ctx.get('skills')`，它**不需要 inject**、未提供时返回 undefined；
// 若将来要让"审核为主、注册技能为辅"彻底解耦（审核不因注册失败而受累），改用它才是正解。
export const inject = ['tools', 'subprocess', 'skills']

const SKILL_NAME = 'skill-audit'
const ENGINE_RELATIVE = join('scripts', 'audit-skills.ps1')
const BUNDLED_SKILL_DIRNAME = 'skill'

const POWERSHELL =
  process.platform === 'win32'
    ? 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    : 'pwsh'

const RAW_OUTPUT_MAX_BYTES = 4 * 1024 * 1024 // 全量审核的 JSON 报告可达数十 KB，留足余量
const STDERR_MAX_BYTES = 256 * 1024
const GRACE_MS = 3000
const DEFAULT_TIMEOUT_MS = 120000
const DEFAULT_MAX_CONTEXT_CHARS = 2000
/** 自动备份去抖（写入连续发生时的合并窗口）。 */
const DEFAULT_AUTO_BACKUP_DEBOUNCE_MS = 10000
/** 包内/用户态执行器脚本文件名（与 skill/scripts 下一致）。 */
const AUTO_BACKUP_SCRIPT_NAME = 'auto-backup-skills.ps1'

export interface SkillAuditConfig {
  /**
   * 审核脚本路径。**显式指定且不存在时报错，不静默回落**。
   * 缺省按 用户态技能 → 包内 的顺序自动解析（见 resolveEngine）。
   */
  auditScript?: string
  /** 技能根目录；缺省 <DSH_HOME>/skills。 */
  skillsRoot?: string
  /** 关闭 write/edit 后的自动审核（工具仍可用）。缺省 true。 */
  autoAudit?: boolean
  /** PowerShell 可执行文件路径；缺省 Windows 内置 powershell.exe，其它平台 pwsh。 */
  powershell?: string
  /** 单次审核超时（毫秒）。缺省 120000。 */
  timeoutMs?: number
  /** 回传给模型的上下文字符上限。缺省 2000。 */
  maxContextChars?: number
  /**
   * 额外把哪些工具视为「整批改写技能目录」（触发全量审核）。
   * **缺省为空**：通用规则已覆盖 `mode` 为 restore / backup 的调用形态，因此本插件
   * **不绑定任何具体备份插件**。只有当你所用工具的"模式"参数不叫 `mode`、或取值不在这两个词里时，
   * 才需要在这里补上工具名。
   */
  fullAuditTools?: string[]
  /**
   * 审核通过后**自动备份**：把 live 技能同步进备份仓并提交（默认不做，行为不变）。
   * 配了对象即启用；`failure` 场景（fail ≠ 0）绝不入库。
   */
  autoBackup?: AutoBackupConfig | false
  /**
   * 技能编辑的**会话级并发门**（2026-12-02 用户裁定后并入本插件）。
   * 配了对象即启用；`false` 关闭。规则：TMP 目录改不受限；写技能目录必须由本会话持该技能锁；
   * 删 PAUSE 需至少持有一把技能锁；删锁文件只能删自己的。
   */
  editGuard?: EditGuardConfig | false
}

/**
 * 自动备份配置。执行器是一个一次性 PowerShell 脚本（跑完即退出，**不是常驻进程**）：
 * 它扫 live 技能根与备份仓的差异 → 复制 → 调 commit-repo.ps1 提交（闸门 E/F 照常生效）。
 * 插件只负责"审核通过后、去抖到点触发它一次"。
 */
export interface AutoBackupConfig {
  /** 显式关闭。缺省 true。 */
  enabled?: boolean
  /** 备份仓工作副本根；缺省由执行器自行现测（环境变量 / 活动 profile 的 patch 配置）。 */
  repoDir?: string
  /**
   * 执行器脚本路径。缺省依次尝试：
   * ① 包内 `skill/scripts/auto-backup-skills.ps1`（随 npm 包发布）
   * ② `<skillsRoot>/skill-audit-ops/scripts/auto-backup-skills.ps1`（用户态覆盖位）
   */
  scriptPath?: string
  /** 去抖毫秒数（写文件事件连续触发时合并成一次），缺省 10000。 */
  debounceMs?: number
  /** 是否推送远端；缺省 true（跟随执行器默认）。 */
  push?: boolean
}

interface Finding {
  code: string
  level: string
  message: string
  file?: string
}

interface SkillResult {
  skill: string
  status: string
  fails: number
  warns: number
  scripts: number
  findings: Finding[]
}

interface AuditReport {
  auditedAt?: string
  skillsRoot?: string
  fail?: number
  warn?: number
  results?: SkillResult[]
}

interface RunOutcome {
  exitCode: number
  stdout: string
  stderr: string
}

interface Plan {
  /** null = 全量审核 */
  skills: string[] | null
  scope: string
}

function dshHome(): string {
  if (process.env.DSH_HOME) return process.env.DSH_HOME
  const home = process.env.USERPROFILE ?? process.env.HOME ?? '.'
  return join(home, '.dsh')
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

// —— 引擎与技能的定位（插件自带回退副本，使"装了就能用"）——
//
// 引擎三个来源，优先级从高到低：
//   1. config.auditScript —— 显式指定。**指定了却不存在则不静默回落**：显式意图优先于便利，
//      悄悄换一个引擎跑会让"我明明指了路径"变成难以察觉的错。
//   2. 用户态技能 <skillsRoot>/skill-audit/scripts/audit-skills.ps1 —— 可选覆盖位（默认不存在）。
//   3. 包内 <pkg>/skill/scripts/audit-skills.ps1 —— **真源**，随插件版本发布。
// 真源为什么在包内（2026-09-17 定位）：引擎与技能正文是同一份发布单元，放进包就**只有一份**，
// 不会再出现"改了一处、另一处还是旧的"这种静默分叉；而开发态下"改完即生效"照样成立——把本包
// link 进 profile 时，包内那份就在项目目录里。代价是改动要发版才对他人成立；新机引导时插件
// 尚未安装、故 restore 收尾无从审核（同步脚本已按此降级为跳过）。分层见 skill-audit 技能 §2.0。

export type EngineSource = 'config' | 'user-skill' | 'bundled'

export interface ResolvedEngine {
  path: string
  source: EngineSource
}

export interface ResolveEngineOptions {
  configured?: string
  skillsRoot: string
  bundledSkillDir?: string | null
  /** 供测试注入的"是不是文件"判定；缺省用 existsSync。 */
  isFile?: (path: string) => boolean
}

export function resolveEngine(options: ResolveEngineOptions): ResolvedEngine | null {
  const isFile = options.isFile ?? ((p: string) => existsSync(p))
  if (options.configured) {
    return isFile(options.configured) ? { path: options.configured, source: 'config' } : null
  }
  const userEngine = join(options.skillsRoot, SKILL_NAME, ENGINE_RELATIVE)
  if (isFile(userEngine)) return { path: userEngine, source: 'user-skill' }
  if (options.bundledSkillDir) {
    const bundled = join(options.bundledSkillDir, ENGINE_RELATIVE)
    if (isFile(bundled)) return { path: bundled, source: 'bundled' }
  }
  return null
}

/** 包内 skill/ 目录（技能正文与引擎的真源）：从本模块向上找含 skill/SKILL.md 的目录（逐文件 dist/ 与打包形态都可定位）。 */
export function resolveBundledSkillDir(startUrl: string = import.meta.url): string | null {
  let dir = dirname(fileURLToPath(startUrl))
  for (let depth = 0; depth < 6; depth++) {
    const candidate = join(dir, BUNDLED_SKILL_DIRNAME)
    if (existsSync(join(candidate, 'SKILL.md'))) return candidate
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/** 极简 frontmatter 取值（只认单行 `key: value`，够用且不为此引 YAML 依赖）。 */
function frontmatterField(content: string, key: string): string | undefined {
  // 注意：行内标志 (?m) 是 .NET/PCRE 写法，JS 的 RegExp 会抛 "Invalid group" —— 多行标志必须走第二参数。
  const match = content.match(new RegExp(`^${key}\\s*:\\s*(.+?)\\s*$`, 'm'))
  if (!match) return undefined
  return match[1].replace(/^["']|["']$/g, '')
}

/**
 * 把回退技能正文里的"用户态引擎路径"改写成实际生效的路径。
 * 只替换**精确字面量**：真源改了措辞就自然不再匹配，不会误伤别的路径。
 */
export function rewriteEnginePaths(content: string, enginePath: string): string {
  return content
    .replace(/\$env:USERPROFILE\\\.dsh\\skills\\skill-audit\\scripts\\audit-skills\.ps1/g, enginePath)
    .replace(/<DSH_HOME>[\\/]skills[\\/]skill-audit[\\/]scripts[\\/]audit-skills\.ps1/g, enginePath)
}

/**
 * dsh-skill 的技能注册服务。**类型**用结构化声明（不为一行调用引入包依赖）；
 * **运行时**依赖则由 `inject` 声明——见文件头 `inject` 处为什么不能只靠判空。
 */
interface SkillServiceLike {
  register(skill: {
    name: string
    description: string
    whenToUse?: string
    source: string
    content: string
    resourceBase?: { kind: 'directory'; path: string }
  }): () => void
}

export type FallbackRegistration =
  | 'registered'
  | 'skipped-user-skill'
  | 'skipped-no-service'
  | 'skipped-no-bundle'

/**
 * 注册包内技能——**仅当用户态没有一份完整的同名技能（含 SKILL.md）时**。
 *
 * 守卫的用意：该位置只要出现一份**完整技能**（含 SKILL.md），就说明那台机器要自己维护它，
 * 插件必须让位。默认情形（该位置不存在，或只有脚本）则由包内提供技能正文——技能正文与判据
 * 引擎的真源都在包内，故这一支是常态。
 *
 * 硬约束：dsh-skill 的 `register()` 层级是 **project > runtime > user**，而
 * `<DSH_HOME>/skills` 属于 user 层（`source: 'user-dsh'`）——若某台机器上保留了**完整的**
 * 用户态技能，无条件注册同名 runtime 技能会**遮蔽它**（2026-09-17 查 dsh-skill 的
 * `lib/types/index.d.ts` 确认）。故这里先做文件系统判定，存在就一步都不做。
 *
 * `skipped-no-service` 是**防御性**分支：skills 已在 `inject` 里声明，服务必然就绪，
 * 正常跑不到；留着是因为"服务在、但形态变了（没有 register）"无法由 inject 保证。
 */
export function registerFallbackSkill(
  ctx: unknown,
  options: { skillsRoot: string; bundledSkillDir: string | null; enginePath: string },
): FallbackRegistration {
  if (existsSync(join(options.skillsRoot, SKILL_NAME, 'SKILL.md'))) return 'skipped-user-skill'
  const skills = (ctx as { skills?: SkillServiceLike }).skills
  if (skills === undefined || typeof skills.register !== 'function') return 'skipped-no-service'
  if (!options.bundledSkillDir) return 'skipped-no-bundle'
  const skillMd = join(options.bundledSkillDir, 'SKILL.md')
  if (!existsSync(skillMd)) return 'skipped-no-bundle'

  const content = readFileSync(skillMd, 'utf8')
  skills.register({
    name: SKILL_NAME,
    description:
      frontmatterField(content, 'description') ??
      'DSH skill audit: deterministic static checks over skill frontmatter, script usability, reference integrity, credential leakage, machine-specific paths and dangerous commands.',
    whenToUse:
      frontmatterField(content, 'whenToUse') ??
      'A skill was created, edited, or restored from a backup repository; you need to know whether a skill is usable, self-consistent, and free of leaked credentials.',
    source: 'runtime',
    content: rewriteEnginePaths(content, options.enginePath),
    resourceBase: { kind: 'directory', path: options.bundledSkillDir },
  })
  return 'registered'
}

/** 从工具参数里尽力提取被操作的路径（不同工具键名不同，另有兜底扫描）。 */
export function candidatePaths(args: unknown): string[] {
  const out: string[] = []
  if (!args || typeof args !== 'object') return out
  const rec = args as Record<string, unknown>
  for (const key of ['file_path', 'filePath', 'path', 'target_file', 'file', 'notebook_path']) {
    const value = rec[key]
    if (typeof value === 'string' && value.length > 0) out.push(value)
  }
  for (const value of Object.values(rec)) {
    if (typeof value === 'string' && /skills[\\/]/i.test(value)) out.push(value)
    else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string' && /skills[\\/]/i.test(item)) out.push(item)
      }
    }
  }
  return [...new Set(out)]
}

const SHELL_TOOLS = new Set(['pwsh', 'powershell', 'bash', 'sh', 'cmd'])

/**
 * 只有写入类文件工具才触发审核。read / glob / grep 等只读工具同样携带 `file_path`，
 * 但它们不修改内容 —— 2026-09-17 实测：不做这个白名单，每读一次技能文件就会注入一次
 * 审核上下文（纯噪音）。新出现的写入工具名在此登记即可。
 */
const FILE_WRITE_TOOLS = new Set([
  'write',
  'edit',
  'multi_edit',
  'multiedit',
  'notebook_edit',
  'apply_patch',
  'create_file',
  'str_replace_editor',
])
const WRITE_HINTS = /(?:Set-Content|Out-File|Add-Content|Clear-Content|Copy-Item|Move-Item|Remove-Item|New-Item|robocopy|git\s+(?:checkout|restore|apply))/i

/**
 * 「整批改写」的调用形态：这类工具会大范围改动技能目录（备份 / 恢复 / 同步），但**参数里不带路径**，
 * 没法靠路径判定，只能靠调用形态。判据是**参数**而不是工具名——插件因此不绑定任何具体备份插件。
 *
 * 2026-09-17 去硬依赖：原先写成按**工具名**硬匹配，对没有装那个备份插件的用户是纯死逻辑。
 * 现在只要参数是 `mode: 'restore' | 'backup'` 就触发，无论工具叫什么（真实备份操作必然带 `mode`，
 * 故行为不变）；模式名不叫 `mode` 的场景用 config.fullAuditTools 显式补充。
 */
const BULK_MODES = new Set(['restore', 'backup'])

/** 决定这次工具调用要不要触发审核；返回 null 表示与该工具无关。 */
export function planAudit(
  toolName: string,
  args: unknown,
  skillsRoot: string,
  fullAuditTools: readonly string[] = [],
  isSkillDir: (dir: string) => boolean = (dir) => existsSync(join(dir, 'SKILL.md')),
): Plan | null {
  const lower = toolName.toLowerCase()
  const record = (args ?? {}) as Record<string, unknown>

  if (fullAuditTools.some((t) => t.toLowerCase() === lower)) {
    return { skills: null, scope: `${toolName}（配置为整批改写） → 全量` }
  }

  const mode = typeof record.mode === 'string' ? record.mode.toLowerCase() : ''
  if (BULK_MODES.has(mode)) {
    return { skills: null, scope: `${toolName}(${mode}) → 全量` }
  }

  if (SHELL_TOOLS.has(lower)) {
    const command = String((args as { command?: unknown } | undefined)?.command ?? '')
    if (!command || !/skills/i.test(command) || !WRITE_HINTS.test(command)) return null
    return { skills: null, scope: `${toolName} → 命令行涉及 skills 目录（全量）` }
  }

  // 只读工具（read/glob/grep …）也带 file_path，但不改内容 → 不触发
  if (!FILE_WRITE_TOOLS.has(lower)) return null

  const hits: string[] = []
  const root = skillsRoot.toLowerCase()
  for (const raw of candidatePaths(args)) {
    const abs = isAbsolute(raw) ? raw : resolvePath(raw)
    if (!abs.toLowerCase().startsWith(root)) continue
    const seg = abs.slice(skillsRoot.length).replace(/^[\\/]+/, '').split(/[\\/]/)[0]
    if (seg) hits.push(seg)
  }
  if (hits.length === 0) return null

  // 命中项分两类。**只有含 SKILL.md 的目录才是技能**，可作为定向审核目标；
  // skillsRoot 下一旦出现"无 SKILL.md 的目录被改写"，它就不是技能（技能目录还没成形，
  // 或只是有人把脚本放进了技能根），此时定向审核无从谈起 → 一律升级为**全量重审**。
  // 顺带消除一个真误报：若仍按目录名送 `-Skill`，引擎会因该目录无 SKILL.md 报 `F1 缺少 SKILL.md`。
  let nonSkillTouched = false
  const skills: string[] = []
  for (const name of [...new Set(hits)]) {
    if (isSkillDir(join(skillsRoot, name))) skills.push(name)
    else nonSkillTouched = true
  }
  if (nonSkillTouched) {
    return { skills: null, scope: `${toolName} → 引擎/资产目录改动（非技能目录）→ 全量` }
  }
  if (skills.length === 0) return null
  return { skills, scope: `${toolName} → 技能 ${skills.join(', ')}` }
}

/**
 * 判定「首次审核的 fail 是否只是 BOM 竞态」（2026-12-01 修）。
 *
 * 背景：宿主 write/edit 落盘的 UTF-8 文本**不带 BOM**；补 BOM 的插件（dsh-ps1-bom）
 * 与本插件同时挂在 `tools/post-execute`，而 waterfall 是串行、按注册顺序执行——补 BOM
 * 的那家排在后面，于是本插件第一次审核必然看到「无 BOM ⇒ S1 fail（并伴随 5.1 解析失败）」，
 * 属于时序假象而非内容问题（2026-12-01 一夜实测连中三次）。
 *
 * 判据刻意收紧：只有「本次写入的文件是 .ps1/.psm1」且「报告里所有 fail 都是 S1」
 * 且「finding 带 file 时都落在这个文件上」才算候选，下游 handler 跑完后重审一次；
 * 重审仍 fail 就照常上报。真正的脚本错误（非 S1）一律不走这条路径。
 */
export function isBomRaceCandidate(toolName: string, args: unknown, report: AuditReport): boolean {
  const lower = toolName.toLowerCase()
  if (!FILE_WRITE_TOOLS.has(lower)) return false
  // 路径比较必须规范化：DSH 传进来的路径可能是正斜杠、引擎回的 file 是反斜杠；
  // 键名也不止 file_path 一种（见 candidatePaths）；两个来源还可能一方是 8.3 短名
  // （形如 <USER>~1）、一方是长名。三处都对齐，否则判定永远 false。
  const norm = (p: string): string => {
    const abs = isAbsolute(p) ? p : resolvePath(p)
    let real = abs
    try {
      real = realpathSync.native(abs)
    } catch {
      real = abs
    }
    return real.replace(/[\\/]+/g, '\\').toLowerCase()
  }
  const targets = candidatePaths(args)
    .filter((p) => /\.(ps1|psm1)$/i.test(p))
    .map(norm)
  if (targets.length === 0) return false
  const targetSet = new Set(targets)
  let sawFail = false
  for (const r of report.results ?? []) {
    for (const f of r.findings ?? []) {
      if (f.level !== 'fail') continue
      sawFail = true
      if (f.code !== 'S1') return false
      if (f.file && !targetSet.has(norm(f.file))) return false
    }
  }
  return sawFail
}

export function parseReport(text: string): AuditReport | null {
  const raw = text.trim()
  if (!raw) return null
  try {
    return JSON.parse(raw) as AuditReport
  } catch {
    // 输出可能带前置警告/ BOM：从第一个 { 起再试一次
    const idx = raw.indexOf('{')
    if (idx <= 0) return null
    try {
      return JSON.parse(raw.slice(idx)) as AuditReport
    } catch {
      return null
    }
  }
}

export function apply(ctx: Context, config: SkillAuditConfig = {}): void {
  const skillsRoot = (config.skillsRoot ?? join(dshHome(), 'skills')).replace(/[\\/]+$/, '')
  const bundledSkillDir = resolveBundledSkillDir()
  const resolved = resolveEngine({ configured: config.auditScript, skillsRoot, bundledSkillDir })
  // 解析不到时仍算出"期望路径"作为报错文案（显式配置优先展示用户给的那条）。
  const auditScript =
    resolved?.path ?? config.auditScript ?? join(skillsRoot, SKILL_NAME, ENGINE_RELATIVE)
  const powershell = config.powershell ?? POWERSHELL
  const autoAudit = config.autoAudit !== false
  const timeoutMs =
    config.timeoutMs && config.timeoutMs > 0 ? config.timeoutMs : DEFAULT_TIMEOUT_MS
  const maxContextChars =
    config.maxContextChars && config.maxContextChars > 0
      ? config.maxContextChars
      : DEFAULT_MAX_CONTEXT_CHARS
  const fullAuditTools = Array.isArray(config.fullAuditTools) ? config.fullAuditTools : []

  // ---------- 审核通过 → 自动备份（2026-11-05 新增，事件驱动，非常驻） ----------
  const autoBackupCfg =
    config.autoBackup === false || !config.autoBackup ? null : config.autoBackup
  const autoBackupEnabled = !!autoBackupCfg && autoBackupCfg.enabled !== false
  const autoBackupDebounceMs =
    typeof autoBackupCfg?.debounceMs === 'number' && autoBackupCfg.debounceMs >= 0
      ? autoBackupCfg.debounceMs
      : DEFAULT_AUTO_BACKUP_DEBOUNCE_MS
  const autoBackupPush = autoBackupCfg?.push !== false
  let autoBackupTimer: ReturnType<typeof setTimeout> | null = null
  // 去抖合并用：被后一次调用合并掉的那一轮，通过它立刻返回（备份由后一次统一跑）。
  let autoBackupWaiting: (() => void) | null = null
  let autoBackupRunning = false

  // ---------- 技能编辑并发门（2026-12-02 并入；与执行器的 LOCKED-SKIP 共用同一批锁） ----------
  // 用户裁定：并发约束不靠 AGENTS.md 提示词控制，必须由插件在工具层硬拦；
  // 边界＝TMP 目录改不限制，挪进技能目录 / 删 PAUSE / 放锁这三类动作才受控。
  //
  // **默认启用**（2026-12-02 修正）：它是安全门，不是可选增强——装了就该拦。
  // 关闭方式只有两种显式写法：`editGuard: false` 或 `editGuard: { enabled: false }`。
  // （最初沿用 autoBackup 的「配了才启用」，结果装上后根本没人配、门形同不存在。）
  const editGuardCfg = config.editGuard === false ? null : (config.editGuard ?? {})
  if (editGuardCfg && editGuardCfg.enabled !== false) {
    const onGuard = (
      ctx as unknown as {
        on?: (event: string, handler: (...handlerArgs: unknown[]) => unknown) => unknown
      }
    ).on
    if (typeof onGuard === 'function') {
      const guardOpts = {
        skillsRoot,
        locksDir: editGuardCfg.locksDir ?? join(dshHome(), 'vet', 'skill-auto-backup', 'locks'),
        pauseFile: editGuardCfg.pauseFile ?? join(dshHome(), 'vet', 'skill-auto-backup', 'PAUSE'),
        failOpenWhenNoSession: editGuardCfg.failOpenWhenNoSession !== false,
      }
      onGuard('tools/pre-execute', async (...handlerArgs: unknown[]) => {
        // waterfall 契约：(exec, next)。拒绝时**不能**调用 next。
        const exec = handlerArgs[0] as { name?: string; arguments?: unknown } | undefined
        const next = handlerArgs[1] as (() => Promise<unknown>) | undefined
        try {
          const decision = evaluateEditGuard(exec, { ...guardOpts, sessionId: sessionIdOf(exec) })
          if (decision.kind === 'deny') {
            try {
              ctx.logger.info(`[tool-skill-audit] editGuard 拒绝 ${exec?.name}：${decision.reason}`)
            } catch {
              /* 日志失败不影响判定 */
            }
            return decision
          }
        } catch (e) {
          // fail-open：守卫本身出错绝不阻塞正常工具
          try {
            ctx.logger.warn(
              `[tool-skill-audit] editGuard 判定异常，按放行处理：${(e as Error)?.message ?? String(e)}`,
            )
          } catch {
            /* 同上 */
          }
        }
        return await next?.()
      })
    }
  }

  const logAutoBackup = (level: 'info' | 'warn', message: string): void => {
    try {
      if (level === 'warn') ctx.logger.warn(message)
      else ctx.logger.info(message)
    } catch {
      /* 日志失败不影响任何流程 */
    }
  }

  /** 解析执行器：配置显式 → 包内副本 → live 技能里的那份。都找不到返回 null（静默降级）。 */
  function resolveAutoBackupScript(): string | null {
    const explicit = autoBackupCfg?.scriptPath
    if (explicit) return existsSync(explicit) ? explicit : null
    const candidates: string[] = []
    if (bundledSkillDir) candidates.push(join(bundledSkillDir, 'scripts', AUTO_BACKUP_SCRIPT_NAME))
    candidates.push(join(skillsRoot, 'skill-audit-ops', 'scripts', AUTO_BACKUP_SCRIPT_NAME))
    for (const c of candidates) {
      if (existsSync(c)) return c
    }
    return null
  }

  async function runAutoBackup(scope: string, signal?: AbortSignal): Promise<void> {
    if (autoBackupRunning) {
      logAutoBackup('info', '[tool-skill-audit] autoBackup 上一轮仍在执行，跳过本轮')
      return
    }
    const script = resolveAutoBackupScript()
    if (!script) {
      logAutoBackup('warn', '[tool-skill-audit] autoBackup 已启用但找不到执行器脚本，已跳过')
      return
    }
    autoBackupRunning = true
    try {
      const argv = [
        powershell,
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        script,
        '-Once',
        // 显式给出 live 技能根：插件的子进程拿的是**干净环境**（2026-11-05 实测 DSH_HOME / DSH_PROFILE /
        // USERPROFILE 都可能缺失），不能指望执行器从环境变量里自己拿到它。
        '-LiveRoot',
        skillsRoot,
      ]
      if (autoBackupCfg?.repoDir) argv.push('-RepoRoot', autoBackupCfg.repoDir)
      if (!autoBackupPush) argv.push('-NoPush')
      const handle = ctx.subprocess.spawn({
        argv,
        cwd: skillsRoot,
        stdio: {
          stdin: 'ignore',
          stdout: { maxBytes: 512 * 1024 },
          stderr: { maxBytes: 128 * 1024 },
        },
        graceMs: 3000,
        signal,
      })
      const outcome = await handle.done
      const stdout = handle.collected.stdout?.readFrom(0)?.text ?? ''
      const m = stdout.match(/本轮结束：([A-Z][A-Z-]*)/)
      const code = m ? m[1] : '(未解析)'
      logAutoBackup(
        'info',
        `[tool-skill-audit] autoBackup 完成（${scope}）：${code}${outcome.exitCode === 0 ? '' : ` exit=${outcome.exitCode}`}`,
      )
    } catch (e) {
      // 自动备份永远不能影响工具调用本身
      logAutoBackup('warn', `[tool-skill-audit] autoBackup 异常（已忽略）：${(e as Error)?.message ?? String(e)}`)
    } finally {
      autoBackupRunning = false
    }
  }

  /**
   * 去抖后**等这一轮备份跑完**再返回。
   *
   * 为什么必须 await（2026-11-05 桌面端实测）：宿主在工具调用返回之后，会把「没有 await 的子进程」
   * 静默取消——不报错、不留日志、连进程都不启动。同一个 `post-execute` 回调、同一个 `ctx.subprocess`，
   * 审核那条因为 await 到进程结束每次都正常，备份那条 `void runAutoBackup(...)` 发起即返回就从不启动
   * （三个对照实验只差 await 这一个变量）。代价＝那次工具调用多等 debounceMs ＋ 执行器时长（约 15–20 秒）。
   *
   * 仍然刻意不传 `exec.signal`：备份是后置的独立动作，不该因为那次工具调用被取消而中断。
   * 去抖合并时，先到的那一轮直接返回（`autoBackupWaiting` 置空），备份由后一次统一跑，避免重复执行。
   */
  async function scheduleAutoBackup(scope: string): Promise<void> {
    if (autoBackupWaiting) {
      const cancel = autoBackupWaiting
      autoBackupWaiting = null
      cancel()
    }
    if (autoBackupTimer) {
      clearTimeout(autoBackupTimer)
      autoBackupTimer = null
    }
    const mine = await new Promise<boolean>((resolve) => {
      autoBackupWaiting = () => resolve(false)
      autoBackupTimer = setTimeout(() => {
        autoBackupTimer = null
        autoBackupWaiting = null
        resolve(true)
      }, autoBackupDebounceMs)
    })
    if (!mine) return
    await runAutoBackup(scope)
  }

  async function runAudit(skills: string[] | null, signal?: AbortSignal): Promise<RunOutcome> {
    if (!(await fileExists(auditScript))) {
      return { exitCode: -1, stdout: '', stderr: `审核脚本不存在: ${auditScript}` }
    }
    const argv = [
      powershell,
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      auditScript,
      '-Json',
      '-SkillsRoot',
      skillsRoot,
    ]
    if (skills && skills.length > 0) argv.push('-Skill', skills.join(','))

    let handle
    try {
      handle = ctx.subprocess.spawn({
        argv,
        cwd: skillsRoot,
        stdio: {
          stdin: 'ignore',
          stdout: { maxBytes: RAW_OUTPUT_MAX_BYTES },
          stderr: { maxBytes: STDERR_MAX_BYTES },
        },
        graceMs: GRACE_MS,
        signal,
      })
    } catch (error) {
      return { exitCode: -1, stdout: '', stderr: `无法启动审核脚本: ${String(error)}` }
    }

    let outcome
    try {
      outcome = await handle.done
    } catch (error) {
      return { exitCode: -1, stdout: '', stderr: `审核脚本执行失败: ${String(error)}` }
    }
    if (outcome.signal !== null || outcome.exitCode === null) {
      return {
        exitCode: -1,
        stdout: '',
        stderr: `审核脚本被信号终止: ${outcome.signal ?? '(unknown)'}`,
      }
    }
    const stdout = handle.collected.stdout?.readFrom(0)
    const stderr = handle.collected.stderr?.readFrom(0)
    return {
      exitCode: outcome.exitCode,
      stdout: stdout?.text ?? '',
      stderr: stderr?.text ?? '',
    }
  }

  /** 审核并把结论渲染成人读文本（供工具返回）；无法解析时返回原始输出。 */
  async function auditAndRender(
    skills: string[] | null,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; text: string; report: AuditReport | null }> {
    const run = await runAudit(skills, signal)
    if (run.exitCode === -1) return { ok: false, text: run.stderr, report: null }
    const report = parseReport(run.stdout)
    if (!report) {
      const fallback = [run.stdout.trim(), run.stderr.trim()].filter(Boolean).join('\n')
      return { ok: false, text: fallback || '(审核脚本无输出)', report: null }
    }
    const problem = (report.results ?? []).filter((r) => r.status !== 'pass')
    const lines: string[] = []
    lines.push(
      `技能审核：${report.results?.length ?? 0} 个技能，fail ${report.fail ?? 0}，warn ${report.warn ?? 0}`,
    )
    for (const r of report.results ?? []) {
      const mark = r.status === 'pass' ? '[通过]' : r.status === 'warn' ? '[注意]' : '[失败]'
      lines.push(`${mark} ${r.skill}（脚本 ${r.scripts} 个，fail ${r.fails}，warn ${r.warns}）`)
      for (const f of r.findings ?? []) {
        if (f.level === 'info') continue
        lines.push(`    - [${f.level}] ${f.message}`)
      }
    }
    if (problem.length === 0) lines.push('全部技能通过。')
    return { ok: true, text: lines.join('\n'), report }
  }

  /**
   * 构造回传上下文；只有存在需要行动的问题时才返回消息。
   *
   * `failsOnly` 用于**全量场景**（restore/backup、shell 批量改写）：那里 warn 的绝对数量很大，
   * 逐条列出会把上下文挤爆且失去焦点 —— 全量时只详列 fail，warn 压成一行汇总；
   * 定向单技能时（通常只有个位数条）才 fail + warn 都列。
   * 全量且**只有 warn**时直接返回 undefined：那属于背景噪音，不该打断任何一次写入。
   */
  async function buildContextMessage(
    report: AuditReport,
    scope: string,
    failsOnly = false,
  ): Promise<unknown | undefined> {
    const problem = (report.results ?? []).filter((r) => r.status !== 'pass')
    if (problem.length === 0) return undefined

    const lines: string[] = [`【技能审核 skill-audit】范围：${scope}`]
    const warnOnly: string[] = []
    for (const r of problem) {
      const detail = (r.findings ?? []).filter((f) => f.level !== 'info')
      const fails = detail.filter((f) => f.level === 'fail')
      if (failsOnly && fails.length === 0) {
        warnOnly.push(r.skill)
        continue
      }
      const mark = r.status === 'fail' ? '未通过' : '有注意项'
      lines.push(`· ${r.skill}：${mark}（fail ${r.fails} / warn ${r.warns}）`)
      const list = failsOnly ? fails : detail
      const shown = list.slice(0, 4)
      for (const f of shown) lines.push(`    - [${f.level}] ${f.message}`)
      if (list.length > shown.length) {
        lines.push(`    … 另有 ${list.length - shown.length} 项，见 ~/.dsh/vet/skill-audits/latest.json`)
      }
    }
    // 全量场景下一条 fail 都没有 → 完全不打扰（warn 是背景噪音，只留在日志里）。
    // 注意必须在这里早退：一旦先 push 了下面的汇总行，再判断"只剩标题"就永远不成立。
    if (failsOnly && lines.length === 1) return undefined
    if (warnOnly.length > 0) {
      const head = warnOnly.slice(0, 8).join('、')
      lines.push(
        `· 另有 ${warnOnly.length} 个技能仅有 warn（多为缺 version/whenToUse 等元数据）：${head}${warnOnly.length > 8 ? ' …' : ''}`,
      )
    }
    lines.push('修复后可调用 skill_audit 工具复验；判据与误报处置见 skill-audit 技能。')

    let text = lines.join('\n')
    if (text.length > maxContextChars) {
      text = `${text.slice(0, maxContextChars)}\n…（已截断；完整结论见 ~/.dsh/vet/skill-audits/latest.json）`
    }

    try {
      const llm = (await import('@deepseek-ai/dsh-llm')) as {
        createUserMessage?: (input: unknown) => unknown
      }
      if (typeof llm.createUserMessage !== 'function') return undefined
      return llm.createUserMessage({
        content: [{ type: 'text', text }],
        // source.kind 必须是「生产者自有」的 kind：DSH 0.1.7 起的会话 V4 契约拒绝 V3 的
        // `kind: 'plugin'` 写法（写会话时抛 "format v4 message requires a producer-owned source kind"
        // → 本轮 turn 直接失败）。'plugin:tool-skill-audit' 与官方 v3→v4 迁移器对本插件历史消息
        // 的派生结果一致，因此新旧会话都自洽。
        source: { kind: 'plugin:tool-skill-audit' },
      })
    } catch {
      // dsh-llm 不可用时降级：审核照常执行并留日志，只是不注入上下文
      return undefined
    }
  }

  ctx.tools.register(
    defineTool({
      name: 'skill_audit',
      description:
        'Statically audit DSH skills: frontmatter contract (name/description/whenToUse/version), ' +
        'script usability (UTF-8 BOM + PowerShell 5.1 parse), SKILL.md reference integrity, ' +
        'credential leakage, machine-specific paths and dangerous command patterns. ' +
        'Pass "skill" to audit one or more skills (comma separated); omit it to audit every skill ' +
        'under the skills root. Findings are also logged to <DSH_HOME>/vet/skill-audits/.',

      parameters: {
        skill: {
          type: 'string',
          description:
            'Skill name(s) to audit, comma separated. Omit to audit all skills in the skills root.',
        },
      },

      output: {
        schema: {
          type: 'object',
          properties: {
            stdout: { type: 'string', required: true, description: 'Human-readable audit report.' },
            stderr: { type: 'string', required: true, description: 'Diagnostics when the run failed.' },
          },
          additionalProperties: false,
        },
        render: (_args, value) => [
          {
            type: 'text',
            text:
              (value.stdout?.trim?.()?.length ?? 0) > 0
                ? value.stdout
                : value.stderr?.trim?.()?.length > 0
                  ? `(no stdout) ${value.stderr}`
                  : '(empty output)',
          },
        ],
      },

      timeoutMs,

      async execute(args, exec) {
        if (exec.signal.aborted) throw new Error('skill_audit was aborted before completion')
        const raw = typeof args.skill === 'string' ? args.skill.trim() : ''
        const skills = raw
          ? raw
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : null
        const { ok, text } = await auditAndRender(skills, exec.signal)
        if (exec.signal.aborted) throw new Error('skill_audit was aborted before completion')
        if (!ok) throw new Error(`skill_audit 执行失败:\n${text}`)
        return { stdout: text, stderr: '' }
      },
    }),
  )

  if (autoAudit) {
    const on = (
      ctx as unknown as {
        on?: (event: string, handler: (...handlerArgs: unknown[]) => unknown) => unknown
      }
    ).on
    if (typeof on === 'function') {
      on('tools/post-execute', async (...handlerArgs: unknown[]) => {
        // waterfall 契约：(exec, result, next)
        const exec = handlerArgs[0] as
          | { name?: string; arguments?: unknown; signal?: AbortSignal }
          | undefined
        const next = handlerArgs[2] as (() => Promise<unknown>) | undefined
        try {
          const toolName = typeof exec?.name === 'string' ? exec.name : ''
          if (!toolName || typeof next !== 'function') return await next?.()
          const plan = planAudit(toolName, exec?.arguments, skillsRoot, fullAuditTools)
          if (!plan) return await next()

          const run = await runAudit(plan.skills, exec?.signal)
          let report = run.exitCode === -1 ? null : parseReport(run.stdout)
          // 审核通过（报告可解析且 fail = 0）→ 去抖后自动备份；fail ≠ 0 一律不入库。
          // 必须 await：桌面端宿主会静默取消「工具调用返回时还没 await 完的子进程」，详见 scheduleAutoBackup。
          if (autoBackupEnabled && report && (report.fail ?? 0) === 0) {
            await scheduleAutoBackup(plan.scope)
          }
          let context = report
            ? await buildContextMessage(report, plan.scope, plan.skills === null)
            : undefined

          const downstream = (await next()) as
            | { kind?: string; additionalContexts?: unknown[] }
            | undefined

          // BOM 竞态宽限（2026-12-01）：write/edit 落 .ps1 时文件没有 BOM，补 BOM 的插件
          // 注册在本插件之后（waterfall 串行），所以第一次审核必然只报 S1（无 BOM / 解析失败）。
          // 等下游 handler（含补 BOM 的那家）跑完后重审一次：通过则用新结果并据此决定是否备份；
          // 仍 fail 就保留原报告照常上报。判据见 isBomRaceCandidate（只认本次写入的 .ps1 且全是 S1）。
          if (report && (report.fail ?? 0) > 0 && isBomRaceCandidate(toolName, exec?.arguments, report)) {
            const retry = await runAudit(plan.skills, undefined)
            const retried = retry.exitCode === -1 ? null : parseReport(retry.stdout)
            if (retried) {
              try {
                ctx.logger.info(
                  `[tool-skill-audit] BOM-GRACE 下游 handler 跑完后重审（首次只报 S1）：fail ${retried.fail ?? 0}`,
                )
              } catch {
                /* 日志失败不影响任何流程 */
              }
              report = retried
              context = await buildContextMessage(report, plan.scope, plan.skills === null)
              if (autoBackupEnabled && (retried.fail ?? 0) === 0) {
                await scheduleAutoBackup(plan.scope)
              }
            }
          }
          if (!context) return downstream
          const existing = Array.isArray(downstream?.additionalContexts)
            ? downstream.additionalContexts
            : []
          return { ...(downstream ?? {}), additionalContexts: [context, ...existing] }
        } catch {
          // 自动触发永远不能影响工具调用本身
          return await next?.()
        }
      })
    }
  }

  // 回退技能注册与 autoAudit 无关：它决定"模型能不能加载到 skill-audit 技能"，
  // 而不是"要不要自动跑审核"。用户态技能在场时这一步是空操作。
  const fallbackSkill = registerFallbackSkill(ctx, {
    skillsRoot,
    bundledSkillDir,
    enginePath: auditScript,
  })

  ctx.logger.info(
    `[tool-skill-audit] registered "skill_audit" — engine=${auditScript} (${resolved?.source ?? 'MISSING'}) skillsRoot=${skillsRoot} autoAudit=${autoAudit} fallbackSkill=${fallbackSkill}`,
  )
}
