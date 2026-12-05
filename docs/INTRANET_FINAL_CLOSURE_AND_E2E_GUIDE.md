# mPowerBot 内网最终收口、正式出包与纯净端到端测试指令手册

**版本：** v1.0 ｜ **日期：** 2026-12-05  
**适用对象：** 本地内网集成 Agent（负责阶段一、二收口与出包）、项目负责人（负责阶段三纯净安装与端到端亲测）  

---

## 0. 本轮外网同步交付物（3 件套，全齐备）

| # | 交付物 | 内网落位 | 本次解决的问题 |
|---|---|---|---|
| 1 | **核心插件 `v0.12.11`**（PR #24） | `source_code/dsh-personal-assit-v0.12.11`（追加放入，保留旧版） | ① `pack-intranet-release.mjs` 门禁新增拦截无点前缀 `credentials.json` 与 `edge-profile/`、`dingpan-edge-profile/` 目录；<br>② **R05 诊断增强**：`ov-client.js` 在 `/content/write` / `/content/reindex` 返回 HTTP 5xx 时附带清晰提示「（若使用外部 Embedding 接口，请检查 Embedding API Key 是否已过期或失效。）」 |
| 2 | **二开桌面壳 `v0.2.14-mpowerbot.4`** | `source_code/deepseek-harness-mpowerbot-v0.2.14-mpowerbot.4`（追加放入，保留旧版） | ① `plugins-intranet.json` 显式锚定 `dshVersion: "0.2.2-rc.5"` 与兼容预置插件版本（`task-board@0.4.21`、`dsh-better-sidebar@0.33.0`、`better-locale@0.1.0`）；<br>② `stage-dsh.mjs` live 模式原生支持 `dshVersion`、`pinnedVersions` 与 `--force`——**彻底消除 peer 冲突，零手打补丁即可直接 `npm run stage`** |
| 3 | **离线打包工具缓存包 `electron-builder-offline-cache.zip`**（7.65 MB） | 解压至任意临时目录并运行内置脚本 | 内含 GitHub 官方 `winCodeSign-2.6.0.7z`、`nsis-3.0.4.1.7z`、`nsis-resources-3.4.1.7z`、`SHA256SUMS.txt` 与一键落位脚本 `Install-ElectronBuilderCache.ps1`，**彻底解除 `Setup.exe` 出包阻塞** |

---

## 1. 阶段一：内网连接器 3 项精准收口（Agent 执行，预计 30 分钟）

> **铁律重申**：`source_code/` 冻结目录零修改；所有构建/stage 在 `build_work/` 执行；不动历史 43 封 E2E 现场、`.backups`、`D:\mPowerBotAssistant` 与旧任务；不安装/修改 `hw-llm-adapter`；Python 一律受管（`-B`）；`.ps1` 保持 UTF-8 BOM。

### 1.1 【P1】修复桥适配壳 `queued` 排队任务无人二次触发缺口（`email` + `welink`）
- **背景**：昨晚补记发现，当 `email` 与 `welink` 并发抢 `Local\mPowerBot-welink-cli-<userHash>` 锁时，后进入的计划任务实例因锁忙优雅延期退出，留下 `queued` 状态的 job 无 worker 认领直至超时。
- **修复方案**（同步修改 `connectors/email/collectors/scripts/collect_request.py` 与 `connectors/welink/collectors/scripts/collect_request.py`）：
  1. 在等待 `state.json` 的轮询循环中检测：若本 job 仍停留在 `queued` 状态**超过 30 秒**且当前无 worker 活跃心跳，自动重新触发一次对应计划任务（`Start-ScheduledTask` / `schtasks /Run`，有界重试最多 3 次，每次间隔 ≥ 30s）；
  2. 同步修复 `connectors/welink/collectors/scripts/collect_request.py` 中 `connectorDataDir` 空值校验（先检查原始字符串非空，避免 `Path("").resolve()` 绕过）；
  3. 新增单测覆盖「首轮锁忙延期留 `queued` → 适配壳自动重触发 → 第二轮认领并 `completed`」；
  4. 升级版本号：`connectors/email/` → **`v0.2.1`**、`connectors/welink/` → **`v0.1.1`**，重建两者的 `VERSION.md` 逐文件 SHA-256 并跑通全量零模型回归。

### 1.2 【P2】会议连接器脏 `edge-profile` 自愈 + T10 全绿补验（`meeting`）
- 在 `connectors/meeting/skills/setup/SKILL.md` 与 `login_edge.py`（或恢复入口）补充：当检测到历史状态为 `AUTH_EXPIRED` 需要重新登录恢复时，**先自动清理旧的 `<dataRoot>\connectors-state\meeting\edge-profile`**，再以全新空 Profile 触发域账号自动 SSO（避免限流期“需登录”脏状态黏连）；
- 在本机空闲负载下单独重跑 `connectors/meeting/tests/run_tests.py`，确认 **13/13 全绿**（关闭昨晚出包高负载导致的 T10 超时项）；
- 升级版本号：`connectors/meeting/` → **`v0.1.1`**，重建 `VERSION.md` SHA-256。
- *（可选不阻塞）*：若近期出现已有 AI 纪要的真实会议，顺带抓取 `/v1/weteam/meeting/realtime/summary` 确认字段结构并补录 `extract_meeting.py`；若暂无样本不阻塞发包。

### 1.3 聊天幂等重跑补验（等用户在桌面确认 WeLink PC 登录态后）
- 用户在桌面确认（或重启）WeLink PC 处于正常登录态后，在隔离实例补跑一次 `chat` 增量同步，验证未变事件全部跳过、indexed 零重复增长；随后可停止该临时测试实例，释放端口与内存供正式纯净安装测试。

---

## 2. 阶段二：安装离线打包缓存并产出正式 `Setup.exe`（Agent 执行，零手打补丁）

### 2.1 一键落位 `electron-builder` 离线缓存（约 10 秒）
将外网传来的 `electron-builder-offline-cache.zip` 解压至临时目录（例如 `C:\tmp\eb-cache-pkg\`），运行内置脚本：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\tmp\eb-cache-pkg\Install-ElectronBuilderCache.ps1
```

> **重要路径说明（纠偏昨晚报告笔误）**：`electron-builder` 期望的精确缓存目录为：
> - `%LOCALAPPDATA%\electron-builder\Cache\winCodeSign\winCodeSign-2.6.0\`（脚本已自动排除 `darwin/*` macOS 符号链接，非管理员运行零报错）
> - `%LOCALAPPDATA%\electron-builder\Cache\nsis\nsis-3.0.4.1\`
> - `%LOCALAPPDATA%\electron-builder\Cache\nsis\nsis-resources-3.4.1\`（在 `nsis\` 下，不是 `nsis-resources\`！）
>
> 脚本跑完会自动校验 `rcedit-x64.exe`、`Bin\makensis.exe`、`plugins\x64-unicode\nsis7z.dll` 三个关键文件全部 `[OK]`。

### 2.2 标准零补丁出包流水线（`mPowerBot-intranet-2026.12.05.2`）
全程在派生目录 `build_work\release-mPowerBot-intranet-2026.12.05.2\` 执行（**禁止手改 `stage-dsh.mjs`**）：

1. **构建含离线底座的 Core `v0.12.11` 基准 TGZ**：
   - 拷贝 `source_code/dsh-personal-assit-v0.12.11` 至 `build_work\release-mPowerBot-intranet-2026.12.05.2\core\`；
   - 注入校验完整的 `bundled-offline/`（330 文件 + `manifest.json` 校验 SHA-256）；
   - 执行 `npm run build:client && npm pack` 得 `dsh-personal-knowledge-0.12.11.tgz`。
2. **执行 R04/F05 污染注入负向门禁测试（含 `v0.12.11` 新增项）**：
   - 在临时连接器副本注入 `credentials.json` 与 `edge-profile/Cookies`，确认 `pack-intranet-release.mjs` 直接报 `RELEASE_GATE_FAILED` 拒绝合包。
3. **正式合入三连接器一体化 TGZ**：
   ```powershell
   $RELEASE_ID = "mPowerBot-intranet-2026.12.05.2"
   node build_work\$RELEASE_ID\core\scripts\pack-intranet-release.mjs `
     --base-tgz build_work\$RELEASE_ID\core\dsh-personal-knowledge-0.12.11.tgz `
     --connectors-dir connectors `
     --defaults intranet-config.json `
     --release-id $RELEASE_ID `
     --out releases\$RELEASE_ID\dsh-personal-knowledge-intranet-$RELEASE_ID.tgz
   ```
   - 解包复核：含 `bundled-offline/manifest.json`、`bundled-connectors/{email,welink,meeting}`、`release-manifest.json`、`build/client.js`；**零** `tests/` / `__pycache__` / `*.pyc` / `config.local.json` / `connection.json` / `credentials.json` / `edge-profile` / `ca.pem` / 个人路径 / Key。
4. **二开桌面壳 `v0.2.14-mpowerbot.4` 原生 Stage + Build EXE**：
   - 拷贝 `source_code/deepseek-harness-mpowerbot-v0.2.14-mpowerbot.4` 至 `build_work\$RELEASE_ID\shell\`；
   - 复制根级 `intranet-config.json` 至 `build_work\$RELEASE_ID\shell\intranet-config.json`；
   - 安装壳依赖（注意若 npm 11 跳过 Electron postinstall，补跑一次 `node node_modules/electron/install.js` 确认 `node_modules\electron\dist\electron.exe` 就位）：
     ```powershell
     cd build_work\$RELEASE_ID\shell
     npm ci --registry=http://mirrors.tools.huawei.com/npm/
     ```
   - 设置 `MPOWERBOT_TGZ` 指向刚生成的正式一体化 TGZ 绝对路径，**直接运行原生 `npm run stage`**（自动使用 `dsh@0.2.2-rc.5` + `task-board@0.4.21` + `better-sidebar@0.33.0` + `better-locale@0.1.0` + `--force`，零补丁、无 `dsh-ssh`！）；
   - 使用系统 Node（非 DSH 垫片）执行打包：
     ```powershell
     npx electron-builder --win --x64 -p never
     ```
   - 验证产出 `dist\DeepSeek-Harness-mPowerBot-Setup-0.2.14-mpowerbot.4-win-x64.exe`；归档 EXE、一体化 TGZ、基准 TGZ、`release-manifest.json`、`SHA256SUMS.txt` 至 `releases\mPowerBot-intranet-2026.12.05.2\`。
   - **严禁 Agent 代为安装 `Setup.exe`**！

---

## 3. 阶段三：纯净从头安装与端到端手测验收清单（项目负责人本人操作）

> ⚠️ **极重要提醒（纠偏昨晚报告笔误）**：  
> **严禁右键「以管理员身份运行」安装器！** 请以**普通用户身份直接双击 `Setup.exe`**！  
> 原因：① 验证免管理员（`asInvoker` / `perMachine: false`）真实开箱体验；② 防止安装后直接拉起的桌面端运行在 High 完整性级别，导致与 Medium 级 `WeLinkPC.exe` 冲突。

### 8 步纯净端到端验收清单

| 步骤 | 操作内容 | 期望通过标准 | 结果 |
|---|---|---|---|
| **1. 纯净环境准备** | 确认未运行旧测试实例；如需彻底从零测，备份并移除 `%APPDATA%\DeepSeek Harness mPowerBot` 与测试目录（保留自己需要的数据） | 桌面干净；WeLink PC 处于正常登录态 | [ ] |
| **2. 免管理员安装** | **普通用户直接双击** `DeepSeek-Harness-mPowerBot-Setup-0.2.14-mpowerbot.4-win-x64.exe`，选定自定义安装目录完成安装 | 全程**无 UAC 提权弹窗**；桌面生成快捷方式且显示正确 DSH 图标 | [ ] |
| **3. 预置插件与界面** | 启动「DeepSeek Harness mPowerBot」 | 预置插件齐全（`dsh-better-sidebar` / `task-board` / `better-locale` / `mPowerBot 助手`），**无 `dsh-ssh`**，无外网 GitHub 更新请求 | [ ] |
| **4. 助手 3 步初始化** | 打开侧栏「mPowerBot 助手」→ 选定全新数据目录 → 确认 Embedding 自动预填 dingpan 三元组（`http://dingpan.digitalpower.huawei.com/MaasPlatform/v1` / `Qwen3-Embedding-4B` / `2560`）→ 粘贴 Key 保存 → 执行内置离线环境部署 | 离线底座 Python 3.13.12 自动安装成功；**`<dataRoot>\env\agent-python\venv` 自动创建（P-07 验证）**；OpenViking & VikingBot 启动健康；全局 `~/.npmrc`/`pip.ini` 零改动 | [ ] |
| **5. 三连接器一键引导** | 在「资料来源」依次完成引导：<br>① **WeLink**：点击启动连接引导 → 扫码一次 → 自动跳回显示 `已连接`；<br>② **邮件**：填企业邮箱 → 启动引导（自动 `autodiscover` + 导出企业 CA，**免二次扫码**）→ 自动跳回 `已连接`；<br>③ **会议**：启动引导（离线装 4 个 playwright wheel 至专属 venv + 域账号 6 秒自动 SSO）→ 自动跳回 `已连接` | 三源全部自动跳回面板并显示 `已连接` + Pipeline 启用（PR #20 全链通过）；计划任务全部落在 `\mPowerBot\instances\<iid>\` 下 | [ ] |
| **6. 三源真实采集入库** | 保持 Compile 关闭；分别/依次触发 **会议 → 邮件 → WeLink**（如 `days=2`）同步 | 三源均顺利完成 `collect → extract → intake → OV indexed`；在助手对话中针对近 2 天会议、邮件、聊天各提 1 个真实问题，均能准确召回原文与证据锚点 | [ ] |
| **7. 幂等与并发复验** | ① 三源各自再触发一次同步；② 同时触发 WeLink + 邮件同步 | ① 幂等重跑零重复入库；② 并发同步通过统一锁自动排队并在 30s 后自动重触发，最终两者均成功不超时 | [ ] |
| **8. R03 覆盖升级不误杀** | 保持另一不同目录的 DSH 实例运行，再次直接双击同版 `Setup.exe` 对当前安装目录执行覆盖安装 | 另一运行实例安然无恙（R03 关闭）；重启后对话历史、配置、Embedding Key、OV 知识库、三连接器状态与计划任务 100% 完整保留 | [ ] |

---

## 4. 附录：可直接复制发给本地内网 Agent 的收口与出包 Prompt

```text
昨晚过夜冲刺完成度很高！我已把外网最新修复和打包缺失的 3 个离线工具缓存同步过来，请完成【最终收口与正式 Setup.exe 出包】：

本次新增同步文件：
1. source_code/dsh-personal-assit-v0.12.11（PR #24：合包门禁补 credentials.json 与 edge-profile/dingpan-edge-profile 拦截 + R05 OV HTTP 500 附带 Embedding Key 明确诊断提示）
2. source_code/deepseek-harness-mpowerbot-v0.2.14-mpowerbot.4（plugins-intranet.json 锚定 dsh 0.2.2-rc.5 与 task-board@0.4.21 / better-sidebar@0.33.0 / better-locale@0.1.0，live stage 原生带 --force，不再需要任何手打补丁）
3. electron-builder-offline-cache.zip（位于 [填写你放入内网的路径]，内含 3 个官方 .7z 与一键脚本 Install-ElectronBuilderCache.ps1，已自动修正 nsis-resources 位于 Cache\nsis\ 目录并排除 darwin 符号链接）

请先通读指令手册：
- source_code/dsh-personal-assit-v0.12.11/docs/DSH_mPowerBot_Intranet_Final_Closure_and_E2E_Guide_v1.0.md

按手册执行以下两阶段任务：

### 阶段一：连接器精准收口（预计 30 分钟）
1. **桥适配壳 `queued` 自动重触发（P1）**：在 `connectors/email/collectors/scripts/collect_request.py` 与 `connectors/welink/collectors/scripts/collect_request.py` 的等待循环中，若本 job 停留在 `queued` 超过 30 秒且无 worker 活跃心跳，自动重新触发一次计划任务（最多 3 次，有界退避）；同步修复 welink 的 `connectorDataDir` 空值校验；补单测覆盖并升版为 `email v0.2.1`、`welink v0.1.1`（重建 VERSION.md SHA-256，全量回归全绿）。
2. **会议连接器收口（P2）**：在 `connectors/meeting/` 补上遇 `AUTH_EXPIRED` 重新登录时自动清理重建脏 `edge-profile` 的逻辑；在空闲负载下单独重跑 `meeting` 回归确认 **13/13 全绿**；升版为 `meeting v0.1.1`（重建 VERSION.md SHA-256）。
3. *（若我已重启 WeLink PC 确认登录态）* 补验一次隔离实例 `chat` 增量幂等重跑，随后可停止临时隔离测试实例释放端口。

### 阶段二：落位离线缓存并产出正式 `Setup.exe`（零手打补丁）
1. 解压 `electron-builder-offline-cache.zip`，执行 `Install-ElectronBuilderCache.ps1` 并确认 3 个 `[OK] verified` 输出。
2. 在 `build_work\release-mPowerBot-intranet-2026.12.05.2\` 使用 `v0.12.11`（注入完整 330 文件 `bundled-offline/`）+ `v0.2.14-mpowerbot.4`（零手改 `stage-dsh.mjs`）：
   - 先跑 R04/F05 负向门禁（含新增的 `credentials.json` + `edge-profile/` 注入拒包验证）；
   - 正式合入 `email v0.2.1` + `welink v0.1.1` + `meeting v0.1.1` + 根级 `intranet-config.json`（`--release-id mPowerBot-intranet-2026.12.05.2`），解包复核零脏文件；
   - 跑壳 `npm ci`（确认 `node_modules\electron\dist\electron.exe` 存在）→ 原生 `npm run stage` → 系统 Node 执行 `npx electron-builder --win --x64 -p never`；
   - 将最终 `DeepSeek-Harness-mPowerBot-Setup-0.2.14-mpowerbot.4-win-x64.exe`、一体化 TGZ、`release-manifest.json`、`SHA256SUMS.txt` 归档至 `releases\mPowerBot-intranet-2026.12.05.2\`。

### 红线
- `source_code/` 冻结目录零修改；严禁代我安装 `Setup.exe`（出包完成后汇报路径、大小、SHA-256 与回归摘要，交由我本人以普通用户直接双击进行阶段三纯净从头测试）。
```
