# DeepSeek Harness mPowerBot（内网二开桌面版）连接器改造、Skill 开发与一体化打包手册 v1.3

> **适用对象**：内网研发 Agent、Skill/连接器开发者与内网打包运维工程师
> **桌面壳仓库**：`https://github.com/LinNorthsea/deepseek-harness-mpowerbot`（基于 `Onenightcarnival/deepseek-harness-desktop` Fork，定制分支：`intranet`，当前基线：`v0.2.14-mpowerbot.2`）
> **核心插件仓库**：`https://github.com/LinNorthsea/dsh-personal-assit`（分支：`main`，当前基线：`v0.12.8`，含 PR #17~#21）
> **目标形态**：交付 **单个免管理员 `.exe` 安装包**（`DeepSeek-Harness-mPowerBot-Setup-*.exe`），普通员工双击安装、打开软件即可在侧边栏直接点开「mPowerBot 助手」完成一键离线初始化，**全程零配置 Node、Python、镜像源与代理**。

---

## 零、内网标准工作区目录规范（多版本并存、只增不删）

为方便外网迭代与内网本地版本追溯，所有内网集成工作区统一采用以下目录结构：

```text
<工作区根目录>\
├── source_code\                                     # 外网同步源码目录（严格按版本归档，只增不删！）
│   ├── dsh-personal-assit-v0.12.7\                  # 核心插件版本目录（格式：dsh-personal-assit-v0.x.x）
│   ├── dsh-personal-assit-v0.x.x\                   # 后续新版直接平级放入，严禁删除旧版本
│   ├── deepseek-harness-mpowerbot-v0.2.14-mpowerbot.1\  # 二开桌面壳版本目录（格式：deepseek-harness-mpowerbot-v0.x.x*）
│   └── deepseek-harness-mpowerbot-v0.x.x\           # 后续新版直接平级放入，严禁删除旧版本
├── intranet-config.json                             # 内网镜像源/代理/更新配置（跨版本复用，唯一真源）
├── connectors\                                      # 内网自有连接器源码（跨版本复用，绝不放进 source_code\）
│   ├── email\                                       # EMAIL 连接器干净源码
│   ├── meeting\                                     # 会议连接器干净源码
│   └── welink\                                      # WeLink 连接器干净源码
└── releases\                                        # 按版本归档构建产物（.tgz / Setup.exe / latest.yml）
    └── v0.12.7_shell-v0.2.14-mpowerbot.1\
```

**内网 Agent 必须遵守的目录铁律**：
1. **只增不删**：严禁删除、重命名或覆盖 `source_code\` 下的任何历史版本目录；
2. **版本显式锁定**：每次开发、打包或测试前，先在 `source_code\` 下按语义版本定位最新目录（或用户指定版本），并在输出开头明确声明本次使用的两个源码目录路径与版本号；
3. **配置与连接器外置**：严禁把 `connectors\` 业务源码或真实 `intranet-config.json` 只改在某个旧版本 `source_code\` 目录里——始终以工作区根级 `connectors\` 和 `intranet-config.json` 为唯一真源，打包新版时直接复制到新版桌面壳目录或通过参数传入。

---

## 一、运行时架构全景（内网 Agent 开发连接器前必读）

在这个二开桌面版下，用户机器上存在 **三层物理隔离运行时**，所有内网连接器（EMAIL / MEETING / WeLink / DOC）必须严格遵守对应边界：

| 层级 | 运行时路径 / 来源 | 给谁用？ | 权限与镜像源规则 |
| :--- | :--- | :--- | :--- |
| **1. Node 运行时**（Electron 44 内嵌） | DSH 宿主 `process.execPath` + `ELECTRON_RUN_AS_NODE=1`<br>壳自动在 `%APPDATA%\deepseek-harness-mpowerbot\bin\` 生成 `node.cmd` / `pnpm.cmd` / `npx.cmd` / `dsh.cmd` 并前置到 `PATH` | 插件本体、`.mjs/.js/.cjs` 连接器脚本、DSH 通用 Agent | `intranet-runtime.js` 自动写入隔离的 `<userData>\intranet.npmrc` 与 `pnpm --config.registry=<npmRegistry>`，**绝不改用户 `~/.npmrc`** |
| **2. 底座受管 Python 3.13.12**（工程约定只读隔离） | `<dataRoot>\env\python\venv\Scripts\python.exe` | **OpenViking 0.5.5**、DOC `mm-2.1`、**所有 `.py` 连接器采集/抽取/探针脚本** | **工程隔离约束：严禁任何 Agent 往此 venv `pip install`**（非 OS ACL 强只读，靠路径与 shim 隔离）！PR #21 已在内网受管模式下对缺失受管 venv 执行 fail-closed（绝不回退系统 Python） |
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

### 规范 3：单配置文件与 DPAPI 凭据隔离（接续 EMAIL v0.1.2 规范）
- 每个连接器必须在 `connector.json` 中声明 `onboarding.configFile`（如 `config.local.json`）；若存在敏感输入项，必须在 **`fields[]` 中声明 `type: "secret"`**（schema 为 `additionalProperties: false`，不存在顶层 `secretFields` 字段；如 EMAIL 走 Outlook COM Windows 登录态可不含 secret 字段）。
- 所有 `type: "secret"` 字段统一走 Core DPAPI 加密落盘，运行时由 Core 通过环境变量 `MPB_SECRET_<FIELD>` 注入，**禁止明文落盘或打印到 stdout/log**。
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

### 步骤 1：在 `source_code\dsh-personal-assit-v0.x.x` 打出含内网连接器的插件 `.tgz`

1. 进入本次目标版本的插件源码目录（例如 `v0.12.7`）：
   ```powershell
   $WS = "D:\intranet-mpowerbot"
   $PLUGIN_DIR = "$WS\source_code\dsh-personal-assit-v0.12.7"
   $SHELL_DIR  = "$WS\source_code\deepseek-harness-mpowerbot-v0.2.14-mpowerbot.1"
   $OUT_DIR    = "$WS\releases\v0.12.7_shell-v0.2.14-mpowerbot.1"
   New-Item -ItemType Directory -Force -Path $OUT_DIR | Out-Null
   ```
2. 构建基础全离线 `.tgz`（含 `bundled-offline` Python 3.13.12 + OV 0.5.5 + `build/client.js`）：
   ```powershell
   cd $PLUGIN_DIR
   npm run release:allinone
   # 产出类似：dist/dsh-personal-knowledge-0.12.7-allinone.tgz
   ```
3. 使用 `pack-intranet-release.mjs` 把根级 `connectors\`（EMAIL / MEETING / WeLink）叠进 `.tgz`（内置 R04 清洁门禁、默认排除 `tests/` 并自动产出 `release-manifest.json`）：
   ```powershell
   node scripts/pack-intranet-release.mjs `
     --base-tgz dist/dsh-personal-knowledge-0.12.8-allinone.tgz `
     --connectors-dir "$WS\connectors" `
     --out "$OUT_DIR\dsh-personal-knowledge-0.12.8-intranet-allinone.tgz" `
     --release-id "mPowerBot-intranet-2026.12.03.1"
   ```
   > 确认 `$WS\connectors` 下每个连接器目录均包含合法 `connector.json`、`probe.*`、采集/抽取脚本；若混入 `__pycache__`、`*.pyc`、`.env*`、`.credentials*`、`config.local.json`、`connection.json`、`state.json`、`*.log` 或重复 ID，合包脚本将直接报错拦截。

### 步骤 2：同步工作区根级 `intranet-config.json` 到本次桌面壳版本目录

1. 参照 `$SHELL_DIR\intranet-config.example.json` 在**工作区根目录**维护唯一真源 `$WS\intranet-config.json`（跨版本复用，仅需填一次）：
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
2. 打包前将工作区根级 `intranet-config.json` 复制到当前版本的桌面壳目录：
   ```powershell
   Copy-Item "$WS\intranet-config.json" "$SHELL_DIR\intranet-config.json" -Force
   ```

### 步骤 3：Stage + 打包单 `.exe` 安装包

在打包机（需配置好内网 npm 镜像以拉取 `@deepseek-ai/dsh` 与 `electron` 二进制，或配置 `ELECTRON_MIRROR` 指向内网 Electron 镜像）执行：

```powershell
cd $SHELL_DIR

# 1. 安装打包壳自身开发依赖（electron / electron-builder）
$env:NPM_CONFIG_REGISTRY = "https://<你的内网npm镜像地址>/"
$env:ELECTRON_MIRROR = "https://<你的内网electron镜像地址>/"
npm ci

# 2. 运行内网 Hook 自检单测（必过）
npm run test:intranet

# 3. 预置 DSH 运行时 + 我们的内网一体化插件 .tgz + intranet-config.json
$env:DSH_FLAVOR = "intranet"
$env:MPOWERBOT_TGZ = "$OUT_DIR\dsh-personal-knowledge-0.12.7-intranet-allinone.tgz"
node stage-dsh.mjs win32 x64

# 4. 打出免管理员 Windows NSIS 安装包并归档到 releases/
npm run dist -- --win nsis --x64
Copy-Item dist\DeepSeek-Harness-mPowerBot-Setup-*.exe $OUT_DIR\ -Force
if (Test-Path dist\latest.yml) { Copy-Item dist\latest.yml $OUT_DIR\ -Force }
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

---

## 六、内网 Agent 集成测试与 Skill 开发十大铁律（防犯浑、禁反问）

> [!CAUTION]
> 以下 10 条为**强制执行红线**。内网研发 Agent 在编写 Skill、开发连接器、执行集成测试时必须按下列确定性规则直接执行，**禁止自由发挥、禁止混用 WSL/系统环境、禁止把“该用哪个 Python/连哪个 OV”反抛给用户询问**。

### 铁律 1：Python 解释器唯一判定树（严禁扫全盘后反问用户）
遇到需要运行 Python 时，按场景**直接命中唯一路径**，绝不询问用户：
1. **连接器脚本 / 探针 / OpenViking / DOC 抽取 / 集成测试**：
   - 先读 `%DSH_HOME%\personal-knowledge\storage-pointer.json`（未设 `DSH_HOME` 则读 `%USERPROFILE%\.dsh\personal-knowledge\storage-pointer.json`）拿到 `dataRoot`；
   - **唯一合法解释器**：`<dataRoot>\env\python\venv\Scripts\python.exe`；
   - **严禁**使用系统 `python`、`C:\Python*`、Anaconda 或 WSL 里的 `python3` 跑连接器测试；
   - **严禁**往 `<dataRoot>\env\python\venv` 里执行 `pip install`（会破坏锁死的 OpenViking 0.5.5 依赖树！）。
2. **通用 Agent 写临时分析脚本或按需安装第三方包**：
   - **唯一合法解释器**：`<dataRoot>\env\agent-python\venv\Scripts\python.exe`（或壳已前置到 `PATH` 的 `python` / `pip` shim）。
3. **若受管 venv 尚未创建**：直接提示“请先完成 mPowerBot 初始化生成受管 Python 环境”，**不要擅自回退到系统脏 Python 凑合跑**。

### 铁律 2：严禁连接 WSL 中的 OpenViking，严禁硬编码 `1933` 端口
- 桌面发行版的 OpenViking 永远是 **Windows 本机受管进程**（路径 `<dataRoot>\openviking\`）。
- **禁止**在测试脚本里去连 WSL 里的 OV（极易触发旧数据串库和 Windows→WSL 端口转发断流 D-14）。
- **禁止**硬编码 `http://127.0.0.1:1933`（同机双开时测试实例会自动避让到 `1934~1945`）：
  - 必须从目标实例的 `<dataRoot>\openviking\ov.conf` 读取 `server.port`；
  - 调用前核验该端口监听进程为本机受管 `python.exe`（而非 `wslrelay.exe`），再调用 `/health`。

### 铁律 3：所有本地回环请求必须显式绕过企业代理（根治 504）
- 凡是测试脚本访问 `127.0.0.1` / `localhost`（OV 服务、Model Bridge、DSH Web），**禁止依赖默认代理环境**：
  - Python `urllib`：`urllib.request.build_opener(urllib.request.ProxyHandler({}))`
  - Python `requests`：`s = requests.Session(); s.trust_env = False`
  - PowerShell 命令行：`curl.exe --noproxy "*" http://127.0.0.1:<port>/health`
- 如果本地请求返回 `502 / 504`，第一反应是检查是否误走了企业代理，**不要误报“OV 服务崩溃”**。

### 铁律 4：Node 子进程一律走宿主 `process.execPath + ELECTRON_RUN_AS_NODE=1`
- 任何 `.mjs / .js` 脚本内如需派生子进程，必须使用 `process.execPath` 并注入 `ELECTRON_RUN_AS_NODE=1`，严禁硬编码 `spawn('node', ...)`。
- 独立终端（非壳内）跑脚本时优先使用 `%APPDATA%\deepseek-harness-mpowerbot\bin\node.cmd`；严禁在报错或文档里要求最终用户安装 Node.js。

### 铁律 5：同机集成测试必须全路径隔离，严禁全局 `taskkill`
- 启动任何桌面壳测试实例前，**必须同时设定** `$env:DSH_HOME`、`$env:DSH_DESKTOP_USER_DATA` 和独立测试 `<dataRoot>`（均置于 `C:\tmp\mpb-test-*`）。
- **严禁**读写 `%USERPROFILE%\.dsh` 里的真实文件。
- **严禁**执行 `taskkill /IM python.exe /F` 或 `Stop-Process -Name python` 等全局杀进程命令（会误杀日常开发壳或同事的后台进程）；只允许按明确记录的 PID 停止测试进程。

### 铁律 6：Skill（`SKILL.md`）开发五条硬准则（逻辑下沉脚本、最小权限）
1. **Skill 只负责交互编排，不写脆弱的拼命令逻辑**：所有探测、配置读写、数据采集、抽取校验必须封装在经过单测的 `.mjs / .py` 脚本中，通过 `MPB_CONNECTOR_CONFIG_FILE` / `MPB_CONNECTOR_DATA_DIR` / `MPB_CONNECTOR_STATE_FILE` / `MPB_SECRET_*` 传参；
2. **显式声明最小 `allowedTools`**：Core 对 `allowedTools: []` 为 fail-closed 严格拦截，必须按需在 `connector.json` 声明最小工具集，绝不放开无关工具；
3. **零硬编码路径、零环境安装指令**：`SKILL.md` 里不得出现个人路径（`C:\Users\...`）、不得让 Agent 跑 `pip install / npm install`、不得让 Agent 自己去挑 Python/Node；
4. **凭据零泄露**：所有密钥/Cookie/Token 字段在表单中标记 `type: "secret"` 走 DPAPI 加密，任何脚本的 stdout/stderr/log 均不得打印明文凭据；
5. **标准错误信号**：登录态失效必须明确返回 `AUTH_EXPIRED`（触发 Core 自动暂停与 Overview 顶部提醒），避免定时任务死循环锁死域账号。

### 铁律 7：打包前强制执行“脏文件与敏感信息清零”检查
往 `pack-intranet-release.mjs` 传入内网连接器目录前，必须确认目录内**零残留**以下文件：
- `.env*`、`.credentials*`、`*.key`、`*.pem`、`*.pfx`
- 个人实测产生的 `config.json`（仅保留无密 `config.example.json`）、`state.json`、`connection.json`
- `*.log`、`__pycache__/`、`.pytest_cache/`、个人真实邮件/会议/聊天测试样本

### 铁律 8：集成测试必须走完“四级真链路门禁”，单脚本跑通不算完工
每个内网连接器交付验收必须按顺序全部通过：
1. **L1 静态与探针**：`connector.json` 校验通过 + 脏文件清零 + `probeScript` 在受管解释器下返回合法末行 JSON；
2. **L2 抽取契约**：生成合法 `SourceBatch` + `RepresentationBatch` + UTF-8 `content_faithful.md`（含 `<!-- evidence:<id> -->` 锚点，无反斜杠 `\` 混入 `viking://` URI）；
3. **L3 Core 真入库与召回**：通过 Core `pipeline` 完整跑通 `collect → extract → intake → OV published/sources`，并用 OV `find` 验证可向量召回；
4. **L4 端到端小波 Compile**：选取 3~5 条该来源真实 RAW 跑 1 次小波 Compile（经 Model Bridge），验证生成 Wiki 正确引用该来源、无断链、H07 幻觉引用为 0。

### 铁律 9：Windows UTF-8 与路径规范
- 所有 Python 脚本读写文件显式声明 `encoding="utf-8"`，JSON 写入设 `ensure_ascii=False`；
- 禁止把 Windows 路径直接拼入 `viking://` URI（必须统一转为 POSIX `/` 并通过 Core URI 校验）。

### 铁律 10：Compile 联调严禁绕过 Model Bridge 裸打上游网关
- 任何 Compile 联调或压测必须经过 **Model Bridge**（内置 25 RPM 滑窗限速 + 429 指数退避 + 瞬态 401 重试与连续 401 熔断 + 实时 Token 熔断），严禁手动把 `ov.conf` 的 `vlm.api_base` 直连裸网关导致撞 RPM 上限拖垮 Agent。

---

## 七、需要内网提前提供的预配置清单（Pre-configuration Checklist）

在正式构建内网全员发行包（`.exe`）前，请内网管理员/运维与各连接器负责人一次性填齐以下 **5 组预配置**（**全程不含任何个人 API Key 或个人账号密码**）：

### 1. 内网镜像源与桌面壳基础配置（填入 `deepseek-harness-mpowerbot/intranet-config.json`）

| 配置项 | 是否必填 | 说明与示例 |
| :--- | :---: | :--- |
| `npmRegistry` | **必填** | 公司内网 npm 私有镜像源 URL（例：`https://npm.corp.internal/`），注入隔离 `intranet.npmrc` 与 `pnpm.cmd` |
| `pipIndexUrl` | **必填** | 公司内网 PyPI 镜像源 URL（例：`https://pypi.corp.internal/simple`），注入 Agent 沙箱局部 `pip.ini` |
| `pipTrustedHost` | 推荐 | 内网 PyPI 镜像域名（留空则自动从 `pipIndexUrl` 解析主机名） |
| `pipCertPath` | 按需 | 若内网使用企业自签 SSL 根证书，提供随包或标准路径的 CA `.pem` 文件 |
| `noProxyHosts` | **必填** | 免代理内网域名/网段白名单（必含 `127.0.0.1,localhost,::1`，追加公司内网后缀如 `*.corp.internal`、`10.*`） |
| `disableGithubUpdate` | **锁定 `true`** | 禁止客户端连接外网 GitHub 检查更新 |
| `updateUrl` | 推荐 | 内网静态文件服务器目录 URL（Nginx / MinIO，存放 `.exe` 与 `latest.yml`，实现全员自动静默更新；暂不启用留空） |
| `ELECTRON_MIRROR`（打包机环境变量） | **打包机必填** | 内网 Electron 二进制下载镜像地址（仅构建 `.exe` 时拉取 Electron 44 用，不进安装包） |

### 2. 默认模型与 Embedding 网关配置（不含个人 Key）

| 配置项 | 是否必填 | 说明与用途 |
| :--- | :---: | :--- |
| 默认 LLM 网关 Base URL & 推荐模型 ID | **必填** | 对话与 Compile 默认模型入口；同时确认网关单 Key 的 **RPM 上限**（用于确认 `PK_COMPILE_MAX_RPM`，默认 `25`） |
| `defaultEmbeddingEndpoint` | **必填** | 内网 Embedding API Base URL（例：`https://embed.corp.internal/v1`） |
| `defaultEmbeddingModel` & `defaultEmbeddingDimension` | **必填** | 模型名称与精确维度（如 `BAAI/bge-m3` / `1024`），以及单条最大输入 Token 限制 |
| 网关夜间维护/切换窗口时间 | **强烈建议** | 核实上游网关是否存在夜间维护或 Key 池切换导致的短暂 401（如此前 `01:09` 现象），用于设定夜间 Compile 默认 `windowStart` / `windowEnd` 与单夜上限 `maxNightTokens` |

### 3. 企业代理与 SSL 证书策略

| 配置项 | 说明 |
| :--- | :--- |
| 默认上网/内网代理模式 | 明确公司办公机默认是「直连」「系统 PAC 自动代理」还是「固定内网代理 `host:port`」 |
| 企业自签根 CA 证书 | 确认企业代理/内网网关是否使用自签根证书；若已安装到 Windows 系统证书库，壳已默认启用 `NODE_USE_SYSTEM_CA=1`；若需额外 `.pem`，需一并提供 |

### 4. 四大业务来源连接器预置参数（写入各连接器 `connector.json` / `config.example.json`）

| 来源 | 需要内网提前确认并预置的非敏感默认值 |
| :--- | :--- |
| **EMAIL（邮件）** | **已定案采用 Outlook COM 本机桥方案**（复用 Windows Outlook 登录态，无独立密码/Token），默认参数 `folders=Inbox,Sent Items`、`days=7`、`overlapDays=2`；Windows 计划任务必须按实例命名空间隔离（如 `mPowerBot\instances\<instanceId>\email-collector`） |
| **MEETING（会议）** | 内网会议纪要/录屏转写平台 API 地址或导出入口、认证方式、默认拉取周期（如每 120 分钟） |
| **WeLink / IM（即时通讯）** | 接入方式（开放平台 AppID / 本地客户端导出 / Cookie SSO）、默认同步范围策略（群聊/私聊白名单）、限流间隔 |
| **DOC（本地文档）** | 内网办公机常见加密/DRM 文档后缀约束（如透明加密是否影响 Python 读取）、默认建议扫描扩展名与排除目录 |

### 5. 内网打包机与纯净验收机基线

| 环境 | 最低要求 |
| :--- | :--- |
| **内网打包机（1 台）** | Windows x64、已配好内网 npm 源与 `ELECTRON_MIRROR`、Node `>= 22.5`、磁盘剩余 `>= 15 GB` |
| **纯净验收环境（1 套）** | Windows 10/11 **Windows Sandbox** 或标准办公裸机 VM（**严禁预装系统 Node / Python**），用于发版前首次安装与覆盖升级双场景签收 |

