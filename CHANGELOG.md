# Changelog

All notable changes to this package are documented in this file.
本文件记录本包的重要变更。

## [0.6.0] - 2026-12-16

**Built-in SS1/SS2 syntax checks for `.js`/`.mjs`/`.cjs`/`.py` scripts / 核心引擎内置非 PowerShell 脚本语法审核**

- 缺口：审核引擎原有 S1 只覆盖 `.ps1`；技能 `scripts/` 下的 `.js`/`.mjs`/`.cjs`/`.py` 语法写坏也能通过并被自动入库。泛用判据从 `skill-audit-ops` 的本机 `audit_extension` 正式迁入本包，真源只剩一处。
- **SS1 → fail**：`scripts/` 下 `.js`/`.mjs`/`.cjs` 用 DSH 捆绑 node 做 `--check`；解析失败记 fail。
- **SS2 → fail / warn**：`scripts/` 下 `.py` 用 DSH 捆绑 python 的 `ast.parse`（不生成 `__pycache__`）；语法错记 fail，读不出/编码异常等非语法原因只记 warn。
- 边界：只扫技能的 `scripts/`；跳过 `node_modules`/`__pycache__`/`.git` 与超过 512 KB 的文件；`.ps1` 仍只由 S1 判。解释器现场在 `$DSH_HOME/dsh-runtimes`（再回落用户家目录 `.dsh`）查找，取不到就不判、绝不误报；探针写系统临时目录、用完即删。审核结果里的脚本计数现在包含 S1 与 SS 判据实际检查的文件。
- 验证：`test/smoke.mjs` 新增真实引擎夹具覆盖 SS1 fail、SS2 fail、SS2 warn、干净文件不报、忽略目录/扩展名不报、解释器缺失时沉默、不生成 `__pycache__`；`npm test` 全过。版本 0.5.3 → 0.6.0（新增一整块审核能力，minor）；包内技能文档 `skill-audit` 1.1.3 → 1.2.0。
- The old S1 rule only covered PowerShell. JS-family and Python scripts are now checked in-core with the bundled interpreters, with the same conservative boundaries (no interpreter → skip; only `scripts/`; no build artifacts). The temporary `skill-audit-ops` local extension can be removed after this release is installed.

## [0.5.3] - 2026-12-13

**Widen the `engines.dsh` upper bound for the 0.3.0 line / 放宽 `engines.dsh` 上界，覆盖 0.3.0 线**

- 背景：`engines.dsh` 原为 `>=0.2.0-rc.2 <0.3.0`，上界不含 0.3.0 线。在 DSH `0.3.0-rc.1` 上目前
  靠预发布号的宽松判定被放行，但 `0.3.0` **正式版**没有预发布后缀，`<0.3.0` 对它必然不成立——
  正式版一发布，本插件会被拒载，技能审核与「审核通过自动入库」通道同时失效。
- 修法：上界放宽为 `<0.4.0`，下限不变（`>=0.2.0-rc.2`）。不改业务代码、不改判据、
  不改 `peerDependencies`（宿主优先看 `engines.dsh`）。`scripts/check-manifest.mjs` 的
  「`engines.dsh` 非空」门禁照常通过。
- 版本号 0.5.2 → 0.5.3（声明修正，patch）。
- Background: the bound excluded the 0.3.0 line; a final `0.3.0` would be refused and take both
  skill auditing and the auto-backup-on-pass channel offline. Bound is now `<0.4.0`.
- 0.5.2 → 0.5.3 (declaration fix, patch).

## [0.5.2] - 2026-12-02

**editGuard is on by default / 编辑并发门改为默认启用**

- 问题：0.5.0/0.5.1 沿用了 `autoBackup` 的「配了才启用」，但两者性质不同——`autoBackup` 是可选项，`editGuard` 是**安全门**。结果装上后没人配置，门等于不存在（0.5.0 装好当天就因此完全不生效，是那次漏洞之一）。用户 2026-12-02 指出「为什么要配置，不能默认吗」。
- 修法：**默认启用**；只有 `editGuard: false` 或 `editGuard: { enabled: false }` 才关闭。路径缺省按 `DSH_HOME` 推导，无需任何配置。
- 回归：smoke 新增「不传 `editGuard` 时默认启用（仍注册 pre-execute）」。
- 版本 0.5.1 → 0.5.2（行为修正，patch）。

## [0.5.1] - 2026-12-02

**Edit guard: path matching switched to segment matching / 守卫路径匹配改为片段匹配（修变量路径漏判）**

- 现象（0.5.0 装好后实测）：用 `Remove-Item -LiteralPath "$env:USERPROFILE\.dsh\vet\skill-auto-backup\PAUSE"` 删 PAUSE **没有被拦**——命令里是变量路径，而守卫按「完整根路径」比对，匹配不到就直接放行了。写技能目录同理（`Copy-Item x "$env:USERPROFILE\.dsh\skills\beta"` 也绕过）。
- 修法：shell 命令里的技能路径改为按 `skills\<技能名>` **片段**识别（`write`/`edit` 工具仍按绝对路径判定，不受影响）；PAUSE 改为按 `skill-auto-backup\PAUSE` 片段识别；脚本自身路径（以 `.ps1` 等扩展名结尾）继续排除。
- 回归：smoke 6c 组新增三条——变量路径删 PAUSE 被拒、变量路径写技能目录被拒、变量路径只读命令放行。
- 版本 0.5.0 → 0.5.1（修 bug）。

## [0.5.0] - 2026-12-02

**Skills edit guard: tool-layer concurrency control / 技能编辑并发门：工具层硬拦**

- 背景（2026-12-02 用户裁定）：并发约束**不靠** `AGENTS.md` 提示词控制，改由插件在工具层硬拦；边界＝在临时目录里改技能**不限制**，把改动挪进技能目录 / 删 `PAUSE` / 放锁这三类动作才受控。
- 新增 `tools/pre-execute` 守卫（`src/edit-guard.ts`，配置项 `editGuard`）：
  1. `write`/`edit` 等写工具，目标落在 `<skillsRoot>\<技能>\` 下 → 必须是**本会话**持有该技能编辑锁；
  2. shell 命令含写操作且解析出技能路径 → 同上（防 `Copy-Item` / `robocopy` 绕过）；
  3. 删除 `PAUSE` → 本会话必须**至少持有一把**技能锁；
  4. 删除 `locks\<技能>.lock` → 只能删本会话自己的。
- **为什么并入本插件**（而不是独立包或 config-git-backup）：执行器已经按同一批锁做 `LOCKED-SKIP` 跳过入库，把「编辑期不许写」放在同一插件里，锁的读写两侧同源，规则与实现不会各改各的。
- 边界：脚本自身路径（`…\skills\<技能>\scripts\x.ps1`）不算写入目标；`%TEMP%` 路径完全放行；`2>&1` 不当写操作；用变量/相对路径拼出的目标不在检测范围；守卫自身异常 **fail-open**。
- 会话标识取 `exec.agent.session.header.id`（宿主进程环境里没有 `DSH_SESSION_ID`，2026-12-02 用临时探测插件实测确认）。
- 测试：smoke 新增 6c 组——无人持锁写技能目录被拒、他人持锁被拒且理由点名对方、本会话持锁放行、TMP 路径放行、删 `PAUSE` 需持锁。

## [0.4.1] - 2026-12-02

**BOM-race retry actually fires / BOM 竞态重审真正生效**

- Fix (found right after 0.4.0 shipped and the host was restarted): the guard added in 0.4.0 never
  triggered — `isBomRaceCandidate` read only `args.file_path` and compared paths **without
  normalizing separators**, so a forward-slash path (or a different argument key) made the candidate
  test return false and the old "missing BOM" failure was still reported to the model. It now
  reuses `candidatePaths` (the same key set the audit planner uses) and normalizes both sides
  (`realpath` → `/`→`\` → lower-case) before comparing — which covers forward/backward slashes,
  alternate argument keys and Windows 8.3 short names.
- 修复（0.4.0 发布并重启后立刻发现）：0.4.0 加的重审护栏实际**从未触发**——`isBomRaceCandidate`
  只读 `args.file_path`，且路径比较**没有规范化分隔符**，于是正斜杠路径或不同的参数键名会让判定
  返回 false，旧的「缺少 BOM」误报照旧出现。现改为复用 `candidatePaths`（与审核规划器同一套键名），
  并在比较前把两侧统一成「realpath → 反斜杠 → 小写」——覆盖正/反斜杠混用、不同参数键名与 Windows 8.3 短名。
- New regression assertions: forward/backward-slash mixing and the `path` argument key both count
  as candidates, plus an end-to-end handler case that simulates the downstream handler adding the
  BOM and asserts the false failure is cleared. 新增回归断言：正/反斜杠混用、参数键名为 `path`
  均判为候选；另加一条端到端 handler 用例（模拟下游补 BOM，断言误报被清除）。

## [0.4.0] - 2026-12-01

**Executor honors per-skill edit locks / 执行器按技能锁跳过，并在复制前复核内容**

- Executor (`skill/scripts/auto-backup-skills.ps1`) gains three guards:
  - `-LocksDir` (default `<DSH_HOME>\vet\skill-auto-backup\locks`). A skill held by an unexpired lock
    (`<skill>.lock`, written by the `skill-audit-ops` skill's `skill-edit-lock.ps1`) is removed from
    the change set **instead of aborting the whole round** — different skills still back up in
    parallel, while an in-progress edit never lands in the repo.
  - An expired lock is treated as released and logged as `LOCK-STALE`; a crashed session must not
    block that skill from being backed up forever.
  - Before copying, every candidate skill is re-hashed and dropped if its content changed after the
    audit passed (`AUDIT-STALE`), closing the gap between "audit passed" and "copied into repo".
- Verified with isolation fixtures: lock held → `LOCKED-SKIP` + the other skill still processed;
  expired lock → `LOCK-STALE` + processed; no lock → both processed; content changed during audit →
  both `AUDIT-STALE`, nothing committed.
- 执行器新增三道护栏：按技能锁跳过（`LOCKED-SKIP`；锁由技能 `skill-audit-ops` 的
  `skill-edit-lock.ps1` 维护，目录默认 `<DSH_HOME>\vet\skill-auto-backup\locks`，只跳过被锁的那个
  技能，其余技能照常入库）、过期锁按已释放处理并记 `LOCK-STALE`（崩溃残留不得永久挡住入库）、
  复制前重新哈希比对（审核通过后内容又被改则记 `AUDIT-STALE` 并跳过）。
- 新增参数 `-LocksDir`；不传时按 `DSH_HOME` 推导，锁目录不存在时行为与 0.3.5 一致。
- `tools/post-execute` **BOM race fix**: the host writes UTF-8 **without** BOM, and the BOM-adding
  plugin (`dsh-ps1-bom`) registers **after** this plugin on the same serial waterfall — so the first
  audit always reported `S1` (missing BOM / PowerShell 5.1 parse failure) on a freshly written
  `.ps1` file; three false alarms on 2026-12-01 alone. Now, when every failure of the first audit is
  `S1` **and** points at the `.ps1`/`.psm1` file just written by this very call, the plugin re-audits
  once after the downstream handlers have run (i.e. after the BOM was added) and reports/acts on that
  result. Any non-`S1` finding keeps the old path, and a retry that still fails is reported as before.
- BOM 竞态修复：宿主写入的 UTF-8 文本**不带** BOM，而补 BOM 的插件（`dsh-ps1-bom`）在同一个串行
  waterfall 上注册在本插件**之后**，于是每次 write/edit 落 `.ps1` 后第一次审核必然报 `S1`（缺 BOM／
  5.1 解析失败）——2026-12-01 一晚连中三次误报。现在：若首次审核的 fail **全部**是 `S1` 且都指向本次
  调用刚写入的那个 `.ps1`/`.psm1`，则在下游 handler 跑完（BOM 已补）后**重审一次**，以重审结果上报并
  决定是否自动备份；混入任何非 `S1` 的 fail 一律不走这条路，重审仍失败照常上报。纯函数
  `isBomRaceCandidate` 已导出，smoke 新增 6 条断言覆盖。

## [0.3.5] - 2026-11-13

**Version read is no longer truncated / 版本读取不再截断，写回护栏不再漏技能**

- Executor fix (`skill/scripts/auto-backup-skills.ps1`): `Get-SkillVersion` used
  `Get-Content -TotalCount 40`, so a `SKILL.md` whose `version` line sits past line 40 was read as
  "unknown version" — and the write-direction guard (`SKIP-REPO-VERSION`) **silently failed open** for
  that skill. Real case measured on this host: `r-d-ledger-maintenance` has `version` on **line 113**.
  Now reads the whole file. Verified on this host with a throwaway isolation fixture (kept outside the
  repo); the shipped smoke suite does not add a behaviour-level case for this.
- 执行器修复：`Get-SkillVersion` 原本只读 `SKILL.md` 前 40 行找 `version`，`version` 落在 40 行之后的技能
  会被判成「读不到版本」，于是**写回方向护栏对它的 fail-open**（不挡）。本机实测命中：
  `r-d-ledger-maintenance` 的 version 在 **L113**。改为读全文；已用一次性隔离夹具在本机验证（夹具不在仓库内），本次未给 smoke 增加该行为级用例。

## [0.3.4] - 2026-11-13

**Never roll the repo back + never commit a half-resolved merge / 不把仓库改旧、不替人提交没解完的合并**

- Executor (`skill/scripts/auto-backup-skills.ps1`; the bundled copy and the live
  `skills/skill-audit-ops/scripts/` copy are byte-identical again):
  - **Three-layer audit result** — the audit engine's JSON shares stdout with any external program the rules
    invoke (`git` / `python`), so parsing it wholesale fails and the whole round was mislabelled `AUDIT-ERROR`
    (14 consecutive rounds were silently skipped on 2026-11-12). Now: ① stdout with stderr kept separate;
    ② fall back to the engine's own `vet/skill-audits/audit-<ts>.json` — **only the file produced by *this* round**
    (pre-call snapshot) and only if it covers every skill named this round; ③ otherwise archive stdout+stderr to
    `audit-raw-<ts>.txt` and stay fail-closed. Logs `AUDIT-FALLBACK` when layer ② is used.
  - **Write-direction guard** — compares `SKILL.md` versions before copying; **never writes back when the repo
    version ≥ the live version** (`SKIP-REPO-VERSION`; per skill `SKIP-REPO-NEWER` / `SKIP-REPO-SAME`). Fixes the
    2026-11-12 incident where a stale live tree overwrote another machine's newer file (commit `6052fc3`), after
    which even a version bump kept re-installing the stale content.
  - **Merge guard** — skips the whole round while the backup repo has `.git\MERGE_HEAD` / `CHERRY_PICK_HEAD` /
    `REVERT_HEAD`, or a touched skill file contains conflict markers (`SKIP-MERGING`). Fixes the 2026-11-05 case
    where a half-resolved merge was committed with the wrong version number (commit `fa2eb63`).
- Smoke test now asserts the bundled executor still carries all five capabilities (`SKIP-ARCHIVED`,
  `SKIP-MERGING`, `SKIP-REPO-VERSION`, `AUDIT-FALLBACK`, `Save-AuditRaw`) and no longer passes `-NoLog`, so a
  one-sided edit of the two executor copies fails the build instead of silently shipping.
- 执行器（包内与 live 两份重新逐字节一致）：① **审核结果三层取值**（stdout/stderr 分开收 → 回落引擎落盘档案、
  只认本轮新产生的且技能集合对得上 → 都失败则原文留档 `audit-raw-*.txt` 并 fail-closed；用第②层记
  `AUDIT-FALLBACK`）；② **写回方向护栏**（仓库版本 ≥ live 版本一律不写回，`SKIP-REPO-VERSION`，绝不把仓库
  改旧）；③ **合并现场护栏**（备份仓有 `MERGE_HEAD` 等、或技能文件含冲突标记时整轮跳过，`SKIP-MERGING`）。
  smoke 增加五项能力与「不再传 `-NoLog`」断言，两份副本只改一份会在发布前失败。

## [0.3.3] - 2026-11-05

**Never write archived skills back / 已登记归档的技能不再被写回仓库**

- Executor fix (`skill/scripts/auto-backup-skills.ps1`, both the bundled copy and the live copy under
  `skills/skill-audit-ops/scripts/` are byte-identical again): read the backup repo's top-level
  `archived-skills.json` at the start of every round and **skip every skill registered there whose record has no
  `restoredAt`**. Previously the executor was additive-only ("live has it, repo lacks it → copy"), so a skill that
  had been archived on one machine but was still present in a stale live tree was copied straight back into
  `skills/` — silently undoing the archive, and invisible to the closeout gates because both sides then agreed.
  Logs a new result code `SKIP-ARCHIVED` naming the skipped skills.
- Why it matters (2026-11-05, real incident): commit `d7e169d` archived `company-doc-revision-loop` (frozen into
  `skills-archive/`, registered in `archived-skills.json`, removed from `skills/`), but the live copy lingered on the
  authoring machine and this executor wrote the whole directory back within minutes (commit `95d1b03`). The
  after-pull closeout then saw both sides agreeing and reported `READY` — the archive had been silently reverted.
  The closeout gained a matching guard that same day (`REPO-ARCHIVED` cleanup), and this release closes the loop on
  the write-back side.
- 执行器修复（包内副本与 live 副本重新逐字节一致）：每轮开始先读备份仓顶层 `archived-skills.json`，对**已登记归档、
  且记录没有 `restoredAt`** 的技能一律跳过。此前本通道「只增不删」，会把别的机器已归档、本机 live 还残留的技能整目录
  复制回 `skills/`，等于**悄悄撤销归档**；而收尾闸门因为两侧都有该目录，完全看不见。新增结果码 `SKIP-ARCHIVED`
  并在日志里列出被跳过的技能。
- 真实事故（2026-11-05）：`d7e169d` 把 `company-doc-revision-loop` 归档（冻结到 `skills-archive/`、登记
  `archived-skills.json`、从 `skills/` 删除），但作者机 live 残留仍在，本执行器几分钟内就把整个目录写回仓库
  （提交 `95d1b03`）；随后拉取收尾看到两侧一致、报 `READY`，归档已实质失效。当天收尾侧已加对应护栏
  （`REPO-ARCHIVED` 清理），本版把「写回」这一侧也补上。

## [0.3.2] - 2026-11-05

**Survive the clean subprocess environment / 适配「干净的」子进程环境**

- Desktop-host finding (2026-11-05): the child process started from `tools/post-execute` receives a **clean
  environment** — `DSH_HOME`, `DSH_PROFILE` and `USERPROFILE` may all be absent. The executor therefore fell back
  to the `web` profile, could not resolve the backup repo root, and exited with code 2: the audit ran, but the
  backup silently never committed. Fixed on both sides:
  - the plugin now passes `-LiveRoot <skillsRoot>` explicitly (it already knows that path);
  - `skill/scripts/auto-backup-skills.ps1` derives `DSH_HOME` and the active profile **from its own path** when the
    environment variables are missing (`<DSH_HOME>\profiles\<profile>\node_modules\...` for the bundled copy,
    `<DSH_HOME>\skills\<skill>\scripts\...` for the live copy).
- Smoke section 14 asserts that the executor receives `-LiveRoot` together with the live skills root.
- Separate finding worth honouring: a profile patch entry that overrides plugin config **must carry `name` as well
  as `id`** — with `id` alone the config never reaches the plugin (`config` stays empty, `autoBackupEnabled` false),
  which is why 0.3.0/0.3.1 looked like a no-op on a desktop host even though the value was in the file.

- 桌面端实测（2026-11-05）：`tools/post-execute` 起的子进程拿到的是**干净环境**——`DSH_HOME`、`DSH_PROFILE`、
  `USERPROFILE` 可能全都没有。执行器因此默认按 `web` profile 找配置，取不到备份仓根、退出码 2（审核照常跑、
  备份静默不提交）。两侧同时修：插件显式传 `-LiveRoot <skillsRoot>`；执行器在环境变量缺失时**从脚本自身位置
  反推** `DSH_HOME` 与活动 profile。
- 冒烟测试第 14 节新增断言：执行器收到 `-LiveRoot` 与 live 技能根。
- 另一个实测结论：profile 补丁层覆盖插件配置的条目**必须同时带 `name`**——只写 `id` + `config` 时配置根本
  到不了插件（`config` 为空、`autoBackupEnabled` 为假），这正是 0.3.0/0.3.1 在桌面端看起来「毫无作用」的原因。

## [0.3.1] - 2026-11-05

**Actually await the backup child process / 把备份子进程真正 await 到结束**

- Desktop hosts silently cancel a child process that the `tools/post-execute` handler has **not awaited** by the time
  the tool call returns: no error, no log line, no process start. `scheduleAutoBackup` now awaits the whole round
  (debounce → executor → done) and the handler awaits it, so the backup actually runs. Cost: the triggering tool call
  waits about 15–20 s longer when a backup fires.
- Debounce merging stays correct in the awaited form: a later call cancels the earlier waiter immediately and runs the
  single backup itself, so two overlapping writes still produce one backup.
- Smoke section 14 now also asserts that the executor has finished **when the handler returns** — the regression this
  release fixes.

- 桌面端宿主会在工具调用返回后**静默取消**「handler 还没 await 完的子进程」——不报错、不记日志、进程也不启动。
  `scheduleAutoBackup` 改为 await 整轮（去抖 → 执行器 → 结束），handler 也 await 它，备份才真的会跑。
  代价＝触发备份的那次工具调用多等约 15–20 秒。
- 去抖合并在 await 形态下仍然正确：后一次调用立刻让前一个等待者返回、由后一次统一跑，两次重叠写入仍只备份一次。
- 冒烟测试第 14 节新增断言「handler 返回时执行器已完成」——正是本版修掉的回归。

## [0.3.0] - 2026-11-05

**Audit-then-backup: commit skills only after a clean audit / 审核通过后自动入库，不再需要常驻进程**

- New `autoBackup` option (off by default). When enabled, an automatic `tools/post-execute` audit that ends with
  `fail = 0` schedules a one-shot `skill/scripts/auto-backup-skills.ps1` run (debounced, default 10 s). The script
  diffs the live skills root against the backup repo, copies what changed, and commits through `commit-repo.ps1` —
  so gate E (skill must be named in the message) and gate F (content changed ⇒ version must be bumped) still apply.
  Nothing is resident: the child process exits after each round.
- Fail-closed: `fail > 0` never triggers a backup, and an unparsable audit report never does either.
- `debounceMs: 0` is honoured as "run immediately" (used by the smoke test); a missing value falls back to 10 s.
- Executor resolution: `config.autoBackup.scriptPath` → bundled `skill/scripts/auto-backup-skills.ps1` →
  `<skillsRoot>/skill-audit-ops/scripts/auto-backup-skills.ps1`. Missing executor = silent no-op plus a log line.
- Smoke test section 14 covers: triggers once on a clean audit, passes `-Once`, stays silent on `fail > 0`,
  stays silent when unconfigured, and survives a missing executor.
- Desktop hosts: the profile patch layer does **not** hot-load a *new* `insert` entry — restart DSH to pick the plugin up.

- 新增 `autoBackup` 选项（默认关闭）。开启后，`tools/post-execute` 自动审核以 `fail = 0` 结束时，去抖（默认 10 秒）
  跑一次包内 `skill/scripts/auto-backup-skills.ps1`：对比 live 技能根与备份仓、复制差异、经 `commit-repo.ps1` 提交——
  因此闸门 E（提交信息必须点名技能）与闸门 F（内容改了版本号必须升）照常生效。**不是常驻进程**，每轮跑完即退出。
- fail-closed：`fail > 0` 不触发；审核报告解析不出来也不触发。
- `debounceMs: 0` 现在表示"立即执行"（冒烟测试用）；缺省回落 10 秒。
- 执行器解析顺序：`config.autoBackup.scriptPath` → 包内 `skill/scripts/auto-backup-skills.ps1` →
  `<skillsRoot>/skill-audit-ops/scripts/auto-backup-skills.ps1`；都找不到则静默跳过并记一行日志。
- 冒烟测试第 14 节覆盖：清洁审核触发一次、带 `-Once`、`fail > 0` 不触发、未配置不触发、执行器缺失不崩。
- 桌面端提示：profile 的 patch 层**不会**热装载**新增**的 `insert` 条目——要重启 DSH 才生效。
## [0.2.10] - 2026-10-30

**Fix the self-triggered leak gate and build before tests / 修掉自身泄漏闸门误报，测试前先构建**

- The F3 note in `skill/scripts/audit-skills.ps1` used `%TEMP%\finmeta2026` as its YAML-escape example. That word is a
  machine-specific temp-directory convention (it matches the local-only rule in `.leak-patterns.local`), so the package's
  own `check-leaks` flagged itself: `npm test` and `prepublishOnly` were both blocked. The example is now the neutral
  `%TEMP%\foo` (still demonstrating that `\f` becomes a form feed); the rule logic is unchanged.
- Added `pretest: npm run build`, so `npm test` exercises the freshly built `dist/` instead of a possibly stale one.
- Re-verified on the DSH **0.2.1-rc.5** desktop host (2026-10-30): `skill_audit` passes the whole skill set (47 skills,
  `fail 0 / warn 0`); the `tools/post-execute` auto-trigger, `ctx.subprocess.spawn` → handle chain,
  `ctx.skills.register` and `createUserMessage` behave as before. The plugin-facing contract surface is byte-identical
  between 0.2.1-rc.3 and rc.5, so this release carries no runtime change.

- `skill/scripts/audit-skills.ps1` 的 F3 说明里，YAML 转义示例原本写成 `%TEMP%\finmeta2026`。该词是本机临时目录
  约定名（命中 `.leak-patterns.local` 的本机专属规则），于是本包**自己审出自己**：`check-leaks` 报命中、`npm test`
  与 `prepublishOnly` 双双被拦。现改为中性示例 `%TEMP%\foo`（仍演示 `\f` 变成换页符），判据逻辑不变。
- 新增 `pretest: npm run build`：`npm test` 现在测的是刚构建的 `dist/`，避免"改了 src 没重建、测的是旧产物"。
- 已在 DSH **0.2.1-rc.5** 桌面端复验（2026-10-30）：`skill_audit` 全量 47 个技能 `fail 0 / warn 0`；
  `tools/post-execute` 自动触发、`ctx.subprocess.spawn` → handle 链路、`ctx.skills.register`、`createUserMessage`
  均与复验时一致；0.2.1-rc.3 → rc.5 之间插件契约面逐字节零变化，本版无运行时功能变更。

## [0.2.9] - 2026-10-24

**DSH 0.2.1-rc.3 re-verification / DSH 0.2.1-rc.3 复验**

- Re-verified on the DSH 0.2.1-rc.3 desktop host: **no code changes were required**. `skill_audit`
  passes the whole skill set (43 skills, `fail 0 / warn 0`); the `tools/post-execute` auto-trigger
  still fires after skill writes and injects findings as context; `ctx.skills.register` still
  registers the bundled skill; the `ctx.subprocess.spawn` → `handle.done` →
  `collected.*.readFrom(0).text` chain is unchanged; `createUserMessage` with
  `source.kind: 'plugin:tool-skill-audit'` still satisfies the session-format-v4 rule.
- `engines.dsh` stays `>=0.2.0-rc.2 <0.3.0`. The README compatibility sections now name the
  verified runtime and spell out two things: the upper bound intentionally rejects a future DSH 0.3
  until this plugin is re-verified and republished, and an out-of-range host can be run with the
  plugin manager's **exact-version exemption** (stored in `profiles/<profile>/compatibility.json`)
  instead of editing the range. The README install/verify commands no longer hardcode the retired
  CLI `web` profile; they now show the profile-agnostic form and the desktop shape (Plugin page /
  bundled CLI).
- 已在 DSH 0.2.1-rc.3 桌面端复验：**无需改动代码**。`skill_audit` 全量通过（43 个技能 `fail 0 /
  warn 0`）；技能写入后 `tools/post-execute` 自动触发、结论注入上下文仍生效；`ctx.skills.register`
  仍能注册包内技能；`ctx.subprocess.spawn` → `handle.done` → `collected.*.readFrom(0).text` 链路
  不变；`createUserMessage` 配合 `source.kind: 'plugin:tool-skill-audit'` 仍满足会话格式 v4 规则。
- `engines.dsh` 保持 `>=0.2.0-rc.2 <0.3.0`。README 兼容段改为写明已验证的运行时，并讲清两点：
  上界会在 DSH 0.3 到来时**有意拒绝**，待本插件重新复验并发布新版后再放宽；若确实要在范围外的
  宿主上运行，用插件管理器的**精确版本豁免**（记录在 `profiles/<profile>/compatibility.json`），
  不要改版本范围。
- README 的安装/验证命令不再写死已退役的 CLI `web` profile：改为与 profile 无关的写法，并补充
  桌面端形态（插件页 / 桌面端自带 CLI）。

## [0.2.8] - 2026-10-17

**DSH 0.2.1 compatibility declaration / DSH 0.2.1 兼容声明**

- Declare `engines.dsh` (`>=0.2.0-rc.2 <0.3.0`) and `dsh.manifestVersion: 1`. Since DSH 0.2.1 the
  host decides plugin compatibility by `engines.dsh` **first** and ignores `peerDependencies` when
  it is declared; the plugin manager reads the same fields before installing and refuses an
  unsatisfied package with `incompatible-version`. Declaring the range makes the accepted host line
  explicit instead of relying on pre-release matching of peer ranges; `manifestVersion: 1` declares
  the package-metadata format.
- No source changes were required for DSH 0.2.1-rc.2 (verified on the 0.2.1-rc.2 desktop host):
  `skill_audit` runs (29 skills, `fail 0 / warn 0`); the `tools/post-execute` auto-trigger still
  fires after a skill write and injects findings as context; `ctx.skills.register` still exposes the
  bundled skill; the `ctx.subprocess.spawn` → `handle.done` → `collected.*.readFrom(0).text` chain is
  unchanged; and `createUserMessage` with `source.kind: 'plugin:tool-skill-audit'` still satisfies
  the session-format-v4 producer-owned source-kind rule.
- 声明 `engines.dsh`（`>=0.2.0-rc.2 <0.3.0`）与 `dsh.manifestVersion: 1`。DSH 0.2.1 起宿主**优先按
  `engines.dsh` 判定**插件兼容性，声明了该字段就忽略 `peerDependencies`；插件管理器在安装前也读
  这两个字段，不满足时报 `incompatible-version`。把可接受的宿主线显式化，不再依赖 peer 范围的
  「预发布参与匹配」语义；`manifestVersion: 1` 声明包元数据格式。
- 0.2.1-rc.2 下**无需改动代码**（已在桌面端 0.2.1-rc.2 实测）：`skill_audit` 正常（29 技能
  `fail 0 / warn 0`）；技能写入后 `tools/post-execute` 自动触发仍生效并把结论注入上下文；
  `ctx.skills.register` 仍能注册包内技能；`ctx.subprocess.spawn` → `handle.done` →
  `collected.*.readFrom(0).text` 链路不变；`createUserMessage` 配合
  `source.kind: 'plugin:tool-skill-audit'` 仍满足会话格式 v4 的 producer-owned source kind 规则。

## [0.2.7] - 2026-10-02

**New criterion F3: YAML escapes in frontmatter / 新增判据 F3：frontmatter 的 YAML 转义**

- New static criterion `F3`: inside **double-quoted** YAML scalars of `SKILL.md` frontmatter, an
  illegal backslash escape (e.g. `\w`, `\l`, `\d`) is reported as **fail**, and a legal but
  control-class escape (`\f`, `\t`, `\n`, `\r`, `\b`, `\v`, `\0`, `\a`, `\e`, `\N`, `\_`, `\L`, `\P`)
  as **warn**. The host registers skills with a strict YAML parser, so an illegal escape makes the
  whole skill fail to register **silently** — no error, no log, it simply disappears from the
  runtime skill catalog. Two skills on the author's machine had vanished this way while the audit
  still reported `fail 0 / warn 0`. Single-quoted and plain scalars are deliberately not scanned
  (a backslash there is a literal). Literal backslashes must be written `\\`.
- `skill/SKILL.md`: criteria table gains the F3 row and the `audit:ignore` code list is completed
  (`F2/F3/R2/E1/M1`). Skill document version `1.1.2 → 1.1.3`.
- 新增静态判据 `F3`：`SKILL.md` frontmatter 的**双引号标量**内，非法反斜杠转义（如 `\w`、`\l`、`\d`）
  报 **fail**；合法但属控制类的转义（`\f`、`\t`、`\n`、`\r`、`\b`、`\v`、`\0`、`\a`、`\e`、`\N`、`\_`、`\L`、`\P`）
  报 **warn**。宿主用严格 YAML 解析器注册技能，非法转义会让整条技能**静默注册失败**——不报错、不留日志，
  直接从运行时技能目录里消失（作者机器上曾有两个技能这样失效，而当时审核报的是 `fail 0 / warn 0`）。
  单引号串与裸标量刻意不扫（其中反斜杠是字面字符）。字面反斜杠应写 `\\`。
- `skill/SKILL.md`：判据表新增 F3 行、`audit:ignore` 的代码列表补全（`F2/F3/R2/E1/M1`）；
  技能正文版本 `1.1.2 → 1.1.3`。

## [0.2.6] - 2026-09-30

**DSH 0.2.0 compatibility / DSH 0.2.0 兼容**

- Peer range moved to the 0.2.0 host line: `@deepseek-ai/dsh-llm`, `@deepseek-ai/dsh-subprocess`
  and `@deepseek-ai/dsh-tools` are now declared as `^0.2.0-rc.2` (previously `^0.1.5-rc.2`).
- devDependencies aligned with the same line, and `@deepseek-ai/cordis` pinned to `~4.0.4`.
- 适配 DSH 0.2.0：宿主自 0.2.0 起会拒绝装配 peer 不兼容的插件（启动时报 `skipping profile bundle`）。
  本次把 `@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-subprocess`、`@deepseek-ai/dsh-tools` 的 peer 范围
  收敛到 `^0.2.0-rc.2`，devDependencies 同步，`@deepseek-ai/cordis` 对齐 `~4.0.4`。
- No source changes were required: `defineTool`, `ctx.tools.register`, `ctx.subprocess.spawn`,
  the `tools/post-execute` decision shape (`additionalContexts`), `ctx.skills.register`, and the
  producer-owned `createUserMessage` source kind (`plugin:tool-skill-audit`) all match the 0.2.0 host.
- 代码无需改动：`defineTool`、`ctx.tools.register`、`ctx.subprocess.spawn`、`tools/post-execute`
  的 `additionalContexts`、`ctx.skills.register`，以及生产者自有 kind（`plugin:tool-skill-audit`）
  均与 0.2.0 一致。
