![SharePod — From one Orca to another. A share arrow connects two orcas.](assets/cover.png)

<p align="center">
  <strong>Share a conversation with one link.</strong><br>
  一条链接，把你的 Orca 对话分享给同事。
</p>

<p align="center">
  <a href="#english">English</a> · <a href="#中文">中文</a> · <a href="#install">Install</a> · <a href="#安装">安装</a>
</p>

## English

Pick a chat in **SharePod**, then send the copied link to a teammate on your network. They can read the whole thread in a browser and jump straight to a question. No account or plugin needed to view it.

You can also share Markdown or HTML documents, clipboard text, and terminal output. The built-in server works without internet access, external scripts, or additional packages.

### Install

```sh
# From GitHub
orca plugin install Ymriri/sharepod

# Or offline from a local folder
orca plugin install /path/to/sharepod
```

Review the permissions shown by Orca and re-run with `--approve <fingerprint>` (or install from Orca **Settings → Plugins**).

If you used Intranet Share (`intranet-share`), SharePod has a new plugin ID. Settings, tokens, and shared links stay with the old plugin. Disable it before starting SharePod to avoid port and shortcut conflicts. Existing LAN links need the old plugin running.

### Quick Start

1. **Clipboard (fastest)**: Copy any text (`Cmd/Ctrl+C`) and press **`Cmd/Ctrl+Shift+L`** — a LAN link is generated and copied automatically.
2. **In-Document Share (Local & Remote Hosts)**: Open any `.md`, `.markdown`, `.html`, or `.htm` file (including files on **SSH hosts** or **paired remote Orca servers**), switch the top-right editor view toggle to **`SharePod`**, and click **Share to Intranet**.
3. **Full Conversation / Doc / File Path / Terminal**: Click **`SharePod`** in the bottom status bar to open the sidebar, filter or pick any chat (paginated, workspace-first, instant search across all hosts), workspace/Bot/SSH doc, terminal, or expand **Share by Path / Session ID / Paste** to stream any large local or SSH file directly from disk without touching browser upload limits.
4. **Manage Links**: Copy, open in browser, or **Unshare** from the date-grouped archive (immediately returns `404` in `builtin-lan` mode; removes the local record in `http-put` mode). Oversized documents serve an instant offline shell with bounded `/preview/` text, `/raw/`, and `/download/` links.

### Highlights

- **Multi-Host & Bot Ready (Local + Paired Servers + SSH + Bots)**: Built 100% on official Orca plugin APIs and the `orca` CLI—automatically discovers paired remote Orca hosts (`--environment <id>`), SSH targets, and Bot workspaces so you can browse, filter, and share sessions, terminals, and documents across hosts without leaving Orca.
- **In-Document Editor View**: Contributes an optional **`SharePod`** view beside `Source` / `Preview` for `.md`/`.html` files (never overrides default opening), reading live document content directly from Orca for both local and remote hosts.

- **Air-gapped & Standalone**: Built-in LAN HTTP server (`:17890`) with inline zero-CDN HTML/CSS/JS (chat bubbles, question TOC, light/dark toggle, code copy, raw & download). Optional generic `http-put` mode supports any external intranet server (with optional encrypted Bearer token stored in Orca Secrets via the panel).
- **Unlisted Links by Default**: Directory listing (`/` and `/d/<date>/`) returns `403 Forbidden` unless explicitly enabled; filenames include a random 6-hex suffix.
- **SHA-256 Deduplication**: Re-sharing unchanged content reuses the existing URL instead of creating duplicates.
- **Auto i18n**: Native English by default; switches automatically to Chinese when Orca runs in Chinese (or override in Settings).

### Settings (`Settings → Plugins → SharePod`)

| Setting | Default | Description |
| --- | --- | --- |
| `language` | `auto` | Follow Orca's UI language (`auto`), `en`, or `zh` |
| `mode` | `builtin-lan` | Built-in LAN server (`builtin-lan`) or external `http-put` |
| `folderGranularity` | `day` | Auto time folders: `day` (`YYYY-MM-DD`) or `hour` (`YYYY-MM-DD-HH`) |
| `allowDirectoryBrowse` | `false` | Keep `false` to disable `/` and `/d/<date>/` directory browsing (`403`) |
| `port` | `17890` | Listening port (`0.0.0.0` by default) in `builtin-lan` mode |
| `advertisedHost` | *(auto)* | Preferred local IP / hostname in generated LAN links (also selectable right in the SharePod panel) |
| `bindSelectedIp` | `false` | Keep `false` to listen on `0.0.0.0` (switching IPs keeps old links reachable); enable to bind strictly to the selected IPv4 address |
| `storageDir` | `~/.sharepod/shares` | Custom disk directory for share blobs and archive index (supports `~` expansion; migrates existing shares automatically when changed) |
| `maxStorageMb` | `512` | Total disk quota in MB for local `builtin-lan` shares (also caps single-file share size). Oldest shares are evicted automatically when exceeded; set `0` for unlimited. External `http-put` shares retain zero local payload bytes. |
| `maxStagingMb` | `1024` | Aggregate temporary staging cap in MB for in-flight uploads, SSH streams, transcript exports, and external PUT staging. Set `0` to enforce only the 64 MB free-disk reserve. |
| `expireHours` | `0` | Auto-expire and delete shares after N hours (`24` = 1 day, `168` = 7 days); set `0` to never expire |
| `putUrlTemplate` / `viewUrlTemplate` | *(empty)* | URL templates for `http-put` mode (`{group}`, `{filename}`, `{id}`, `{hash}`). Redirects (`3xx`) are rejected so destinations remain deterministic. |

### Access & Privacy

SharePod persists all share content directly on local disk (`~/.sharepod/shares/` by default, or your custom `storageDir`) with an atomic `index.json` and raw `blobs/` files so large files stream cleanly in O(1) memory and Orca's own storage only keeps a tiny pointer. Note that the single-writer `.owner.json` lock targets local filesystems only. Zero-CDN offline rendering applies to SharePod-generated pages; standalone user-supplied HTML files stream as-authored.

In `http-put` mode, SharePod reserves destinations before transmitting, rejects all `3xx` redirects, records ambiguous or unclassified post-transmission outcomes in **Unresolved Uploads** (never blindly auto-replayed), and lets you dismiss them after verifying the remote server.

Runs as a `trusted-worker` using minimal capabilities (`storage:own`, `settings:own`, `secrets:own`, `notifications:show`, `workspace:read`, `terminal:read`) plus the official `orca` CLI to list/read sessions, workspaces/Bots, terminals, and open the panel. No private Orca internals are loaded and no data ever leaves your machine or LAN.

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

在 **SharePod** 里选一段对话，把自动复制的链接发给同一局域网的同事。对方用浏览器就能看完整对话，按提问跳转到关心的部分，无需登录或安装插件。

也可以分享 Markdown 或 HTML 文档、剪贴板文字和终端输出。插件自带本地服务，无需外网、CDN 或额外依赖。

### 安装

```sh
# 从 GitHub 安装
orca plugin install Ymriri/sharepod

# 或离线从本地目录安装
orca plugin install /path/to/sharepod
```

核对 Orca 输出的权限与指纹后附加 `--approve <fingerprint>` 即可完成离线安装（也可在 Orca **Settings → Plugins** 中安装）。

SharePod 使用新的插件 ID。旧版 Intranet Share（`intranet-share`）的设置、令牌和分享记录不会自动迁移。为避免端口和快捷键冲突，请先停用旧版再启用 SharePod。旧版局域网链接需要旧插件运行才能访问。

### 30 秒上手

1. **共享剪贴板（最快）**：复制任意内容（`Cmd/Ctrl+C`），按 **`Cmd/Ctrl+Shift+L`**，自动生成内网链接并复制到剪贴板。
2. **文档内一键共享（支持本机与远程主机）**：打开任意 `.md` / `.html` 文档（包括 **SSH 主机**或**共享远程 Orca 主机**上的文档），在标签页右上角视图切换为 **`SharePod`**，点击「一键内网共享」即可出链。
3. **跨主机共享整段对话 / 文档 / 终端**：点击底部状态栏 **`SharePod`** 打开右侧面板，默认聚焦当前工作区对话（避免几十条历史刷屏），支持一键切换全部主机或跨工作区搜索，并支持本地/Bot/SSH 文档与跨主机终端一键分享。
4. **随时撤回**：在「按时间目录归档」中可一键复制、浏览器打开或**取消共享**（内置 LAN 模式下立即返回 `404`；`http-put` 模式下移除本地记录）。

### 核心特点

- **原生支持多主机 / 共享主机 / Bot**：100% 基于 Orca 官方插件 API 与官方 CLI，自动发现已配对的远程共享主机（`--environment`）、SSH 目标与 Bot 工作区，跨主机聚合与筛选对话、读取远程终端、Bot 与 SSH 文档，且远程会话不会误读本机磁盘日志。
- **文档视图内嵌内网共享**：为 `.md` / `.markdown` / `.html` / `.htm` 注册可选 `SharePod` 视图（不改变默认打开方式），直接通过 Orca 官方文档通道获取内容，本机、SSH、共享远程主机文档与未保存编辑均可直接内网分享。

- **离线即用**：默认自带局域网 HTTP 服务（端口 `17890`），内置零 CDN 对话流/Markdown 网页（提问目录、深浅色切换、代码复制、原文件下载）；支持在面板内一键选择本机多个 IP（局域网 / VPN / 虚拟网卡）并可选仅绑定所选 IP；也支持切换为通用 `http-put` 推送至任意外部内网服务（面板支持加密保存可选 Bearer Token）。
- **流式直落磁盘与独立暂存配额**：所有分享内容流式保存到本地磁盘（默认 `~/.sharepod/shares/`，支持自定义 `storageDir` 并自动无死锁迁移），Orca 仅维护轻量入口指针；`maxStorageMb`（默认 512 MB，`0` 不限）仅约束本地 `builtin-lan` 存储，`http-put` 仅存元数据；`maxStagingMb`（默认 1024 MB，`0` 仅保留 64 MB 磁盘余量）独立约束在途暂存。超大文档自动切换为离线轻量壳页面并提供 `/preview/`（64 KiB 纯文本 `nosniff`）、`/raw/` 与 `/download/`。
- **侧边栏「按路径共享」与薄分页面板**：大文件可直接从侧边栏按本机 / SSH 路径流式分享，彻底绕开编辑器内存和分片上传通道；外部 `http-put` 默认拒绝全部 `3xx` 重定向，遇到非确定响应时记录到「待确认上传」防止盲目重发。
- **默认防目录遍历**：访问 `/` 和 `/d/<date>/` 默认返回 `403`，文件名附带 6 位随机后缀，仅持有精确链接者可访问。
- **完整内容去重**：基于完整内容 SHA-256 去重，重复共享自动复用原链接。
- **自动多语言**：原生英文，跟随 Orca 系统语言自动切换中文，也可在插件设置中手动指定。

### 本地存储

SharePod 将所有分享正文直接保存到插件运行主机的本地磁盘（默认 `~/.sharepod/shares/`，可在设置中自定义 `storageDir`，切换目录时会自动迁移已有分享），Orca 仅保存极小的入口指针，不受单值 256 KiB 或总存储 5 MiB 限制。取消共享、超过容量上限（`maxStorageMb`，默认 512 MB，`0` 为不限）或到达过期时间（`expireHours`，默认 `0` 永不过期）时会自动清理对应磁盘文件。

### 许可证

MIT，详见 [LICENSE](LICENSE)。
