# DSH 侧边栏浏览器 B0 原型验证壳 — 内网真机验证交接文档与 Prompt

- **仓库**：`deepseek-harness-mpowerbot`
- **分支**：`exp/sidebar-b0-prototype`（基于 `intranet` / `v0.2.14-mpowerbot.12`）
- **定位**：v0.14 整体重构前的 **B0 阶段验证原型壳**（不动 `dsh-personal-assit` Core，不动 `vendor/deepseek-desktop/*`，无新增 npm 运行时依赖）
- **默认安全边界**：所有 B0 能力严格收敛在 `DSH_SIDEBAR_B0=1` 开关后；**未开启时与正式版 `v0.2.14-mpowerbot.12` 100% 行为一致**

---

## 一、本轮 B0 原型解决了什么（交付清单）

针对 `DSH_PK_v0.14_Architecture_Refactoring_Design_v2.0.md` 第 8 节的 4 个核心架构未知数，本原型提供完整可实测实现：

| 文件 | 作用 | 安全与隔离保障 |
| --- | --- | --- |
| `sidebar-b0-sso.js` | 脱敏 SSO 取证层 + 4 组可选兼容开关 | **不覆盖** `browser-guests.js` 的 `webRequest.onBeforeRequest`；所有日志只记录 `origin+pathname`、状态码、`Set-Cookie` 属性（不含名/值）、安全头摘要（绝不记录 Cookie/Token/Authorization/Query/正文） |
| `sidebar-b0-cdp-bridge.js` | 零依赖单页受限 Playwright CDP Bridge（基于 `webContents.debugger` + RFC 6455 WS） | **不开启全局 `--remote-debugging-port`**；仅监听 `127.0.0.1:0` + 256-bit 临时 Token；只暴露单个授权页面，主窗口与设置页 100% 不可见；自动对齐真实 `mainFrame.id`；主进程级强制 `paused / user_taken_over / revoked / readonly` 门禁 |
| `sidebar-b0-control.js` | B0 本地控制面（`127.0.0.1:0`）+ 后台隐藏窗口探测（`BrowserWindow({ show: false })`） | Bearer Token 保护，控制信息写入 `<userData>/sidebar-b0-control.json`（退出自动清理）；支持前/后台任务创建、接管、交还、隐藏后台 Auto-SSO 探测（零抢焦点） |
| `desktop-browser.js` / `main.js` / `preload-desktop.js` | 最小 opt-in 挂点 + 右下角「B0 原型 · 暂停 / 接管 / 交还 / 停止」浮条 | 仅在 `DSH_SIDEBAR_B0=1` 且存在活跃前台任务时渲染 Shadow DOM 浮条，日常运行零 DOM 注入 |
| `scripts/b0-verify-playwright.mjs` | 自动化端到端验证脚本（T0–T6） | 自动加载仓库内置 `vendor/playwright-core/playwright-core-1.65.2.tgz`，产出严格脱敏的 JSON 报告 |
| `scripts/b0-webview2-sso-check.ps1` | Route B（WebView2 / Edge）与本地 18080 安全代理进程只读摸底脚本 | 只读检测，不改系统配置 |
| `test/sidebar-b0.test.mjs` | 自动化单测 + 真实 `playwright-core 1.65.2` `chromium.connectOverCDP` 联调测试 | 外网已实测 17/17 通过（含 `intranet-hooks` 与 `dingpan-models` 回归） |

---

## 二、环境变量开关说明（全部默认关闭）

| 环境变量 | 默认值 | 含义 |
| --- | --- | --- |
| `DSH_SIDEBAR_B0` | `0`（关） | 总开关，设为 `1` 才启用 B0 控制面、SSO 脱敏日志与单页 CDP Bridge |
| `DSH_SIDEBAR_B0_PERSIST` | `0` | 设为 `1` 时将侧边栏分区切换为 `persist:dsh-sidebar-b0-<hash>`（重启保留登录态） |
| `DSH_SIDEBAR_B0_EDGE_HINTS` | `0` | 设为 `1` 时将侧边栏 UA 与 `Sec-CH-UA` 伪装为标准 Windows Microsoft Edge（剔除 `Electron/` 标识） |
| `DSH_SIDEBAR_B0_LOOPBACK_CERT` | `0` | 设为 `1` 时仅对 loopback 放行 LNA 权限与本地自签证书（相机/麦克风等仍全部拒绝） |
| `DSH_SIDEBAR_B0_AUTH_ALLOWLIST` | 空 | 设为 `*` 或内网域名通配（如 `*.corp.local`）时注入 Chromium `--auth-server-allowlist` 与 `--auth-negotiate-delegate-allowlist`（排查 NTLM/Kerberos/Negotiate） |
| `DSH_DESKTOP_USER_DATA` | 系统默认 | **强烈建议验证时单独指定临时目录**（如 `D:\tmp\dsh-b0-userdata`），与日常生产实例完全隔离 |

---

## 三、内网真机验证矩阵（请按顺序执行）

> **前提**：先拉取 `exp/sidebar-b0-prototype` 分支并跑通本地单测；所有启动均使用独立的 `DSH_DESKTOP_USER_DATA`，不要影响日常正在运行的生产 DSH 实例。

### 第 0 步：拉取分支与自检单测

```powershell
cd <deepseek-harness-mpowerbot 仓库路径>
git fetch origin
git checkout exp/sidebar-b0-prototype
git pull origin exp/sidebar-b0-prototype
npm run test:intranet
```

预期：`test/intranet-hooks.test.mjs`、`test/dingpan-models.test.mjs`、`test/sidebar-b0.test.mjs` 全部 PASS（17/17）。

---

### 实验组 A：Auto-SSO 根因定位（对照定位 `localhost:18080/getSpesInfo=200` 为何仍落登录页）

挑选 **1 个典型内网门户 URL**（如上次 Step 0 测过的门户或会议系统 URL，记为 `$PortalUrl`）。

#### A1（基线对照组：只开取证日志，不改 UA / 证书 / 白名单）

```powershell
$env:DSH_DESKTOP_USER_DATA = "D:\tmp\dsh-b0-a1"
$env:DSH_SIDEBAR_B0 = "1"
$env:DSH_SIDEBAR_B0_PERSIST = "0"
$env:DSH_SIDEBAR_B0_EDGE_HINTS = "0"
$env:DSH_SIDEBAR_B0_LOOPBACK_CERT = "0"
$env:DSH_SIDEBAR_B0_AUTH_ALLOWLIST = ""
npm start
```

1. DSH 主窗口打开后，按 **`Ctrl+T`** 打开侧边栏浏览器。
2. 新开一个 PowerShell 窗口运行验证脚本（同时验证 T0–T6）：

```powershell
$env:DSH_DESKTOP_USER_DATA = "D:\tmp\dsh-b0-a1"
node scripts/b0-verify-playwright.mjs --url "<$PortalUrl>" --out "D:\tmp\b0-report-a1.json"
```

3. 记录结果后关闭该测试实例。

#### A2（叠加兼容开关：持久化 + Edge Hints + Loopback Cert + Auth Allowlist）

```powershell
$env:DSH_DESKTOP_USER_DATA = "D:\tmp\dsh-b0-a2"
$env:DSH_SIDEBAR_B0 = "1"
$env:DSH_SIDEBAR_B0_PERSIST = "1"
$env:DSH_SIDEBAR_B0_EDGE_HINTS = "1"
$env:DSH_SIDEBAR_B0_LOOPBACK_CERT = "1"
$env:DSH_SIDEBAR_B0_AUTH_ALLOWLIST = "*"
npm start
```

1. 按 `Ctrl+T` 打开侧边栏浏览器，运行：

```powershell
$env:DSH_DESKTOP_USER_DATA = "D:\tmp\dsh-b0-a2"
node scripts/b0-verify-playwright.mjs --url "<$PortalUrl>" --out "D:\tmp\b0-report-a2.json"
```

2. **关键观察**：
   - A2 下前台侧边栏和后台隐藏窗口（T6 `cleanPartition`）是否自动通过 SSO 进入业务页（`hasPasswordInput: false`）？
   - 对比 `D:\tmp\dsh-b0-a1\sidebar-b0-sso.log` 与 `D:\tmp\dsh-b0-a2\sidebar-b0-sso.log` 中的 `req-headers` / `res-headers` / `redirect` / `app-login-challenge` / `loopback-cert-allowed` 事件，定位失败断点！

#### A3（人工一次登录 + 持久化共享 + 后台隐藏窗口复用验证）

**无论 A2 自动 SSO 是否通过，请务必执行 A3（在 A2 实例内继续）**：
1. 在 A2 的侧边栏中，如果落在登录页，请人工完成一次登录，直到看到业务首页。
2. 立刻再跑一次后台探测（复用前台持久化分区，不抢焦点）：

```powershell
$env:DSH_DESKTOP_USER_DATA = "D:\tmp\dsh-b0-a2"
node scripts/b0-verify-playwright.mjs --url "<$PortalUrl>" --mode background --out "D:\tmp\b0-report-a3-shared.json"
```

3. **重启 A2 测试实例**（保持同一 `DSH_DESKTOP_USER_DATA = "D:\tmp\dsh-b0-a2"`），再次跑 `--mode background`，验证：**重启后持久化登录态是否依然有效，后台隐藏窗口无需人工干预即可直达业务页**！

---

### 实验组 B：真人点击浮条「接管 / 交还」实测（验证可视可控体验）

在 A2 实例打开侧边栏并加载目标内网业务页后运行：

```powershell
$env:DSH_DESKTOP_USER_DATA = "D:\tmp\dsh-b0-a2"
node scripts/b0-verify-playwright.mjs --mode foreground --manual-takeover --out "D:\tmp\b0-report-manual-takeover.json"
```

- 脚本启动后，DSH 窗口右下角会自动出现 **「B0 Agent 操控中 · 暂停 / 接管 / 停止」** 浮条；
- 请在 20 秒内手动点击 **「接管」**；
- 验证 `T4_takeover_gate.manualTriggered === true` 且 `leakedActions === 0`、`oldTokenRevoked === true`、`T5_handback_rotation.pass === true`。

---

### 实验组 C：Route B（WebView2 / Edge）环境摸底（只读）

无论 A2 是否自动通过 SSO，都请顺手运行一次只读摸底脚本，记录本机 WebView2 版本与 `localhost:18080` 监听进程名：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/b0-webview2-sso-check.ps1 -ProbeUrl "<$PortalUrl>"
```

若 A2 自动 SSO **仍然失败**，请补充一次对照观察（不写任何持久化数据）：用本机 `msedge.exe --app="<PortalUrl>" --user-data-dir="D:\tmp\edge-clean-test"` 打开同一 URL，观察一个全新干净 Profile 的 `msedge.exe` 是否自动通过 SSO（用于区分「按进程名白名单放行 `msedge.exe`」还是「依赖系统默认 Edge Profile 里的已有 Cookie/扩展」）。

---

## 四、验证结果与 v0.14 架构拍板决策表

| 实测结果组合 | 结论与 v0.14 最终架构选择 |
| --- | --- |
| **A2 自动 SSO 通过** + T1–T6 全绿 | **全栈 Route A（Electron 侧边栏 + 隐藏后台窗口）**：彻底退役受管 Edge，前后台统一一套内嵌浏览器引擎与共享分区 |
| **A2 自动 SSO 仍回登录页**，但 **A3 人工一次登录 + 持久化 + 后台共享分区长期免登通过** + T1–T5 全绿 | **Route A 实用落地版**：前台侧边栏 + 后台隐藏窗口共享持久化分区（首次/会话过期时在侧边栏一键人工接管补登即可，所有已登系统前后台长期复用）；同时根据实验组 C 判断后台采集是否保留受管 Edge 作为兼容兜底 |
| **T1–T2 Playwright 1.65.2 在 Electron `<webview>` 上出现严重兼容缺陷**，或 **必须全自动无感 SSO 且实验组 C 证明仅 WebView2/Edge 可通过** | **升级评估 Route B（Windows Edge WebView2 嵌入）或独立受管 Edge 双引擎方案** |

---

## 五、可直接复制发给内网 Agent 的执行 Prompt

> 以下内容可直接复制发给内网 Agent 执行，回报内容已强制要求脱敏。

```text
请帮我在内网真机上执行 DSH 侧边栏浏览器 B0 原型壳（exp/sidebar-b0-prototype 分支）的专项验证，并输出一份严格脱敏的测试报告。

【本次边界与安全要求】
1. 只操作 deepseek-harness-mpowerbot 仓库的 exp/sidebar-b0-prototype 分支，不修改 dsh-personal-assit，不修改日常生产 DSH 实例目录。
2. 所有测试实例必须通过独立的 DSH_DESKTOP_USER_DATA（例如 D:\tmp\dsh-b0-a1、D:\tmp\dsh-b0-a2）隔离启动；测试结束后关闭测试实例进程。
3. 严禁在报告中输出任何 Cookie 值、Token、Authorization、查询参数（query string）、真实人名/工号、会议/邮件/页面业务正文、真实内部完整域名（仅保留脱敏后的路径特征或泛化域名如 <PORTAL_HOST>/sso/...）。

【请按顺序执行以下步骤并记录结果】
参考仓库内的 docs/DSH_Sidebar_B0_Prototype_Handover_and_Prompt.md：

Step 1：拉取分支与单测验证
- 在 deepseek-harness-mpowerbot 仓库执行 git fetch origin && git checkout exp/sidebar-b0-prototype && git pull origin exp/sidebar-b0-prototype（PowerShell 5.1 请用分号分隔）。
- 运行 npm run test:intranet，确认 17/17 全部通过。

Step 2：实验组 A1（默认基线对照，仅开取证日志）
- 设置 DSH_DESKTOP_USER_DATA=D:\tmp\dsh-b0-a1、DSH_SIDEBAR_B0=1（其余 B0 开关均为 0），启动桌面壳并在主窗口按 Ctrl+T 打开侧边栏浏览器。
- 选用一个典型的内网 SSO 门户 URL（与上次 Step 0 相同的门户或会议系统即可），执行：
  node scripts/b0-verify-playwright.mjs --url "<PortalUrl>" --out "D:\tmp\b0-report-a1.json"
- 关闭 A1 测试实例。

Step 3：实验组 A2（开启 PERSIST=1 + EDGE_HINTS=1 + LOOPBACK_CERT=1 + AUTH_ALLOWLIST=*）
- 设置 DSH_DESKTOP_USER_DATA=D:\tmp\dsh-b0-a2，开启上述 4 个开关，启动桌面壳并按 Ctrl+T 打开侧边栏浏览器。
- 执行：
  node scripts/b0-verify-playwright.mjs --url "<PortalUrl>" --out "D:\tmp\b0-report-a2.json"
- 重点核对 T1（单页隔离与越权拦截）、T2（Playwright 1.65.2 title/locator/scroll/iframe/screenshot 兼容）、T3（readonly 只读拦截）、T4（接管瞬时断链与 0 泄漏）、T5（交还 Token 轮换）、T6（后台隐藏窗口零抢焦点探测），并对比 A1 与 A2 的 sidebar-b0-sso.log 差异（特别关注 localhost:18080/getSpesInfo 的请求头/响应头、redirect 链、app-login-challenge、loopback-cert-allowed）。

Step 4：实验组 A3（持久化与前后台分区共享）
- 如果 A2 仍落在登录页，请提示我在 A2 侧边栏里人工完成一次登录；登录成功后（或 A2 已自动登录成功），执行：
  node scripts/b0-verify-playwright.mjs --url "<PortalUrl>" --mode background --out "D:\tmp\b0-report-a3-shared.json"
- 接着重启 A2 测试实例（保持同一个 DSH_DESKTOP_USER_DATA=D:\tmp\dsh-b0-a2），不重新手动登录，再次运行一次 --mode background，验证重启后持久化登录态是否依然可免登直达业务页。

Step 5：实验组 B（真人浮条接管验证，如需我点击请提示我）
- 运行：
  node scripts/b0-verify-playwright.mjs --mode foreground --manual-takeover --out "D:\tmp\b0-report-manual-takeover.json"
- 出现右下角浮条后提示我点击「接管」，核对 manualTriggered 与 leakedActions=0。

Step 6：实验组 C（WebView2 / Edge 摸底）
- 运行 powershell -ExecutionPolicy Bypass -File scripts/b0-webview2-sso-check.ps1 -ProbeUrl "<PortalUrl>"。
- 如果 A2 自动 SSO 仍失败，请额外用一个干净临时目录运行 msedge.exe --app="<PortalUrl>" --user-data-dir="D:\tmp\edge-clean-test" 观察干净 Edge 是否自动通过 SSO，帮助区分「进程名白名单」还是「依赖已有 Profile」。

【回报格式】
请按以下结构输出脱敏汇总报告：
1. 环境与单测结果（Electron/Node/Playwright 版本、17/17 状态）
2. T0–T6 逐项通过情况表（PASS/FAIL + 关键指标：pageCount、screenshotBytes、leakedActions、readonly 拦截等）
3. Auto-SSO 对比结论（A1 vs A2 vs A3 持久化共享 vs 干净 Edge 对照，以及脱敏后的 SSO 断点日志分析）
4. 后台隐藏窗口探测结论（是否零抢焦点、cleanPartition vs sharedForegroundPartition 表现、重启后是否持久有效）
5. 异常与建议（如 Playwright 在真机 <webview> 上遇到任何兼容细节，请附脱敏错误信息）
```
