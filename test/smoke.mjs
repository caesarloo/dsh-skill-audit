// End-to-end smoke test for the built plugin (dist/index.js).
//
// It drives the real tool implementation and the real post-execute listener against a
// throwaway skills sandbox: ctx is faked (tools.register captures the tool, subprocess.spawn
// delegates to node:child_process, on() captures the waterfall handler), while the audit
// engine itself is the LIVE skill-audit script copied into the sandbox — so the suite proves
// the plugin <-> engine contract, not a mock of it. Live DSH sources are never touched.
//
// Run with:  node test/smoke.mjs   (or: npm test)
//
// SMOKE_PLUGIN_DIST points the suite at another copy of the plugin (e.g. a second local build).
// The copy must live in a tree that can resolve @deepseek-ai/dsh-tools / dsh-llm; do NOT point it
// at the DSH install tree (~/.dsh/profiles/web/node_modules/...) — bare node there resolves a
// mismatched @deepseek-ai/dsh-llm copy. A *published* artifact is verified by content:
// compare the tarball's dist/index.js SHA256 against the local build, then let
// `dsh --profile web --dump-config` prove the host assembles it.

import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const pluginDist = process.env.SMOKE_PLUGIN_DIST ?? new URL('../dist/index.js', import.meta.url).href
console.log(`plugin under test: ${pluginDist}`)
const { apply, planAudit, isBomRaceCandidate, parseReport, resolveEngine, resolveBundledSkillDir, registerFallbackSkill, rewriteEnginePaths } =
  await import(pluginDist)

const PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
// 引擎真源现在就在本包里（skill/scripts/audit-skills.ps1）：技能根下那份已随分层取消，
// 于是本套测试审的正是**要发布的那个文件本身**——比"复制一份 live 脚本进沙箱"更贴近契约。
const LIVE_AUDIT_SCRIPT = fileURLToPath(new URL('../skill/scripts/audit-skills.ps1', import.meta.url))

let failures = 0
function check(name, ok, detail = '') {
  if (ok) console.log(`PASS  ${name}`)
  else {
    console.log(`FAIL  ${name}   ${detail}`)
    failures++
  }
}

// ---------- sandbox ----------
const root = join(tmpdir(), `dsh-skill-audit-smoke-${process.pid}`)
rmSync(root, { recursive: true, force: true })
const skillsRoot = join(root, 'skills')
mkdirSync(join(skillsRoot, 'demo-warn'), { recursive: true })
mkdirSync(join(skillsRoot, 'demo-bad', 'scripts'), { recursive: true })
// engine-home：模拟"技能根下一个不含 SKILL.md 的目录"——它不是技能。被写入时插件应升级为
// 全量审核，而不是拿目录名去 `-Skill`（那会被引擎判 F1「缺少 SKILL.md」）。
mkdirSync(join(skillsRoot, 'engine-home', 'scripts'), { recursive: true })
writeFileSync(join(skillsRoot, 'engine-home', 'scripts', 'audit-skills.ps1'), "# engine home\n", 'utf8')

// demo-warn：必填项齐全、但缺 whenToUse/version/last_updated → warn（用于验证"有发现才注入上下文"）
writeFileSync(
  join(skillsRoot, 'demo-warn', 'SKILL.md'),
  [
    '---',
    'name: demo-warn',
    'description: "一个用于冒烟测试的技能：契约必填项齐全但缺少可选元数据，应当只报 warn 而不是 fail。"',
    '---',
    '',
    '# demo-warn',
    '',
  ].join('\n'),
  'utf8',
)

// demo-bad：缺 description（fail）+ 脚本无 BOM（fail），用于验证 fail 会被检出
writeFileSync(
  join(skillsRoot, 'demo-bad', 'SKILL.md'),
  ['---', 'name: demo-bad', '---', '', '# demo-bad', ''].join('\n'),
  'utf8',
)
writeFileSync(
  join(skillsRoot, 'demo-bad', 'scripts', 'nobom.ps1'),
  "# 无 BOM 的中文脚本\nWrite-Host '中文：会被 5.1 按 GBK 解码'\n",
  'utf8',
)

if (!existsSync(LIVE_AUDIT_SCRIPT)) {
  throw new Error(`live audit engine not found: ${LIVE_AUDIT_SCRIPT} — cannot run the contract test`)
}
const auditScript = join(root, 'audit-skills.ps1')
writeFileSync(auditScript, readFileSync(LIVE_AUDIT_SCRIPT))

// ---------- fake cordis ctx ----------
let tool
let postExecute
let preExecute
const ctx = {
  tools: { register: (t) => { tool = t } },
  logger: { info: () => {}, warn: (m) => console.log(`[warn] ${m}`) },
  on: (event, handler) => {
    if (event === 'tools/post-execute') postExecute = handler
    if (event === 'tools/pre-execute') preExecute = handler
  },
  subprocess: {
    spawn({ argv, cwd }) {
      const child = spawn(argv[0], argv.slice(1), { cwd, windowsHide: true })
      const out = []
      const err = []
      child.stdout.on('data', (d) => out.push(d))
      child.stderr.on('data', (d) => err.push(d))
      const done = new Promise((resolve) => {
        child.on('close', (code, sig) => resolve({ exitCode: code, signal: sig }))
      })
      const collected = {
        stdout: { readFrom: () => ({ text: Buffer.concat(out).toString('utf8') }) },
        stderr: { readFrom: () => ({ text: Buffer.concat(err).toString('utf8') }) },
      }
      return { done, collected }
    },
  },
}

apply(ctx, {
  skillsRoot,
  auditScript,
  powershell: PS,
  editGuard: { locksDir: join(root, 'locks'), pauseFile: join(root, 'vet', 'skill-auto-backup', 'PAUSE') },
})
const exec = { signal: new AbortController().signal }
const call = (args) => tool.execute(args, exec)
const nextReturning = (value) => async () => value ?? { kind: 'enter', additionalContexts: [] }

console.log('--- 1) tool definition ---')
check('tool name registered', tool?.name === 'skill_audit', String(tool?.name))
check('skill parameter declared', tool?.parameters?.properties?.skill?.type === 'string', JSON.stringify(tool?.parameters?.properties?.skill))
check('post-execute listener registered', typeof postExecute === 'function', String(typeof postExecute))

console.log('--- 2) planAudit (pure) ---')
check(
  'write into a skill dir → scoped to that skill',
  JSON.stringify(planAudit('write', { file_path: join(skillsRoot, 'demo-warn', 'SKILL.md') }, skillsRoot)) ===
    JSON.stringify({ skills: ['demo-warn'], scope: `write → 技能 demo-warn` }),
  JSON.stringify(planAudit('write', { file_path: join(skillsRoot, 'demo-warn', 'SKILL.md') }, skillsRoot)),
)
check('write outside skills → null', planAudit('write', { file_path: join(root, 'notes.md') }, skillsRoot) === null)
check(
  'read-only tool (read) → null even inside a skill',
  planAudit('read', { file_path: join(skillsRoot, 'demo-warn', 'SKILL.md') }, skillsRoot) === null,
)
check('glob → null', planAudit('glob', { path: skillsRoot }, skillsRoot) === null)
check(
  'edit into a skill script → scoped',
  planAudit('edit', { file_path: join(skillsRoot, 'demo-bad', 'scripts', 'nobom.ps1') }, skillsRoot)?.skills?.[0] === 'demo-bad',
)
// 「整批改写」判据必须与工具名无关：原先按工具名硬匹配，对没装那个备份插件的用户是死逻辑。
// 下面一律用中性名字，确保这条判据真的是按**调用形态**（mode 参数）而非名字触发的。
check(
  'any tool with mode:restore → full audit (name-independent)',
  planAudit('some_backup_plugin', { mode: 'restore' }, skillsRoot)?.skills === null,
)
check(
  'any tool with mode:backup → full audit (case-insensitive)',
  planAudit('another_sync_tool', { mode: 'BACKUP' }, skillsRoot)?.skills === null,
)
check('unrelated mode → null', planAudit('some_backup_plugin', { mode: 'nonsense' }, skillsRoot) === null)
check('no mode argument → null', planAudit('some_backup_plugin', { dryRun: true }, skillsRoot) === null)
check(
  'fullAuditTools opt-in covers tools whose mode arg is named differently',
  planAudit('my_restore_tool', { op: 'apply' }, skillsRoot, ['my_restore_tool'])?.skills === null,
)
check(
  'fullAuditTools does not leak onto other tools',
  planAudit('other_tool', { op: 'apply' }, skillsRoot, ['my_restore_tool']) === null,
)
check('read-only shell → null', planAudit('pwsh', { command: 'Get-ChildItem C:\\x\\skills' }, skillsRoot) === null)
check(
  'shell writing into skills → full audit',
  planAudit('pwsh', { command: 'Set-Content C:\\x\\skills\\a\\SKILL.md x' }, skillsRoot)?.skills === null,
)

// BOM 竞态宽限（2026-12-01）：write/edit 落 .ps1 时文件无 BOM，补 BOM 的插件注册在本插件之后，
// 首次审核必然只报 S1；判定只在「本次写入的就是 .ps1/.psm1 且所有 fail 都是 S1 且落在这个文件」时成立。
console.log('--- 2b) isBomRaceCandidate (pure) ---')
const ps1File = join(skillsRoot, 'demo-bad', 'scripts', 'nobom.ps1')
const s1Report = {
  fail: 2,
  results: [
    {
      skill: 'demo-bad',
      findings: [
        { code: 'S1', level: 'fail', message: '脚本缺少 UTF-8 BOM', file: ps1File },
        { code: 'S1', level: 'fail', message: '脚本解析失败', file: ps1File },
      ],
    },
  ],
}
check('write 落 .ps1 且只报 S1 → BOM 竞态候选', isBomRaceCandidate('write', { file_path: ps1File }, s1Report) === true)
check(
  'write 落 .md → 不是候选',
  isBomRaceCandidate('write', { file_path: join(skillsRoot, 'demo-warn', 'SKILL.md') }, s1Report) === false,
)
check(
  'fail 里混入非 S1 → 不是候选',
  isBomRaceCandidate('write', { file_path: ps1File }, {
    fail: 2,
    results: [{ skill: 'x', findings: [
      { code: 'S1', level: 'fail', message: 'no bom', file: ps1File },
      { code: 'V1', level: 'fail', message: 'version', file: ps1File },
    ] }],
  }) === false,
)
check(
  'S1 落在别的文件 → 不是候选',
  isBomRaceCandidate('write', { file_path: ps1File }, {
    fail: 1,
    results: [{ skill: 'x', findings: [
      { code: 'S1', level: 'fail', message: 'no bom', file: join(skillsRoot, 'other', 'a.ps1') },
    ] }],
  }) === false,
)
check('无 fail → 不是候选', isBomRaceCandidate('write', { file_path: ps1File }, { fail: 0, results: [] }) === false)
check('read 工具 → 不是候选', isBomRaceCandidate('read', { file_path: ps1File }, s1Report) === false)
// 2026-12-02 实测回归：真实 exec.arguments 的路径形态与参数键名都不固定，
// 判定必须规范化后比较（正/反斜杠混用、键名为 path），否则永远 false、误报照旧。
check(
  '正/反斜杠混用仍能匹配 → 候选',
  isBomRaceCandidate('write', { file_path: ps1File.replace(/\\/g, '/') }, s1Report) === true,
)
check('参数键名为 path 时也能匹配 → 候选', isBomRaceCandidate('write', { path: ps1File }, s1Report) === true)

// 分层判定（2026-09-17）：用户态技能目录**只留引擎真源**（没有 SKILL.md），核心流程由包内运行时技能提供。
// 于是"无 SKILL.md 的目录被改写"= 判据本身变了 → 必须全量重审；
// 同时它绝不能按目录名送 `-Skill`，否则引擎会对一个不是技能的东西报 `F1 缺少 SKILL.md`（每次改判据都被自己拦下）。
const engineHome = join(skillsRoot, 'engine-home', 'scripts', 'audit-skills.ps1')
check(
  'engine-home (no SKILL.md) edit → full audit, not a scoped F1 failure',
  planAudit('edit', { file_path: engineHome }, skillsRoot)?.skills === null,
  JSON.stringify(planAudit('edit', { file_path: engineHome }, skillsRoot)),
)
check(
  'engine-home full-audit scope says so',
  /全量/.test(planAudit('edit', { file_path: engineHome }, skillsRoot)?.scope ?? ''),
  planAudit('edit', { file_path: engineHome }, skillsRoot)?.scope,
)
check(
  'a real skill still audits scoped even though engine-home exists',
  planAudit('edit', { file_path: join(skillsRoot, 'demo-warn', 'SKILL.md') }, skillsRoot)?.skills?.[0] === 'demo-warn',
)
check(
  'mixed hit (skill + non-skill dir) → full audit wins',
  planAudit(
    'edit',
    { file_path: join(skillsRoot, 'demo-warn', 'SKILL.md'), extra: engineHome },
    skillsRoot,
  )?.skills === null,
)
check(
  'nonexistent skill dir → conservative full audit (never a bogus -Skill that the engine would reject)',
  planAudit('write', { file_path: join(skillsRoot, 'brand-new', 'SKILL.md') }, skillsRoot)?.skills === null,
)
check(
  'isSkillDir is injectable (5th arg)',
  planAudit('edit', { file_path: engineHome }, skillsRoot, [], () => true)?.skills?.[0] === 'engine-home',
)

console.log('--- 3) parseReport (pure) ---')
check('plain json parsed', parseReport('{"fail":1,"warn":0,"results":[]}')?.fail === 1)
check('noise before json tolerated', parseReport('WARNING: x\n{"fail":2,"results":[]}')?.fail === 2)
check('garbage → null', parseReport('not json at all') === null)
check('empty → null', parseReport('   ') === null)

console.log('--- 4) skill_audit tool: full audit ---')
let res = await call({})
check('full audit returns stdout', typeof res.stdout === 'string' && res.stdout.length > 0)
check('full audit reports the failing skill', /demo-bad/.test(res.stdout) && /\[失败\]/.test(res.stdout), res.stdout)
check('full audit reports the warning-only skill', /demo-warn/.test(res.stdout) && /\[注意\]/.test(res.stdout), res.stdout)

console.log('--- 5) skill_audit tool: scoped audit ---')
res = await call({ skill: 'demo-warn' })
check('scoped audit only mentions the requested skill', res.stdout.includes('demo-warn') && !res.stdout.includes('demo-bad'), res.stdout)
res = await call({ skill: 'demo-warn,demo-bad' })
check(
  'comma-separated multi-skill audit covers both (regression: -File argv does not split on commas)',
  res.stdout.includes('demo-warn') && res.stdout.includes('demo-bad'),
  res.stdout,
)

console.log('--- 6) post-execute: write into a skill dir injects context ---')
let nextCalls = 0
let out = await postExecute(
  { name: 'write', arguments: { file_path: join(skillsRoot, 'demo-warn', 'SKILL.md') }, signal: exec.signal },
  { content: [] },
  async () => { nextCalls++; return { kind: 'enter', additionalContexts: [] } },
)
check('next() delegated once', nextCalls === 1, `calls=${nextCalls}`)
check('context injected for warn-level finding', Array.isArray(out?.additionalContexts) && out.additionalContexts.length === 1, JSON.stringify(out)?.slice(0, 200))
check('injected message carries the audit header', JSON.stringify(out?.additionalContexts?.[0] ?? {}).includes('技能审核'), JSON.stringify(out?.additionalContexts?.[0] ?? {}).slice(0, 200))
// 会话 V4 契约：注入消息的 source.kind 必须是生产者自有 kind，'plugin' 会被宿主拒绝写入（turn 失败）。
check(
  'injected message source kind is producer-owned (V4 contract)',
  out?.additionalContexts?.[0]?.source?.kind === 'plugin:tool-skill-audit',
  JSON.stringify(out?.additionalContexts?.[0]?.source),
)

console.log('--- 6b) BOM race: retry after the downstream handler adds the BOM ---')
// 2026-12-02 端到端回归：write 落 .ps1（无 BOM）→ 首次审核只报 S1 → 下游 handler（模拟 dsh-ps1-bom）
// 补 BOM → 插件重审一次。旧逻辑在这里会把「未通过（fail 2）」注回给模型。
const bomScriptDir = join(skillsRoot, 'demo-warn', 'scripts')
mkdirSync(bomScriptDir, { recursive: true })
const bomScript = join(bomScriptDir, 'bomrace.ps1')
writeFileSync(bomScript, "# 无 BOM 中文测试\nWrite-Output '中文'\n")
let bomNextCalls = 0
out = await postExecute(
  { name: 'write', arguments: { file_path: bomScript }, signal: exec.signal },
  { content: [] },
  async () => {
    bomNextCalls++
    const buf = readFileSync(bomScript)
    if (!(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf)) {
      writeFileSync(bomScript, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), buf]))
    }
    return { kind: 'enter', additionalContexts: [] }
  },
)
check('downstream handler ran exactly once', bomNextCalls === 1, `calls=${bomNextCalls}`)
const bomCtx = JSON.stringify(out?.additionalContexts?.[0] ?? {})
check('BOM race retry cleared the false failure', !bomCtx.includes('未通过'), bomCtx.slice(0, 240))
rmSync(bomScript, { force: true })

console.log('--- 6c) edit guard: 会话级并发门（2026-12-02 并入） ---')
const gLocksDir = join(root, 'locks')
const gPause = join(root, 'vet', 'skill-auto-backup', 'PAUSE')
mkdirSync(gLocksDir, { recursive: true })
const GUARD_ME = 'session-smoke'
const setLock = (skill, sid) =>
  writeFileSync(join(gLocksDir, skill + '.lock'), JSON.stringify({ skill, sessionId: sid }), 'utf8')
const clearLock = (skill) => rmSync(join(gLocksDir, skill + '.lock'), { force: true })
let guardNext = 0
const callGuard = async (exec) => {
  guardNext = 0
  return preExecute(exec, async () => {
    guardNext++
    return { kind: 'allow' }
  })
}
const asMe = (exec) => ({ ...exec, agent: { session: { header: { id: GUARD_ME } } } })

check('pre-execute 监听器已注册', typeof preExecute === 'function')
let gd = await callGuard(asMe({ name: 'write', arguments: { file_path: join(skillsRoot, 'demo-warn', 'SKILL.md') } }))
check('无人持锁时写技能目录被拒绝', gd.kind === 'deny' && guardNext === 0, JSON.stringify(gd))
setLock('demo-warn', 'session-other')
gd = await callGuard(asMe({ name: 'write', arguments: { file_path: join(skillsRoot, 'demo-warn', 'SKILL.md') } }))
check('别的会话持锁时被拒绝且理由点名对方', gd.kind === 'deny' && String(gd.reason).includes('session-other'), JSON.stringify(gd))
setLock('demo-warn', GUARD_ME)
gd = await callGuard(asMe({ name: 'write', arguments: { file_path: join(skillsRoot, 'demo-warn', 'SKILL.md') } }))
check('本会话持锁后放行', gd.kind === 'allow' && guardNext === 1, JSON.stringify(gd))
gd = await callGuard(asMe({ name: 'write', arguments: { file_path: join(root, 'staging', 'x.md') } }))
check('TMP/非技能路径不限制', gd.kind === 'allow')
gd = await callGuard(asMe({ name: 'pwsh', arguments: { command: `Remove-Item -LiteralPath "${gPause}" -Force` } }))
check('持锁时删 PAUSE 放行', gd.kind === 'allow')
clearLock('demo-warn')
gd = await callGuard(asMe({ name: 'pwsh', arguments: { command: `Remove-Item -LiteralPath "${gPause}" -Force` } }))
check('无锁时删 PAUSE 被拒绝', gd.kind === 'deny')

// 2026-12-02 实测回归：日常命令用 $env:USERPROFILE 拼路径，按完整根路径匹配会漏（曾真的删掉 PAUSE）。
gd = await callGuard(
  asMe({
    name: 'pwsh',
    arguments: { command: 'Remove-Item -LiteralPath "$env:USERPROFILE\\.dsh\\vet\\skill-auto-backup\\PAUSE" -Force' },
  }),
)
check('变量路径删 PAUSE 也被拒绝', gd.kind === 'deny', JSON.stringify(gd))
gd = await callGuard(
  asMe({
    name: 'pwsh',
    arguments: { command: 'Copy-Item -Recurse "C:\\tmp\\x" "$env:USERPROFILE\\.dsh\\skills\\beta" -Force' },
  }),
)
check('变量路径写技能目录也被拒绝', gd.kind === 'deny', JSON.stringify(gd))
gd = await callGuard(
  asMe({
    name: 'pwsh',
    arguments: { command: 'Get-ChildItem "$env:USERPROFILE\\.dsh\\skills" | Select-Object -First 3' },
  }),
)
check('变量路径只读命令放行', gd.kind === 'allow')

// 2026-12-02 修正：它是安全门，默认启用（最初「配了才启用」，结果装上后没人配、门形同不存在）。
let preDefault = null
const ctxDefault = {
  tools: { register() {} },
  logger: { info() {}, warn() {}, debug() {} },
  on: (event, handler) => {
    if (event === 'tools/pre-execute') preDefault = handler
  },
}
apply(ctxDefault, { skillsRoot, auditScript, powershell: PS })
check('不传 editGuard 时默认启用（仍注册 pre-execute）', typeof preDefault === 'function')

console.log('--- 7) post-execute: unrelated write stays silent ---')
out = await postExecute(
  { name: 'write', arguments: { file_path: join(root, 'notes.md') }, signal: exec.signal },
  { content: [] },
  nextReturning({ kind: 'enter' }),
)
check('no context for unrelated path', !out?.additionalContexts, JSON.stringify(out))

console.log('--- 7b) post-execute: read-only tools stay silent ---')
out = await postExecute(
  { name: 'read', arguments: { file_path: join(skillsRoot, 'demo-warn', 'SKILL.md') }, signal: exec.signal },
  { content: [] },
  nextReturning({ kind: 'enter' }),
)
check('no context for read', !out?.additionalContexts, JSON.stringify(out))

console.log('--- 8) post-execute: restore audits everything (fails included) ---')
out = await postExecute(
  { name: 'any_backup_tool', arguments: { mode: 'restore' }, signal: exec.signal },
  { content: [] },
  nextReturning({ kind: 'enter' }),
)
check('context injected after restore', Array.isArray(out?.additionalContexts) && out.additionalContexts.length === 1)
check('restore context mentions the failing skill', JSON.stringify(out?.additionalContexts?.[0] ?? {}).includes('demo-bad'), JSON.stringify(out?.additionalContexts?.[0] ?? {}).slice(0, 300))
check('full-scope context omits warn details', !/\[warn\]/.test(JSON.stringify(out?.additionalContexts?.[0] ?? {})), JSON.stringify(out?.additionalContexts?.[0] ?? {}).slice(0, 300))

console.log('--- 8b) full-scope audit with only warnings stays quiet ---')
const warnOnlyRoot = join(root, 'skills-warn-only')
mkdirSync(join(warnOnlyRoot, 'demo-warn'), { recursive: true })
writeFileSync(join(warnOnlyRoot, 'demo-warn', 'SKILL.md'), readFileSync(join(skillsRoot, 'demo-warn', 'SKILL.md')))
let warnOnlyHandler
apply(
  { ...ctx, tools: { register: () => {} }, on: (_e, h) => { warnOnlyHandler = h } },
  { skillsRoot: warnOnlyRoot, auditScript, powershell: PS },
)
out = await warnOnlyHandler(
  { name: 'any_backup_tool', arguments: { mode: 'restore' }, signal: exec.signal },
  { content: [] },
  nextReturning({ kind: 'enter' }),
)
check('no context when every finding is warn-only', !out?.additionalContexts, JSON.stringify(out))

console.log('--- 9) missing engine fails closed / stays silent ---')
let tool2
const ctx2 = {
  ...ctx,
  tools: { register: (t) => { tool2 = t } },
  on: () => {},
}
apply(ctx2, { skillsRoot, auditScript: join(root, 'nope.ps1'), powershell: PS })
let threw = null
try { await tool2.execute({}, exec) } catch (e) { threw = e }
check('tool reports a missing engine', /不存在/.test(threw?.message ?? ''), threw?.message)
let silent
const ctx3 = { ...ctx, tools: { register: () => {} }, on: (_e, h) => { silent = h } }
apply(ctx3, { skillsRoot, auditScript: join(root, 'nope.ps1'), powershell: PS })
const silentOut = await silent(
  { name: 'write', arguments: { file_path: join(skillsRoot, 'demo-warn', 'SKILL.md') }, signal: exec.signal },
  { content: [] },
  nextReturning({ kind: 'enter' }),
)
check('auto path stays silent when the engine is missing', !silentOut?.additionalContexts, JSON.stringify(silentOut))

console.log('--- 10) engine resolution precedence ---')
{
  const only = (present) => (p) => present.includes(p)
  const cfgPath = join(root, 'cfg.ps1')
  const userEngine = join(skillsRoot, 'skill-audit', 'scripts', 'audit-skills.ps1')
  const bundledDir = join('X:', 'pkg', 'skill')
  const bundledEngine = join(bundledDir, 'scripts', 'audit-skills.ps1')
  const at = (opts) => resolveEngine({ skillsRoot, ...opts })?.source ?? null
  check('configured + exists → config', at({ configured: cfgPath, isFile: only([cfgPath]) }) === 'config')
  check(
    'configured + missing → null (no silent fallback to another engine)',
    at({ configured: cfgPath, bundledSkillDir: bundledDir, isFile: only([bundledEngine]) }) === null,
  )
  check('no config, user-land skill present → user-skill', at({ isFile: only([userEngine]) }) === 'user-skill')
  check(
    'no config, no user-land skill → bundled',
    at({ bundledSkillDir: bundledDir, isFile: only([bundledEngine]) }) === 'bundled',
  )
  check('nothing available → null', at({ isFile: only([]) }) === null)
}

console.log('--- 11) fallback skill registration guard ---')
const bundled = resolveBundledSkillDir(pluginDist)
check('bundled skill dir located from the built module', typeof bundled === 'string' && /[\\/]skill$/.test(bundled), String(bundled))
{
  let registered = null
  const skillsCtx = { skills: { register: (s) => { registered = s; return () => {} } } }
  const opts = { skillsRoot, bundledSkillDir: bundled, enginePath: 'E:/x.ps1' }

  // 用户态技能在场 → 一步都不能做：runtime 层高于 user 层，注册会遮蔽用户态技能本身。
  mkdirSync(join(skillsRoot, 'skill-audit'), { recursive: true })
  writeFileSync(join(skillsRoot, 'skill-audit', 'SKILL.md'), '---\nname: skill-audit\n---\n', 'utf8')
  check('user-land skill present → skipped', registerFallbackSkill(skillsCtx, opts) === 'skipped-user-skill')
  check('nothing registered while the user-land skill exists', registered === null)

  rmSync(join(skillsRoot, 'skill-audit'), { recursive: true, force: true })
  const verdict = registerFallbackSkill(skillsCtx, opts)
  check('user-land skill absent → registered', verdict === 'registered', verdict)
  check('registered under the canonical name', registered?.name === 'skill-audit', String(registered?.name))
  check('declares runtime source (required by dsh-skill)', registered?.source === 'runtime', String(registered?.source))
  check(
    'description / whenToUse parsed from the bundled frontmatter',
    (registered?.description ?? '').length > 40 && (registered?.whenToUse ?? '').length > 20,
    `desc=${(registered?.description ?? '').length} when=${(registered?.whenToUse ?? '').length}`,
  )
  check(
    'resourceBase points at the bundled dir (so relative paths resolve)',
    registered?.resourceBase?.kind === 'directory' && registered.resourceBase.path === bundled,
    JSON.stringify(registered?.resourceBase),
  )
  check('engine path substituted into the body', (registered?.content ?? '').includes('E:/x.ps1'))
  check('no skills service → skipped', registerFallbackSkill({}, opts) === 'skipped-no-service')
}

console.log('--- 12) bundled assets integrity ---')
{
  const bundledEngine = join(bundled, 'scripts', 'audit-skills.ps1')
  check('bundled engine shipped', existsSync(bundledEngine))
  const bom = readFileSync(bundledEngine).subarray(0, 3)
  check(
    'bundled engine keeps its UTF-8 BOM (5.1 would mis-decode Chinese without it)',
    bom[0] === 0xef && bom[1] === 0xbb && bom[2] === 0xbf,
    [...bom].join(','),
  )
  const bundledMd = readFileSync(join(bundled, 'SKILL.md'), 'utf8')
  check('bundled SKILL.md is the real skill (name matches)', /^name:\s*skill-audit\s*$/m.test(bundledMd))

  // 包内技能**不得引用只存在于作者机器上的技能名**。那些名字进了随包发布的正文，对使用者
  // 就是一条死引用（他会去找、然后找不到），同时也把作者本机的技能构成暴露了出去。
  // 放在这里而不是审核扩展里：被检对象是**包内发布物**，它不在技能根下、扩展扫不到；
  // 而技能根下的本机技能本来就允许互提技能名（有 related_skills 契约），没有可检的东西。
  // 第三方克隆本仓库时其技能根里没有这些名字，本项自然不产生噪音。
  const realSkillsRoot = join(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.dsh', 'skills')
  if (existsSync(realSkillsRoot)) {
    const localOnly = readdirSync(realSkillsRoot)
      .filter((n) => n !== 'skill-audit' && existsSync(join(realSkillsRoot, n, 'SKILL.md')))
    const leaked = localOnly.filter((n) => bundledMd.includes(n))
    check(
      'bundled SKILL.md names no local-only skill',
      leaked.length === 0,
      leaked.length > 0 ? `泄漏本机技能名：${leaked.join(', ')}` : '',
    )
  }

  const sample =
    'a "$env:USERPROFILE\\.dsh\\skills\\skill-audit\\scripts\\audit-skills.ps1" b <DSH_HOME>/skills/skill-audit/scripts/audit-skills.ps1 c'
  const rewritten = rewriteEnginePaths(sample, 'E:/x.ps1')
  check('rewrites the $env:USERPROFILE literal', !rewritten.includes('$env:USERPROFILE'), rewritten)
  check('rewrites the <DSH_HOME> literal', !rewritten.includes('<DSH_HOME>'), rewritten)
  check('replaces every occurrence', (rewritten.match(/E:\/x\.ps1/g) ?? []).length === 2, rewritten)

  // 包内 SKILL.md 是技能正文的**真源**，而它不在任何技能根里——所以本机那套自动审核
  // 覆盖不到它。唯一还能审它的地方就是这里。
  // 按真实技能布局摆好（目录名必须等于 frontmatter 里的 name），再用真引擎跑一遍全部判据。
  const selfRoot = join(root, 'self-audit-skills')
  mkdirSync(selfRoot, { recursive: true })
  cpSync(bundled, join(selfRoot, 'skill-audit'), { recursive: true })
  const self = await new Promise((resolvePromise) => {
    const child = spawn(
      PS,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', auditScript, '-SkillsRoot', selfRoot, '-Skill', 'skill-audit', '-Json'],
      { windowsHide: true },
    )
    const out = []
    const err = []
    child.stdout.on('data', (d) => out.push(d))
    child.stderr.on('data', (d) => err.push(d))
    child.on('close', (code) =>
      resolvePromise({ code, out: Buffer.concat(out).toString('utf8'), err: Buffer.concat(err).toString('utf8') }),
    )
  })
  const selfReport = parseReport(self.out)
  check(
    'bundled SKILL.md passes the real engine with 0 fail',
    selfReport !== null && selfReport.fail === 0,
    selfReport ? `fail=${selfReport.fail} ${JSON.stringify(selfReport.results?.[0]?.findings ?? [])}` : self.err || self.out,
  )
  check(
    'bundled skill is discoverable as a skill (its own SKILL.md is present in the mirror)',
    existsSync(join(selfRoot, 'skill-audit', 'SKILL.md')),
  )
}

console.log('--- 12b) version 判据 V1/V2 (real engine + throwaway git repo) ---')
{
  const gitRoot = join(root, 'version-skills-root')
  const verSkill = join(gitRoot, 'ver-demo')
  mkdirSync(verSkill, { recursive: true })
  const verMd = join(verSkill, 'SKILL.md')
  const writeVerSkill = (version, body) =>
    writeFileSync(
      verMd,
      [
        '---',
        'name: ver-demo',
        'description: "版本号判据冒烟用的技能：三段式格式与递增/忘 bump 的判定目标，供 V1/V2 断言使用。"',
        'whenToUse: "测试"',
        `version: ${version}`,
        'last_updated: 2026-09-24',
        '---',
        '',
        '# ver-demo',
        '',
        body,
        '',
      ].join('\n'),
      'utf8',
    )
  const git = (...args) => spawnSync('git', ['-C', gitRoot, ...args], { encoding: 'utf8', windowsHide: true })
  const engineRun = (skillsRoot) => {
    const r = spawnSync(
      PS,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', auditScript, '-SkillsRoot', skillsRoot, '-Skill', 'ver-demo', '-Json', '-NoLog'],
      { encoding: 'utf8', windowsHide: true },
    )
    return parseReport(r.stdout)
  }
  const codesOf = (report) => (report?.results?.[0]?.findings ?? []).map((f) => f.code)

  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'smoke@local')
  git('config', 'user.name', 'smoke')
  writeVerSkill('1.0.0', '正文 A')
  git('add', '-A')
  git('commit', '-qm', 'init')

  check(
    'V2 stays quiet when the working tree matches HEAD (nothing was edited)',
    !codesOf(engineRun(gitRoot)).includes('V2'),
    JSON.stringify(codesOf(engineRun(gitRoot))),
  )
  writeVerSkill('1.0.0', '正文 B')
  check('V2 warns when SKILL.md changed without a bump', codesOf(engineRun(gitRoot)).includes('V2'), JSON.stringify(codesOf(engineRun(gitRoot))))
  git('add', '-A')
  git('commit', '-qm', 'content B')
  writeFileSync(verMd, readFileSync(verMd, 'utf8') + '\n', 'utf8')
  check(
    'V2 stays quiet for whitespace-only edits (纯排版可不 bump)',
    !codesOf(engineRun(gitRoot)).includes('V2'),
    JSON.stringify(codesOf(engineRun(gitRoot))),
  )
  writeVerSkill('1.1.0', '正文 C')
  check('V2 stays quiet after a proper bump', !codesOf(engineRun(gitRoot)).includes('V2'), JSON.stringify(codesOf(engineRun(gitRoot))))
  writeVerSkill('1.0', '正文 C')
  check('V1 fails a non-three-part version', codesOf(engineRun(gitRoot)).includes('V1'), JSON.stringify(codesOf(engineRun(gitRoot))))
  writeVerSkill('0.9.0', '正文 C')
  check('V2 warns on a downgrade', codesOf(engineRun(gitRoot)).includes('V2'), JSON.stringify(codesOf(engineRun(gitRoot))))

  // 非 git 目录（活跃源技能根的真实形态）必须沉默：静态层拿不到"上一版"，猜就是误报。
  const nonGitRoot = join(root, 'version-skills-nongit')
  mkdirSync(join(nonGitRoot, 'ver-demo'), { recursive: true })
  writeFileSync(join(nonGitRoot, 'ver-demo', 'SKILL.md'), readFileSync(verMd))
  check(
    'V2 stays silent outside a git work tree (no false positives)',
    !codesOf(engineRun(nonGitRoot)).includes('V2'),
    JSON.stringify(codesOf(engineRun(nonGitRoot))),
  )
}

console.log('--- 12c) SS1/SS2 core syntax checks (real engine + bundled runtimes) ---')
{
  const syntaxRoot = join(root, 'syntax-skills-root')
  const makeSkill = (name, files) => {
    const dir = join(syntaxRoot, name)
    mkdirSync(join(dir, 'scripts'), { recursive: true })
    writeFileSync(
      join(dir, 'SKILL.md'),
      [
        '---',
        `name: ${name}`,
        'description: "SS1/SS2 核心语法判据夹具：只用于审核引擎回归，不属于真实技能。"',
        'whenToUse: "测试"',
        'version: 1.0.0',
        'last_updated: 2026-12-16',
        '---',
        '',
        `# ${name}`,
        '',
      ].join('\n'),
      'utf8',
    )
    for (const [rel, data] of Object.entries(files)) {
      const target = join(dir, rel)
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, data)
    }
    return dir
  }
  const runSyntax = (skillName, env = process.env) => {
    const r = spawnSync(
      PS,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', auditScript, '-SkillsRoot', syntaxRoot, '-Skill', skillName, '-Json', '-NoLog'],
      { encoding: 'utf8', windowsHide: true, env },
    )
    return parseReport(r.stdout)
  }
  const findingsOf = (report) => report?.results?.[0]?.findings ?? []

  const mixedDir = makeSkill('ss-mixed', {
    'scripts/bad.mjs': 'export const broken = ;\n',
    'scripts/bad.py': 'def broken(:\n    pass\n',
    'scripts/bad-encoding.py': Buffer.from([0xff, 0xfe, 0x00, 0x61]),
    'scripts/good.mjs': 'export const ok = 1\n',
    'scripts/good.cjs': 'module.exports = 1\n',
    'scripts/good.py': 'def ok():\n    return 1\n',
    'scripts/ignored.ts': 'const broken: number = ;\n',
    'scripts/notes.md': 'not code\n',
    'scripts/node_modules/pkg/broken.js': 'export const = ;\n',
    'scripts/__pycache__/broken.py': 'def broken(:\n',
  })
  const mixedReport = runSyntax('ss-mixed')
  const mixedFindings = findingsOf(mixedReport)
  const ss1 = mixedFindings.filter((f) => f.code === 'SS1')
  const ss2 = mixedFindings.filter((f) => f.code === 'SS2')
  check('SS1 reports a bad .mjs as fail', ss1.length === 1 && ss1[0].level === 'fail' && /bad\.mjs$/.test(ss1[0].file), JSON.stringify(ss1))
  check('SS1 stays quiet for valid .mjs/.cjs', ss1.every((f) => !/good\.(mjs|cjs)$/.test(f.file)), JSON.stringify(ss1))
  check('SS2 reports a bad .py syntax as fail', ss2.some((f) => f.level === 'fail' && /bad\.py$/.test(f.file)), JSON.stringify(ss2))
  check('SS2 reports unreadable/encoding error as warn, not fail', ss2.some((f) => f.level === 'warn' && /bad-encoding\.py$/.test(f.file)), JSON.stringify(ss2))
  check('SS2 stays quiet for valid .py', ss2.every((f) => !/good\.py$/.test(f.file)), JSON.stringify(ss2))
  check(
    'SS ignores .ts/.md, node_modules and __pycache__',
    [...ss1, ...ss2].every((f) => !/ignored\.ts$|notes\.md$|node_modules|__pycache__/.test(f.file)),
    JSON.stringify([...ss1, ...ss2]),
  )
  check('script count includes JS/Python checked by SS', mixedReport?.results?.[0]?.scripts === 6, JSON.stringify(mixedReport?.results?.[0]?.scripts))
  makeSkill('ss-clean', { 'scripts/good.py': 'value = 1\n', 'scripts/good.mjs': 'export const ok = 2\n' })
  const cleanDir = join(syntaxRoot, 'ss-clean')
  const cleanFindings = findingsOf(runSyntax('ss-clean'))
  check('SS emits nothing for clean JS/Python', cleanFindings.every((f) => f.code !== 'SS1' && f.code !== 'SS2'), JSON.stringify(cleanFindings))
  check('ast.parse does not create __pycache__ in the skill', !existsSync(join(cleanDir, 'scripts', '__pycache__')))

  makeSkill('ss-no-runtime', { 'scripts/bad.mjs': 'export const broken = ;\n', 'scripts/bad.py': 'def broken(:\n' })
  const emptyHome = join(root, 'empty-dsh-home')
  mkdirSync(emptyHome, { recursive: true })
  const noRuntimeFindings = findingsOf(runSyntax('ss-no-runtime', { ...process.env, DSH_HOME: emptyHome }))
  check(
    'missing bundled interpreters make SS silent (never false fail)',
    noRuntimeFindings.every((f) => f.code !== 'SS1' && f.code !== 'SS2') && noRuntimeFindings.every((f) => f.level !== 'fail'),
    JSON.stringify(noRuntimeFindings),
  )
}

console.log('--- 13) apply() reports which engine won ---')
{
  const logs = []
  let liveTool
  apply(
    { ...ctx, tools: { register: (t) => { liveTool = t } }, logger: { info: (m) => logs.push(m), warn: () => {} } },
    { skillsRoot, powershell: PS }, // 不传 auditScript → 走自动解析
  )
  const line = logs.join('\n')
  check('startup log names the resolved engine source', /engine=.*\((config|user-skill|bundled|MISSING)\)/.test(line), line)
  check('startup log reports the fallback-skill verdict', /fallbackSkill=(registered|skipped-[a-z-]+)/.test(line), line)
  check('tool still registered without an explicit auditScript', liveTool?.name === 'skill_audit', String(liveTool?.name))
}

console.log('--- 14) autoBackup: 审核通过才触发、await 到跑完、失败不触发 ---')
{
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const marker = join(root, 'auto-backup-calls.txt')
  const fakeScript = join(root, 'fake-auto-backup.ps1')
  // 假执行器：被调用就往标记文件追加一行（路径用单引号包，避免 PS 解析反斜杠）
  writeFileSync(fakeScript, `Add-Content -LiteralPath '${marker.replace(/'/g, "''")}' -Value 'called'\r\n`, 'utf8')

  const calls = []
  const mkCtx = (handlerRef) => ({
    ...ctx,
    tools: { register: () => {} },
    logger: { info: () => {}, warn: () => {} },
    on: (_e, fn) => { handlerRef.fn = fn },
    subprocess: {
      spawn(opts) {
        calls.push(opts.argv)
        return ctx.subprocess.spawn(opts)
      },
    },
  })

  // a) 审核通过（demo-warn 只有 warn）→ 触发一次；handler 返回时备份已跑完（证明是 await 的）
  {
    const ref = {}
    apply(mkCtx(ref), { skillsRoot, auditScript, powershell: PS, autoBackup: { scriptPath: fakeScript, debounceMs: 0 } })
    const fire = (skill) =>
      ref.fn(
        { name: 'write', arguments: { file_path: join(skillsRoot, skill, 'SKILL.md') }, signal: exec.signal },
        { content: [] },
        nextReturning({ kind: 'enter' }),
      )
    await fire('demo-warn')
    // 不 sleep：0.3.1 修复的就是"handler 返回时备份还没跑完，宿主随后把子进程静默取消"——这里必须立刻可见
    const linesImmediately = existsSync(marker) ? readFileSync(marker, 'utf8').trim().split(/\r?\n/).filter(Boolean) : []
    check('handler 返回时执行器已完成（await 生效）', linesImmediately.length === 1, `lines=${linesImmediately.length}`)
    await sleep(400)
    const lines = existsSync(marker) ? readFileSync(marker, 'utf8').trim().split(/\r?\n/).filter(Boolean) : []
    check('审核通过后执行器被调用一次', lines.length === 1, `lines=${lines.length}`)
    const backupCall = calls.find((a) => a.some((x) => String(x).includes('fake-auto-backup.ps1')))
    check('执行器收到 -Once', !!backupCall && backupCall.includes('-Once'), JSON.stringify(backupCall))
    check(
      '执行器显式收到 -LiveRoot（子进程是干净环境，不能依赖 DSH_HOME 环境变量）',
      !!backupCall && backupCall.includes('-LiveRoot') && backupCall.includes(skillsRoot),
      JSON.stringify(backupCall && backupCall.filter((x) => String(x).includes('LiveRoot'))),
    )
    check(
      '执行器以 PowerShell 启动',
      !!backupCall && /powershell/i.test(String(backupCall[0])),
      JSON.stringify(backupCall && backupCall[0]),
    )
  }

  // b) 审核 fail（demo-bad）→ 不触发
  {
    const before = calls.length
    const ref = {}
    apply(mkCtx(ref), { skillsRoot, auditScript, powershell: PS, autoBackup: { scriptPath: fakeScript, debounceMs: 0 } })
    await ref.fn(
      { name: 'write', arguments: { file_path: join(skillsRoot, 'demo-bad', 'SKILL.md') }, signal: exec.signal },
      { content: [] },
      nextReturning({ kind: 'enter' }),
    )
    await sleep(800)
    const backupCalls = calls.slice(before).filter((a) => a.some((x) => String(x).includes('fake-auto-backup.ps1')))
    check('审核 fail ≠ 0 时不触发备份', backupCalls.length === 0, JSON.stringify(backupCalls))
  }

  // c) 不配置 autoBackup → 不触发（默认行为不变）
  {
    const before = calls.length
    const ref = {}
    apply(mkCtx(ref), { skillsRoot, auditScript, powershell: PS })
    await ref.fn(
      { name: 'write', arguments: { file_path: join(skillsRoot, 'demo-warn', 'SKILL.md') }, signal: exec.signal },
      { content: [] },
      nextReturning({ kind: 'enter' }),
    )
    await sleep(400)
    const backupCalls = calls.slice(before).filter((a) => a.some((x) => String(x).includes('auto-backup-skills.ps1')))
    check('未配置 autoBackup → 不触发', backupCalls.length === 0, JSON.stringify(backupCalls))
  }

  // d) 执行器路径不存在 → 静默降级，不影响工具调用
  {
    const ref = {}
    apply(mkCtx(ref), {
      skillsRoot,
      auditScript,
      powershell: PS,
      autoBackup: { scriptPath: join(root, 'no-such-backup.ps1'), debounceMs: 0 },
    })
    const out = await ref.fn(
      { name: 'write', arguments: { file_path: join(skillsRoot, 'demo-warn', 'SKILL.md') }, signal: exec.signal },
      { content: [] },
      nextReturning({ kind: 'enter' }),
    )
    await sleep(400)
    check('执行器缺失时工具调用照常返回', typeof out === 'object', JSON.stringify(out)?.slice(0, 120))
  }
}

// ---------- bundled executor capability self-check (0.3.4) ----------
// 目的：把「两份执行器副本只有一份改了」变成发布前可拦的失败（0.3.3 曾被这个坑咬中：
// 先给 live 副本加归档护栏、包内仍是旧版，插件形态照旧写回仓库）。
{
  const execText = readFileSync(new URL('../skill/scripts/auto-backup-skills.ps1', import.meta.url), 'utf8')
  const caps = [
    ['SKIP-ARCHIVED', '归档护栏'],
    ['SKIP-MERGING', '合并现场护栏'],
    ['SKIP-REPO-VERSION', '写回方向护栏'],
    ['AUDIT-FALLBACK', '审核结果三层取值'],
    ['Save-AuditRaw', '解析失败原文留档'],
  ]
  for (const [needle, label] of caps) {
    check(`bundled executor 含${label}（${needle}）`, execText.includes(needle))
  }
  check('bundled executor 不再把 -NoLog 传给引擎（否则自断回落第二层）', !/-Json\s+-NoLog/.test(execText))
}

rmSync(root, { recursive: true, force: true })
console.log('')
console.log(failures === 0 ? 'ALL SMOKE TESTS PASSED' : `FAILED CHECKS: ${failures}`)
process.exit(failures === 0 ? 0 : 1)
