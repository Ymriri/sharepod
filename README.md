<p align="center"><img src="assets/icon.png" width="96" alt="Intranet Share icon"></p>

# Intranet Share for Orca

**[English](#english)** · **[中文](#中文)**

![Intranet Share in Orca](assets/cover.png)

---

## English

Zero-cloud, zero-CDN, zero-dependency LAN sharing for Orca — turn conversations, clipboard snippets, workspace docs, or terminal output into shareable intranet links in one click.

### Install

```sh
# From GitHub
orca plugin install Ymriri/orca-intranet-share

# Or offline from a local folder
orca plugin install /path/to/orca-intranet-share
```

Review the permissions shown by Orca and re-run with `--approve <fingerprint>` (or install from Orca **Settings → Plugins**).

### Quick Start

1. **Clipboard (fastest)**: Copy any text (`Cmd/Ctrl+C`) and press **`Cmd/Ctrl+Shift+L`** — a LAN link is generated and copied automatically.
2. **Full Conversation / Doc / Terminal**: Click **`Intranet Share`** in the bottom status bar to open the sidebar, then click any chat, Markdown/HTML doc, or terminal to share it.
3. **Manage Links**: Copy, open in browser, or **Unshare** from the date-grouped archive (immediately returns `404` in `builtin-lan` mode; removes the local record in `http-put` mode).

### Highlights

- **Air-gapped & Standalone**: Built-in LAN HTTP server (`:17890`) with inline zero-CDN HTML/CSS/JS (chat bubbles, question TOC, light/dark toggle, code copy, raw & download). Optional generic `http-put` mode supports any external intranet server (with optional encrypted Bearer token stored in Orca Secrets via the panel).
- **Unlisted Links by Default**: Directory listing (`/` and `/d/<date>/`) returns `403 Forbidden` unless explicitly enabled; filenames include a random 6-hex suffix.
- **SHA-256 Deduplication**: Re-sharing unchanged content reuses the existing URL instead of creating duplicates.
- **Auto i18n**: Native English by default; switches automatically to Chinese when Orca runs in Chinese (or override in Settings).

### Settings (`Settings → Plugins → Intranet Share`)

| Setting | Default | Description |
| --- | --- | --- |
| `language` | `auto` | Follow Orca's UI language (`auto`), `en`, or `zh` |
| `mode` | `builtin-lan` | Built-in LAN server (`builtin-lan`) or external `http-put` |
| `folderGranularity` | `day` | Auto time folders: `day` (`YYYY-MM-DD`) or `hour` (`YYYY-MM-DD-HH`) |
| `allowDirectoryBrowse` | `false` | Keep `false` to disable `/` and `/d/<date>/` directory browsing (`403`) |
| `port` | `17890` | Listening port (`0.0.0.0`) in `builtin-lan` mode |
| `advertisedHost` | *(auto)* | Optional IP/hostname override in generated LAN URLs |
| `putUrlTemplate` / `viewUrlTemplate` | *(empty)* | URL templates for `http-put` mode (`{group}`, `{filename}`, `{id}`) |

### Access & Privacy

Runs as a `trusted-worker` using minimal capabilities (`storage:own`, `settings:own`, `secrets:own`, `notifications:show`, `workspace:read`, `terminal:read`) plus the local `orca` CLI to list/read sessions and open the panel. No data ever leaves your machine or LAN.

### Develop & Verify

```sh
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

### License

MIT, see [LICENSE](LICENSE).

---

## 中文

纯内网、零云账号、零外网 CDN、零第三方依赖的 Orca 共享插件，一键将对话、剪贴板、工作区文档或终端输出生成局域网直链。

### 安装

```sh
# 从 GitHub 安装
orca plugin install Ymriri/orca-intranet-share

# 或离线从本地目录安装
orca plugin install /path/to/orca-intranet-share
```

核对 Orca 输出的权限与指纹后附加 `--approve <fingerprint>` 即可完成离线安装（也可在 Orca **Settings → Plugins** 中安装）。

### 30 秒上手

1. **共享剪贴板（最快）**：复制任意内容（`Cmd/Ctrl+C`），按 **`Cmd/Ctrl+Shift+L`**，自动生成内网链接并复制到剪贴板。
2. **共享整段对话 / 文档 / 终端**：点击底部状态栏 **`内网共享`** 打开右侧面板，直接点选对话、工作区 `.md`/`.html` 文件或终端即可出链。
3. **随时撤回**：在「按时间目录归档」中可一键复制、浏览器打开或**取消共享**（内置 LAN 模式下立即返回 `404`；`http-put` 模式下移除本地记录）。

### 核心特点

- **离线即用**：默认自带局域网 HTTP 服务（端口 `17890`），内置零 CDN 对话流/Markdown 网页（提问目录、深浅色切换、代码复制、原文件下载）；也支持切换为通用 `http-put` 推送至任意外部内网服务（面板支持加密保存可选 Bearer Token）。
- **默认防目录遍历**：访问 `/` 和 `/d/<date>/` 默认返回 `403`，文件名附带 6 位随机后缀，仅持有精确链接者可访问。
- **完整内容去重**：基于完整内容 SHA-256 去重，重复共享自动复用原链接。
- **自动多语言**：原生英文，跟随 Orca 系统语言自动切换中文，也可在插件设置中手动指定。

### 许可证

MIT，详见 [LICENSE](LICENSE)。
