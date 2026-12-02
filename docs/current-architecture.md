# 当前架构与核验证据

2026-10-19 增量：完整目标与浏览器点击边界保护、严格字符串排班枚举、CLI/面板自检及面板位置恢复已加入；
当期记录见 [2026-10-19 审核](project-status-2026-10-19.md)。下文 S01–S09 保留各阶段的历史证据。
扩展存储要求、逐笔核对流程和当前验收范围见 [2026-12-02 项目审核](project-audit-2026-12-02.md)。

核验日期：2026-10-01；初始代码基线：`16bc71089f34e43ef825f91c28d8413a82f484d0`；
S01 代码核验至 `89bc2ce`；S02 代码核验至 `040b911`；S03 代码/回归核验至 `51e9f41`；S04 代码/回归核验至 `47804a5`；S05 互斥/集成/review 修复至 `f1545ca`；S06 工具/回归/review 修复至 `82a7788`（2026-10-01）；S07 分类/退避及 review 修复至 `4c81780`；S08 时间/channel/收尾及 review 修复至 `d777208`，最终证据见下；S09 会话基线 `ec8dd5c`，新增闭环 `76a0230`、CI gates `c67d12e`。
本文各 S 编号保留当时的历史证据，早期的“尚未完成”不覆盖后续章节。
当前覆盖/迁移/未验证 gate 统一见 [集成验收索引](integration-acceptance.md)。
本文记录已实现事实；目标、依赖、验收见 [实施计划](implementation-plan-2026-09-30.md)。

## 运行路径与已有能力

| 路径 | 调用链与行为 |
|---|---|
| Python | `main.py` → `GrabRunner` → auth/session/scheduler/schedule/booking services → `PageBookingStrategy`。人工登录、打开医生页并确认后，轮询、筛选、填表；auto 须本机明确授权，单次提交，无实证 adapter 时 UNKNOWN 并停止。 |
| Tampermonkey | `userscripts/91160-doctor-page-poller.user.js` 的 doctor/booking controllers。复用浏览器登录态，医生页轮询，跳入 ystep1；`submitMode=auto`（旧 false 迁为 manual_confirm），明确授权后单次提交；未决记录跨刷新/重启阻断。 |

仅支持医生详情通道：入口 `/doctors/index/*`，表单 `/guahao/ystep1/*`，Python 页面内请求
`https://gate.91160.com/guahao/v1/pc/sch/doctor`。channel_2 fixture 不代表科室 provider 已实现。

已有：独立持久化 profile、创建/选择及部分配置写回；profile 名校验；`_user_key/access_hash` 解析、
缓存 key、必要时低频诊断和 bounded 人工恢复；随机节流/限频冷却；heartbeat、JSONL、桌面/webhook；
Windows/macOS 打包、frozen browser smoke、默认配置 bootstrap；两路径严格 card/address/date/disease/readiness 填表。

## 缺口定位

Python 路径相对 `src/grab/`，JS 指上述 userscript。

| 缺口 | 入口 |
|---|---|
| S03 提交事务与授权已实现；无已验证 live 结果 adapter | `transactions/store.py/consent.py/evidence.py`；`services/booking.py`；runner/main；JS journal/controller |
| S04 真实值/冲突/readiness 已实现；现场字段与选择语义仍待 canary | Python `booking/form.py/page.py`、`fill_booking_form`；JS snapshot/decision/preparation |
| 最终控件唯一且可操作；无安全证明的 checkIdInfo patch 已移除 | Python `fill_booking_form/_submit_control`；JS readiness/submit guard；未验证 follow-up 已交人工 |
| 隐私 sink 已按 S02 收口；Windows 权限能力仍未实测 | `observability/privacy.py/safe_logging.py/reporter.py/notifications.py`；`utils/private_files.py/retention.py`；JS `appendLog/state` |
| S07 session 分类、单 owner 只读预算已实现；真实 schema/失效语义仍需现场证据 | `services/session_state.py`、`ScheduleService.poll`、`BrowserPageApi`、runner recovery、JS doctor controller |
| S05 本机/跨标签互斥已实现；S08 aware 时间及受控 channel 已实现 | `core/scheduler.py`、schedule 日期；profile manager、JS sessionStorage；`PlaywrightClient.launch` |
| S06 分层/ready/完整目标/预算/converter 已实现；现场输入与真实 fixture/adapter 仍缺 | `canary/`、`tests/e2e/`、JS canary panel；见 `docs/live-canary.md` |

## S01 已实现事实

- `AuthConfig.strategy` 只接受 `manual`。配置 loader 在任何 browser/profile 创建前验证；
  CLI 配置验证失败退出 1，使用固定错误消息避免 Pydantic 输出拒绝值。
  manual 登录与可见浏览器流程保留；移除无实现的 auto 登录入口。
- 顶层 username/password/ocr 仍可读取，有值时 loader 发出只含字段名的弃用提示。
  独立 OCR 模块保留。产品描述改为人工登录的医生页预约辅助工具。
- [业务合同](booking-contract.md) 已固化。`tests/contracts/booking/fixtures/scenarios.v1.json`
  与三份手写 HTML 共享五组解析期望：首个时段、筛选匹配、时间不匹配、缺时段、缺 schedule。
  Python parser 与 Node JS hooks 已执行；Node 缺失会失败，不跳过 JS 验收。
- `tests/integration/test_booking_chromium.py` 在真实 Chromium 的临时 context 中运行相同场景，
  Python 读取浏览器 HTML、JS 使用真实 DOM。所有请求由本地 route 处理，意外请求阻断，
  click 与 submit 均为零。此证据只覆盖解析；未验证真实站点适配或最终提交安全。
- PR/push CI 与 release 验证前置均安装 Node/Chromium，锁定 sync、Ruff、Node 语法检查及
  unit/contract/本地 Chromium 检查；明确排除 live。release 的打包和 frozen smoke 流程保留。

S01 阶段尚未实现隐私 sink；S02 数据边界成果见下。提交事务/持久授权见 S03；严格真实值填表与互斥仍属于 S04–S05。

## S02 已实现事实

- [数据合同](security-and-privacy.md) 已固化。JSONL/reporter 使用字段与值白名单，拒绝未知键、
  自由 message、nested selector/value、URL、服务器文本和异常。直接日志使用固定消息与安全 logger，
  CLI 不渲染 exception traceback；登录诊断只保留安全 readiness，真实就诊人选择提示与日志分开。
- JS console、panel 日志和摘要使用相同封闭投影；读取 sessionStorage 时立即丢弃旧日志/摘要，
  已版本化条目也重新投影并过滤 7 天窗口；原有 pending/submitting 与计数保留。
- 桌面/webhook 通知使用最小安全投影；失败只记录固定分类，不改变预约结果。
  webhook destination/header 作为传输配置保留，但不复制到 body/错误输出。
- `private_files` 在 POSIX 逐级 no-follow 并以 directory descriptor 锚定读写/清理；
  新目录 0700、文件 0600，Chromium 启动继承 0077 umask。拒绝 linked profile/marker 与文件 hardlink，
  不复制 profile，不递归 chmod 已有目录；配置写回/打包模板也使用安全入口。
- 普通 debug 只有安全 JSON，cookie metadata 仅为布尔与计数。原始 HTML/截图须显式
  `GRAB_DEBUG_DIR` 加 `logging.include_sensitive_debug=true` 且目录匹配，只写本地私有文件；
  文件名没有 label/个人值，普通日志与通知不包含 raw 内容。生成诊断文件名已纳入 Git ignore。
- `--cleanup-data [--dry-run]` 不启动浏览器，输出仅计数。普通 JSONL 保留 7 天、debug 24 小时，
  只删除根目录匹配应用格式的单链接常规文件；保护 profile 及非输出命名空间的 attempt journal。
  启动/快照时机会式清理；没有退出后后台服务，原始快照需在 24 小时内人工删除或运行清理命令。
  旧原始快照 ownership 不明时不自动删除。S06 现场 converter 仍未实现，不认可原始文件为 fixture。

S02 未改变预约提交/填表/恢复语义，也未执行真实登录/预约或复制认证状态。Windows ACL/reparse
与跨平台/frozen 行为未实测，不能把 POSIX 模式和 descriptor 验证当成跨平台保证。

## 已取得证据

初始基线：2026-09-30 使用现有 `.venv`，`uv run --locked --offline --no-sync pytest -q`：**168 passed, 2 skipped**；
Ruff 和 Node userscript 语法检查通过。两个 live 测试因未启用 `LIVE_E2E=1` 跳过。
现有测试接受“三次 submit 后成功”，绿灯不证明提交安全；打包 browser smoke 不证明预约适配。

S01：`uv sync --locked --extra dev` 成功；`uv run --locked ruff check .` 与 Node userscript/harness
语法检查通过；`uv run --locked pytest -q` 为 **197 passed, 2 skipped**。
合同/集成套件 **16 passed**，其中真实 Chromium **5 passed**；
CI 同命令 `uv run --locked pytest -q -m "not live" --browser chromium` 为 **197 passed, 2 deselected**。
离线 sync 曾因缓存缺 hatchling 失败，随后正常及离线锁定 sync 均成功，未改 uv.lock。
新鲜只读委派 review 结论 **No findings**，reviewer 独立复核相关测试 **48 passed**（含 Chromium 5）
及 Ruff/Node/差异空白检查；无需接受或拒绝修复项。
本机 Node v24.15.0、macOS arm64 Chromium 145.0.7632.6（Playwright v1208）；
CI 配置 Node 22，但未执行远端 CI、Windows/Linux 或 frozen 打包验证。未执行 live，也未读取/复制认证状态。

真实观察仅为 Chrome 的 `https://www.91160.com/` 呈现已登录 UI；未验证服务端 session、医生/排班/成员/预约页
或提交，未导出认证资料。Chrome 用户 profile 与 Python 专用 profile 不共享这份登录证据。
后续 canary 须重新取证；现有 `LIVE_BOOKING=1` 最终提交门槛保留。

S02：锁定离线 `uv sync --locked --offline --extra dev`、Ruff、Node 两份 JS 语法通过。
完整 **222 passed, 2 live skipped**；contract/integration **17 passed**，含真实本地 Chromium **6 passed**。
CI 同命令 **222 passed, 2 deselected**。新增隐私 Chromium 场景使用临时 context、本地 synthetic route，
包含 DOM/script、cookie、URL 与 JS console/storage 注入；普通 debug 只生成安全 JSON、canary 零明文。
注入、通知失败、POSIX 权限/link、retention/dry-run 测试通过；四阶段相关检查为 145/58/92/53 passed。
本机 Node v24.15.0、Playwright 1.58.0；锁文件未改。两个 live 因未启用 `LIVE_E2E=1` 跳过，
未执行远端 CI、Windows/Linux/frozen/release 或现场 fixture 导出。

S02 新鲜只读委派 review 审查 `f14a7ea..d81b350` 及完成证据草稿，发现 1 个 P2：JS 固定消息白名单
遗漏人工等待/限频摘要，导致面板阶段错误。独立复核后接受，`040b911` 补齐固定工作流消息并将
动态摘要改为安全固定提示，回归证明人工等待/两条冷却/失败阶段正确且 detail 仍无敏感明文。
无拒绝项；reviewer 独立检查两组相关套件 75/111 passed、Ruff/Node/whitespace，以及临时真实
Chromium profile 新目录/文件 0700/0600。修复后相关 62 passed、完整 222 passed/2 live skipped、
CI 同命令 222 passed/2 deselected；最终修复由主实现者验证，未声称 reviewer 重新审查修复提交。

## S03 已实现事实

- `BookingState`/`BookingResult`/`RunResult` 贯通 service、runner、CLI；兼容 `success` 仅 confirmed success
  为 true，旧 false 归人工等待。UNKNOWN/人工等待停止整个 run，不再换 slot 或继续轮询；CLI 退出 0/1/2/3。
- Python 全工具共享 `~/.160grab/transactions/journal.json`，私有临时文件 fsync → atomic replace →
  POSIX directory fsync 后才调用一次 Locator.click。JS 同 origin 使用独立 localStorage journal 的单 item
  原子写入和读回，不走日志/设置的宽松 storage fallback；这是提交记录，不宣称 localStorage 可作互斥 CAS。
- journal 保存随机 attempt_id、加盐 HMAC booking_ref、状态/时间、封闭 evidence/failure 类型及人工操作标志；
  不保存 member/doctor 原值、表单、response 或 URL。损坏/未知版本 fail closed，未决不做 retention。
  unresolved SUBMITTING 重启按 UNKNOWN 展示；旧 JS submitting 迁移为无个人字段的 UNKNOWN 记录。
- click 超时、导航 race、限频、丢响应、弱页面变化均归 UNKNOWN；未验证的支付/确认 follow-up 不自动点击。
  无 live adapter 时不推断成功/无副作用。`BookingEvidence` 和 JS adapter seam 只在完整匹配目标/成员/时段的
  synthetic 测试中产生成功或明确拒绝；未把 synthetic schema 当成真实站点证据。
- Python 打开/准备瞬态失败最多三次；确定无匹配不重试；JS DOM 准备最多三次，预约页只读限频预算亦最多三次。
  最终按钮只接受唯一可操作控件；Python Locator、JS native click，移除宽文本和 form.submit fallback。
- Python `booking.submit_mode`、JS `booking.submitMode` 默认 auto，仍需确认。旧 JS true 迁 auto、false 迁人工；
  旧 maxSubmitAttempts 仅迁最多三次的 pre-submit 预算。配置 consent 不构成授权。拒绝保留人工选择；提供撤销入口。
- 授权绑定账号引用、就诊人、医生目标和 submit-v1。当前没有可靠稳定账号 adapter，实际使用运行 nonce：
  Python 本次运行有效并在重新准备登录身份时失效；JS 本次页面有效，刷新/重启需再确认。仅本机保存加盐引用。
  stable-account seam 仅以 synthetic 验证，不提取/复制认证状态。确认只在终端输入/browser dialog 显示绑定值，
  不流入日志/通知；非交互无授权停下。授权不代替站点协议、CAPTCHA 或支付。
- Python `--pending-attempts` 列出不透明 ID；`--resolve-attempt ID --resolution booked|not-booked`
  要求交互核对后输入 VERIFIED；`--revoke-consent` 不清未决。JS 面板提供核对已预约/未预约、撤销；
  Start/Stop/reset/刷新都不清 journal，人工解决留下最小 audit，已提交过的相同 booking_ref 不自动再次 click。
- 最后一次 prepare/settle await 后只读复核 grant 和模式，不因撤销重新弹授权；Python 等待期间撤销、
  JS 另一页面撤销都使尚未开始的事务零 click。Python interactive 人工等待保留页面直到用户按 Enter
  结束交接再关闭浏览器；非交互仍退出 2，不恢复自动操作。

S03 最终全套 **294 passed, 2 live skipped**；共享 contract/integration **39 passed**，其中 Chromium **19**；
CI 同命令 **294 passed, 2 deselected**。Ruff、Node 两份语法、锁定离线 sync、差异空白检查通过，uv.lock 未变。
`51e9f41` 在临时 synthetic profile 上实际关闭并重启 Chromium，验证持久 blocker 阻断且累计 click 仍为 1；
没有复用用户 profile，也不宣称断电/硬崩溃时 browser storage 的 OS fsync 保证。
独立只读 review 比较 `f291831..76bdc60` 与文档草稿，发现两个 P2（撤销窗口、人工交接关闭页面），
均由主实现者独立复核并接受，分别在 `5c9e454`、`1e7dbeb` 修复；无拒绝项。reviewer 独立检查
111 passed（含 Chromium 11）、Ruff/Node/whitespace；修复后由主实现者验证 101/33 passed 及最终全套，
没有声称 reviewer 再审修复提交。
无真实登录/预约或现场 adapter 证据；远端 CI、Windows/Linux/frozen/release 未运行。
S04 填表/身份/日期/readiness 合同和 S05 原子互斥尚未完成，默认 auto 的发布 gate 仍关闭。

## S04 已实现事实

- 仅新增必要的 `booking/form.py` 纯 HTML snapshot/decision 与 `booking/page.py` Playwright seam。
  Browser snapshot 克隆 DOM 并读取 live value/checked/selected/可操作性，避免 outerHTML 默认属性滞后。
  Python/JS snapshot 结构、decision/blockers、成员/slot/time、字段来源共用 preparation.v1.json 的 36 个期望。
  JS 纯决策在 Node 执行，两个 DOM adapter 在临时本地 Chromium context 逐场景运行。
- Python 删除数字病情和任意单 radio fallback；JS 删除默认地区/通用病情、宽松地区匹配、
  hidden member 写回与合成选择事件。两个适配保留已有值，冲突/多候选/身份警告交人工。
  显式 card/病情/address 配置默认为空，值与快照不进入日志或 journal。card 不从证件复制。
- 日期与 selected slot、序列化 schedule data/指定日期 UI 核对，无歧义才能填空值；冲突/非法日期交人工。
  PHP serialized array 按字节长度/深度/节点预算解析，仅唯一当前 schedule record 能提供日期；
  其他 record、重复 key、坏长度或 unsupported object/reference 不提供日期。optgroup 与原生 required radio
  组/disabled validity 纳入两路径 parity。最多三个准备 pass 覆盖延迟 card/disabled 按钮/异步地区级联。
  requested schedule 在 fetch 返回后、任何选择之前绑定；必填 blocker 贯通 service，不换号。
  Python 精确 Locator，JS native click。最终等待后重新核对字段、选择、控件与授权；S03 pending 保护继续有效。
- 站点协议 checkbox 不自动接受。checkIdInfo patch 缺少证明不会跳过身份校验/警告的现场依据，已完全移除，
  Chromium synthetic 回归证明原 AJAX 函数和空响应保持原样。
- JS settingsVersion=4 清除旧自动默认值同名字段；历史来源不可分辨，需重新明确输入。
  卡号输入和完整精确 memberLabel 在面板可配置；Python 字段示例见 config/example.yaml。
- 修复后全套 **449 passed, 2 live skipped**；contract/integration **205 passed**（其中 Chromium **100**，
  均作为全套实际执行）；CI 同参数本地命令 **449 passed, 2 deselected**；
  Ruff、Node 两份语法、锁定离线 sync、whitespace 通过。
  现场没有运行；snapshot 对 card/address/date/disease 的已知控件按存在视为必填，未知现场字段/选择语义
  保守交人工。互斥仍属 S05，默认 auto 发布 gate 仍关闭。

S04 新鲜只读 review 比较 `a1bfdf6..528f760` 及证据草稿，发现 **1 P1 + 2 P2**，全部独立复核接受：
错误 schedule 日期关联、required radio 组误判、Python optgroup 遗漏。分别在 `47804a5`、`71afcd2`、`ad1489a`
修复并执行定向 regression（日期 28 + serialized 8；radio 20；optgroup 20）。无拒绝项。
主实现者另发现 requested schedule 在 fill 后才核对，`8199211` 提前绑定并证明零选择/零提交；相关 5 passed。
reviewer 独立相关 **230 passed**、Ruff/Node/whitespace；独立审阅 `8199211` 并验证相关 Chromium **2 passed**。
其余三项最终修复由主实现者验证，未声称 reviewer 再审。uv.lock 未变；远端 CI/live/Windows/Linux/frozen/release 未运行。

## S05 已实现事实（2026-09-30）

- Python 使用全工具单实例：本机 OS 用户默认共享 `~/.160grab/coordination/leader.lock`，
  POSIX 按 passwd home 定位，profile、目标、配置与 HOME 改写不能改变默认锁位置。
  POSIX `flock` / Windows `msvcrt` 字节锁作为原子所有权；持有的 fd 不删除、不用 lease 文件读写作 CAS。
  owner 为随机 nonce，30 秒单调 TTL、独立线程每 10 秒复核续期（正常同步人工输入不阻塞），
  RLock 串行化 fd/owner 的检查、续期、release；过期不能续活，heartbeat 使旧 owner 失效后释放。
  kernel 在进程退出/crash 时释放；文件名/目录被替换或 owner 元数据失配时 fail closed。
- CLI 从 profile/browser 创建前取得锁，journal 核对/解决/撤销命令亦受保护；竞争或互斥不可用退出 2。
  runner 持有锁跨 scheduler、poll、booking 和恢复；独立 schedule fetch/keepalive 与 booking 入口也获取锁。
  恢复入口与 cooldown 后的准备登录入口、轮询/keepalive 请求、填表写入、durable begin 和最终 click 前复核 owner；
  click 后失锁仍返回 UNKNOWN，保留 unresolved SUBMITTING。锁过期/release/crash 不修改 attempt journal。
- JS 同 browser profile、同 origin 采用 `grab160.automation.origin.v1` Web Lock，整个 doctor/booking
  controller 持有；nonce 与 `performance.now()` 30 秒 TTL、5 秒续期用于旧 continuation fencing。
  跨标签竞争立即停自动并提示人工；无 Web Locks 时禁自动，不降级到 localStorage/GM CAS。
  后台 visibility hidden、过期、Stop/reset、pagehide 先使 owner 失效再 release。
  导航只传 sessionStorage 的上下文，目标文档重新 acquire；旧文档包括 BFCache continuation 无操作权。
  handoff 不预留锁，竞争时目标页停下交人工。
- journal 独立短时 Web Lock 串行化初始化、授权、begin/finish、人工 resolve/revoke；UI 读取不在锁外创建盐。
  未持久化的 legacy pending 立即排队在 journal 锁内迁移，不依赖被阻断的 controller 启动；
  新 controller 的 journal 初始化/begin 排在旧 pending 迁移后，不能绕过未决提交。
  所有准备/提交 guard 及 session 恢复/限频返回的延迟导航均捕获旧 owner；
  同页 Start 的新 token 不能授权旧 continuation。AJAX 失败后的 fetch fallback 也复核，失锁不再发新请求。
- 本地 evidence 使用真实 Python 子进程、临时 Chromium context 的双页面与 synthetic 内容；
  实际网站请求均被 route 拦截，不读取/复制用户登录状态，不执行真实预约。
  Windows/Linux、Tampermonkey 扩展 sandbox、真实 OS/browser suspension/crash、远端 CI/frozen/release 未实测；
  页面关闭证明 document lock 自动释放，TTL/visibility/pagehide 用受控时钟/事件验证。
  不提供 Python/userscript 两路径之间、不同 browser profile 或多机器互斥。

最终修复后完整 **477 passed, 2 live skipped**；contract/integration **221 passed**（真实 Chromium **116**），
均在全套执行；CI 同参数本地命令 **477 passed, 2 deselected**；Ruff、Node 两份语法、
锁定离线 dev sync、完整 diff whitespace 通过，uv.lock 未改。

S05 新鲜只读 review 比较 `a717ba2..f0a010f` 与文档草稿，发现 **1 P1 + 3 P2**，全部独立复核接受，
无拒绝项：legacy pending 不全局迁移、同步 input 阻塞续期、旧 JS 延迟任务借用新 owner、
Python 失锁后仍恢复登录。分别在 `4385214`、`9ebb1dd`、`b13be72`、`f1545ca` 修复。
reviewer 独立相关 **44 passed**、Ruff/Node/whitespace；主实现者逐项 regression 先证明缺陷再验证修复，
相关 **78/70/80/67 passed**，JS 两条延迟导航补充 **2 passed**。未声称 reviewer 再审修复提交。
现场 canary 仍属 S06。

## S06 已实现事实（2026-10-01）

- `canary/runner.py` 独立有限 canary owner：人工 ready 后 docid-only 完整解析，校验 doctor/unit/dept/date、
  status 与配置时段；readonly 不解析/选择成员、不打开/改写预约表单。prepare 需具体场景确认；
  submit 需明确层级、两个 live 开关及最终场景确认，仍经过产品 consent、readiness、leader 和 durable journal。
  booking 底层读取 canary scope，低层级即使产品 auto/有效 grant 也零提交；pending 持续阻断。
- 默认 3 次查询/120 秒，配置最多 10 次/600 秒；准备、人工等待包含在 run 预算。
  无号源/超时分别返回 inconclusive；cancel 传播。live harness 需显式专用 profile，不复制认证状态；
  browser 启动前持有真实本机锁，离线 autouse 临时锁不应用于 live。仅 POSIX TTY 支持人工 ready。
- userscript 增加本机 canary panel/同 document 执行入口。readonly 查询、prepare 静态准备、submit 显式审批，
  无自动换号/导航/follow-up；每次检查 owner 与单调 deadline。sessionStorage 只存固定 canary latch，
  当前标签导航/reload/Start/reset 不能恢复产品自动运行；批准内存有效，退出后不清 pending。
  原生 dialog 暂停 timer 时，恢复后仍以 deadline 拒绝超时动作。
- converter 只重建已知 booking DOM/snapshot、normalized schedule JSON；非法关联日期/未知字段/schema 拒绝，
  去除 script/嵌入 JSON、URL、事件正文，敏感值转 synthetic token；保留空值、关联、日期冲突与静态状态。
  输出含版本/日期/层级/路径/source/覆盖及只依赖结构的 fingerprint。no-follow/private 创建、不覆盖文件、
  错误不带原文；已有 synthetic fixture CLI 转换样例用于 Chromium 两适配 parity。
  静态夹具不复制站点异步/网络脚本；非 normalized sch provider 树尚无 converter，保守拒绝。
- [现场操作与证据](live-canary.md) 分别记录 Python/userscript 的现场 blocker；未提供具体目标/profile/批准，
  无真实网络登录/预约、真实 fixture 刷新或 live evidence adapter。原有 UNKNOWN 合同保留。
  Tampermonkey 扩展 sandbox、Windows ready、远端 CI/frozen/release 尚未验证。

S06 最终全套 **513 passed, 3 live skipped**；contract/integration/canary **257 passed**，
其中真实本地 Chromium **129**，均在全套实际运行。Ruff、两份 Node 语法、锁定离线 dev sync、
完整 diff whitespace 通过，uv.lock 未改。显式 LIVE_E2E=1 无场景验证为 **3 skipped**，缺目标/profile/层级/日期，
浏览器启动前停止；不算现场证据。

新鲜只读 reviewer 比较 `46ddd41..44f8c03`，独立 canary **33 passed**、whitespace 通过；
发现 **2 P2**，全部独立复核接受，无拒绝项。`575ed2f` 拒绝非法来源日期，防止 HTML 丢 date.conflict；
相关 **20 passed**。`82a7788` 保留空 time_range，Python/JS filter/排班相关 **55 passed**。
最终修复由主实现者验证，未声称 reviewer 再审修复提交。两路径现场与真实夹具/adapter 仍 blocked。

## S07 已实现事实（2026-10-01）

- Python `SessionState`/assessment 与 JS `classifySchedule` 区分 VALID、EXPIRED、TRANSIENT_FAILURE、
  RATE_LIMITED、UNKNOWN；schema_drift、missing_key 是 UNKNOWN 的安全失败分类。
  显式 10021 与已知站点 login.html redirect 才确认失效；缺 key、旧 cookie 的存在本身不证明过期或有效，
  未知 code/结构、非 JSON、其他 redirect/4xx 均停下交人工。已知 normalized schedules 与 sch tree
  结构保守验证后才能作为空号源或排班；两个表示同时存在没有已验证的优先级合同，归 schema_drift，
  防止分类器验一个 source 而解析器消费另一个。没有把新的现场 schema 当成已验证事实。
- `BrowserPageApi` 与 JS 页面传输每调用只发一条请求；有 jQuery 用 jQuery，否则 fetch，失败不再切换
  transport/context.request。HTTP 429/5xx、网络/timeout 分类；错误不带 response body、URL 或服务端自由文本。
  Retry-After 支持 delta seconds/HTTP date；跨域页面只能读取服务端通过 CORS 暴露的 header，缺失时使用本地 floor。
- Python ScheduleService 与 JS doctor controller 各是单一只读 retry owner；连续失败共用默认 5 次预算，
  第 5 次停止（四次等待），base 1s/cap 30s/full jitter。实际 delay 取 jitter、poll 至少 3s、Retry-After、
  限频原有 cooldown 下限的最大值。JS 保存 next-read 截止时间并在新 controller 请求前执行，
  Stop/Start/reset 不缩短尚未结束的冷却；同 document 使用单调截止时间，跨 document 保留 epoch 截止时间。
  超长 Retry-After 分段计时，防 setTimeout 溢出。有效业务响应才清预算；Python 新 poll generator、JS Start/reset
  不清连续失败。预算只包围 read/poll，不包围任何 booking/final/follow-up 副作用。
- Python 有效轮询不再周期 probe；缺 key 诊断最多每 60s 一轮（member/target 各一次），失败窗口保留原分类
  与低频等待，不把 timeout 当 expired。confirmed expired 清缓存并通过原 bounded 人工登录，重新捕获完整目标、
  成员和运行授权；恢复入口重查 pending。JS expired 清缓存/授权绑定，停下等待人工登录后按 Start，
  不再自动刷新医生页；恢复次数保留到有效响应，目标/成员/授权/pending 仍走既有 gates。
- Python cancel 传播且无后续 retry；JS Stop/失锁/pagehide 取消 delay 与在途请求（AbortController/jqXHR），
  恢复/重启不能解除 S03 pending。UNKNOWN 在 runner 返回人工等待并安全告警，JS panel 显示固定人工检查错误。
- 共享 synthetic `tests/contracts/session/scenarios.v1.json` 由 Python 与 Node 实际执行。
  本地 Chromium 使用临时 context、synthetic route/transport、冻结时钟，验证两路径请求计数、Retry-After、
  五次耗尽、有效响应恢复、取消、UNKNOWN/expired 无导航及无预约；既有 S03/S05 合同保留。

新鲜只读 reviewer 审查 `c16601e..eed7282` 与文档草稿，独立 **128 passed**；发现 **3 P2**，
全部由主实现者独立复现接受，无拒绝项：混合 schema 的验证/解析不一致（`b52da53`，31 passed），
Stop/Start 绕过冷却（`69ad4ba`，32 passed），5xx 诊断丢 Retry-After（`4c81780`，63 passed）。
三个 regression 均先证明缺陷再通过；最终修复由主实现者验证，未声称 reviewer 再审修复提交。
修复后完整 **563 passed, 3 live skipped**；Ruff、userscript/Node harness 语法、锁定离线 dev sync、
完整 diff whitespace 通过，uv.lock 未改。最后独立 contract/integration/canary **270 passed, 1 failed**，
唯一失败为下述基线可复现的双页面零 click 用例，单独复验 **1 passed**；修复前联合 **267 passed**。
不把一次全套绿灯当作测试稳定性证明。未执行真实登录/预约或刷新 live fixture；两路径现场 schema、
Tampermonkey 扩展 sandbox、Windows/远端 CI/frozen/release 未验证。既有双页面提交用例偶发零 click/UNKNOWN，
在会话基线 c16601e 的临时源码上同样复现（5 次 1 失败；当前源码 5 次通过）；不作为 S07 引入的缺陷。


## S08 已实现事实（2026-10-01）

- Python 新 schedule 配置默认 Asia/Shanghai/30s；启动时归 aware UTC，legacy naive 使用配置时区并提示。
  round-trip 拒绝 DST fold/gap，带 offset ISO 允许消歧。未来时间等待、迟到边界 ≤30s 开始；
  超时需要 TTY 明确确认，非交互或拒绝返回人工等待（CLI exit 2），不发 poll/booking。
  等待保留亚秒精度，asyncio 单调 timer 且取消传播。默认查询日期按配置时区的当天计算。
- JS settingsVersion=5、schedule.timezone/lateStartGraceSeconds；startAt 存规范带 Z ISO，旧 naive 按配置时区
  迁移并固定提示，DST 歧义/不存在与非法时间拒绝；读取非法设置阻断自动启动，不把坏时间当立即开始。
  面板显示指定时区并保留 offset 消歧和亚秒 instant。v4 已明确的真实字段不被重迁移清掉。
  late autoStart/reload 停下，只有本 document 新 Start 可确认；等待走单调、可取消 timer；查询日期同指定时区。
- browser.channel 只支持 chromium/chrome/msedge。两种 launch、CLI/create/warmup 与 live harness 同配置，
  Chrome/Edge 启动失败报安全固定错误并关闭 driver，不尝试 fallback。Chromium 省略 channel 参数，保留原 bundled 行为。
  marker v1 加 channel，旧 marker 缺字段视 Chromium，不移动目录或复制认证状态；配置指定跨 channel profile 拒绝，
  自动选择只考虑同 channel，必要时在相同 root 新建独立目录。未知 marker/channel 拒绝。
- 新增锁定 tzdata 数据库，既有依赖版本未升级；PyInstaller 收集数据，默认配置也验证 timezone。
  冻结时钟和真实本地 Chromium 合同覆盖时区、迟到边界、DST、亚秒等待、Stop/cancel、无效设置零请求与跨日查询。
  本机 Chromium/Chrome 各两种 launch 临时 profile smoke 通过；Edge 未安装，两项 smoke 跳过，参数合同仍执行。
  macOS arm64 临时 frozen 构建与 bundled Chromium 默认 smoke exit 0，禁用 system TZPATH 时仍通过默认时区验证。
  最新 binary 的默认配置 bootstrap exit 0，并验证生成配置 0600 与三个新默认值。
  无 live/Windows/Linux/扩展 sandbox/远端 CI/release 证据。
- 收尾 `d3e61c0` 将跨 document epoch 冷却 hint 仅导入一次，本 document 的 poll/backoff 使用单调 deadline，
  不因系统时钟前后校正缩短或放大间隔；Stop/Start 仍保留预算/冷却。±3600s Chromium regression 通过。

新鲜只读 review 初审两项问题全部独立复现接受，无拒绝项：真实 datetime-local 原生格式规范化导致 DST offset
保存失败（`7b5c27f`，两条修复前失败/修复后时间相关 **27 passed**）；正常 CLI 内层吞专用 browser launch
安装提示（`d777208`，两种 launch regression 修复前失败/修复后 CLI/browser/profile **78 passed**）。
同一 reviewer 已复核完整 `acec545..d777208`、单调冷却和最终修复，结论 **No findings**；
独立初始相关 **124 passed, 2 Edge skipped**、最终时间 **27 passed**、CLI/browser/profile **78 passed**。
最终完整 **649 passed, 5 skipped**（3 live 未启用、2 Edge 未安装）；contract/integration/canary 在完整套件内
**288 passed, 2 Edge skipped**；14 warnings 是固定 naive 迁移提示。Ruff/Node 两份语法/锁定离线 sync/whitespace 通过。
最新代码再次 macOS arm64 frozen build/smoke/bootstrap 成功。uv.lock 仅新增 tzdata，原依赖未升级。
S07 已记录的基线双页面用例本次全套通过，但不宣称其不稳定性已消除；S09 未执行。

## S09 集成与文档收口（2026-10-01）

- S01–S08 代码/离线验收前置满足，S06 两路径 live pending 独立保留。新增七个本地 Chromium
  synthetic 闭环用例，Python 实际 `main.build_runner` 串起 schedule/page AJAX、filter、booking
  parser/准备、consent、leader、journal、RunResult 与安全输出。人工登录/ready 和成员页传输
  使用本地 seam，未访问真实站点；接受/拒绝/非交互/人工模式及 confirmed expired 恢复重新绑定均覆盖。
- JS 实际 Start/doctor controller 查询→ystep1 navigation/handoff→准备→明确授权→SUBMITTING
  已持久化时 native click 一次→UNKNOWN 停止；Stop/reset/撤销/reload/新 Start 均不解除 pending。
  人工核对已预约/未预约分别保留 human_verified audit，不自动恢复操作。Python 新 run 重获 leader
  仍在登录/poll 前阻断，解决后新非交互 run 无授权不能重提。
- 两路径在真实值 DOM 准备/提交/恢复的 synthetic 注入中检查直接日志、JSONL、通知及通知失败、
  JS console/持久日志和 journal 零明文。普通配置/表单/直接用户确认与安全输出分离，未归档私有输入。
  新闭环不替代原有损坏存储、重启、canary、权限/link/retention 等独立合同。
- PR/push 与 release 验证前置显式关闭两个 live 开关并排除现场测试，强制 Ruff、两份 Node 语法、
  unit/offline canary 和 contract/Chromium 两组检查；本机同命令 **397 passed, 3 deselected**
  与 **259 passed, 2 Edge skipped**。已有 Chromium harness 强制实际运行，Node 缺失失败。
- README、示例配置注释、booking/security/canary、release bundle 操作说明、历史建议状态入口
  已迁到当前合同，新增 D01–D06/迁移/未覆盖 gate 索引。示例配置只改注释，不改默认值或打包行为。

完整 **656 passed, 5 skipped**（3 live、2 Edge）；Ruff/Node/锁定离线 dev sync/whitespace、
变更文档链接和示例配置语义一致性通过。新鲜只读 reviewer 审查 `ec8dd5c..2cacc1a`，
结论 **No findings**，无接受/拒绝项或待修复 finding；独立新增 **7 passed**、两组 CI 同命令
**397 + 259 passed**，Ruff/Node/whitespace/YAML/43 个本地链接/配置 parity 通过。会话完成记录见 [S09 会话证据](implementation-plan-2026-09-30.md#s09-会话证据2026-10-01)。
本轮无 live、真实 fixture/adapter、Tampermonkey 扩展 sandbox、Windows/Linux/远端 CI/release；
Edge 未安装；不重跑 unchanged frozen，S08 macOS arm64 证据仅为历史。既有双页面用例偶发问题
仍按 S07 边界保留。本文不把本地回归当成现场预约成功，也不提供跨路径/profile/机器互斥。
