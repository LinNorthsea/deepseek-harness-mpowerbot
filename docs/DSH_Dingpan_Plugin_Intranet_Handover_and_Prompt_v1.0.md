# DSH 鼎磐模型插件（`dsh-plugin-dingpan-models`）内网 Agent 交接指南与执行 Prompt（v1.0）

- **对应基线版本**：`deepseek-harness-mpowerbot` 分支 `intranet` Tag `v0.2.14-mpowerbot.7`
- **参考设计规范**：[DSH_Dingpan_Model_Plugin_Design_and_Visual_Spec_v2.0.md](./DSH_Dingpan_Model_Plugin_Design_and_Visual_Spec_v2.0.md)
- **定位**：外网已完成 100% 插件框架、极简单页 UI、双保险自动续期调度器、桌面壳 `powerMonitor` 解锁唤醒、mPowerBot Embedding DPAPI 自动写入、**仓库内置 `vendor/playwright-core/playwright-core-1.65.2.tgz`（3.08 MB 零依赖，内网全程零下载）** 及 9/9 自动化测试；**内网 Agent 仅需补齐 3 个薄适配点（URL / 页面选择器 / DSH 模型写入）即可完成端到端上线**。

---

## 一、外网 `v0.2.14-mpowerbot.7` 已完成清单（无需重复开发）

| 模块 | 路径 | 已完成能力 |
|---|---|---|
| 插件清单 | `plugins/dsh-plugin-dingpan-models/package.json` | 纯 ESM，同时暴露 `.`（Cordis 宿主）与 `./client`（Web 极简单页），零构建器 |
| 模型清单 | `plugins/dsh-plugin-dingpan-models/config/models.json` | 预置 3 模型（`Deepseek-V4-Flash`、`Qwen-3-VL`、`Qwen-3-Embedding` 2560 维） |
| 宿主与状态 | `plugins/dsh-plugin-dingpan-models/src/host.js`、`state-store.js` | 仅本机 `owner` 可访问 `/api/dingpan-models/status`；`state.json` 跨日自动重置绿灯，绝不落盘明文 Key |
| 双保险调度器 | `plugins/dsh-plugin-dingpan-models/src/scheduler.js` | 支持 `智能混合`（00:01 静默 + 解锁 30s 兜底）、`解锁后自动续期`、`仅手动`；当日成功后严格去重 |
| 幂等同步引擎 | `plugins/dsh-plugin-dingpan-models/src/sync-engine.js` | 按 `(sharedApiKey + 3 模型 Base URL)` SHA-256 指纹差分，不变跳过写入，所有错误日志自动脱敏 Key |
| 极简单页 UI | `plugins/dsh-plugin-dingpan-models/src/client.js` | 侧边栏入口 `鼎磐模型`；仅含 3 行模型状态灯 + 1 颗按钮 + 每日自动续期策略（点击即保存）+ 条件式 SSO 横幅（无多余 Tab / 无明文凭据回执 / 无假动画） |
| mPowerBot 同步 | `plugins/dsh-plugin-dingpan-models/adapters/dsh-model-writer.mjs` | `syncMpowerBotEmbedding()` **已完整实现** Windows DPAPI CurrentUser 加密写入 `<dataRoot>/embedding-credential.dpapi.json`（`schema: 1`），无需改动 |
| 桌面壳接入 | `desktop-patch.yml`、`main.js`、`stage-dsh.mjs`、`vendor/playwright-core/` | 自动挂载插件、`powerMonitor.on('unlock-screen')` IPC 转发 `dsh-desktop:unlock-screen`、直接从仓库内置 `vendor/playwright-core/playwright-core-1.65.2.tgz` 解包（**内网零下载**） |
| 自动化测试 | `test/dingpan-models.test.mjs`、`test/intranet-hooks.test.mjs` | **9/9 PASS**（状态跨日、DPAPI 写入、调度器、HTTP API 鉴权/SSO 重试/零泄密、UI 渲染与壳集成、内置 `playwright-core` 离线解包与 `import()` 实测） |

> **关键架构说明（零 Python 依赖）**：插件直接使用 Electron 内置 Node.js 加载 `playwright-core`，通过 `chromium.launchPersistentContext(profileDir, { channel: 'msedge' })` 驱动 Windows 预装系统 Edge。安装包仅增重 ~3 MB，首次启动即刻可用，不依赖 `mPowerBot` 稍后才创建的受管 Python。

---

## 二、内网 Agent 仅需修改的 3 个文件（严禁大改 `src/*`）

为保持外网与内网长期同步，所有内网专属逻辑已隔离在以下 3 个文件中：

### 1. `plugins/dsh-plugin-dingpan-models/config/models.json`
- 填写 `portalUrl` 为内网鼎磐算力平台真实 URL。
- 核对 3 个模型的 `name` 与 `aliases`（是否与鼎磐页面上的展示名称一致）。

### 2. `plugins/dsh-plugin-dingpan-models/adapters/portal-driver.mjs`
- 仅修改 `// ==================== INTRANET_PORTAL_AUTOMATION (START) ====================` 到 `(END)` 之间的代码块。
- 将内网现有的 **Python Playwright 鼎磐申请脚本 1:1 平移为 Node.js Playwright**（`page.locator(...)`、`page.waitForURL(...)` 语法几乎完全一致）：
  1. **SSO 跳转检测**：若检测到当前页面重定向至企业 W3 / uniportal 登录页：
     - `headless === true` 时**立即返回** `{ ok: false, errorCode: 'SSO_LOGIN_REQUIRED', message: '需要完成 W3 登录授权' }`；
     - `headless === false` 时等待用户在可见 Edge 窗口登录并跳转回鼎磐主页（超时 180 秒，用户登录态会自动持久化保存在 `profileDir` 中）。
  2. **单会话三模型申请/续期**：遍历传入的 `models`（`llm` / `vl` / `embedding`），在同一个 Edge 会话中直接完成 3 个模型的检查与申请（今日已生效则直接视为 `ready`）。
  3. **提取并返回标准契约**：读取 3 模型共享的固定 `sharedApiKey`、各自独立的 OpenAI 兼容 `baseUrl` 以及当日到期时间 `expiresAt`（如当晚 `23:59:59+08:00`），按文件内注释的返回结构返回。
  4. **安全红线**：严禁 `console.log(sharedApiKey)`，严禁将 `sharedApiKey` 写入任何临时文件或错误字符串。

### 3. `plugins/dsh-plugin-dingpan-models/adapters/dsh-model-writer.mjs`
- 仅修改 `upsertDshModels()` 中 `// ==================== INTRANET_DSH_MODEL_WRITER (START) ====================` 到 `(END)` 之间的代码块。
- **参考内网已有插件 `dsh-hw-llm-adapter`** 的写入机制，将 `models`（含 `llm` 与 `vl`，各自独立的 `baseUrl`、`modelId`、`supportsImage`）以及 `sharedApiKey` 写入 DSH 的全局模型提供方配置，确保写入后在 DSH 对话框立即可选、立即可用。
- **注意**：同一文件里的 `syncMpowerBotEmbedding()`（DPAPI 加密写入 mPowerBot `embedding-credential.dpapi.json`）**已经完整实现并验证，保持原样即可**。

> 若在联调中发现 `src/` 目录下有任何确实需要修复的 Bug，允许做最小修改，但必须在最终汇报中完整贴出 `git diff plugins/dsh-plugin-dingpan-models/src/`，以便外网合入主干。

---

## 三、内网零下载 `playwright-core` 打包说明

仓库已直接内置官方校验通过（SHA-512 匹配）的零依赖离线包：`vendor/playwright-core/playwright-core-1.65.2.tgz`（3.08 MB）。

- **默认打包（零配置、零下载）**：直接运行原有 `stage-dsh.mjs`，脚本会自动检测 `vendor/playwright-core/playwright-core-*.tgz`，直接 `tar -xzf` 解包到 `resources/dsh/node_modules/playwright-core/`，**全程不访问 npm、不下载任何浏览器二进制**；同时 `vendor/playwright-core/` 不会被重复打入 `app.asar`，最终 `Setup.exe` 仅含解包后的 `playwright-core`（压缩体积约 3 MB）。
- **热替换测试目录一键放入**：在热替换测试阶段，直接执行一条命令解包到测试目录即可：
  ```powershell
  New-Item -ItemType Directory -Force "$env:LOCALAPPDATA\Programs\mPowerBot-CleanTest\resources\dsh\node_modules\playwright-core" | Out-Null
  tar -xzf vendor\playwright-core\playwright-core-1.65.2.tgz -C "$env:LOCALAPPDATA\Programs\mPowerBot-CleanTest\resources\dsh\node_modules\playwright-core" --strip-components=1
  ```
- **如需覆盖版本**：可通过环境变量 `$env:DINGPAN_PLAYWRIGHT_TGZ = "C:\path\to\other.tgz"` 覆盖默认内置包。

---

## 四、10 秒热替换调试工作流（无需反复重打 `Setup.exe`）

在对接选择器和 DSH 写入逻辑期间，直接在已安装的测试目录（如 `%LOCALAPPDATA%\Programs\mPowerBot-CleanTest\`）热替换验证，改完即测：

1. **首次准备**：
   - 将 `plugins/dsh-plugin-dingpan-models/` 复制到：
     - `<INSTDIR>\resources\plugins\dsh-plugin-dingpan-models\`
     - `<INSTDIR>\resources\dsh\node_modules\dsh-plugin-dingpan-models\`
   - 将更新后的 `desktop-patch.yml`、`main.js` 同步到 `<INSTDIR>\resources\`（或直接打一次新壳包）。
   - 确保 `<INSTDIR>\resources\dsh\node_modules\playwright-core\package.json` 存在（可通过内网镜像安装或 `tar -xzf` 放入）。
2. **第 1 阶段（Mock UI 冒烟）**：
   - 设置 `$env:DINGPAN_MOCK = "1"; $env:DINGPAN_MOCK_SCENARIO = "sso"` 后启动应用。
   - 打开侧边栏 `鼎磐模型`，确认单页 3 行模型 + 1 颗按钮 + 自动续期策略渲染正常；点按钮触发 SSO 横幅 -> 再点一次 3 行全部亮绿灯 -> 切换自动续期策略后重启验证已持久化。
3. **第 2 阶段（真实鼎磐端到端验收）**：
   - 取消 `DINGPAN_MOCK` 环境变量，启动应用。
   - **首次 W3 授权**：点击「一键申请并开启自动续期」-> 若未登录 W3 弹出可见 Edge 完成登录 -> 3 行模型亮绿灯，顶部提示“今日有效，已自动配置到对话与知识库”。
   - **DSH 模型生效验证**：切回 DSH 对话界面，分别使用 `Deepseek-V4-Flash` 对话与 `Qwen-3-VL` 识图，均正常回复。
   - **mPowerBot Embedding 生效验证**：检查 `<dataRoot>\embedding-credential.dpapi.json` 已更新且无明文 Key；启动 mPowerBot 知识库，Embedding 向量入库正常。
   - **免登录复刷 & 解锁唤醒验证**：再次点击“重新检查”，验证后台无头 Edge 直接静默成功不弹窗；测试 Windows 锁屏解锁（或调用 `x-dingpan-action: trigger-unlock`）验证调度器触发正常且当日已生效时不重复申请。
   - **安全审计**：全局检索 `<DSH_HOME>\dingpan-models\state.json` 及所有 DSH/桌面壳日志，确认**绝对不含明文 `sharedApiKey`**。
4. **第 3 阶段（正式发包）**：
   - 热替换验收全部通过后，运行 `node --test test/intranet-hooks.test.mjs test/dingpan-models.test.mjs` 确保 8/8 PASS，再执行全量 `stage-dsh.mjs` + `electron-builder` 产出包含 `dsh-plugin-dingpan-models` 的正式 `Setup.exe`，完成干净安装验收。

---

## 五、可直接复制发给内网 Agent 的执行 Prompt

```markdown
你现在需要承接外网已发布的 `deepseek-harness-mpowerbot` `v0.2.14-mpowerbot.7`（`intranet` 分支），完成内置插件 `dsh-plugin-dingpan-models`（鼎磐模型一键申请与每日自动续期）的内网适配、真机端到端验收与发包。

### 必读文件（先读取再动手）
1. `docs/DSH_Dingpan_Model_Plugin_Design_and_Visual_Spec_v2.0.md`（v2.0 极简架构与零 Python 设计规范）
2. `docs/DSH_Dingpan_Plugin_Intranet_Handover_and_Prompt_v1.0.md`（交接指南与热替换调试步骤）
3. `plugins/dsh-plugin-dingpan-models/config/models.json`
4. `plugins/dsh-plugin-dingpan-models/adapters/portal-driver.mjs`
5. `plugins/dsh-plugin-dingpan-models/adapters/dsh-model-writer.mjs`
6. 同时定位并读取内网现有的：
   - 鼎磐 Python Playwright 申请脚本（作为 1:1 翻译来源）
   - 内网已有插件 `dsh-hw-llm-adapter`（参考它如何将模型 Base URL + API Key 写入 DSH 配置）

### 严格约束
- **架构零改动**：保留外网已实现的纯 Node.js `playwright-core` + 系统 Edge（`channel: 'msedge'`）架构、极简单页 UI（3 行模型 + 1 颗按钮 + 每日自动续期策略）、双保险调度器与 `syncMpowerBotEmbedding` DPAPI 写入；**不要**重新引入 Python 依赖，**不要**给界面增加多余标签页/凭据明文表/假动画。
- **变更边界**：原则上**只修改以下 3 个文件**：
  1. `plugins/dsh-plugin-dingpan-models/config/models.json`：填入真实内网 `portalUrl`，核对 3 个模型名称与别名。
  2. `plugins/dsh-plugin-dingpan-models/adapters/portal-driver.mjs`：在 `INTRANET_PORTAL_AUTOMATION` 标记区内，将内网 Python Playwright 逻辑 1:1 翻译为 Node.js Playwright（检测 W3 SSO 跳转 -> headless 返回 `SSO_LOGIN_REQUIRED`，非 headless 等待人工登录；单次会话内申请/续期 3 个模型；提取共享 API Key + 3 个独立 Base URL + `expiresAt` 按标准契约返回）。
  3. `plugins/dsh-plugin-dingpan-models/adapters/dsh-model-writer.mjs`：在 `INTRANET_DSH_MODEL_WRITER` 标记区内，参照 `dsh-hw-llm-adapter` 将 `llm`（Deepseek-V4-Flash）与 `vl`（Qwen-3-VL）的独立 Base URL 和共享 API Key 写入 DSH 模型配置并热生效。不要修改已实现的 `syncMpowerBotEmbedding`。
- **安全红线**：任何情况下禁止 `console.log` 输出 `sharedApiKey`，禁止将明文 Key 写入 `state.json`、`synced-dsh-models.json` 或任何日志文件。

### 执行步骤
1. 拉取/确认工作区已更新到 `v0.2.14-mpowerbot.7`，先运行 `node --test test/intranet-hooks.test.mjs test/dingpan-models.test.mjs` 确认基线 9/9 PASS（含内置 `vendor/playwright-core/playwright-core-1.65.2.tgz` 离线解包与 `import()` 验证）。
2. 补齐上述 3 个内网适配文件；`playwright-core` 已随仓库内置在 `vendor/playwright-core/playwright-core-1.65.2.tgz`，`stage-dsh.mjs` 会自动零下载解包，无需配置外网或 npm 镜像。
3. 使用热替换方式在测试安装目录先跑通 `DINGPAN_MOCK=1` UI 冒烟，再关闭 Mock 进行真实内网端到端验证：
   - 首次点击「一键申请并开启自动续期」完成 W3 登录后 3 行全亮绿灯；
   - DSH 内 `Deepseek-V4-Flash` 文本对话与 `Qwen-3-VL` 识图立即可用；
   - mPowerBot `<dataRoot>/embedding-credential.dpapi.json` 自动更新且知识库 Embedding 向量入库可用；
   - 再次触发静默无头复刷成功且不弹 Edge 窗口；
   - 全局检查 `state.json` 与日志确认无明文 Key 泄露。
4. 全量跑通单元测试（`npm run test:intranet`），并在验证无误后通过 `stage-dsh.mjs` + `electron-builder` 产出包含 `dsh-plugin-dingpan-models` 的正式 `Setup.exe`。
5. 完成后向我汇报：修改的文件清单、真机端到端 5 项验收结果、`Setup.exe` 产物路径与体积增量；如果对 `plugins/dsh-plugin-dingpan-models/src/` 做了任何必要修复，请一并贴出 diff 供回传外网主干。
```
