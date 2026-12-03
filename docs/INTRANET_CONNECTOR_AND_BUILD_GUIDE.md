# DeepSeek Harness mPowerBot（内网二开桌面版）连接器改造与一体化打包手册 v1.0

> **适用对象**：内网研发 Agent 与内网打包运维工程师
> **桌面壳仓库**：`https://github.com/LinNorthsea/deepseek-harness-mpowerbot`（基于 `Onenightcarnival/deepseek-harness-desktop` Fork，定制分支：`intranet`）
> **核心插件仓库**：`https://github.com/LinNorthsea/dsh-personal-assit`（基线：`main@e053af7`，含 PR #17 / #18 / #19）
> **目标形态**：交付 **单个免管理员 `.exe` 安装包**（`DeepSeek-Harness-mPowerBot-Setup-*.exe`），普通员工双击安装、打开软件即可在侧边栏直接点开「mPowerBot 助手」完成一键离线初始化，**全程零配置 Node、Python、镜像源与代理**。

---

## 一、运行时架构全景（内网 Agent 开发连接器前必读）

在这个二开桌面版下，用户机器上存在 **三层物理隔离运行时**，所有内网连接器（EMAIL / MEETING / WeLink / DOC）必须严格遵守对应边界：

| 层级 | 运行时路径 / 来源 | 给谁用？ | 权限与镜像源规则 |
| :--- | :--- | :--- | :--- |
| **1. Node 运行时**（Electron 44 内嵌） | DSH 宿主 `process.execPath` + `ELECTRON_RUN_AS_NODE=1`<br>壳自动在 `%APPDATA%\deepseek-harness-mpowerbot\bin\` 生成 `node.cmd` / `pnpm.cmd` / `npx.cmd` / `dsh.cmd` 并前置到 `PATH` | 插件本体、`.mjs/.js/.cjs` 连接器脚本、DSH 通用 Agent | `intranet-runtime.js` 自动写入隔离的 `<userData>\intranet.npmrc` 与 `pnpm --config.registry=<npmRegistry>`，**绝不改用户 `~/.npmrc`** |
| **2. 底座只读 Python 3.13.12**（锁死） | `<dataRoot>\env\python\venv\Scripts\python.exe` | **OpenViking 0.5.5**、DOC `mm-2.1`、**所有 `.py` 连接器采集/抽取/探针脚本** | **禁止任何 Agent 往此 venv `pip install`**！PR #19 已将 `connectors.js` 的 `.py` `probeScript` 与 `business-assets.js` 全部指向此受管 venv |
| **3. Agent 专用可写 Python 沙箱** | `<dataRoot>\env\agent-python\venv\Scripts\python.exe`<br>壳自动在 `%APPDATA%\deepseek-harness-mpowerbot\bin\` 生成动态 `python.cmd` / `pip.cmd` 并前置到 `PATH` | **DSH 通用 Agent** 日常写代码、数据分析、自由 `pip install` | 初始化时自动建出并写入 venv 局部 `pip.ini`（指向 `intranet-config.json` 里的公司内网 PyPI 源），**不碰用户系统 Python，坏了可删该目录重建** |

> [!IMPORTANT]
> **四目录程序与数据分离原则（卸载/覆盖升级绝不丢数据）**：
> 1. 程序目录：`%LOCALAPPDATA%\Programs\DeepSeek Harness mPowerBot\`（非管理员 `asInvoker`，卸载/升级时替换；其中的 `resources\dsh\node_modules\dsh-personal-knowledge\bundled-offline\` 已被 PR #19 保护不再误删）
> 2. 壳配置目录：`%APPDATA%\deepseek-harness-mpowerbot\`（代理配置、CLI shims、`intranet.npmrc`，覆盖升级 `/KEEP_APP_DATA` 保留）
> 3. DSH 本体数据：`%USERPROFILE%\.dsh\`（对话历史、模型 Key、`storage-pointer.json`，**卸载绝不触碰**）
> 4. 知识助手数据：`<dataRoot>`（默认 `D:\mPowerBotAssistant\`，含 OV 数据库、SQLite、RAW/Wiki 检查点、双 Python venv，**卸载绝不触碰**）

---

## 二、内网连接器（EMAIL / MEETING / WeLink）开发与改造硬规范

基于本桌面壳运行，内网连接器必须满足以下 **7 条硬规范**（满足后可在无系统 Node/Python 的纯净内网机上零配置运行）：

### 规范 1：禁止依赖用户系统 PATH 中的 `node` / `python` / `npx`
- **JS/ESM 脚本（`.mjs` / `.js`）**：
  - 通过 `connector.json` 的 `onboarding.probeScript` 或 Core 的 `runBusinessScript` 拉起时，Core 自动调用 `process.execPath` + `ELECTRON_RUN_AS_NODE=1`（Electron 44 已原生支持）。
  - 脚本内部如需再拉起 JS 子进程，**必须使用 `process.execPath` 并透传 `{ ...process.env, ELECTRON_RUN_AS_NODE: '1' }`**，严禁硬编码 `spawn('node', ...)`。
- **Python 脚本（`.py`）**：
  - PR #19 已将 `connectors.js` 的 `probeScript` 和 `business-assets.js` 的采集/抽取脚本全部自动切到 `<dataRoot>\env\python\venv\Scripts\python.exe`（带 `PYTHONUTF8=1`）。
  - 如连接器需额外第三方纯 Python 依赖：
    - **首选**：直接把 wheel 打包进内网离线包或随连接器自带纯 Python 依赖目录（`vendor/` 并 `sys.path.insert(0, ...)`），实现 **100% 离线零安装**；
    - **禁令**：严禁在连接器运行时去外网 `pypi.org` 装包，严禁把未锁版本依赖随意装进底座 venv 破坏 OpenViking。

### 规范 2：回环请求与企业代理免疫（根治 D-14 504）
- PR #19 已在 `business-assets.js`、`connectors.js`、`ov-service.js` 及桌面壳 `intranet-runtime.js` 中自动合并 `NO_PROXY=127.0.0.1,localhost,::1` + `intranet-config.json` 中的 `noProxyHosts`。
- 连接器若用 Python `urllib` / `requests` 访问本地回环（`127.0.0.1`），仍建议显式使用 `urllib.request.ProxyHandler({})` 或 `trust_env = False`；访问公司内网业务系统（邮箱/会议/WeLink）时，遵循 `HTTPS_PROXY` / `NO_PROXY` 与 `SSL_CERT_FILE`。

### 规范 3：单配置文件与 DPAPI 凭据隔离（接续 EMAIL v0.1.1 规范）
- 每个连接器必须在 `connector.json` 中声明 `configFile`（如 `config.json`）和 `secretFields`（如密码/Cookie/Token）。
- 敏感凭据统一走 Core DPAPI 加密落盘，运行时由 Core 通过环境变量 `MPB_SECRET_<FIELD>` 注入，**禁止明文落盘或打印到 stdout/log**。
- 所有连接器脚本必须通过 `MPB_CONNECTOR_CONFIG_FILE` / `MPB_CONNECTOR_DATA_DIR` / `MPB_CONNECTOR_STATE_FILE` 读取自身配置与状态，严禁硬编码个人绝对路径（如 `C:\Users\xxx`）。

### 规范 4：`probeScript` 返回规范与 `AUTH_EXPIRED` 状态
- `probeScript` 的标准输出最后一行必须输出合法 JSON：
  ```json
  { "status": "connected", "detail": "邮箱连接正常（已读最近 24h 列表）" }
  ```
  合法状态：`not_configured` / `configured` / `environment_ready` / `connected` / `error`。
- 当企业 SSO / Cookie / Token 失效时，采集器必须退出非零并在错误信息中包含标准标记 **`AUTH_EXPIRED`**（或 `TOKEN_EXPIRED` / `LOGIN_REQUIRED`），Core 会自动暂停定时调度并在 Overview 顶部弹出重认证提醒，防止反复撞锁账号。

### 规范 5：输出产物严格对齐 `RepresentationBatch` 契约
- 采集器输出 `SourceBatch` JSON，抽取器输出 `RepresentationBatch` JSON + 忠实正文 `content_faithful.md`（带 `<!-- evidence:<id> -->` 锚点）+ `source-context.json`。
- 所有伴生元数据文件（如 `manifest.json`、`source-context.json`、`evidence.json`）遵循 D-1 白名单；严禁在正文里写入虚假 `viking://` URI。

### 规范 6：绝对禁止在连接器 `onboarding` 里要求用户手工配环境
- 桌面壳已内置 Node 22+/24、pnpm、代理转发、系统 CA 信任；插件已内置离线 Python 3.13.12。
- 连接器的引导流程只需让用户填写**业务连接信息**（或通过 DSH 会话扫码/SSO 登录），不得提示用户“请先安装 Node.js / Python / 配置 pip 源”。

### 规范 7：与夜间多天 Compile（PR #17 / #18）协同
- 白天连接器照常按各自频率采集、抽取、写入 OV `sources/`（用户聊天实时可查 RAW）；
- 夜间窗口（如 `23:00–07:00`）由 Compile 编排器按 `recencyFirst` + `maxNightTokens` 自动分批把新增 RAW 编入 Wiki，早晨阶段性发布，连接器无需感知 Compile 状态。

---

## 三、内网一体化打包完整操作步骤（一步打出单 `.exe`）

整个打包分 **3 步**：① 打核心插件一体化 `.tgz`（含内网连接器） → ② 填写内网镜像源配置 → ③ 用 `deepseek-harness-mpowerbot` 打出单 `.exe`。

### 步骤 1：在 `dsh-personal-assit` 打出含内网连接器的插件 `.tgz`

1. 拉取核心插件最新 `main`（需包含 PR #17 / #18 / #19）：
   ```powershell
   cd C:\path\to\dsh-personal-assit
   git pull origin main
   ```
2. 构建基础全离线 `.tgz`（含 `bundled-offline` Python 3.13.12 + OV 0.5.5 + `build/client.js`）：
   ```powershell
   npm run release:allinone
   # 产出类似：dist/dsh-personal-knowledge-0.11.0-allinone.tgz
   ```
3. 使用 `pack-intranet-release.mjs` 把内网连接器（EMAIL / MEETING / WeLink）叠进 `.tgz`（完全离线）：
   ```powershell
   node scripts/pack-intranet-release.mjs `
     --base dist/dsh-personal-knowledge-0.11.0-allinone.tgz `
     --connectors C:\path\to\intranet-connectors `
     --out dist/dsh-personal-knowledge-intranet-allinone.tgz
   ```
   > 确认 `C:\path\to\intranet-connectors` 下每个连接器目录均包含合法 `connector.json`、`probe.*`、采集/抽取脚本，且不携带个人 `.credentials` 或本地测试缓存。

### 步骤 2：在 `deepseek-harness-mpowerbot`（`intranet` 分支）配置内网镜像源

1. 检出 `intranet` 分支：
   ```powershell
   cd C:\path\to\deepseek-harness-mpowerbot
   git checkout intranet
   git pull origin intranet
   ```
2. 参照 `intranet-config.example.json` 编辑仓库根目录的 **`intranet-config.json`**（仅需填一次）：
   ```json
   {
     "npmRegistry": "https://<你的内网npm镜像地址>/",
     "pipIndexUrl": "https://<你的内网pypi镜像地址>/simple",
     "pipTrustedHost": "<你的内网pypi镜像域名>",
     "pipCertPath": "",
     "noProxyHosts": [
       "127.0.0.1",
       "localhost",
       "::1",
       "*.<公司内网域名后缀>"
     ],
     "disableGithubUpdate": true,
     "updateUrl": "http://<内网发布服务器>/dsh-mpowerbot/",
     "createAgentPythonSandbox": true,
     "defaultEmbeddingEndpoint": "",
     "defaultEmbeddingModel": "",
     "defaultEmbeddingDimension": ""
   }
   ```
   - `disableGithubUpdate: true`：彻底禁止访问外网 GitHub 检查更新；
   - `updateUrl`：留空则纯离线不检查更新；填写内网 Nginx/MinIO 静态目录 URL 则自动开启内网一键静默升级；
   - `npmRegistry` / `pipIndexUrl`：分别注入到隔离的 `<userData>\intranet.npmrc`（及 `pnpm.cmd`）和 `<dataRoot>\env\agent-python\venv\pip.ini`。

### 步骤 3：Stage + 打包单 `.exe` 安装包

在打包机（需配置好内网 npm 镜像以拉取 `@deepseek-ai/dsh` 与 `electron` 二进制，或配置 `ELECTRON_MIRROR` 指向内网 Electron 镜像）执行：

```powershell
cd C:\path\to\deepseek-harness-mpowerbot

# 1. 安装打包壳自身开发依赖（electron / electron-builder）
$env:NPM_CONFIG_REGISTRY = "https://<你的内网npm镜像地址>/"
$env:ELECTRON_MIRROR = "https://<你的内网electron镜像地址>/"
npm ci

# 2. 运行内网 Hook 自检单测（必过）
npm run test:intranet

# 3. 预置 DSH 运行时 + 我们的内网一体化插件 .tgz + intranet-config.json
$env:DSH_FLAVOR = "intranet"
$env:MPOWERBOT_TGZ = "C:\path\to\dsh-personal-assit\dist\dsh-personal-knowledge-intranet-allinone.tgz"
node stage-dsh.mjs win32 x64

# 4. 打出免管理员 Windows NSIS 安装包
npm run dist -- --win nsis --x64
```

**产出位置**：
- `dist/DeepSeek-Harness-mPowerBot-Setup-<version>-win-x64.exe`
- `dist/latest.yml`（若启用了内网 `updateUrl`，将 `.exe` 与 `latest.yml` 一同上传至静态目录）

---

## 四、测试与验收 SOP（三层验证，杜绝“在我机子上能跑”）

### 1. 同机安全双开联调（你的日常开发壳照常开着，无需打包、无需卸载）
> 已内置 `DSH_HOME` + `DSH_DESKTOP_USER_DATA` 全路径隔离，`main.js` 绝不触碰你日常开发壳的 `%USERPROFILE%\.dsh` 和 `%APPDATA%\deepseek-harness-desktop`；DSH Web / OV / Bot / Model Bridge 端口全部自动避让，**可与日常开发 Agent 同时双开零干扰**。

```powershell
# 隔离测试实例的全部状态目录（绝对不碰你日常开发的 ~/.dsh）
$env:DSH_HOME = "C:\tmp\mpb-test-dsh"
$env:DSH_DESKTOP_USER_DATA = "C:\tmp\mpb-test-userdata"

# 方式 A：源码直跑（改完即测，不用重新打包）
cd C:\path\to\deepseek-harness-mpowerbot
npm start

# 方式 B：直接跑安装版 exe 验证真实打包产物
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness mPowerBot\DeepSeek Harness mPowerBot.exe"
```
重测首次初始化时，关闭测试窗口并删除 `C:\tmp\mpb-test-dsh`、`C:\tmp\mpb-test-userdata` 及测试选定的 `<dataRoot>` 即可，**3 秒重置，完全不碰你日常开发数据**。

### 2. 发版前必测 A：纯净机器首次安装（推荐 Windows Sandbox）
> **切记**：在开发机上单纯“卸载 `.exe`”不会删除 `%USERPROFILE%\.dsh` 和 `<dataRoot>`，测不出真正的首次体验！

1. 打开 Windows 10/11 自带的 **Windows Sandbox**（或无 Node/Python 的干净虚拟机）；
2. 复制 `DeepSeek-Harness-mPowerBot-Setup-*.exe` 进去，**以普通非管理员用户双击安装**；
3. 打开软件，逐项核验：
   - [ ] 侧边栏直接出现 **「mPowerBot 助手」**（无需手动装 `.tgz`）；
   - [ ] 点击初始化 → `environment` 步骤通过（显示 `nodeVersion >= 22.5`、`runAsNode: true`、`intranetConfigLoaded: true`）；
   - [ ] 离线安装完成，数据目录下同时生成只读底座 `env\python\venv` 与可写沙箱 `env\agent-python\venv`（且后者内存在正确指向公司源的 `pip.ini`）；
   - [ ] 启用 EMAIL / MEETING / WeLink / DOC 连接器，探针通过且无 504 代理报错；
   - [ ] 打开 DSH 通用对话让 Agent 运行 `node -v`、`pnpm -v`、`python --version`、`pip config list`，确认全部命中受管沙箱与内网镜像源，**不依赖系统安装**。

### 3. 发版前必测 B：老用户覆盖升级
1. 在已有对话历史、已初始化 OV 知识库与已编译 Wiki 的机器上，**不卸载**，直接运行新版 `.exe` 覆盖安装；
2. 核验：
   - [ ] 安装器自动结束旧 DSH 与 `openviking-server` 进程，无文件占用报错；
   - [ ] 打开后历史对话、模型设置、OV 数据库、已编 Wiki、定时任务 **100% 完好无损**；
   - [ ] `resources\dsh\node_modules\dsh-personal-knowledge\bundled-offline` 未被删除，插件版本已更新。

---

## 五、后续维护与上游同步指南

### 场景 A：只更新我们的插件或内网连接器（高频，每周）
无需动桌面壳任何代码，只需替换新的 `MPOWERBOT_TGZ` 重新执行“步骤 3”的 `stage-dsh.mjs` + `npm run dist` 即可产出新 `.exe` 与 `latest.yml`。

### 场景 B：同步上游 `Onenightcarnival/deepseek-harness-desktop` 新版（低频，每月）
`main` 分支永远保持与上游一致，全部定制都在 `intranet` 分支且对上游文件总改动 `< 90 行`：
```powershell
git fetch upstream
git checkout main
git merge --ff-only upstream/main
git push origin main

git checkout intranet
git rebase upstream/main
npm run test:intranet
git push --force-with-lease origin intranet
```
**重点检查的 4 个上游钩子点**（如 rebase 提示冲突，只看这 4 处）：
1. `stage-dsh.mjs`：`localEnvOverrides`（`MPOWERBOT_TGZ`）、复制 `intranet-config.json`、`isProtectedPlugin` 跳过裁剪 `dsh-personal-knowledge`；
2. `main.js`：引入 `intranet-runtime.js`、`getAppUpdater/checkAppUpdates` 内网更新开关、`writeCliLaunchers` 注入 `pnpmRegistryFlag` 与 `writeAgentPythonShims`、`startServer` 调用 `applyIntranetServerEnv`；
3. `package.json`：`build.files` 含 `intranet-runtime.js`、`asInvoker` + `perMachine: false`、去除外网 GitHub `publish`；
4. `build/installer.nsh`：`customKillPasses` 严格限定在 `$INSTDIR` 范围内，**绝不误杀同机并存的开发壳或开发 OV 进程**，且绝不触碰用户数据。
