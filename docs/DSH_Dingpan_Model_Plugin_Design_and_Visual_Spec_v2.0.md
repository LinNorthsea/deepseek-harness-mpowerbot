# DSH 二开壳内置插件「鼎磐模型」设计文档（v2.0 极简单页 · 纯 Node `playwright-core` 版）

**版本：** v2.0（初版开发定稿） ｜ **日期：** 2026-12-07  
**仓库归属：** `deepseek-harness-mpowerbot/plugins/dsh-plugin-dingpan-models/`（随二开桌面壳打包安装，开箱即用）  
**核心架构决策：**
1. **极简单页 UI**：取消多标签页、脱敏回执表、URL 展示、假进度动画与冗余日志，打开即 **3 行模型信息 + 1 个「一键申请并开启自动续期」按钮（申请成功后三行亮绿灯）+ 每日自动续期策略（修改即自动保存）**；
2. **零 Python 依赖（彻底解决“鸡生蛋”死锁）**：直接使用 DSH 宿主自带的 **Node.js + `playwright-core`（0 依赖、压缩增量 ~3 MB、`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`）+ 系统 Edge (`channel: 'msedge'`)**，装完安装包第 1 秒即可使用，完全不依赖 mPowerBot 受管 Python；
3. **内外网清晰边界**：外网交付完整插件框架（Host API、极简 React UI、双模自动续期调度器、幂等同步引擎、DPAPI 凭据写入、完整 Mock 驱动与单测）以及桌面壳 `powerMonitor` 解锁 IPC 通知；内网只需对接 `adapters/portal-driver.mjs`（平移现有 Playwright 页面选择器）与 `adapters/dsh-model-writer.mjs`（复用既有写模型插件方案）两个薄文件。

---

## 1. 总体架构与目录结构

```text
deepseek-harness-mpowerbot/
├── desktop-patch.yml                             # 自动挂载 dsh-plugin-dingpan-models
├── main.js                                       # Electron powerMonitor('unlock-screen') 通过 IPC 通知插件
├── stage-dsh.mjs                                 # 离线安装 playwright-core（跳过浏览器下载）+ 拷贝 plugins/
├── plugins/
│   └── dsh-plugin-dingpan-models/
│       ├── package.json                          # exports: "." (host), "./client" (纯 JS React 面板，零构建)
│       ├── config/
│       │   └── models.json                       # 默认三模型清单（LLM / VL / Embedding，内网可按需改名）
│       ├── src/
│       │   ├── host.js                           # Cordis 宿主插件：HTTP API、IPC 监听、状态持久化、脱敏
│       │   ├── client.js                         # DSH 侧边栏极简单页 React UI（纯 JS，适配 --dsw-alias-*）
│       │   ├── scheduler.js                      # 双模自动续期状态机（每日定时 + unlock-screen 兜底）
│       │   ├── sync-engine.js                    # 幂等 Diff 同步引擎（共享 Key + 独立 URL）
│       │   └── state-store.js                    # 状态原子读写（DSH_HOME/dingpan-models/state.json，绝不落明文 Key）
│       └── adapters/                             # ← 内网薄适配边界（仅需修改这 2 个文件）
│           ├── portal-driver.mjs                 # playwright-core + msedge 驱动（默认内置结构化桩 + 内网实现入口）
│           ├── portal-driver.mock.mjs            # 外网离线全场景 Mock 驱动（DINGPAN_MOCK=1 启用）
│           └── dsh-model-writer.mjs              # 写入 DSH 模型库（内网薄对接）+ 写入 mPowerBot DPAPI Embedding（已内置！）
```

---

## 2. 极简单页 UI 规范

```text
┌────────────────────────────────────────────────────────────────────┐
│ [鼎] 鼎磐模型                                        [● 全部就绪]   │
│ 一键申请并自动配置内网模型，每日静默续期                              │
├────────────────────────────────────────────────────────────────────┤
│ （仅在需 Edge 完成 W3 SSO 登录时显示 1 行警示栏，平时隐藏）           │
├────────────────────────────────────────────────────────────────────┤
│  [LLM]        Deepseek-V4-Flash   对话与整理主力模型    ● 今日有效  │
│  ────────────────────────────────────────────────────────────────  │
│  [VL]         Qwen-3-VL           多模态视觉理解模型    ● 今日有效  │
│  ────────────────────────────────────────────────────────────────  │
│  [Embedding]  Qwen-3-Embedding    知识库向量检索模型    ● 今日有效  │
│  ────────────────────────────────────────────────────────────────  │
│  三模型已自动同步至 DSH 与 mPowerBot · 今日有效至 24:00              │
│                                      [ 一键申请并开启自动续期 ]     │
├────────────────────────────────────────────────────────────────────┤
│ 每日自动续期策略                                     修改即自动保存  │
│                                                                    │
│  [● 智能混合 (推荐)]   [○ 解锁后自动续期]   [○ 仅手动]               │
│  每日定时静默续期，    每天首次解锁电脑后    关闭自动续期，仅手动     │
│  锁屏错过解锁补刷      自动续期一次          点击上方按钮申请         │
│                                                                    │
│  每日静默时间 [00:01]    解锁后延迟 [30] 秒补刷                      │
└────────────────────────────────────────────────────────────────────┘
```

- **单次会话真实状态**：点击按钮后，按钮置灰显示「申请中…」，三行显示蓝点 `申请中…`（**不做假逐行动画**）；单次 Edge 会话返回后，按每个模型的真实结果分别点亮绿灯 `● 今日有效` 或红灯 `● 申请失败 / 需登录`。

---

## 3. 核心协议与内网薄适配契约

### 3.1 `adapters/portal-driver.mjs`（仅 1 个核心方法）

```js
/**
 * 在单次系统 Edge 会话中完成三模型申请并拉取共享 Key 与各模型独立 Base URL。
 * @param {{
 *   models: Array<{ role: 'llm'|'vl'|'embedding', name: string, aliases?: string[], defaultDimension?: number }>,
 *   profileDir: string,     // 独立 Edge Profile：<DSH_HOME>/dingpan-models/edge-profile
 *   headless: boolean,      // 定时/后台续期为 true；SSO 登录回退为 false（可见 Edge 窗口）
 *   signal?: AbortSignal,
 * }} options
 * @returns {Promise<{
 *   ok: true,
 *   sharedApiKey: string,
 *   expiresAt: string,      // ISO 时间，如今日 23:59:59+08:00 或次日 00:00:00+08:00
 *   models: Array<{
 *     role: 'llm' | 'vl' | 'embedding',
 *     name: string,
 *     modelId: string,
 *     baseUrl: string,
 *     status: 'ready' | 'error',
 *     dimension?: number,
 *     supportsImage?: boolean,
 *     error?: string | null,
 *   }>,
 * } | {
 *   ok: false,
 *   errorCode: 'SSO_LOGIN_REQUIRED' | 'PORTAL_UNREACHABLE' | 'PLAYWRIGHT_MISSING' | 'APPLY_FAILED',
 *   message: string,
 * }>}
 */
export async function applyAndFetchCredentials(options) { ... }
```

- **加载系统 Edge 铁律**：使用 `chromium.launchPersistentContext(profileDir, { channel: 'msedge', headless })`，严禁操作用户默认 Edge 目录，严禁硬编码个人账号密码，严禁把 `sharedApiKey` 打印到 stdout/stderr 或落盘明文文件。

### 3.2 `adapters/dsh-model-writer.mjs`（两个职责）

1. **`upsertDshModels({ models, sharedApiKey, dshHome, ctx })`**（内网薄对接）：
   - 将 `llm` / `vl` 两个模型（各自独立的 `baseUrl` + 共享 `sharedApiKey`）写入 DSH 全局模型提供方（参照内网既有 `dsh-hw-llm-adapter` 写法）；
   - 外网已提供标准 JSON 落盘回退 + 清晰对接接口与单元测试，内网接入时只需替换/补充这一函数即可。
2. **`syncMpowerBotEmbedding({ embedding, sharedApiKey, dshHome })`**（**外网已完整实现！**）：
   - 自动读取 `<DSH_HOME>/personal-knowledge/storage-pointer.json` 定位 mPowerBot 的 `dataRoot`；
   - 在 Windows 上使用与 `dsh-personal-knowledge` **100% 兼容的 DPAPI 加密格式（`schema: 1`, `embedding-credential.dpapi.json`）** 原子写入加密凭据（若 `dataRoot` 尚未初始化，也会先缓存一份 DPAPI 加密副本在 `<DSH_HOME>/dingpan-models/pending-embedding.dpapi.json` 或待初始化后同步）；
   - 配合 Core `v0.12.14` 的「采集/抽取与 Embedding 入库解耦」，鼎磐续期完新 Key 后，mPowerBot 后台自动完成待入库数据的向量入库！

### 3.3 双模自动续期状态机（`src/scheduler.js`）

- **`hybrid`（智能混合，默认推荐）**：
  1. 每日到达设定时间（默认 `00:01`）且当日尚未成功续期 → 触发 `headless: true` 静默申请；
  2. 若因夜间锁屏 SSO 失败（`SSO_LOGIN_REQUIRED`）或机器当时处于关机/休眠状态错过窗口 → 标记 `pendingUnlock = true`；
  3. 桌面壳 `main.js` 监听 Electron `powerMonitor.on('unlock-screen')`，通过 IPC 发送 `{ type: 'dsh-desktop:unlock-screen' }`；插件收到后等待 `unlockDelaySeconds`（默认 `30s`，待企业网络恢复）自动执行补刷；
  4. **当日去重**：同一自然日一旦成功续期，后续再次解锁或重启绝不重复触发。
- **`unlock_only`**：跳过夜间定时，仅在每日首次解锁后延迟 `N` 秒自动续期一次。
- **`manual`**：关闭所有自动触发，仅响应手动点击。

---

## 4. 宿主 HTTP API（仅 4 个精简接口）

所有接口挂载在 `/api/dingpan-models/status`（遵循与 `dsh-personal-knowledge` 一致的 `ctx.connection.admit(request)` owner 鉴权，`Cache-Control: no-store`，**响应体严禁返回任何明文 `sharedApiKey`**）：

| Method / Header | 作用 |
|---|---|
| `GET /api/dingpan-models/status` | 读取三行模型状态、整体状态、策略配置与有效期（绝不含明文 Key） |
| `POST` `x-dingpan-action: apply` | 一键申请三模型并同步（支持 `{ interactive: true }` 以可见 Edge 窗口完成 W3 SSO 登录） |
| `POST` `x-dingpan-action: save-policy` | 保存每日自动续期策略（`mode` / `dailyTime` / `unlockDelaySeconds`）并立即重排调度器 |
| `POST` `x-dingpan-action: trigger-unlock` | 供调试/测试模拟屏幕解锁事件（生产走桌面壳 IPC） |
