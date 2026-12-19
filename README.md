# antigravity-hakimi-windows（哈基米 · Windows 版）

> 面向 **Windows 10 / 11（`x64` / `ARM64`）** 的独立增强版 Google Antigravity 桌面客户端与 CLI 工具套件。
> 基于本机只读官方 Antigravity（或通过 `-FetchLatest` 从官方更新源拉取并验签）构建独立隔离副本 **`%LOCALAPPDATA%\AntigravityHakimi`**，与官方客户端共享 Google 登录态、历史对话与设置，同时**严格保持官方安装目录只读不改**。
>
> 本项目仓库**不包含任何 Google 二进制文件**，构建时才从本机只读官方安装或官方更新源获取。

---

## 核心特性

1. **PE64（`x86-64` / `ARM64`）自适应账号地区解锁 & Electron Fuse 同步**
   - [`payload/dist/pe-utils.js`](payload/dist/pe-utils.js) 与 [`payload/dist/meter-region-unlock.js`](payload/dist/meter-region-unlock.js) 动态解析 Windows PE32+ `.text` 与 Go `.gopclntab`（`0xFFFFFFF1` / `0xFFFFFFF0`）符号表，定位 `authclient.checkFreeTierEligibility`（1.5.28+）或 `authclient.ValidateAndOnboardAccount`，自适应匹配 `"free-tier"` 限制分支并写入无条件跳转，不依赖写死 SHA-256 或固定偏移，且严格保护 `allowedTiers`（异常即 fail-closed）。
   - 自动同步隔离副本 `Antigravity.exe` 内嵌 UTF-8 / UTF-16LE `ElectronAsarIntegrity` 摘要，并关闭副本上的 `EnableEmbeddedAsarIntegrityValidation` Fuse（索引 4），确保重打包后的 `resources\app.asar` 稳定启动。
   - 同步支持 **`agy.exe` CLI** 与 **Google Antigravity VSCode 扩展后端（`~/.gemini/bin/agy.exe`）** 解锁、SHA-256 校验备份/还原以及 Windows 计划任务自动重打（`scripts/hakimi-win-cli.js`）。

2. **全量简体中文界面 & Markdown 单波浪线修复**
   - 预加载注入全量简体中文词库（`payload/dist/i18n/zh-CN.json`）与 DOM 翻译运行时（`i18n-runtime.js`），严格限定于本地 Electron 渲染层，不触碰聊天正文、代码块或外发请求，支持随时切回英文。
   - 修复 `remark-gfm` 单波浪线（`singleTilde: false`），避免数值范围或路径中的单 `~` 被误渲染为删除线。

3. **Context Meter 监控条、模型额度卡片、Effort 速切、快捷键与拼车占比**
   - 顶栏悬浮胶囊实时展示上下文 Token 占用、输入/输出速率、缓存命中率告警、`/compact` 快捷压缩按钮与纯 Token 历史热力图。
   - 左下角独立停靠模型额度卡片：实时展示本周 / 5 小时额度、Effort 思考档位速切、自定义全局快捷键、原生模型列表显示/隐藏管理与按需开启的 **拼车本机周期占比**。

4. **Windows 凭据管理器多账号冷切换（零明文落盘）**
   - [`payload/dist/meter-account-cold-helper.js`](payload/dist/meter-account-cold-helper.js)（零外部相对依赖脱离式进程）+ [`payload/dist/meter-account-switcher.js`](payload/dist/meter-account-switcher.js) 通过 PowerShell P/Invoke 调用 `advapi32.dll`（`CredReadW` / `CredWriteW` / `CredDeleteW`），兼容 `go-keyring` 的 `gemini:antigravity` 通用凭据格式。
   - 支持跨号防错配检测（`keychainLiveMismatch`）、`agy.exe` 并发拦截、零存活退出屏障、账号局部残留清理与引导状态还原，同时保留 `installation_id` 与共享历史对话。

5. **Windows 原生桌面交互增强**
   - **Shell 代码块一键 `▶ 运行`**（[`meter-shell-runner.js`](payload/dist/meter-shell-runner.js)）：支持 `powershell` / `pwsh` / `ps1` / `cmd` / `bat` / `bash` / `sh` 代码块，自动按会话对齐工作区 `cwd`，支持 `taskkill /T /F` 彻底停止进程树；检测到会重启宿主的命令或 `Shift + 点击` 时自动在独立 **Windows Terminal** / **PowerShell** 窗口执行。
   - **文件路径右键定位与打开**（[`meter-file-actions.js`](payload/dist/meter-file-actions.js)）：支持 `C:\...`、`file:///C:/...#L:C` 与相对路径，支持 **在文件资源管理器中显示**、**打开方式**（自动探测 VS Code / Cursor / Windsurf / Trae / Sublime Text / Notepad++ / Windows Terminal / PowerShell / CMD 并支持行号列号跳转，自动拦截 `.exe`/`.ps1`/`.bat` 等可执行文件默认打开防误触）以及 **复制文件对象到剪贴板**。
   - **自定义 HTTP 代理**（[`hakimi-network.js`](payload/dist/hakimi-network.js)）、**防休眠增强**（[`hakimi-power-save.js`](payload/dist/hakimi-power-save.js)）与 **Remote SSH 远端自动解锁**（[`meter-ssh.js`](payload/dist/meter-ssh.js)，支持 Linux ELF64 `x86-64`/`arm64` 与 macOS `Darwin`）。

6. **应用图标自定义 & 免装原版在线拉包**
   - [`hakimi-icon-manager.js`](payload/dist/hakimi-icon-manager.js)：基于 Windows 内置 `System.Drawing` 生成多尺寸 PNG-in-ICO（`.ico`）与 `512x512` `icon.png`，支持圆角遮罩/原图切换、实时预览、快捷方式图标刷新与默认图标还原。
   - [`hakimi-builder.js`](payload/dist/hakimi-builder.js) + [`hakimi-updater.js`](payload/dist/hakimi-updater.js) + [`hakimi-upgrade-helper.js`](payload/dist/hakimi-upgrade-helper.js)：支持 `-FetchLatest` 在线拉取官方 `latest.yml` 安装包（SHA-512 + Google LLC Authenticode 验签 + 单槽位 `clean-base` 缓存，`.zip` 原生解压、NSIS `.exe` 需本机安装 7-Zip），以及带 `.prev` 自动回滚的同盘原子冷替换。

---

## 安全与防风控红线

- **严禁修改官方原版 Antigravity**：JS 与 PowerShell 双层守卫强制拦截 `%LOCALAPPDATA%\Programs\Antigravity`、`C:\Program Files\Antigravity`、`.orig`、指向它们的符号链接/目录联接以及 `-From` 源目录本身。
- **零提示词与零外发请求篡改**：不修改任何 System Prompt、子代理提示词、工具声明或标题提示词；不包含任何 `window.fetch` / `WebSocket` / `XMLHttpRequest` / `__JETSKI_LS_CLIENT_DECORATOR__` 拦截钩子（单测强制扫描）。
- **零明文凭据落盘**：多账号快照仅存放在 Windows 系统凭据管理器中，不修改 `installation_id`、`antigravity_state.pbtxt` 或历史对话数据库。

---

## 快速使用

环境要求：Windows 10 / 11（`x64` / `ARM64`），**Node.js `>= 22.4.0`**，PowerShell 5.1+ 或 PowerShell 7。

### 1. 一键安装或升级（最简单）
- 直接在文件资源管理器**双击 [`install-hakimi.bat`](install-hakimi.bat)**（或先运行 `npm run shortcut:updater` 在桌面生成「更新哈基米」图标，以后直接双击桌面图标即可）：
  - 启动后若当前目录为 Git 仓库，会自动尝试执行 `git pull --ff-only` 拉取最新脚本代码（断网或有本地修改时自动跳过并沿用本地代码）；
  - 随后自动调用 `build-hakimi.ps1` 同步本机官方 Antigravity 客户端、重新注入增强模块并启动 `哈基米`。
- 或在外部 PowerShell 终端运行：

```powershell
# 先做安全沙盒试构建验证（仅在 %TEMP% 构建并跑 doctor 校验，不改动本机目录与配置）
pwsh -NoProfile -ExecutionPolicy Bypass -File .\build-hakimi.ps1 -StageOnly

# 正式一键构建并安装到 %LOCALAPPDATA%\AntigravityHakimi（含桌面/开始菜单 哈基米 快捷方式）
pwsh -NoProfile -ExecutionPolicy Bypass -File .\build-hakimi.ps1

# 免预先安装原版：直接从官方更新源拉取、验签并构建（断网自动回退本机官方源）
pwsh -NoProfile -ExecutionPolicy Bypass -File .\build-hakimi.ps1 -FetchLatest

# 指定自定义图标构建
pwsh -NoProfile -ExecutionPolicy Bypass -File .\build-hakimi.ps1 -Icon "C:\path\to\icon.png"
```
> 若电脑只有自带的 Windows PowerShell 5.1，将命令里的 `pwsh` 替换为 `powershell` 即可。

### 2. 更换 / 还原应用图标
```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\set-hakimi-icon.ps1 "C:\path\to\new-icon.png" -Restart
pwsh -NoProfile -ExecutionPolicy Bypass -File .\set-hakimi-icon.ps1 -Restore -Restart
```

### 3. 解锁 `agy.exe` CLI / VSCode 扩展后端 / 计划任务自动重打
```powershell
npm run unlock:cli
npm run unlock:vscode

# 多目标统一管理
node scripts/hakimi-win-cli.js status
node scripts/hakimi-win-cli.js patch
node scripts/hakimi-win-cli.js restore
node scripts/hakimi-win-cli.js install-task --interval-minutes 10
node scripts/hakimi-win-cli.js task-status
node scripts/hakimi-win-cli.js uninstall-task
```

### 4. 健康诊断、测试与卸载
```powershell
npm run doctor
npm test
```
- **一键卸载**（安全移除独立副本、历史备份与快捷方式，保留官方原版与共享历史对话）：
  ```powershell
  npm run uninstall -- --dry-run   # 仅预览将被清理的项
  npm run uninstall                # 执行卸载
  ```

---

## 构建参数说明

```text
build-hakimi.ps1 [选项]
  -StageOnly              仅在 %TEMP% 试构建并跑 doctor 校验，不写入目标目录与用户配置
  -Local                  使用本机只读官方 Antigravity 目录（默认）
  -FetchLatest            从官方更新源下载、SHA-512 & Google 验签并解包（单槽位缓存，断网回退本机）
  -From <path>            显式指定只读官方 Antigravity 安装目录
  -AppDir <path>          指定输出目录（默认 %LOCALAPPDATA%\AntigravityHakimi；严禁指向官方目录）
  -Icon <path>            指定本地图片作为应用图标（支持 PNG/JPG/BMP/GIF/ICO）
  -RawIcon                配合 -Icon 使用，不自动添加圆角遮罩
  -DefaultIcon            覆盖旧副本时强制恢复为官方默认图标
  -NoRestart              构建完成后不自动启动 哈基米
  -NoCli                  跳过本机 agy.exe CLI 地区解锁
  -NoOverwrite            目标目录已存在时报错退出而不覆盖
  -NoShortcut             不创建桌面 / 开始菜单快捷方式
  -AllowMissingGate       地区解锁特征不匹配时降级放行，继续安装汉化/监控/多账号等桌面增强
  -CliOnly                仅解锁本机 agy.exe CLI
  -CliBin <path>          显式指定 agy.exe 路径
  -ClientLang <zh-CN|en>  初始化桌面端界面语言（默认 zh-CN）
```

---

## 目录结构

- `install-hakimi.bat`：双击一键安装/更新入口（自动尝试 `git pull --ff-only` 拉取最新代码后调用 `build-hakimi.ps1`）
- `build-hakimi.ps1` / `set-hakimi-icon.ps1`：Windows 主构建脚本与快速换图标脚本
- `scripts/create-updater-shortcut.ps1`：在桌面生成带图标的「更新哈基米」快捷方式（`npm run shortcut:updater`）
- `scripts/uninstall.js`：一键安全卸载脚本（`npm run uninstall`）
- `payload/dist/`：注入客户端的核心运行时模块（PE64 地区解锁、Electron Fuse/ASAR 打包、Windows 凭据管理器冷切、PowerShell 代码块运行、Explorer 文件右键、图标管理、双源更新器、Context Meter、Remote SSH、简体中文词库与运行时）
- `scripts/`：CLI 工具集（`pack-hakimi-asar.js`、`region-unlock.js`、`cli-unlock.js`、`vscode-unlock.js`、`hakimi-win-cli.js`、`fetch-official.js`、`build-win-icon.js`、`replace-asar-icon.js`、`doctor.js`、`sync-shared.js`）
- `test/`：自动化单元测试套件（PE64 解锁与 Fuse 修补、ASAR 打包与安全红线守卫、Windows 凭据冷切、PowerShell 代码运行、文件右键、图标生成、在线拉包与原子回滚）

---

## 致谢与上游项目

- **[`cli117/antigravity-hakimi`](https://github.com/cli117/antigravity-hakimi)**：本项目是其 macOS Apple Silicon 独立版 `哈基米.app` 的完整 Windows 移植，沿用了核心架构、安全红线、自适应 Go `.gopclntab` 地区解锁、Context Meter、额度卡片、多账号冷切与 Remote SSH 能力。
- **[`elviscjn-cjn/antigravity-context-viewer`](https://github.com/elviscjn-cjn/antigravity-context-viewer)**：前端监控面板、纯 Token 统计与桌面端简体中文化运行时的上游基础。

## License

[MIT](LICENSE)
