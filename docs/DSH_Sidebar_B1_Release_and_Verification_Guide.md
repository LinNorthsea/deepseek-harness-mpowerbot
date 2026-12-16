# DSH 桌面壳 B1 侧边栏正式化 — 发布与内网安装包验证指南

- **仓库 / 分支**：`deepseek-harness-mpowerbot` / `feat/sidebar-b1`
- **对应阶段**：`DSH_PK_v0.14_Execution_Plan_v1.0.md` 阶段 1（线 B：桌面壳 B1 正式化）
- **安全与兼容**：零改动 `vendor/deepseek-desktop/*`，无新增 npm 运行时依赖；B1 默认开启（紧急回退开关：`DSH_SIDEBAR_BROWSER_DISABLED=1`）；全部单测 **21/21 PASS**。

---

## 一、B1 相对 B0.5 的正式化升级清单

| 编号 | 能力 / 修复 | 实现文件 | 说明 |
| --- | --- | --- | --- |
| **B1-1** | **内置 4 层 `EdgeSsoBroker`（修 `B05-2`）** | `sidebar-b1-sso-broker.js`、`main.js` | 桌面壳主进程内置无头 Edge 自动 SSO 引擎（优先 `--headless=new`，失败回退离屏最小化）：<br>① **启动静默预热**（主窗口就绪 2s 后异步执行，不阻塞启动）；<br>② **跳转登录页自动拦截续期**（单飞锁防并发 + 5 分钟同源冷却防死循环 + 连续失败提示人工接管）；<br>③ **锁屏唤醒续期**（挂接 `powerMonitor.on('unlock-screen')`）；<br>④ **仅内存态保存会话 Cookie**（不落盘、临时 Edge 目录用完即删） |
| **B1-2** | **确定性分区提前注入（修 `B05-1`）** | `sidebar-b1-sso-broker.js`、`sidebar-b0-control.js`、`main.js` | 即使尚未按 `Ctrl+T` 或停在空白侧边栏，主进程也会把预热 Cookie 缓存在 RAM 并注入已知工作区确定性分区；任意新工作区首次挂载 `<webview>` 时在首字节发出前 `<5ms` 自动完成注水 |
| **B1-3** | **原生 `capturePage()` 截图兜底（修 `B05-3` & `B05-4`）** | `sidebar-b0-cdp-bridge.js`、`sidebar-b0-control.js`、`scripts/b0-verify-playwright.cjs` | `Page.captureScreenshot` 超过 6 秒或异常时自动切 Electron 原生 `webContents.capturePage()` 毫秒级出图；新增 `POST /b0/task/screenshot`；验证脚本在截图前先固化全部 T2 指标，绝不丢数 |
| **B1-4** | **按域名记忆自适应缩放 + 右下角浮条升级** | `sidebar-b1-sso-broker.js`、`sidebar-b0-control.js`、`preload-desktop.js` | 侧边栏默认 `0.8` 缩放（适配 ~600px 窄视口展示宽屏内网门户），右下角浮条内置 `- / 80% / +` 微调并按域名持久化到 `sidebar-browser-config.json`；新增 `POST /b0/sidebar/expand` 供交互任务自动展开侧边栏（后台任务永不展开） |

---

## 二、配置与控制 API 速查

- **配置文件**：`<userData>/sidebar-browser-config.json`（首次启动自动初始化，也支持环境变量 `DSH_SIDEBAR_SSO_SEED_URLS` 直接注入种子门户 URL，逗号/分号分隔）。
- **示例配置**：
  ```json
  {
    "ssoSeedUrls": ["https://<PORTAL_HOST>/next/indexa.html"],
    "prewarmOnStartup": true,
    "prewarmOnUnlock": true,
    "defaultZoomFactor": 0.8
  }
  ```
- **新增 B1 控制面接口**（全部需 `Authorization: Bearer <token>`）：
  - `GET /b0/status`（新增 `version: "b1"` 与 `ssoBroker` 实时状态）
  - `GET /b0/config` / `POST /b0/config`
  - `POST /b0/sso/refresh`（手动触发一次内置 `EdgeSsoBroker` 刷新，不依赖外部脚本）
  - `POST /b0/task/screenshot`（原生 `webContents.capturePage()` 毫秒级截图）
  - `POST /b0/guest/zoom`（动态调整并按域名记住缩放比例）
  - `POST /b0/sidebar/expand`（展开右侧侧边栏）

---

## 三、内网 B1 正式安装包构建与验收步骤

> 如内网机无 `git` 需手动同步，本次相对 B0.5 的增量/修改文件共 **7 个**：
> `sidebar-b1-sso-broker.js`（新增）、`sidebar-b0-sso.js`、`sidebar-b0-cdp-bridge.js`、`sidebar-b0-control.js`、`main.js`、`preload-desktop.js`、`package.json`（另附测试与脚本 `test/sidebar-b0.test.mjs`、`scripts/b0-verify-playwright.cjs`）。

### Step 1：单测回归与打包（记得修 BY 完整性标签）

```powershell
npm run test:intranet
# 预期：21/21 全部通过

# 正式打包（复用现有内网打包命令，如 npm run dist）
# 打包完成后对归档安装包执行（BY 经验）：
icacls "<归档安装包路径>.exe" /setintegritylevel M
```

### Step 2：独立目录安装并验证「桌面壳自主启动预热 + 空白页零配置免登」

1. 设置种子门户环境变量（不运行任何外部 Edge 辅助脚本！）：
   ```powershell
   $env:DSH_DESKTOP_USER_DATA = "D:\tmp\dsh-b1-installer"
   $env:DSH_SIDEBAR_SSO_SEED_URLS = "<PortalUrl>"
   ```
2. 启动安装后的正式桌面壳，等待约 12 秒，查看 `<userData>/sidebar-b0-sso.log` 或 `GET /b0/status`，确认 `ssoBroker.state === "ready"` 且 `inMemoryCookieCount > 0`（**此时你甚至还没按 `Ctrl+T`**！）。
3. **现在才按 `Ctrl+T` 打开侧边栏**，直接输入 `<PortalUrl>`（或直接跑验证脚本 `--mode b1-builtin`）：
   ```powershell
   $env:DSH_DESKTOP_USER_DATA = "D:\tmp\dsh-b1-installer"
   node scripts/b0-verify-playwright.cjs --mode b1-builtin --url "<PortalUrl>" --no-clear --out "D:\tmp\b1-report-cold.json"
   ```
   - 预期：`B1_builtin_sso_broker.alreadyPrewarmed === true`，侧边栏直接免登进入业务页（`hasPasswordInput === false`），**截图 100% 稳定成功**（记录 `screenshotMethod` 是 `playwright_cdp` 还是 `native_capturePage`），T1–T5 全部通过，后台隐藏窗口同步直达业务页！
4. **重启复验**：关闭安装版桌面壳，保持同一 `DSH_DESKTOP_USER_DATA` 和 `DSH_SIDEBAR_SSO_SEED_URLS` 重启，不跑外部脚本，12 秒后按 `Ctrl+T` 打开 `<PortalUrl>`，确认**重启后桌面壳自主完成预热、直接免登进业务页**！
5. **缩放与浮条复验**：在侧边栏观察默认 `80%` 缩放效果，点击右下角浮条 `- / +` 调整缩放，刷新或重新打开同域名页面，确认记住该域名缩放比例。

---

## 四、可直接复制发给内网 Agent 的 B1 验证 Prompt

```text
请帮我在内网环境基于 deepseek-harness-mpowerbot 的 feat/sidebar-b1 分支最新代码完成「桌面壳 B1 正式化」的验收（优先使用正式打包后的安装包，如暂未打包请说明启动方式），并输出严格脱敏的测试报告。

【安全与脱敏边界】
1. 使用独立目录 D:\tmp\dsh-b1-installer 隔离测试，不改动日常生产实例。
2. 严禁输出任何真实内部域名（统一匿名化为 <HOST_1>/<HOST_2>）、真实账号/姓名/工号、Cookie 值、Token、查询参数和页面正文。

【按顺序执行】
1. 同步 feat/sidebar-b1 最新代码（无 git 时请确认包含新增的 sidebar-b1-sso-broker.js 与更新的 main.js / preload-desktop.js / package.json / sidebar-b0-*.js / test/sidebar-b0.test.mjs / scripts/b0-verify-playwright.cjs），运行 npm run test:intranet 确认 21/21 全部通过。
2. 如具备打包条件，构建正式安装包并对安装包执行 `icacls <安装包> /setintegritylevel M` 后安装到独立测试目录。
3. **验证桌面壳自主启动预热（不运行外部 Edge 辅助脚本，且不提前按 Ctrl+T）**：
   - 设置 `DSH_DESKTOP_USER_DATA=D:\tmp\dsh-b1-installer` 与 `DSH_SIDEBAR_SSO_SEED_URLS=<PortalUrl>`，不设置任何 DSH_SIDEBAR_B0 环境变量（验证 B1 默认开启）。
   - 启动桌面壳等待 12 秒，在尚未按 Ctrl+T 前查询 `/b0/status`，确认 `ssoBroker.state === "ready"` 且 `inMemoryCookieCount > 0`（验证 B05-1 与 B05-2 修复）。
   - 现在按 Ctrl+T 打开侧边栏，运行：
     `node scripts/b0-verify-playwright.cjs --mode b1-builtin --url "<PortalUrl>" --no-clear --out "D:\tmp\b1-report-cold.json"`
   - 核对：alreadyPrewarmed、landedOnBusinessPage、T2 业务页数据、screenshotBytes 与 screenshotMethod（验证 B05-3 截图不再 30s 超时）、T1/T3/T4/T5、后台隐藏窗口直达业务页。
4. **重启自主免登验证**：关闭测试实例后重新启动（同样不跑外部辅助脚本），12 秒后验证重启自主预热直接免登进入业务页。
5. **缩放记忆与多站点验证**：验证默认 0.8 缩放及浮条调缩放后按域名记住生效；并顺手用同一份已预热分区验证「门户待办页」和「网页预定会议页」是否直接免登进入（不带业务内容，仅报脱敏路径、是否免登、iframe 数、窄屏显示是否正常）。

【回报格式】
按「一、单测与打包状态」「二、冷启动与重启自主预热结果（含 B05-1/2 修复核对）」「三、业务页兼容性与截图兜底（含 B05-3/4 核对）」「四、缩放记忆与多站点结果」「五、异常与建议」输出脱敏报告。
```
