# mPowerBot Step 0 侧边栏浏览器 SSO 实测交接文档

- **目标仓库**：`deepseek-harness-mpowerbot`
- **验证分支 / 提交**：`origin/exp/sidebar-sso-step0` @ `88832db`（基于 `intranet` `9df2407`，`intranet` 主分支保持干净未改动）
- **独立补丁文件（备用）**：`step0-sidebar-sso.patch`（如无法直接 `git fetch` 分支，可用 `git apply`）
- **验证目的**：5 分钟确认 **DSH `Ctrl+T` 侧边栏 `<webview>`** 放开本地网络访问权限与本地证书后，能否直接打通内网 `https://localhost:18080/getSpesInfo` 自动 SSO 登录，从而拍板 v0.14 浏览器底座是否全量走 **Sidebar CDP 过滤代理 + 官方 Playwright MCP/CLI**。

---

## 一、本补丁改了什么（极简、零污染 `vendor/`）

| 文件 | 改动内容 |
|---|---|
| `intranet-runtime.js` | 新增 `computeSidebarPartition`、`cleanSidebarUserAgent`、`configureSidebarSsoSession`：<br>1. 仅放行本地回环网络权限（`local-network-access` / `loopback-network` / `local-network` / `private-network-access`），`geolocation` 等其他权限仍严格拒绝；<br>2. 仅对回环主机（`localhost` / `127.0.0.1` / `::1`）放行本地 HTTPS 证书校验，其他域名保持 Chromium 默认严格校验（`-3`）；<br>3. 剥离 UA 中的应用名与 `Electron/...`，对齐标准 Windows Edge UA（`Chrome/<ver> Safari/537.36 Edg/<ver>`）；<br>4. 仅监听回环 URL 的 `onCompleted` / `onErrorOccurred`（**不动** `onBeforeRequest` 安全拦截），把脱敏后的权限/证书/请求状态写入 `<userData>/sidebar-sso-probe.log`（自动限流 512KB，不记录 query、Cookie、Token）。 |
| `desktop-browser.js` | 新增可选参数 `persistPartitions`（默认 `false` 不影响上游单测），启用时为每个工作区分配确定性的 `persist:mpowerbot-sidebar-<hash>` 持久分区，不改动 `vendor/deepseek-desktop/browser-guests.js`。 |
| `main.js` | 在 `createDesktopBrowser` 中默认开启 `persistPartitions`（可用 `DSH_SIDEBAR_PERSIST=0` 关闭），并在 `configureSession` 中调用 `configureSidebarSsoSession`（可用 `DSH_SIDEBAR_SSO_PROBE=0` 关闭探针日志）。 |
| `test/intranet-hooks.test.mjs` | 新增 Step 0 单元测试，覆盖持久分区、UA 清洗、LNA 放行/地理定位拒绝、回环证书放行/外域默认校验、脱敏日志、不覆盖 `onBeforeRequest`。 |

> **外网预检结果**：`test/intranet-hooks.test.mjs` + `test/dingpan-models.test.mjs` **13/13 PASS**；`node build/sync-official-browser.cjs --check` **PASS**。

---

## 二、内网部署与启动方式（本次不需要打正式 NSIS 安装包）

为避免污染当前日常/小规模测试实例，请使用**独立隔离目录**直接从源码跑：

```powershell
# 1. 拉取验证分支（不改动 intranet 分支）
git fetch origin exp/sidebar-sso-step0
git checkout -B exp/sidebar-sso-step0 origin/exp/sidebar-sso-step0

# 2. 先跑一次单测与官方浏览器源码一致性检查
npm run test:intranet
node build/sync-official-browser.cjs --check

# 3. 用隔离 userData 启动桌面壳（复用已有 staging 运行时，不动日常数据）
$env:DSH_DESKTOP_USER_DATA = "D:\tmp\dsh-step0-userdata"
npm start
```

> 如果本机没有直接 `npm start` 的 staging 环境，也可以把改动过的 3 个文件（`intranet-runtime.js`、`desktop-browser.js`、`main.js`）热打进一套**临时解压副本**（不要覆盖正式测试实例），同样配合 `$env:DSH_DESKTOP_USER_DATA` 启动。

---

## 三、4 项必测用例

### T1. 核心生死项：侧边栏 `Ctrl+T` 自动 SSO 登录
1. 正常进入任意 DSH 会话，按 `Ctrl+T` 打开右侧栏浏览器。
2. 输入此前测试失败（先转圈“正在登录”，随后退回账密页）的内网门户 URL。
3. 观察现象：
   - 是否自动完成安全软件 SSO 并直接进入门户首页？
   - 如果仍然失败，记录页面提示文本与停留在哪个 URL（脱敏）。

### T2. 探针日志取证（无论 T1 成功还是失败，必做！）
读取 `$env:DSH_DESKTOP_USER_DATA\sidebar-sso-probe.log`（若未设该变量，则在默认 `userData` 目录下），完整核查以下 4 类事件：
1. `session-configured`：确认 `userAgent` 已变为 `Chrome/... Safari/537.36 Edg/...` 且不含 `Electron/`，`storagePathSet: true`。
2. `permission-request` / `permission-check`：检查 Electron 44 实际请求了哪些权限名，**特别注意是否有 `allow: false` 的新权限名**（比如 Chromium 146 新增的其他本地网络相关权限名）。
3. `cert-verify`：记录 `localhost` 原本的 `verificationResult` 与 `errorCode`（确认之前是否同时踩了本地自签证书错误）。
4. `loopback-completed` / `loopback-error`：重点查看 `https://localhost:18080/getSpesInfo` 的结果：
   - `statusCode: 200`？还是 `403` / `401` / `500`？
   - 还是 `loopback-error`（具体 `net::ERR_*` 错误码是什么）？

### T3. 重启登录态持久化验证（`persist:` 分区）
- **若 T1 自动 SSO 成功**：完全退出该测试实例 → 重新启动 → 再次按 `Ctrl+T` 打开同一门户，验证是否保持已登录态 / 顺畅进入。
- **若 T1 自动 SSO 失败**：在侧边栏中**手动用账密或扫码登录一次** → 确认能正常进入门户 → 完全退出再重启该测试实例 → 再次打开同一门户，验证 `persist:` Cookie 是否保留登录态、能否免密直接进入。

### T4. 内网业务页兼容性抽检（仅在 T1 或 T3 成功进入门户后执行）
在右侧栏顺手打开 1~2 个后续要接入的核心内网页面（例如：**会议系统页面、门户待办页、或会议预定表单页**），人工快速确认：
- 页面是否完整渲染、有无白屏或明显报错？
- 站内点击跳转、表单输入、以及 `target="_blank"` 弹窗在侧边栏新标签打开是否正常？

---

## 四、结果判定矩阵（测试完按此归类回传）

| 结论档位 | 判定标准 | 下一步动作 |
|---|---|---|
| **A. 全线打通（最优）** | `https://localhost:18080/getSpesInfo` 返回 `200`，T1 自动 SSO 成功，T3 持久化正常，T4 业务页渲染正常 | 立刻定版 **Sidebar CDP 过滤代理 + 官方 `@playwright/mcp` / `@playwright/cli`**，不再依赖外部受管 Edge |
| **B. 差一小步（可快修）** | 日志出现未在 allowlist 中的新权限名（`allow: false`），或 `getSpesInfo` 返回 CORS/预检相关错误 | 回传脱敏后的 `sidebar-sso-probe.log`，外网 5 分钟补齐后复测 |
| **C. 安全软件卡进程白名单** | 权限全部 `allow: true`、证书已放行，但 `localhost:18080/getSpesInfo` 仍返回 `403` / `ERR_CONNECTION_RESET` / 业务拒绝码 | 明确 Electron 进程无法走自动 SSO；结合 T3“手动登录一次的保活时长”，再评估走“侧边栏手动登录保活”还是“受管 Edge” |

---

## 五、回传脱敏要求

向我（外网）回传测试报告时，**严格脱敏**：
- 保留：`sidebar-sso-probe.log` 中的 `event`、`permission`、`allow`、`hostname: "localhost"`、`verificationResult`、`errorCode`、`origin: "https://localhost:18080"`、`pathname: "/getSpesInfo"`、`statusCode`、`error`、`userAgent`、`storagePathSet`。
- 脱敏：内网门户真实域名一律替换为 `<PORTAL_HOST>`，不得包含真实工号、姓名、Cookie、Token、业务页面正文或真实绝对路径。

---

## 六、可直接发给内网 Agent 的执行 Prompt

```text
请帮我执行 mPowerBot Step 0 侧边栏浏览器 SSO 实测验证，不需要打正式安装包，也不要改动 intranet 分支和现有正式测试实例数据。

【1. 拉取补丁并跑基线检查】
- 仓库：deepseek-harness-mpowerbot
- 拉取分支：origin/exp/sidebar-sso-step0（目标提交 88832db）
  git fetch origin exp/sidebar-sso-step0
  git checkout -B exp/sidebar-sso-step0 origin/exp/sidebar-sso-step0
- 执行单测和一致性检查并记录结果：
  npm run test:intranet
  node build/sync-official-browser.cjs --check

【2. 隔离启动桌面壳】
- 设置独立隔离目录环境变量：$env:DSH_DESKTOP_USER_DATA = "D:\tmp\dsh-step0-userdata"（或你本机可用的空临时目录），启动带此补丁的桌面壳（不要覆盖正式测试实例）。
- 提示我操作：我会按 Ctrl+T 打开侧边栏浏览器，输入内网门户地址测试自动 SSO 登录（以及重启验证持久化、抽检 1~2 个会议/待办/订会页面）。

【3. 收集探针日志并输出脱敏结论报告】
- 待我完成页面测试后，读取 $env:DSH_DESKTOP_USER_DATA\sidebar-sso-probe.log，重点核对：
  1) session-configured 中的 userAgent 与 storagePathSet；
  2) 所有 permission-request / permission-check 记录（标出任何 allow=false 的权限名）；
  3) 所有 cert-verify 记录（标出 localhost 的 verificationResult 和 errorCode）；
  4) 所有 loopback-completed / loopback-error 记录（重点是 https://localhost:18080/getSpesInfo 的 statusCode 或 net::ERR_*）。
- 如果 T1 自动 SSO 失败，请提醒我再测一次“侧边栏手动登录后退出重启，验证 persist 分区能否保活登录态”。
- 最后按脱敏规范（隐藏真实内网域名、工号、姓名、Cookie/Token 和真实路径）给我输出一份简明测试结论（归类为 A 全线打通 / B 差新权限名或配置可快修 / C 安全软件进程白名单拦截），并附上脱敏后的 sidebar-sso-probe.log 关键行，方便我回传外网拍板下一步方案。
```
