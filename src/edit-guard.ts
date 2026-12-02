// 技能编辑的「会话级并发门」（2026-12-02 用户裁定后并入本插件）。
//
// 用户划定的边界：在系统 TMP 目录里改技能不限制；把改动挪进技能目录、删 PAUSE、放锁，
// 这三类动作要按会话控制并发。此前只靠 AGENTS.md 提示词约束，用户明确要求改由插件在工具层硬拦。
//
// 规则（tools/pre-execute）：
//   1) write/edit 等写工具，目标落在 <skillsRoot>\<技能>\ 下 → 本会话必须持有该技能锁；
//   2) pwsh/bash 命令含写操作且路径指向技能目录 → 同上（防 Copy-Item / robocopy 绕过）；
//   3) 删除 PAUSE → 本会话必须至少持有一把技能锁；
//   4) 删除 locks\<技能>.lock → 只能删本会话自己的。
//
// 锁由技能 skill-audit-ops 的 scripts/skill-edit-lock.ps1 维护；执行器（本插件包内那份）
// 按同一批锁做 LOCKED-SKIP 跳过入库——读写两侧因此同源。

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { isAbsolute, join, resolve as resolvePath } from 'node:path'

export interface EditGuardConfig {
  /** 显式关闭。缺省启用（配了 editGuard 对象才生效，见 index.ts）。 */
  enabled?: boolean
  /** 锁目录；缺省 <DSH_HOME>\vet\skill-auto-backup\locks。 */
  locksDir?: string
  /** 暂停文件；缺省 <DSH_HOME>\vet\skill-auto-backup\PAUSE。 */
  pauseFile?: string
  /** 拿不到会话标识时是否放行（缺省 true）。 */
  failOpenWhenNoSession?: boolean
}

export interface EditGuardOptions {
  skillsRoot: string
  locksDir: string
  pauseFile: string
  sessionId: string | null
  failOpenWhenNoSession: boolean
}

export type GuardDecision = { kind: 'allow' } | { kind: 'deny'; reason: string }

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

const SHELL_TOOLS = new Set(['pwsh', 'powershell', 'bash', 'sh', 'cmd'])

// 只认明确的写操作关键字；刻意不含裸 `>`，避免把 `2>&1` 当成写文件。
const WRITE_HINTS =
  /(copy-item|move-item|rename-item|robocopy|xcopy|set-content|out-file|add-content|clear-content|remove-item|new-item|\bcopy\b|\bmove\b|\bdel\b|\brm\b|\bmv\b|\bcp\b|\btee\b)/i

const DELETE_HINTS = /(remove-item|clear-content|\bdel\b|\brm\b|\berase\b|\bmv\b)/i

const SCRIPT_EXT = /\.(ps1|psm1|psd1|py|js|mjs|cjs|cmd|bat|sh|exe)$/i

function norm(p: string): string {
  const abs = isAbsolute(p) ? p : resolvePath(p)
  return abs.replace(/[\\/]+/g, '\\').toLowerCase()
}

/** 会话标识：插件内唯一可靠来源是 exec.agent.session.header.id（宿主进程环境没有 DSH_SESSION_ID）。 */
export function sessionIdOf(exec: unknown): string | null {
  const e = exec as { agent?: { session?: { header?: { id?: unknown }; id?: unknown }; id?: unknown } } | undefined
  const a = e?.agent
  const s = a?.session
  const candidates = [s?.header?.id, s?.id, a?.id]
  for (const c of candidates) if (typeof c === 'string' && c) return c
  return null
}

function readLockSession(lockFile: string): string | null {
  try {
    const j = JSON.parse(readFileSync(lockFile, 'utf8')) as { sessionId?: unknown }
    return typeof j?.sessionId === 'string' && j.sessionId ? j.sessionId : null
  } catch {
    return null
  }
}

function collectFilePaths(args: unknown): string[] {
  if (!args || typeof args !== 'object') return []
  const rec = args as Record<string, unknown>
  const out: string[] = []
  for (const key of ['file_path', 'filePath', 'path', 'target_file', 'file', 'notebook_path']) {
    const v = rec[key]
    if (typeof v === 'string' && v) out.push(v)
  }
  for (const v of Object.values(rec)) {
    if (typeof v === 'string' && /skills[\\/]/i.test(v)) out.push(v)
    else if (Array.isArray(v)) {
      for (const item of v) if (typeof item === 'string' && /skills[\\/]/i.test(item)) out.push(item)
    }
  }
  return [...new Set(out)]
}

function skillOfPath(p: string, skillsRoot: string): string | null {
  const n = norm(p)
  const r = norm(skillsRoot)
  if (n === r || !n.startsWith(r + '\\')) return null
  const seg = n.slice(r.length + 1).split('\\')[0]
  return seg || null
}

/**
 * 从 shell 命令里解析「可能被写入的技能名」。
 *
 * 用 `skills\<技能名>` **片段**匹配，而不是匹配完整的 skills 根路径：日常命令几乎都用
 * `$env:USERPROFILE\.dsh\skills\...` 这类变量拼路径，完整根路径根本匹配不到（2026-12-02 实测踩到：
 * 守卫因此放行了删 PAUSE 的命令）。
 *
 * 以脚本扩展名结尾的 token（…\skills\<技能>\scripts\x.ps1）是脚本自身路径、不是写入目标，跳过。
 */
function skillsInCommand(cmd: string): string[] {
  const flat = cmd.toLowerCase().replace(/\//g, '\\')
  const out = new Set<string>()
  const re = /(?:^|\\)skills\\+([^\\\s'";|&]+)/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(flat)) !== null) {
    const token = flat.slice(m.index).match(/^[^\s'";|&]+/)?.[0] ?? ''
    if (SCRIPT_EXT.test(token)) continue
    if (m[1]) out.add(m[1])
  }
  return [...out]
}

function reasonNoLock(skill: string, holder: string | null): string {
  if (holder) {
    return `技能 ${skill} 正被会话 ${holder} 编辑，本会话没有它的锁。请等对方放锁；确需接管时与对方确认后用 -Action Acquire -TakeOver（会记留痕）。`
  }
  return `技能 ${skill} 未由本会话持锁：写技能目录前先运行 skill-edit-lock.ps1 -Action Acquire -Skill ${skill}（不同技能可并行，同一技能同一时刻只能一个会话改；TMP 目录里改不受限制）。`
}

/** 纯判定（便于离线单测）：返回 allow 或 deny。 */
export function evaluateEditGuard(exec: unknown, opts: EditGuardOptions): GuardDecision {
  const e = exec as { name?: unknown; arguments?: unknown } | undefined
  const tool = String(e?.name ?? '').toLowerCase()
  const sid = opts.sessionId
  const { skillsRoot, locksDir, pauseFile } = opts

  const allow: GuardDecision = { kind: 'allow' }
  const deny = (reason: string): GuardDecision => ({ kind: 'deny', reason })

  if (!sid) {
    return opts.failOpenWhenNoSession ? allow : deny('无法识别当前会话，拒绝写技能目录（failOpenWhenNoSession=false）。')
  }

  const lockHolder = (skill: string): string | null => {
    const f = join(locksDir, skill + '.lock')
    return existsSync(f) ? readLockSession(f) : null
  }

  const anyLockMine = (): boolean => {
    if (!existsSync(locksDir)) return false
    try {
      return readdirSync(locksDir).some((f) => f.endsWith('.lock') && readLockSession(join(locksDir, f)) === sid)
    } catch {
      return false
    }
  }

  if (FILE_WRITE_TOOLS.has(tool)) {
    for (const p of collectFilePaths(e?.arguments)) {
      const skill = skillOfPath(p, skillsRoot)
      if (!skill) continue
      const holder = lockHolder(skill)
      if (holder !== sid) return deny(reasonNoLock(skill, holder))
    }
    return allow
  }

  if (SHELL_TOOLS.has(tool)) {
    const cmd = String((e?.arguments as { command?: unknown } | undefined)?.command ?? '')
    if (!cmd) return allow
    const flat = cmd.toLowerCase().replace(/\//g, '\\')

    // 删 PAUSE：要求本会话至少持有一把技能锁。
    // 同样按「目录名 + 文件名」片段匹配——命令里常用 $env:USERPROFILE 拼路径（2026-12-02 实测）。
    const pauseTail = norm(pauseFile).split('\\').slice(-2).join('\\')
    if (DELETE_HINTS.test(cmd) && (flat.includes(norm(pauseFile)) || flat.includes(pauseTail))) {
      if (!anyLockMine()) {
        return deny(
          '删除 PAUSE 需要本会话至少持有一把技能锁：正常收尾流程是「持锁 → 改 → 审核通过 → 提交 → 删 PAUSE → 放锁」，没有锁说明不在这个流程里。',
        )
      }
      return allow
    }

    // 删锁文件：只能删自己的
    if (DELETE_HINTS.test(cmd)) {
      const hits = [...cmd.matchAll(/locks[\\/]([^\\/\s'";]+)\.lock/gi)].map((m) => m[1])
      for (const skill of hits) {
        const holder = lockHolder(skill)
        if (holder && holder !== sid) {
          return deny(
            `锁 ${skill} 属于会话 ${holder}，本会话不能删除；放锁请用 skill-edit-lock.ps1 -Action Release（它只会删本会话自己的锁）。`,
          )
        }
      }
    }

    // 写 skills 目录（防 Copy-Item / robocopy 绕过）
    if (WRITE_HINTS.test(cmd)) {
      for (const skill of skillsInCommand(cmd)) {
        const holder = lockHolder(skill)
        if (holder !== sid) return deny(reasonNoLock(skill, holder))
      }
    }
    return allow
  }

  return allow
}
