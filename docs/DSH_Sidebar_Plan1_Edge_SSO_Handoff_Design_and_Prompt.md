# 方案一：Edge 静默 Auto-SSO + 内存 Cookie 接力侧边栏 — 技术方案与 B0.5 内网验证 Prompt

- **仓库 / 分支**：`deepseek-harness-mpowerbot` / `exp/sidebar-b0-prototype`
- **阶段定位**：B0.5 闭环验证（在 B0 真机报告结论之上，把「自动登录」这一最后闭环打通，并补齐上轮未覆盖的业务页 T2 与真人接管完整指标）
- **核心前提（已由 B0 真机实测证实）**：
  1. `electron.exe` 被本机 18080 安全软件按进程拦截，改 UA / 放行证书 / 加认证白名单均无法自动登录；且门户签发的是会话级 Cookie（重启后 22 条降回 5 条）。
  2. 全新干净配置目录的 `msedge.exe` 约 18 秒即可通过 18080 自动登录进入 `<PORTAL_HOST>` 业务页。
  3. Electron 侧边栏 `<webview>` 一旦拥有登录后的 Cookie，即不再跳转登录页、不再触发 18080（8 秒直达业务页）；且自研单页受限 Playwright 1.65.2 CDP Bridge + 浮条接管已实测 T0–T5 全绿。

---

## 一、方案一架构设计（落地至 v0.14 `BrowserService`）

### 1.1 核心思路：职责解耦，各取所长

不把 Electron 推倒重写成原生 Win32 WebView2，而是让两个组件各做最擅长的事：

- **身份签发器（`EdgeSsoBroker` / `msedge.exe`）**：利用本机已受 18080 安全软件信任的 `msedge.exe`，在临时干净目录中静默完成 Auto-SSO（优先 `--headless=new` 无头零窗口；若 18080 校验非无头模式则自动回退离屏最小化），通过 CDP `Network.getAllCookies` 在内存中提取 Cookie（含 `HttpOnly` / `Secure`），立即销毁临时 Edge 进程与临时目录。
- **主进程会话注入器（`sidebar-b0-control.js` → v0.14 `BrowserService`）**：Electron 主进程通过 `session.cookies.set()` 将 Cookie 精准映射注入目标工作区的侧边栏分区（严格区分 host-only 与 `.domain`、`__Host-` / `__Secure-` 与会话级语义）。
- **交互与执行平面（Electron `<webview>` + Scoped CDP Bridge + 隐藏后台窗）**：
  - 前台侧边栏继续 100% 复用官方 DSH `<webview>` UI（`Ctrl+T`、主题、快捷键路由、`vendor/deepseek-desktop/browser-guests.js`）与已全绿的单页 CDP Bridge + 右下角「暂停 / 接管 / 交还 / 停止」浮条；
  - 后台只读感知任务既可以直接共享该注入后的 Electron 分区（零抢焦点），也可以在需要时直接走无头受管 Edge。

```mermaid
flowchart LR
    A["冷启动 / 重启 / 会话跳回登录页"] --> B["EdgeSsoBroker\n(msedge.exe --headless=new\n失败回退离屏最小化)"]
    B -->|"18080 安全软件放行\n自动完成企业 SSO"| C["CDP Network.getAllCookies\n(仅驻内存, 立即销毁临时 Profile)"]
    C -->|"Electron Main Process\nsession.cookies.set()"| D["工作区共享分区\n(persist:dsh-sidebar-*)"]
    D --> E["前台侧边栏 <webview>\nScoped CDP Bridge + 浮条接管"]
    D --> F["后台隐藏 BrowserWindow\n零抢焦点免登采集"]
    E -->|"若遇 MFA/扫码等强制人工场景"| G["一键「接管」人工完成 → 「交还」"]
```

### 1.2 运行时生命周期与自愈机制（v0.14 正式实现规范）

1. **按需懒触发 + 可选启动预热**：
   - DSH 启动不阻塞主界面；用户或 Agent 首次请求访问需要 SSO 的内网站点、或系统检测到目标分区缺少对应域名的有效会话 Cookie 时，自动触发 `EdgeSsoBroker.ensureAuthenticated(origin)`。
2. **单飞锁（Single-Flight）与防抖冷却**：
   - 同一内网 SSO 域集合同时只允许 1 个 Edge 静默登录任务在跑，其余并发请求复用其 Promise；
   - 若连续 2 次静默登录仍落在登录页（例如该站点强制动态短信/MFA），进入 5 分钟冷却并切为「等待用户侧边栏一键接管」，绝不无限弹进程。
3. **会话过期自动续期**：
   - 当侧边栏 `<webview>` 或后台探测检测到跳转至登录页（`hasPasswordInput` 或登录路径命中），自动触发一次静默 Edge 续期并重注入 Cookie、刷新页面；用户全程无感。
4. **安全与隐私底线**：
   - 临时 Edge Profile 建在系统临时目录，取完 Cookie 立刻 `rmSync` 删除；
   - 原始会话级 Cookie（`expires <= 0`）在调用 `session.cookies.set()` 时**不写 `expirationDate`**，严格保持内存态会话语义，不违规长期落盘；
   - 任何控制面响应、审计日志、遥测文件严禁出现 Cookie 名称、Cookie 值、Token、Authorization、Query 参数或真实内部域名。

---

## 二、本轮 B0.5 补丁改动清单（含 B0-1 ~ B0-4 全部修复）

| 项目 | 文件 | 说明 |
| --- | --- | --- |
| **新增方案一核心模块** | `sidebar-b0-edge-sso.js` | 实现 `acquireSsoCookiesViaEdge`（`--headless=new` 优先 + 离屏最小化回退）、`convertPlaywrightCookieToElectron`（精准处理 host-only/`.domain`/`__Host-`/`__Secure-`/会话 Cookie）、`createHostAnonymizer`（全报告域名自动脱敏为 `<HOST_1>`/`<HOST_2>`） |
| **升级控制面** | `sidebar-b0-control.js` | 新增 `POST /b0/session/inject-cookies`、`GET /b0/session/cookies-summary`、`POST /b0/session/clear-cookies`；记住 `lastForegroundPartition` 并支持显式 `partition`/`workspace`（**修复 B0-4**） |
| **升级验证脚本** | `scripts/b0-verify-playwright.cjs` + `.mjs` 包装 | **修复 B0-1**（改为 `.cjs` 主脚本 + 合法 ESM `.mjs` 转发）；**修复 B0-2**（真人接管改为在 `connectOverCDP` 与 T1/T2 全部完成后才提示点击「接管」，避免提前 403 退出）；**修复 B0-3**（全报告强制主机名匿名化）；新增 `--mode plan1` 完整串联 `P1-A / P1-B / P1-C / P1-D + 业务页 T2 + T3/T4/T5` |
| **单测与打包清单** | `test/sidebar-b0.test.mjs`、`package.json` | 新增 Cookie 转换安全不变量、主机名匿名化、控制面注入/脱敏/清理单测（总计 **19/19 PASS**）；`package.json` `build.files` 补齐 `sidebar-b0-edge-sso.js` |

> **若内网测试机无 `git` 需手动覆盖同步的文件列表（共 6 个）**：
> 1. `sidebar-b0-edge-sso.js`（新增）
> 2. `sidebar-b0-control.js`（更新）
> 3. `package.json`（更新）
> 4. `scripts/b0-verify-playwright.cjs`（新增）
> 5. `scripts/b0-verify-playwright.mjs`（更新）
> 6. `test/sidebar-b0.test.mjs`（更新）

---

## 三、内网 B0.5 真机验证矩阵（预计 15 分钟）

### 第 1 步：同步代码与单测回归

```powershell
# 有 git 时：
git fetch origin; git checkout exp/sidebar-b0-prototype; git pull origin exp/sidebar-b0-prototype
# 运行单测（预期 19/19 全部通过）：
npm run test:intranet
```

### 第 2 步：启动隔离测试实例（与生产实例完全隔离）

```powershell
$env:DSH_DESKTOP_USER_DATA = "D:\tmp\dsh-b05-plan1"
$env:DSH_SIDEBAR_B0 = "1"
$env:DSH_SIDEBAR_B0_PERSIST = "1"
$env:DSH_SIDEBAR_B0_EDGE_HINTS = "0"
$env:DSH_SIDEBAR_B0_LOOPBACK_CERT = "0"
$env:DSH_SIDEBAR_B0_AUTH_ALLOWLIST = ""
# 启动桌面壳（如无 node_modules，沿用上轮借用本地 Electron 44.0.0 副本的方式启动即可）
```

窗口就绪后，按 **`Ctrl+T`** 打开侧边栏浏览器（保持空白页即可，**不要手动登录**）。

### 第 3 步：一键执行方案一全链路自动登录验证（P1-A → P1-B → P1-C → 业务页 T1–T5 → P1-D）

```powershell
$env:DSH_DESKTOP_USER_DATA = "D:\tmp\dsh-b05-plan1"
node scripts/b0-verify-playwright.cjs --mode plan1 --url "<PortalUrl>" --out "D:\tmp\b05-report-plan1.json"
```

**重点验收指标**：
1. **`P1A_edge_headless_sso.ok`**：`msedge.exe --headless=new` 是否零窗口、零抢焦点通过 18080 Auto-SSO？（若为 `false`，观察脚本自动执行的 **`P1B_edge_offscreen_sso.ok`** 离屏回退是否通过！）
2. **`P1C_cookie_handoff.pass`**：Edge 提取的内存 Cookie 是否成功注入侧边栏分区（`injectedCount > 0, failedCount` 记录清晰）？
3. **`T2_playwright_compat.landedOnBusinessPage`**：**最关键指标！** 注入后侧边栏打开 `<PortalUrl>` 是否**免登直接进入业务页**（`hasPasswordInput === false`），并在**真实业务页**上拿到元素数、滚动前后坐标、`domIframeCount / playwrightFrameCount`、截图字节数？
4. **`P1D_background_after_handoff.pass`**：后台隐藏窗口用同一个注入后的分区打开 `<PortalUrl>` 是否也免登直达业务页？

### 第 4 步：补完真人点击浮条「接管 → 交还」完整闭环（验证 B0-2 修复）

保持侧边栏停在刚才自动免登进入的**业务页面**上，运行：

```powershell
$env:DSH_DESKTOP_USER_DATA = "D:\tmp\dsh-b05-plan1"
node scripts/b0-verify-playwright.cjs --mode foreground --manual-takeover --out "D:\tmp\b05-report-manual-takeover.json"
```

- **不要提前点浮条！** 等终端明确打印 `[T4 真人接管] T1/T2 已完成！现在请在 25 秒内点击 DSH 右下角浮条的「接管」按钮...` 之后，再点击右下角浮条的 **「接管」**；
- 核对报告中全部 4 项指标：`T4_takeover_gate.manualTriggered === true`、`leakedActions === 0`、`oldTokenRevoked === true`、`T5_handback_rotation.pass === true`。

### 第 5 步：重启后再次自动免登复验（验证冷启动闭环）

完全关闭 DSH 测试实例，用同一个 `D:\tmp\dsh-b05-plan1` 重新启动，按 `Ctrl+T` 打开侧边栏，**不做任何手动登录**，再次执行第 3 步命令（输出到 `D:\tmp\b05-report-after-restart.json`），确认重启后依然能一键全自动免登进入业务页。

---

## 四、判定标准（跑完即拍板 v0.14 架构）

| 实测结果 | 架构拍板结论 |
| --- | --- |
| **`P1-A`（无头 Edge）通过 + `P1-C` 侧边栏免登直达业务页通过 + `P1-D` 后台通过** | **方案一满分拍板！** 零窗口、零抢焦点、零 Win32 HWND 坑、重启后全自动免登，直接进入 v0.14 整体重构实施 |
| **`P1-A` 失败但 `P1-B`（离屏最小化 Edge）通过 + `P1-C` 侧边栏免登直达业务页通过** | **方案一可行拍板（使用离屏最小化 Edge 做登录签发器）**：需额外确认离屏 Edge 启动时是否抢焦点/闪现任务栏 |
| **`P1-A/B` 拿到 Cookie，但 `P1-C` 注入 `<webview>` 后仍跳回登录页** | 重点核对报告中的 `localStorageKeyCount / sessionStorageKeyCount`（若非 0，说明门户依赖前端 storage 令牌，可追加 10 行 storage 同步）以及 `failedReasons`（若 Cookie 绑定设备/进程无法跨进程复用，则转向评估方案二 WebView2） |

---

## 五、可直接复制发给内网 Agent 的执行 Prompt

> 以下内容可直接复制发给内网 Agent 执行（已兼容内网机无 `git`、借用本地 Electron 启动的场景，并强制要求脱敏）。

```text
请帮我在内网真机上执行「方案一（Edge 静默 Auto-SSO + 内存 Cookie 接力侧边栏）」的 B0.5 专项验证，并输出一份严格脱敏的测试报告。

【本次背景与边界】
1. 本次要验证的核心问题是：用系统 msedge.exe（优先 --headless=new，失败自动回退离屏最小化）静默完成企业 18080 Auto-SSO → 提取内存 Cookie → 注入 DSH 侧边栏 Electron <webview> 分区 → 侧边栏与后台隐藏窗口是否无需人工输入密码即可直接进入业务页，并且重启后依然可自动免登。
2. 只操作 deepseek-harness-mpowerbot 的 exp/sidebar-b0-prototype 分支最新代码（若本机无 git，请确认已将最新的 6 个文件同步到本地副本：sidebar-b0-edge-sso.js、sidebar-b0-control.js、package.json、scripts/b0-verify-playwright.cjs、scripts/b0-verify-playwright.mjs、test/sidebar-b0.test.mjs）。
3. 绝不改动日常生产 DSH 实例目录与配置；所有测试实例必须使用独立的 DSH_DESKTOP_USER_DATA（如 D:\tmp\dsh-b05-plan1），测试完成后关闭测试实例。
4. 新版验证脚本已内置域名自动匿名化（<HOST_1>、<HOST_2>）与敏感字段剔除；回传报告前仍请复核不含任何真实域名、账号、姓名、Cookie 值、令牌、查询参数和页面业务正文。

【请按顺序执行以下步骤（PowerShell 5.1 请用分号分隔命令）】
详细说明参考仓库内 docs/DSH_Sidebar_Plan1_Edge_SSO_Handoff_Design_and_Prompt.md：

Step 1：单测回归（验证 19/19 通过）
- 运行 test/intranet-hooks.test.mjs、test/dingpan-models.test.mjs、test/sidebar-b0.test.mjs（npm run test:intranet 或用 node --test），确认 19 项全部通过。

Step 2：启动隔离测试实例
- 设置环境变量：
  DSH_DESKTOP_USER_DATA=D:\tmp\dsh-b05-plan1
  DSH_SIDEBAR_B0=1
  DSH_SIDEBAR_B0_PERSIST=1
  DSH_SIDEBAR_B0_EDGE_HINTS=0
  DSH_SIDEBAR_B0_LOOPBACK_CERT=0
  DSH_SIDEBAR_B0_AUTH_ALLOWLIST=
- 启动桌面壳（若源码目录无 node_modules，沿用上轮借用本地 Electron 44.0.0 副本的方式启动）。
- 窗口打开后按 Ctrl+T 打开侧边栏浏览器，停在空白页即可，不要手动登录。

Step 3：执行方案一全链路自动登录验证（核心）
- 选用与上轮相同的内网门户 URL（<PortalUrl>），运行：
  node scripts/b0-verify-playwright.cjs --mode plan1 --url "<PortalUrl>" --out "D:\tmp\b05-report-plan1.json"
- 重点核对并记录：
  (1) P1A_edge_headless_sso（--headless=new 无头 Edge）是否 ok=true、耗时多少、获取多少条 Cookie（session vs persistent）、localStorageKeyCount / sessionStorageKeyCount 各为多少；
  (2) 若 P1-A 未通过，观察脚本自动触发的 P1B_edge_offscreen_sso（离屏最小化 Edge）是否 ok=true，并顺便观察是否闪窗或抢焦点；
  (3) P1C_cookie_handoff 注入成功数 / 失败数（如有 failedReasons 请记录脱敏原因）；
  (4) T2_playwright_compat：侧边栏打开门户后是否 landedOnBusinessPage=true（hasPasswordInput=false）？在真实业务页上可交互元素数、滚动前后 scrollY、iframe 数、截图字节数分别是多少？
  (5) P1D_background_after_handoff：后台隐藏窗口共享该分区后是否免登进入业务页（looksLikeLogin=false）？

Step 4：真人点击浮条「接管 → 交还」完整闭环（修复 B0-2 后复测）
- 保持侧边栏停留在 Step 3 自动进入的业务页上，运行：
  node scripts/b0-verify-playwright.cjs --mode foreground --manual-takeover --out "D:\tmp\b05-report-manual-takeover.json"
- 注意：请不要提前点击浮条！等终端明确打印「[T4 真人接管] T1/T2 已完成！现在请在 25 秒内点击 DSH 右下角浮条的『接管』按钮...」时，提示我（或点击）右下角浮条的「接管」。
- 核对输出报告中的 4 项完整指标：manualTriggered、leakedActions=0、oldTokenRevoked=true、T5_handback_rotation.pass=true。

Step 5：重启后再次自动免登复验
- 关闭测试实例，使用同一个 D:\tmp\dsh-b05-plan1 重启桌面壳并按 Ctrl+T 打开侧边栏（不手动登录），再次运行 Step 3 命令输出到 D:\tmp\b05-report-after-restart.json，确认重启后全自动免登可稳定复现。

【回报格式】
请按以下结构输出脱敏报告：
1. 单测结果（19/19 状态）与代码同步方式
2. 方案一核心结论表：P1-A（无头 Edge）/ P1-B（离屏回退，如触发）/ P1-C（Cookie 注入）/ 侧边栏直达业务页 / P1-D（后台共享）/ 重启后复验
3. 真实业务页上的 Playwright 1.65.2 兼容数据（元素数、滚动、iframe 数、截图字节数）
4. 真人接管与交还 4 项指标（manualTriggered / leakedActions / oldTokenRevoked / T5 handback）
5. 若 P1-C 注入后仍回登录页，请给出 localStorageKeyCount、sessionStorageKeyCount、failedReasons 与脱敏 SSO 断点日志，便于决定是否追加 storage 同步或转方案二
```
