# AGENTS.md — antigravity-hakimi-windows AI Agent 协作与安全规范

本项目（`ZhXiQi/antigravity-hakimi-windows`）是 [`cli117/antigravity-hakimi`](https://github.com/cli117/antigravity-hakimi) 的 **Windows（`x64` / `ARM64`）独立增强移植版**，零第三方 npm 依赖，基于本机只读官方 Antigravity（或 `-FetchLatest` 在线验签底包）构建独立隔离副本 `%LOCALAPPDATA%\AntigravityHakimi`。

---

## 1. 严格禁止事项（安全与防风控红线）

任何代码修改、脚本生成或重构**绝对禁止**违反以下红线：

1. **严禁修改官方原版 Antigravity 安装目录**
   - 严禁写入、修补、删除、重命名或强杀 `%LOCALAPPDATA%\Programs\Antigravity`、`C:\Program Files\Antigravity`、`C:\Program Files (x86)\Antigravity`、`.orig` 目录及指向它们的符号链接 / NTFS 目录联接。
   - 所有文件写入与进程管理必须经过 `assertNotOfficialAntigravityApp()`（JS）与 `Test-IsOfficialAntigravityPath`（PowerShell）守卫；`build-hakimi.ps1` 严禁将 `-AppDir` 指向 `-From` 源目录。
2. **严禁篡改提示词与拦截外发请求**
   - 严禁修改任何 System Prompt、子代理提示词、工具声明、标题提示词或会话正文。
   - 严禁在 `payload/` 中引入 `window.fetch`、`WebSocket.prototype.send`、`XMLHttpRequest.prototype.send`、`__JETSKI_LS_CLIENT_DECORATOR__` 等外发请求拦截或上下文窗口伪造钩子（由 `test/asar-and-guards.test.js` 的 `EXCLUDED_SYMBOLS` 强制扫描拦截）。
3. **严禁明文落盘凭据与破坏共享用户数据**
   - 多账号冷切换（`meter-account-cold-helper.js` / `meter-account-switcher.js`）仅允许通过 PowerShell P/Invoke 调用 `advapi32.dll` 在 Windows 凭据管理器中搬运 OAuth 凭据（兼容 `legacy` 与 `2.40+ antigravity-unified` 双槽位），严禁将 Token 写入磁盘文件、命令行参数或日志。
   - 严禁删除或破坏 `%USERPROFILE%\.gemini\antigravity\installation_id`、`antigravity_state.pbtxt` 及 `%APPDATA%\Antigravity` 下的历史对话数据库。
4. **严禁硬编码二进制偏移或破坏 `allowedTiers`**
   - PE64 地区解锁（`pe-utils.js` / `meter-region-unlock.js` / `meter-cli-unlock.js`）必须动态解析 PE32+ 节表与 Go `.gopclntab` 符号表，仅修补 `"free-tier"` 限制分支，严禁修改 `allowedTiers`；命中多处候选或特征缺失时必须 fail-closed 报错中止（仅在用户显式传 `-AllowMissingGate` 时跳过二进制补丁继续装配桌面增强）。
5. **严禁引入第三方 npm 运行时依赖**
   - 保持零 `node_modules` 依赖（内置纯 Node ASAR 引擎、`System.Drawing` 图标生成、`advapi32.dll` 凭据调用、脱离式冷切换/升级子进程仅使用 Node 内置模块）。
6. **Windows 脚本编码与换行规范**
   - 所有 `.ps1` 脚本（`build-hakimi.ps1`、`set-hakimi-icon.ps1`、`scripts/create-updater-shortcut.ps1`）**必须保留 UTF-8 BOM**，否则旧版 Windows PowerShell 5.1 会解析失败。
   - `install-hakimi.bat` **必须使用 CRLF (`\r\n`) 换行**，禁止在 `if (...)` 代码块内出现未转义括号 `)`，调用 `git -C` 时必须剥离 `%~dp0` 末尾反斜杠（使用 `%SCRIPT_DIR:~0,-1%`）。

---

## 2. 上游 macOS 仓库同步与更新规则

本仓库通过 `upstream-sync.json` 精确追踪已同步的上游 `cli117/antigravity-hakimi` 提交基线。每次用户要求检查或同步上游更新时，按以下标准流程执行：

1. **检查上游新提交**
   - 读取根目录 `upstream-sync.json` 中的 `baseCommit`。
   - 将 `https://github.com/cli117/antigravity-hakimi.git` 克隆到临时目录（如 `%TEMP%\hakimi-upstream-sync`，用完必须删除），执行 `git diff --stat <baseCommit>..HEAD` 查看全部变更文件。
2. **同步跨平台共享模块**
   - 运行 `node scripts/sync-shared.js --upstream <临时上游目录>`。
   - 该脚本会自动同步 `SHARED_FILES` 清单中的全部共享文件，对 `meter-renderer.js` 自动注入 Windows Shell 语言（`powershell`/`pwsh`/`ps1`/`cmd`/`bat`）与 Windows 界面文案，并自动将 `upstream-sync.json` 更新至最新上游 SHA。
   - 若上游新增了 `payload/dist/*.js` 文件，先检查其是否包含 `darwin` / `/Applications` / `Library/` 等 macOS 专属逻辑：若跨平台或已带 `platform !== 'darwin'` 守卫，将其加入 `scripts/sync-shared.js` 的 `SHARED_FILES` 与 `payload/dist/hakimi-asar-packer.js` 的 `PAYLOAD_FILES`。
3. **定向移植平台相关模块**
   - 检查上游对以下文件的 diff，并同步移植到对应的 Windows 模块：
     - `payload/dist/hakimi-asar-packer.js`（注入锚点、`PAYLOAD_FILES`、主进程/预加载/`menu.js` 钩子）
     - `payload/dist/modules-config.js`（模块状态检测 `inspectDiskModules` 与配置字段）
     - `payload/dist/meter-account-cold-helper.js` & `meter-account-switcher.js`（账号切换流程与状态字段）
     - `payload/dist/meter-region-unlock.js` & `meter-cli-unlock.js`（x86-64 / ARM64 指令模式）
4. **验证与清理**
   - 删除临时克隆目录，执行全部验证后方可提交（仅在用户明确要求时推送到远程）。

---

## 3. 必跑验证规则

- **任何代码修改后必跑全量单元测试**：
  ```powershell
  npm test
  ```
  （`pretest` 会自动执行 `node scripts/sync-shared.js --allow-standalone` 确保独立模式文件完整，随后运行 `test/*.test.js` 全套单测，包括 JS 语法、PowerShell AST、官方路径守卫、`EXCLUDED_SYMBOLS` 扫描、PE64 解锁、ASAR 打包、凭据冷切、图标与原子回滚。）
- **涉及打包、注入、解锁或脚本改动时，必跑沙盒试构建**：
  ```powershell
  pwsh -NoProfile -ExecutionPolicy Bypass -File .\build-hakimi.ps1 -StageOnly
  ```
  确认输出 `doctor` 全项通过且 `-StageOnly verification PASSED`（不触碰正式安装目录与用户配置）。

---

## 4. 核心文件速查

- `install-hakimi.bat`：双击一键安装/更新入口（自动 `git pull --ff-only` 后调用 `build-hakimi.ps1`）
- `build-hakimi.ps1` / `set-hakimi-icon.ps1`：Windows 主构建脚本（支持 `-StageOnly` / `-FetchLatest` / `-AllowMissingGate` / `-Icon`）与快速换图标脚本
- `scripts/sync-shared.js` & `upstream-sync.json`：上游共享模块同步器与基线记录
- `scripts/uninstall.js`：一键安全卸载（`npm run uninstall`，支持 `--dry-run`）
- `scripts/hakimi-win-cli.js`：CLI / VSCode 扩展多目标解锁与 Windows 计划任务管理
- `scripts/doctor.js`：只读健康诊断（`npm run doctor`）
- `payload/dist/pe-utils.js` & `meter-region-unlock.js` & `meter-cli-unlock.js`：PE64 解析、Electron Fuse/哈希同步、自适应地区解锁
- `payload/dist/asar-engine.js` & `hakimi-asar-packer.js`：官方路径守卫与 ASAR 重打包
- `payload/dist/meter-account-cold-helper.js` & `meter-account-switcher.js`：Windows 凭据管理器双槽位多账号冷切换
- `payload/dist/meter-shell-runner.js` & `meter-file-actions.js`：PowerShell/WT 代码块运行与资源管理器/编辑器右键打开
- `payload/dist/hakimi-icon-manager.js` & `hakimi-builder.js` & `hakimi-updater.js` & `hakimi-upgrade-helper.js`：图标生成、在线拉包验签与 `.prev` 原子冷替换升级
