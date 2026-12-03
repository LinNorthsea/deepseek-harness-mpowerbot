# mPowerBot 内网一体化集成 · 第二阶段开发与验收指令手册

**版本：** v1.0 ｜ **日期：** 2026-12-03  
**适用对象：** 内网集成 Agent（直接执行）、外网 Core / 桌面壳研发（版本对齐参考）  
**前置文档：**
- 《[DSH mPowerBot 桌面壳二开与内网连接器开发打包指导手册（v1.3）](./INTRANET_CONNECTOR_AND_BUILD_GUIDE.md)》
- 《mPowerBot 内网一体化集成 · 第一阶段盘点评估与第二轮决策记录（2026-12-03）》
- 《mPowerBot 内网一体化集成 · 第一阶段独立 Review 与第二阶段整改建议（2026-12-03）》

---

## 0. 外网新版基线与本轮闭环总览

针对第一阶段盘点报告与独立 Review 指出的 **R01–R09** 与 **C1–C10**，外网已完成所有 Core 与桌面壳侧的代码整改并发布新冻结基线。内网**禁止直接修改 `source_code/` 下的冻结源码目录**，直接引入以下两个新版本包即可：

| 组件 | 新冻结源码目录（追加放入 `source_code/`，不删旧版） | Git Tag / 来源 | 本次外网已关闭项 |
|---|---|---|---|
| **核心插件 Core** | `source_code/dsh-personal-assit-v0.12.8` | `v0.12.8`（PR #21） | **R01**（dingpan Embedding 三元组真预填）、**R04**（合包内容清洁门禁 + `tests/` 默认排除）、**R06**（内网受管模式 Python probe fail-closed 禁系统回退）、**R07 / P-02**（probe 瞬态失败保留历史连接回执）、**R09**（`release-manifest.json` + `--release-id`）、**Q10 / Q11**（手册 v1.3 参数与 Schema 对齐） |
| **二开桌面壳** | `source_code/deepseek-harness-mpowerbot-v0.2.14-mpowerbot.2` | `v0.2.14-mpowerbot.2`（`intranet` 分支） | **R03**（`build/installer.nsh` 移除全局 `taskkill /IM`，改为严格 `$INSTDIR` 路径限定的进程树清理与实例检测）、**R08 / Q7**（`test/intranet-hooks.test.mjs` 完整隔离 `DSH_HOME`/`DSH_INTRANET_ENV_PATH` 与跨平台 `path.resolve` 断言，Windows DSH 会话直跑全绿）、同步手册 v1.3 |

### 0.1 Review Findings（R01–R09）全量闭环分工表

| 编号 | 优先级 | 问题摘要 | 外网代码状态 | 内网第二阶段动作与出口标准 |
|---|---|---|---|---|
| **R01** | **P1** | Embedding 内网预置未接入向导 | ✅ `v0.12.8` 已接入 `effectiveDefaultEmbeddingSettings` | **S2 实测**：全新隔离实例启动向导，零模型确认 dingpan 三元组自动预填、仅需粘贴 Key；重启/升级不覆盖已保存配置 |
| **R02** | **P1** | 双开隔离未覆盖 Windows Task Scheduler | 内网归属 | **S1 实现 + S2 实测**：EMAIL 计划任务改用实例级命名空间 `\mPowerBot\instances\<instanceId>\email-collector` + Outlook COM 并发互斥；**严禁删除旧任务 `dsh-email-pipeline`** |
| **R03** | **P1** | 安装器仍按进程名全局 `taskkill /IM` | ✅ `v0.2.14-mpowerbot.2` 已改为严格 `$INSTDIR` 进程树清理 | **S5 实测**：同机另开一实例时，覆盖安装/卸载仅停止目标 `$INSTDIR` 进程树，绝不误杀其他 DSH / mPowerBot / OV 实例 |
| **R04** | **P1** | 合包脚本缺少内容清洁门禁 | ✅ `v0.12.8` 已内置 `scanConnectorDirectoryForRelease` | **S4 实测**：先做污染注入负向测试（确认报 `RELEASE_GATE_FAILED` 拒包），再出正式 TGZ 并解包复核无缓存/凭据/个人路径/`tests/` |
| **R05** | **P1** | Embedding 24h Key 过期与无人值守恢复 | 现有检查点/错误态已就位，待端到端实测 | **S3 实测**：构造过期 Key 场景，确认采集保留 RAW、索引失败不虚报全链路完成、更新 Key 后增量续跑不重采；核实企业 HTTP/HTTPS 策略 |
| **R06** | **P2** | Python probe 存在系统解释器回退 | ✅ `v0.12.8` 已在内网受管模式 fail-closed (`MANAGED_PYTHON_MISSING`) | **S2 核验**：核实受管底座 venv 与 `agent-python` 沙箱实际解释器路径，确认不调用系统 Python |
| **R07** | **P2** | Probe 异常清空连接回执（P-02） | ✅ `v0.12.8` 已保留 `accountLabel`/`scopeSummary`/`lastConnectedAt` | **S3 实测**：模拟 Outlook 不可用触发 probe 失败，确认回执不清空；恢复后正常续跑；onboarding 自动跳回（PR #20）不回退 |
| **R08** | **P2** | 壳单测受宿主环境与 Windows 路径影响（Q7） | ✅ `v0.2.14-mpowerbot.2` 已修复 + 新增 `installer.nsh` 回归断言 | **S2 实测**：直接在 Windows DSH 会话内跑 `npm run test:intranet` 一次性全绿（无需手动清环境变量） |
| **R09** | **P2** | 整机 Release 身份不完整 | ✅ `v0.12.8` 已生成包内与旁路 `release-manifest.json` | **S4 落实**：每次发包传唯一 `--release-id mPowerBot-intranet-YYYY.MM.DD.N`，整机归档含 Core/壳/连接器/DSH/配置哈希与门禁记录 |

---

## 1. 第二轮最终拍板决策（Q1–Q13）

以下决策已全部由项目负责人批准，第二阶段直接按此执行，**不得再向用户重复询问**：

| 编号 | 最终批准决策 |
|---|---|
| **Q1** | 以旧工作区 **EMAIL dev `v0.1.1`** 为唯一迁移基线；E2E 副本 `v0.1.0` 仅作为历史现场只读归档，不迁移、不删改。修正历史文档中“零差异”表述。 |
| **Q2** | 迁入根级 `connectors/email/` 并完成 C1–C5 清洁与 R02 改造后，版本号统一升至 **`v0.1.2`**（禁止同版本号对应不同分发内容）。 |
| **Q3** | 移除 `tests/run_tests.py` 中的个人绝对路径硬编码，改为通过 `--python <path>` 或目标实例配置显式定位受管 Python；`tests/` 仅用于开发测试，**默认不进入正式发布 TGZ**（`v0.12.8` 合包脚本已默认排除）。 |
| **Q4** | 删除 `dataset_id` 的个人工号/个人名称默认值；生产入口强制显式传入 `dataset_id`（不改变既有历史数据集身份命名规则）。 |
| **Q5** | 核验运行中 DSH 实例的**真实 Tool Registry** 后，按最小权限原则收敛 `allowedTools`，禁止仅凭经验或名称猜测删工具。 |
| **Q6** | P-01（Embedding Token 自动刷新）本轮暂缓，采用用户直接粘贴 Key；P-02（R07）已在 `v0.12.8` 修复，同步新版冻结目录即可。 |
| **Q7** | 壳单测缺陷（R08）已在 `v0.2.14-mpowerbot.2` 修复，同步新版冻结目录即可。 |
| **Q8** | **严禁删除**现有计划任务 `dsh-email-pipeline`；按 R02 实现实例级 Task Scheduler 命名空间，确保日常实例、E2E 与测试实例互不覆盖。 |
| **Q9** | 历史 E2E 43 封邮件、数据库、日志及 `.backups` 永久只读保留，**禁止修改、删除或重跑 43 封全量 VL 抽取**。 |
| **Q10** | 采用合包脚本实参 `--base-tgz` / `--connectors-dir` / `--out`（`v0.12.8` 同时兼容 `--base` / `--connectors` 别名及 `--release-id`），两仓库手册已同步至 v1.3。 |
| **Q11** | 连接器配置 Schema 以实际代码为准（`fields[].type: "secret"` + Core 凭据隔离），两仓库手册已同步至 v1.3；EMAIL 走本机 Outlook COM 无需独立 secret 字段。 |
| **Q12** | `noProxyHosts` 保留回环 + 经验证的必要企业内部域（如 `*.huawei.com`）；`updateUrl` 留空 `""`；不盲目全局绕过企业代理；镜像 HTTP / `trusted-host` 遵循企业安全策略。 |
| **Q13** | 联调直接复用现有已运行的 LLM / VL 网关与端口；夜间 Compile 窗口、RPM 与 `maxNightTokens` 参数待最新 Compile 专项压测结果另行定案。 |

### 1.1 根级唯一真源：`intranet-config.json`（批准版）

在一体化集成工作区根目录创建 `<workspace>/intranet-config.json`（**严禁写入任何 API Key 或密码**）：

```json
{
  "schema": 1,
  "npmRegistry": "http://mirrors.tools.huawei.com/npm/",
  "pipIndexUrl": "https://mirrors.tools.huawei.com/pypi/simple",
  "pipTrustedHost": "mirrors.tools.huawei.com",
  "pipCertPath": "",
  "noProxyHosts": [
    "127.0.0.1",
    "localhost",
    "::1",
    "*.local",
    "*.huawei.com"
  ],
  "disableGithubUpdate": true,
  "updateUrl": "",
  "defaultEmbeddingEndpoint": "http://dingpan.digitalpower.huawei.com/MaasPlatform/v1",
  "defaultEmbeddingModel": "Qwen3-Embedding-4B",
  "defaultEmbeddingDimension": 2560
}
```

> **安全核对提示（R05）：** `defaultEmbeddingEndpoint` 当前为 `http://`。在 S2/S3 联调时顺带核实企业网关是否提供同域 `https://` 端点及证书是否受 Windows 信任；若存在可用 `https://` 端点则记录建议，切勿擅自架设代理转发。

---

## 2. 内网执行铁律与红线（不可逾越）

1. **严禁触碰 `hw-llm-adapter`：** 禁止下载、克隆、安装、配置或复刻 `hw-llm-adapter`。只复用本机/内网已批准的既有模型服务与端口。
2. **用户自装 E2E 插件：** 涉及生产/E2E 实例启动或向正式环境安装插件的操作，必须由用户本人执行；Agent 仅准备命令、检查脚本与验收清单，不得越权代装。
3. **冻结源码只读铁律：** `source_code/dsh-personal-assit-v0.12.7`、`v0.12.8` 与 `source_code/deepseek-harness-mpowerbot-v0.2.14-mpowerbot.1`、`v0.2.14-mpowerbot.2` 为永久只读归档目录。
   - **禁止删除旧版本目录**；
   - **禁止直接在 `source_code/` 目录内做源码修改、写测试脏文件或长期滞留构建产物**；
   - 执行 `npm ci` / `stage-dsh.mjs` / `npm run dist` 优先拷贝到派生构建目录（如 `build_work/<releaseId>/shell/`）进行，保持 `source_code/` 原始目录绝对洁净。
4. **历史现场只读保护：** 不得删除、重置或覆盖历史 43 封邮件 E2E 数据库、原始证据、`.backups` 及历史计划任务 `dsh-email-pipeline`；**禁止重跑 43 封全量 VL 抽取**（S3 仅使用 3–5 封新邮件小样本）。

---

## 3. 工作区标准目录结构

```text
<intranet-workspace>/
├── source_code/                                      # 永久只读冻结归档（只追加，不删旧版，不修改）
│   ├── dsh-personal-assit-v0.12.7/                   # 历史保留
│   ├── dsh-personal-assit-v0.12.8/                   # ★ 本轮 Core 基线
│   ├── deepseek-harness-mpowerbot-v0.2.14-mpowerbot.1/  # 历史保留
│   └── deepseek-harness-mpowerbot-v0.2.14-mpowerbot.2/  # ★ 本轮桌面壳基线
├── intranet-config.json                              # 根级唯一真源（严禁含凭据）
├── connectors/
│   └── email/                                        # ★ EMAIL 连接器 v0.1.2 源码真源
├── build_work/                                       # 派生构建工作目录（可随时清空重建，不污染 source_code）
└── releases/
    └── mPowerBot-intranet-YYYY.MM.DD.N/              # 每次发包独立归档目录
        ├── dsh-personal-knowledge-intranet-*.tgz
        ├── dsh-personal-knowledge-intranet-*.tgz.manifest.json
        ├── DeepSeek-Harness-mPowerBot-Setup-0.2.14-mpowerbot.2-win-x64.exe
        ├── SHA256SUMS.txt
        └── acceptance-report.md
```

---

## 4. 第二阶段分步执行计划（S1 → S5）

> **推进纪律：** 每个阶段必须达到对应的**出口门禁**并产出可验证证据后，方可宣告该阶段完成；禁止用“代码已看”或“旧版跑过”替代当前阶段的实测证据。

### 阶段 S1：EMAIL 连接器清洁迁移至 `connectors/email/`（升版 `v0.1.2`）

**目标：** 从 dev `v0.1.1` 清洁迁入 `connectors/email/`，关闭 **C1–C5** 与 **R02**，形成可复用、可审计的干净连接器源码。

1. **清洁拷贝（C1 / C2）：**
   - 仅从 dev `v0.1.1` 迁移源码至 `<workspace>/connectors/email/`；不以 E2E `v0.1.0` 为基线。
   - 彻底清除所有 `__pycache__/`、`*.pyc`、`.backups/`、本地日志、`config.local.json`、`connection.json` 及运行缓存。
   - 确认所有 `.ps1` 文件保持 **UTF-8 with BOM (`EF BB BF`)**（防止中文路径/邮件主题在 Windows PowerShell 5.1 下乱码）。
2. **源码整改（C3 / C4）：**
   - **C3：** 改造 `tests/run_tests.py`，删除个人绝对路径硬编码，支持 `--python <managed-python-exe>` 或读取目标实例的 `storage-pointer.json` 自动定位受管 Python。
   - **C4：** 删除脚本中个人 `dataset_id` 默认值，未显式传入时 fail-closed 报错提示。
3. **版本升级与清单重建（Q2 / C5）：**
   - 将 `connector.json` 版本号升为 **`0.1.2`**。
   - 清理完成后重建 `VERSION.md`、文件清单、SHA-256 校验值与第三方 vendored 依赖清单（含名称、版本、许可证、来源）。
4. **R02 实施：Windows Task Scheduler 实例级命名空间 + Outlook COM 并发互斥：**
   - **实例 ID 计算规则：** 读取 `MPB_CONNECTOR_STATE_DIR` / `DSH_HOME`（规范化绝对路径，统一小写、去尾斜杠），计算 SHA-256 取前 12 位 hex 作为 `<instanceId>`。
   - **计划任务路径规范：**
     - TaskPath：`\mPowerBot\instances\<instanceId>\`
     - TaskName：`email-collector`
     - 完整任务名：`\mPowerBot\instances\<instanceId>\email-collector`
     - 注册脚本支持传入 `-InstanceId`（缺省自动由当前 `DSH_HOME` / `MPB_CONNECTOR_STATE_DIR` 推导），卸载/清理测试任务时**严格按当前 `<instanceId>` 删除**，绝不触碰根目录旧任务 `dsh-email-pipeline` 或其他实例目录。
   - **Outlook COM 同账户互斥：** 在采集入口增加用户会话级互斥锁（如 Windows Named Mutex `Local\mPowerBot-OutlookCOM-<accountHash>` 或 `MPB_CONNECTOR_STATE_DIR` 外置锁文件 + PID 存活检查），当同账户另一采集进程仍在运行且超过宽限时间时，优雅跳过并写入结构化日志（不报错破坏状态机）。
   - **Setup SKILL 同步：** 更新 `skills/connector-setup/SKILL.md`，确保引导用户注册计划任务时使用新的实例级命名空间。
5. **零模型故障注入回归：**
   - 使用受管 Python 运行 S6 故障注入套件（14/14 全部通过）+ 新增 R02 命名空间隔离与并发锁单测。

**S1 出口门禁：**
- [ ] `connectors/email/` 为 `v0.1.2`，零缓存/零个人路径/零个人 `dataset_id` 默认值，`VERSION.md` 哈希逐文件吻合。
- [ ] R02 实例级计划任务注册/查询/清理在两套不同 `DSH_HOME` 下互不覆盖，旧任务 `dsh-email-pipeline` 完好无损。
- [ ] 零模型故障注入套件全部 PASS。

---

### 阶段 S2：吸收外网新基线 + 内网运行时隔离联调

**目标：** 验证 `v0.12.8` + `v0.2.14-mpowerbot.2` 在内网 Windows 环境下的单测、双开隔离、Embedding 预填（R01）、受管 Python（R06）及真实 Tool Registry（C6）。

1. **新基线落位：**
   - 确认 `source_code/dsh-personal-assit-v0.12.8/` 与 `source_code/deepseek-harness-mpowerbot-v0.2.14-mpowerbot.2/` 已就位且未删旧目录。
   - 创建根级 `<workspace>/intranet-config.json`（使用 1.1 节批准版）。
2. **验收 R08（桌面壳自检单测）：**
   - 直接在当前 Windows DSH 会话中执行（**不要手动清 `DSH_HOME`**）：
     ```powershell
     cd <workspace>\source_code\deepseek-harness-mpowerbot-v0.2.14-mpowerbot.2
     npm run test:intranet
     ```
   - 期望：全部测试一次性 PASS（含 `intranet-config`、agent-python shim、跨平台 `DSH_HOME`、`installer.nsh` 严格 `$INSTDIR` 断言）。
3. **派生构建目录准备：**
   - 拷贝 `source_code/deepseek-harness-mpowerbot-v0.2.14-mpowerbot.2` 到 `build_work/s2-shell/`（禁止在冻结目录内 `npm ci`）。
   - 拷贝根级 `intranet-config.json` 到 `build_work/s2-shell/intranet-config.json`。
   - 用内网源安装壳依赖：
     ```powershell
     cd <workspace>\build_work\s2-shell
     npm ci --registry=http://mirrors.tools.huawei.com/npm/
     ```
4. **验收 R01（Embedding 预填，零模型消耗）+ 双开隔离：**
   - 使用隔离环境变量启动测试实例（绝不触碰默认 `%USERPROFILE%\.dsh` 与历史 E2E）：
     ```powershell
     $env:DSH_HOME = "C:\tmp\mpb-s2-test\dsh-home"
     $env:DSH_DESKTOP_USER_DATA = "C:\tmp\mpb-s2-test\user-data"
     $env:DSH_INTRANET_ENV_PATH = "<workspace>\intranet-config.json"
     npm start
     ```
   - 检查项：
     1. 全新实例首次打开个人知识助手向导，确认 Embedding 三元组已自动预填：
        - Endpoint：`http://dingpan.digitalpower.huawei.com/MaasPlatform/v1`
        - Model：`Qwen3-Embedding-4B`
        - Dimension：`2560`
        - 用户**仅需粘贴 API Key** 即可保存。
     2. 保存配置并重启该测试实例，确认用户已保存配置（含手动修改值）**不被默认值覆盖**。
     3. 检查测试实例的进程、端口、`<dataRoot>\env\python\venv`（受管底座）与 `<dataRoot>\env\agent-python\venv`（Agent 沙箱）路径，确认绝不指向系统 Python 且互不混用（R06）。
     4. 确认宿主日常 DSH、E2E 现场、用户 `~/.npmrc` 与 `pip.ini` 零改动。
5. **验收 C6 / Q5（真实 Tool Registry 核验）：**
   - 在运行中的测试实例内查询 DSH 实际注册的 Tool 名称列表，对照 `connectors/email/skills/connector-setup/SKILL.md` 的 `allowedTools`，按**最小权限原则**收敛并更新 `connectors/email/`（同时更新 `VERSION.md` 哈希）。

**S2 出口门禁：**
- [ ] `npm run test:intranet` 在 DSH 会话内一次性全绿（R08 关闭）。
- [ ] R01 零模型 UI 检查通过：三元组自动预填，重启不覆盖。
- [ ] 双开隔离实测通过：目录、端口、计划任务、全局 npm/pip 零污染。
- [ ] C6 `allowedTools` 已基于真实 Tool Registry 完成收敛。

---

### 阶段 S3：EMAIL 3–5 封新邮件小样本 E2E 与异常恢复实测

**目标：** 在隔离测试实例内跑通首次连接引导、3–5 封真实新邮件全链路、R07（P-02）与 R05（24h Key 过期恢复）。**严禁重跑 43 封全量邮件。**

1. **首次 Onboarding 自动跳回（PR #20）：**
   - 在隔离实例（连接 `connectors/email/` v0.1.2）点击 EMAIL 的「启动连接引导（Skill 对话）」。
   - 按引导完成实例级计划任务注册、3–5 封限定窗口试跑与连接回执写入。
   - 验证：Skill 会话空闲并写回执后，UI **自动跳回个人知识助手面板**，EMAIL 显示为「已连接」，Pipeline 自动启用且不覆盖旧任务 `dsh-email-pipeline`。
2. **3–5 封新邮件业务闭环 + 去重验证：**
   - 跑完 `collect → extract → intake → OV 索引 → 语义召回`，抽检证据锚点与召回相关度。
   - 重跑一次相同窗口采集，验证增量去重生效（0 重复入库，不破坏 `sourceId / externalId / unit_id` 历史规则）。
3. **验收 R07（P-02，Outlook 瞬态不可用）：**
   - 模拟 Outlook 暂不可用（如临时关闭 Outlook 或注入 probe 失败），触发一次 `probe()`。
   - 验证：`connection.json` 状态变为 `error` 且 Pipeline 暂停，但原有 `accountLabel`、`scopeSummary` 与 `lastConnectedAt` **完整保留未被清空**。
   - 恢复 Outlook 后重新探测，验证恢复 `connected` 并正常续跑。
4. **验收 R05（Embedding 24h Key 过期与恢复）：**
   - 将测试实例 Embedding Key 临时替换为无效/过期 Key，触发一次增量采集与入库/索引。
   - 逐项核对：
     - [ ] 采集已完成的 RAW 原始数据与待处理队列完整保留；
     - [ ] 索引失败时清晰报 Embedding 认证异常、停止无效重试、**不虚报全链路完成**；
     - [ ] 夜间 Compile 遇到认证异常时保留进度与检查点进入暂停状态；
     - [ ] 换回有效 Key 后，无需重采即可恢复待处理索引与夜间任务。
   - 顺带记录 dingpan 网关是否提供 `https://` 端点及证书情况。

**S3 出口门禁：**
- [ ] PR #20 onboarding 自动跳回 + 3–5 封新邮件全链路 + 增量去重全部通过。
- [ ] R07（P-02）瞬态故障回执保留与恢复通过。
- [ ] R05 过期 Key 保护、诊断与换 Key 续跑通过。

---

### 阶段 S4：一体化发包（Release Gate + Release Manifest + 免管理员 Setup.exe）

**目标：** 产出带完整可追溯 Release Manifest 的首个候选安装包（TGZ + Setup.exe）。

1. **R04 污染注入负向门禁测试（必做）：**
   - 复制 `connectors/email/` 到临时目录 `build_work/dirty-gate-test/email/`，人为放入 `__pycache__/foo.pyc` 和 `config.local.json`。
   - 运行 `pack-intranet-release.mjs` 指向该临时目录，**确认脚本以非零退出码拒绝合包并明确打印 `RELEASE_GATE_FAILED`**。
2. **打核心插件基础 TGZ（在派生目录执行，不污染 `source_code/`）：**
   - 拷贝 `source_code/dsh-personal-assit-v0.12.8` 至 `build_work/<releaseId>/core/`，执行 `npm run build:client && npm pack` 生成基础 TGZ。
3. **执行一体化合包（带唯一 `--release-id`）：**
   ```powershell
   $RELEASE_ID = "mPowerBot-intranet-2026.12.XX.1"
   node build_work\$RELEASE_ID\core\scripts\pack-intranet-release.mjs `
     --base-tgz build_work\$RELEASE_ID\core\dsh-personal-knowledge-0.12.8.tgz `
     --connectors-dir connectors `
     --defaults intranet-config.json `
     --release-id $RELEASE_ID `
     --out releases\$RELEASE_ID\dsh-personal-knowledge-intranet-$RELEASE_ID.tgz
   ```
   - **解包复核：** 解压产物 TGZ 到临时目录检查：
     - 确认不存在 `tests/`、`__pycache__`、`*.pyc`、`.git`、`.backups`、`config.local.json`、`connection.json` 及任何个人路径/凭据；
     - 确认存在 `package/bundled-connectors/release-manifest.json` 且与旁路 `.tgz.manifest.json` 哈希一致。
4. **组装二开桌面壳并打免管理员 EXE：**
   - 拷贝 `source_code/deepseek-harness-mpowerbot-v0.2.14-mpowerbot.2` 至 `build_work/<releaseId>/shell/`。
   - 复制根级 `intranet-config.json` 至 `build_work/<releaseId>/shell/intranet-config.json`。
   - 配置 `MPOWERBOT_TGZ=<abs-path-to-intranet-tgz>` 并执行：
     ```powershell
     cd build_work\$RELEASE_ID\shell
     npm ci --registry=http://mirrors.tools.huawei.com/npm/
     npm run stage
     npm run dist
     ```
   - 将生成的 `DeepSeek-Harness-mPowerBot-Setup-0.2.14-mpowerbot.2-win-x64.exe` 归档至 `releases/<releaseId>/`，补全整机 `release-manifest.json`（登记 Core/壳版本与 commit、EMAIL v0.1.2 哈希、实际 staged DSH 版本、配置哈希、TGZ/EXE SHA-256、门禁与测试摘要）及 `SHA256SUMS.txt`。

**S4 出口门禁：**
- [ ] 污染注入负向门禁测试通过（R04 关闭）。
- [ ] 正式 TGZ 解包复核零污染、无 `tests/`、无凭据。
- [ ] `releases/<releaseId>/` 归档齐全，Release Manifest 与实际产物哈希 100% 一致（R09 关闭）。

---

### 阶段 S5：纯净办公机安装 + 真实办公环境 + 覆盖升级闭环验收

**目标：** 面向普通内网工程师完成“安装闭环 + 业务闭环 + 维护闭环”最终放行验收。

1. **Windows Sandbox 纯净首次安装（无系统 Node/Python、免管理员）：**
   - 无需 UAC 提权完成安装；启动后个人知识助手面板自动出现；Embedding 三元组自动预填；检查受管 Python 与 Agent 沙箱路径与代理配置隔离；确认不向未批准外网发起请求。
2. **真实办公机（含企业 Outlook 登录态）业务验收：**
   - **由用户本人操作安装与启动**；验证一键 onboarding、真实邮件采集/抽取/索引/召回、以及**关闭桌面壳窗口后计划任务采集与后续入库行为**（明确是否需要托盘常驻并写入用户使用说明）。
3. **R03 覆盖升级与跨实例不误杀验收：**
   - 在同一台机器上保持另一套 DSH / mPowerBot 开发实例运行（不同安装目录），对测试目标 `$INSTDIR` 执行覆盖安装与卸载测试。
   - 验证：
     - [ ] 安装器**仅停止目标 `$INSTDIR` 进程树**，另一运行实例及受管 OV/Agent 进程安然无恙（R03 关闭）；
     - [ ] 覆盖升级后，用户对话历史、配置文件、Embedding Key、OV 知识库、Wiki、采集状态及实例级计划任务 100% 完整保留。

**S5 出口门禁：**
- [ ] 独立 Review 第 7 章（7.1 安装初始化 / 7.2 连接器与调度 / 7.3 异常恢复 / 7.4 发布与升级）全部打钩留证。
- [ ] 输出 `releases/<releaseId>/acceptance-report.md`，具备 EMAIL 首版内网发包放行条件。

---

## 附录：给内网 Agent 的第二阶段启动提示词（可直接复制发送）

```text
请启动 mPowerBot 内网一体化集成【第二阶段】开发与验证。

本次已同步两个外网新冻结源码包（已追加放入 source_code/，旧版保留不动）：
1. source_code/dsh-personal-assit-v0.12.8（PR #21，已修复 R01/R04/R06/R07/R09 及手册 v1.3）
2. source_code/deepseek-harness-mpowerbot-v0.2.14-mpowerbot.2（已修复 R03/R08 并同步手册 v1.3）

请先完整阅读以下两份文档再动手：
- source_code/dsh-personal-assit-v0.12.8/docs/DSH_mPowerBot_Intranet_Phase2_Handover_Directive_v1.0.md
- source_code/dsh-personal-assit-v0.12.8/docs/DSH_mPowerBot_Desktop_Fork_Intranet_Connector_Guide_v1.0.md

执行约束（全部已拍板，无需再次向我确认 Q1–Q13）：
1. 严格按指令手册第 4 章 S1 → S2 → S3 → S4 → S5 顺序推进，每完成一个阶段先汇总门禁证据向我汇报，再进入下一阶段。
2. 铁律不可违背：
   - 严禁修改或删除 source_code/ 下任何冻结目录（构建/npm ci 一律在 build_work/ 派生目录执行）；
   - 严禁安装/克隆/复刻 hw-llm-adapter；
   - 严禁修改、删除或重跑历史 43 封邮件 E2E 现场、.backups 及历史计划任务 dsh-email-pipeline；
   - E2E/正式环境安装操作请整理清晰步骤交由我本人执行，不要代装。
3. 先从 S1（EMAIL dev v0.1.1 清洁迁入 connectors/email/ 升 v0.1.2 + R02 计划任务实例级隔离 + 零模型故障注入回归）和 S2 前半段（在当前 DSH 会话直跑 v0.2.14-mpowerbot.2 的 npm run test:intranet 验收 R08）开始，完成后输出 S1 验收证据报告。
```
