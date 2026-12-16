// Offline zero-CDN renderer for Markdown documents, styled Conversation Threads, and Date-Directory indexes.
import { t, type UiLocale } from './i18n'
import type { ChatTurn } from './protocol'

export function escapeHtml(input: string): string {
  return String(input || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function isSafeLinkHref(rawHref: string): boolean {
  // Reject any C0/DEL control characters (browsers strip leading control chars in href)
  if (/[\u0000-\u001f\u007f]/.test(rawHref)) return false
  const trimmed = rawHref.trim()
  return /^(?:https?:\/\/|mailto:|\/(?!\/)|#)/i.test(trimmed)
}

function renderInline(text: string): string {
  const inlineCode: string[] = []
  const links: string[] = []

  // 1. Stash inline code spans first so link/emphasis regexes never touch code content
  let s = String(text || '').replace(/`([^`\n]+)`/g, (_, code: string) => {
    inlineCode.push(`<code class="inline-code">${escapeHtml(code)}</code>`)
    return `\x00IC_${inlineCode.length - 1}\x00`
  })

  // 2. Stash links with strict scheme allowlist before emphasis runs (so `*` in URLs is preserved)
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label: string, href: string) => {
    if (!isSafeLinkHref(href)) return label
    const safeLabel = renderEmphasis(escapeHtml(label))
    links.push(`<a href="${escapeHtml(href.trim())}" target="_blank" rel="noopener noreferrer">${safeLabel}</a>`)
    return `\x00LK_${links.length - 1}\x00`
  })

  // 3. Escape remaining text & apply bold/italic
  s = renderEmphasis(escapeHtml(s))

  // 4. Restore links and inline code
  s = s.replace(/\x00LK_(\d+)\x00/g, (_, idx: string) => links[Number(idx)] ?? '')
  s = s.replace(/\x00IC_(\d+)\x00/g, (_, idx: string) => inlineCode[Number(idx)] ?? '')
  return s
}

function renderEmphasis(escapedText: string): string {
  return escapedText
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
}

export function renderMarkdownHtml(markdown: string, locale: UiLocale = 'en'): string {
  const copyLabel = escapeHtml(t(locale, 'renderer.copyCode'))
  const src = String(markdown || '').replace(/\r\n/g, '\n')
  const rawLines = src.split('\n')
  const lines: string[] = []
  const blocks: string[] = []

  // Line-based fenced code block extractor supporting variable-length backtick fences (``` / ```` / ...) and info strings like c++/c#
  let idx = 0
  while (idx < rawLines.length) {
    const openMatch = rawLines[idx].match(/^(`{3,})([^\n]*)$/)
    if (openMatch) {
      const fence = openMatch[1]
      const info = openMatch[2].trim().split(/\s+/)[0] || 'text'
      const cleanLang = escapeHtml(info)
      const langClass = escapeHtml(info.replace(/[^A-Za-z0-9_-]/g, '-'))
      const codeLines: string[] = []
      idx++
      const closeRe = new RegExp(`^\`${'{'.concat(String(fence.length), ',}')}[ \\t]*$`)
      while (idx < rawLines.length && !closeRe.test(rawLines[idx])) {
        codeLines.push(rawLines[idx])
        idx++
      }
      if (idx < rawLines.length) idx++
      const codeBody = codeLines.join('\n') + (codeLines.length ? '\n' : '')
      blocks.push(
        `<div class="code-wrap"><div class="code-bar"><span class="code-lang">${cleanLang}</span><button class="copy-code-btn" type="button" onclick="copyCode(this)">${copyLabel}</button></div><pre><code class="lang-${langClass}">${escapeHtml(codeBody)}</code></pre></div>`
      )
      lines.push(`\x00BLK_${blocks.length - 1}\x00`)
      continue
    }
    lines.push(rawLines[idx])
    idx++
  }

  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const blk = line.trim().match(/^\x00BLK_(\d+)\x00$/)
    if (blk) {
      out.push(blocks[Number(blk[1])])
      i++
      continue
    }
    if (!line.trim()) {
      i++
      continue
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/)
    if (h) {
      out.push(`<h${h[1].length}>${renderInline(h[2])}</h${h[1].length}>`)
      i++
      continue
    }
    if (/^---+$/.test(line.trim())) {
      out.push('<hr/>')
      i++
      continue
    }
    if (line.startsWith('>')) {
      const bq: string[] = []
      while (i < lines.length && lines[i].startsWith('>')) {
        bq.push(renderInline(lines[i].replace(/^>\s?/, '')))
        i++
      }
      out.push(`<blockquote>${bq.join('<br/>')}</blockquote>`)
      continue
    }
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const parseRow = (r: string) =>
        r
          .trim()
          .replace(/^\||\|$/g, '')
          .split('|')
          .map((c) => c.trim())
      const headers = parseRow(line)
      i += 2
      let html =
        '<div class="table-wrap"><table><thead><tr>' +
        headers.map((c) => `<th>${renderInline(c)}</th>`).join('') +
        '</tr></thead><tbody>'
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        html += '<tr>' + parseRow(lines[i]).map((c) => `<td>${renderInline(c)}</td>`).join('') + '</tr>'
        i++
      }
      out.push(html + '</tbody></table></div>')
      continue
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      let html = '<ul>'
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const body = lines[i].replace(/^\s*[-*+]\s+/, '')
        const chkDone = body.match(/^\[x\]\s+(.*)$/i)
        const chkOpen = body.match(/^\[ \]\s+(.*)$/)
        if (chkDone) {
          html += `<li><span class="chk done">✓</span> ${renderInline(chkDone[1])}</li>`
        } else if (chkOpen) {
          html += `<li><span class="chk">○</span> ${renderInline(chkOpen[1])}</li>`
        } else {
          html += `<li>${renderInline(body)}</li>`
        }
        i++
      }
      out.push(html + '</ul>')
      continue
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      let html = '<ol>'
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        html += `<li>${renderInline(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`
        i++
      }
      out.push(html + '</ol>')
      continue
    }
    const para: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,6}\s|>|---+$|\s*[-*+]\s|\s*\d+\.\s|\x00BLK_)/.test(lines[i])
    ) {
      para.push(renderInline(lines[i]))
      i++
    }
    out.push(`<p>${para.join('<br/>')}</p>`)
  }
  return out.join('\n').replace(/\x00BLK_(\d+)\x00/g, (_, bIdx: string) => blocks[Number(bIdx)] ?? '')
}

const SHARED_STYLES = `
:root {
  --bg: #f4f6f9;
  --surface: #ffffff;
  --surface-2: #f8fafc;
  --border: #e2e8f0;
  --text: #0f172a;
  --muted: #64748b;
  --accent: #2563eb;
  --accent-soft: #eff6ff;
  --accent-border: #bfdbfe;
  --user-bg: #eef4ff;
  --user-border: #c7d9ff;
  --code-bg: #0f172a;
  --code-bar: #1e293b;
  --code-text: #e2e8f0;
  --inline-bg: #f1f5f9;
  --inline-text: #0f172a;
  --shadow: 0 1px 3px rgba(15, 23, 42, 0.06), 0 6px 20px rgba(15, 23, 42, 0.04);
}
[data-theme="dark"] {
  --bg: #0b1120;
  --surface: #111827;
  --surface-2: #1e293b;
  --border: #273449;
  --text: #e2e8f0;
  --muted: #94a3b8;
  --accent: #60a5fa;
  --accent-soft: #172554;
  --accent-border: #1d4ed8;
  --user-bg: #172554;
  --user-border: #1e40af;
  --code-bg: #020617;
  --code-bar: #0f172a;
  --code-text: #e2e8f0;
  --inline-bg: #1e293b;
  --inline-text: #f1f5f9;
  --shadow: 0 1px 3px rgba(0, 0, 0, 0.35), 0 8px 24px rgba(0, 0, 0, 0.25);
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  background: var(--bg);
  color: var(--text);
  -webkit-font-smoothing: antialiased;
}
.topbar {
  position: sticky; top: 0; z-index: 20;
  backdrop-filter: blur(10px);
  background: color-mix(in srgb, var(--surface) 88%, transparent);
  border-bottom: 1px solid var(--border);
  padding: 10px 20px;
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
}
.crumb { color: var(--muted); text-decoration: none; font-size: 13px; }
.crumb:hover { color: var(--accent); }
.title-main { font-size: 15px; font-weight: 700; margin: 0; color: var(--text); }
.pill { font-size: 11.5px; padding: 2px 8px; border-radius: 999px; background: var(--accent-soft); color: var(--accent); border: 1px solid var(--accent-border); font-weight: 600; }
.spacer { flex: 1; }
.muted { color: var(--muted); font-size: 12.5px; }
.btn {
  border: 1px solid var(--border); background: var(--surface); color: var(--text);
  border-radius: 7px; padding: 5px 11px; font-size: 12.5px; font-weight: 500;
  text-decoration: none; cursor: pointer; display: inline-flex; align-items: center; gap: 5px;
}
.btn:hover { background: var(--surface-2); border-color: var(--accent); }
.btn.primary { background: var(--accent); color: #fff; border-color: var(--accent); }
.btn.primary:hover { filter: brightness(0.94); }
.md { line-height: 1.75; font-size: 14.5px; word-break: break-word; }
.md > *:first-child { margin-top: 0; }
.md > *:last-child { margin-bottom: 0; }
.md h1, .md h2, .md h3, .md h4 { margin: 18px 0 8px; line-height: 1.35; font-weight: 700; }
.md h1 { font-size: 1.5em; border-bottom: 1px solid var(--border); padding-bottom: 6px; }
.md h2 { font-size: 1.25em; border-bottom: 1px solid var(--border); padding-bottom: 4px; }
.md h3 { font-size: 1.1em; }
.md a { color: var(--accent); text-decoration: none; }
.md a:hover { text-decoration: underline; }
.md p { margin: 9px 0; }
.md hr { border: none; border-top: 1px solid var(--border); margin: 16px 0; }
.md blockquote {
  margin: 10px 0; padding: 8px 14px; border-left: 3px solid var(--accent);
  color: var(--muted); background: var(--surface-2); border-radius: 0 6px 6px 0;
}
.md code.inline-code {
  background: var(--inline-bg); color: var(--inline-text);
  padding: 2px 6px; border-radius: 5px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.88em;
}
.code-wrap { margin: 12px 0; border-radius: 9px; overflow: hidden; border: 1px solid var(--border); background: var(--code-bg); }
.code-bar { display: flex; justify-content: space-between; align-items: center; padding: 6px 12px; background: var(--code-bar); color: #94a3b8; font-size: 11.5px; }
.code-lang { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; text-transform: uppercase; letter-spacing: 0.04em; }
.copy-code-btn { border: 1px solid #334155; background: transparent; color: #cbd5e1; border-radius: 5px; padding: 2px 8px; font-size: 11.5px; cursor: pointer; }
.copy-code-btn:hover { background: #334155; color: #fff; }
.code-wrap pre { margin: 0; padding: 13px 15px; overflow-x: auto; font-size: 13px; line-height: 1.55; color: var(--code-text); }
.code-wrap code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.table-wrap { overflow-x: auto; margin: 12px 0; border: 1px solid var(--border); border-radius: 8px; }
.md table { border-collapse: collapse; width: 100%; font-size: 13.5px; }
.md th, .md td { border-bottom: 1px solid var(--border); border-right: 1px solid var(--border); padding: 8px 12px; text-align: left; }
.md th:last-child, .md td:last-child { border-right: none; }
.md tr:last-child td { border-bottom: none; }
.md th { background: var(--surface-2); font-weight: 600; }
.md tbody tr:nth-child(even) { background: color-mix(in srgb, var(--surface-2) 55%, transparent); }
.md ul, .md ol { padding-left: 22px; margin: 8px 0; }
.md li { margin: 4px 0; }
.chk { display: inline-block; width: 16px; text-align: center; font-weight: 700; color: var(--muted); }
.chk.done { color: #16a34a; }
`

function buildSharedScript(locale: UiLocale): string {
  const copiedText = JSON.stringify(t(locale, 'renderer.copiedCode'))
  return `
<script>
(function(){
  try {
    const saved = localStorage.getItem('intranet_share_theme');
    if (saved) document.documentElement.setAttribute('data-theme', saved);
  } catch (e) {}
})();
function toggleTheme() {
  const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', cur);
  try { localStorage.setItem('intranet_share_theme', cur); } catch (e) {}
}
function fallbackCopyText(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
  document.body.removeChild(ta);
  return ok;
}
function copyCode(btn) {
  const code = btn.closest('.code-wrap').querySelector('pre code').innerText;
  const markCopied = () => {
    const old = btn.innerText; btn.innerText = ${copiedText};
    setTimeout(() => btn.innerText = old, 1400);
  };
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    navigator.clipboard.writeText(code).then(markCopied, () => {
      if (fallbackCopyText(code)) markCopied();
    });
    return;
  }
  if (fallbackCopyText(code)) markCopied();
}
</script>
`
}

export function renderChatPage(opts: {
  id: string
  group: string
  filename: string
  title: string
  agent: string
  sessionId: string
  turns: ChatTurn[]
  createdAt: number
  locale?: UiLocale
  hostName?: string
}): string {
  const locale: UiLocale = opts.locale ?? 'en'
  const dateLocale = t(locale, 'renderer.dateLocale')
  const timeStr = new Date(opts.createdAt).toLocaleString(dateLocale, { hour12: false })
  const qg = encodeURIComponent(opts.group)
  const qf = encodeURIComponent(opts.filename)

  const tocItems: string[] = []
  let qIndex = 0

  const turnCards = opts.turns.length
    ? opts.turns
        .map((turn, idx) => {
          const isUser = turn.role === 'user'
          let anchorId = `turn-${idx + 1}`
          if (isUser) {
            qIndex++
            anchorId = `q-${qIndex}`
            const collapsed = turn.text.replace(/\s+/g, ' ').trim()
            const preview = collapsed.slice(0, 46)
            tocItems.push(
              `<li><a href="#${anchorId}"><span class="toc-idx">Q${qIndex}</span><span>${escapeHtml(preview)}${collapsed.length > 46 ? '…' : ''}</span></a></li>`
            )
          }
          const avatar = isUser ? '👤' : '🤖'
          const roleLabel = isUser
            ? escapeHtml(t(locale, 'renderer.roleUser'))
            : escapeHtml(t(locale, 'renderer.roleAi', { agent: opts.agent || 'Assistant' }))
          return `<article id="${anchorId}" class="turn ${isUser ? 'turn-user' : 'turn-ai'}">
            <div class="turn-head">
              <span class="avatar ${isUser ? 'av-user' : 'av-ai'}">${avatar}</span>
              <span class="role-name">${roleLabel}</span>
              <span class="turn-num">#${idx + 1}</span>
            </div>
            <div class="turn-body md">${renderMarkdownHtml(turn.text, locale)}</div>
          </article>`
        })
        .join('\n')
    : `<div class="empty">${escapeHtml(t(locale, 'renderer.emptyChat'))}</div>`

  const tocHtml = tocItems.length
    ? `<aside class="toc">
        <div class="toc-title">${escapeHtml(t(locale, 'renderer.tocTitle', { count: tocItems.length }))}</div>
        <ol class="toc-list">${tocItems.join('\n')}</ol>
      </aside>`
    : ''

  return `<!doctype html>
<html lang="${escapeHtml(t(locale, 'renderer.htmlLang'))}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(opts.title)} — ${escapeHtml(t(locale, 'renderer.chatTitleSuffix'))}</title>
<style>
${SHARED_STYLES}
.chat-shell { max-width: 1220px; margin: 22px auto 48px; padding: 0 18px; display: flex; gap: 22px; align-items: flex-start; }
.toc {
  width: 260px; flex-shrink: 0; position: sticky; top: 68px; max-height: calc(100vh - 90px); overflow-y: auto;
  background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px; box-shadow: var(--shadow);
}
.toc-title { font-size: 12px; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; margin-bottom: 10px; }
.toc-list { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 4px; }
.toc-list a {
  display: flex; gap: 7px; align-items: flex-start; padding: 6px 8px; border-radius: 7px;
  text-decoration: none; color: var(--text); font-size: 12.5px; line-height: 1.4;
}
.toc-list a:hover { background: var(--accent-soft); color: var(--accent); }
.toc-idx { font-size: 11px; font-weight: 700; color: var(--accent); background: var(--accent-soft); padding: 1px 6px; border-radius: 99px; flex-shrink: 0; }
.thread { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 16px; }
.hero {
  background: var(--surface); border: 1px solid var(--border); border-radius: 14px;
  padding: 20px 24px; box-shadow: var(--shadow);
}
.hero h1 { margin: 0 0 8px; font-size: 20px; line-height: 1.35; }
.hero-meta { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; color: var(--muted); font-size: 12.5px; }
.turn {
  border-radius: 14px; padding: 18px 22px; box-shadow: var(--shadow);
  scroll-margin-top: 72px;
}
.turn-user { background: var(--user-bg); border: 1px solid var(--user-border); }
.turn-ai { background: var(--surface); border: 1px solid var(--border); }
.turn-head { display: flex; align-items: center; gap: 9px; margin-bottom: 10px; }
.avatar {
  width: 26px; height: 26px; border-radius: 8px; display: inline-flex; align-items: center; justify-content: center;
  font-size: 14px;
}
.av-user { background: var(--accent); color: #fff; }
.av-ai { background: var(--surface-2); border: 1px solid var(--border); }
.role-name { font-size: 13px; font-weight: 700; }
.turn-num { margin-left: auto; font-size: 11.5px; color: var(--muted); }
.empty { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 24px; color: var(--muted); text-align: center; }
@media (max-width: 960px) { .toc { display: none; } .chat-shell { padding: 0 12px; } .turn { padding: 14px 16px; } }
</style>
</head>
<body>
<header class="topbar">
  <span class="crumb">📁 ${escapeHtml(opts.group)}</span>
  <span class="muted">/</span>
  <span class="title-main">${escapeHtml(opts.title)}</span>
  <span class="pill">${escapeHtml(opts.agent)}</span>
  <span class="spacer"></span>
  <button class="btn" type="button" onclick="toggleTheme()">${escapeHtml(t(locale, 'renderer.toggleTheme'))}</button>
  <a class="btn" href="/raw/${qg}/${qf}">${escapeHtml(t(locale, 'renderer.viewRaw'))}</a>
  <a class="btn primary" href="/download/${qg}/${qf}">${escapeHtml(t(locale, 'renderer.downloadMarkdown'))}</a>
</header>
<div class="chat-shell">
  ${tocHtml}
  <main class="thread">
    <section class="hero">
      <h1>${escapeHtml(opts.title)}</h1>
      <div class="hero-meta">
        <span>🤖 ${escapeHtml(t(locale, 'renderer.metaAgent'))} <strong>${escapeHtml(opts.agent)}</strong></span>
        ${opts.hostName ? `<span>·</span><span>🖥️ ${escapeHtml(t(locale, 'renderer.metaHost'))} <strong>${escapeHtml(opts.hostName)}</strong></span>` : ''}
        <span>·</span>
        <span>💬 ${escapeHtml(t(locale, 'renderer.metaMessages', { count: opts.turns.length }))}</span>
        <span>·</span>
        <span>🕒 ${escapeHtml(t(locale, 'renderer.metaSharedAt', { time: timeStr }))}</span>
      </div>
    </section>
    ${turnCards}
  </main>
</div>
${buildSharedScript(locale)}
</body>
</html>`
}

export function renderSharePage(opts: {
  id: string
  group: string
  filename: string
  format: 'md' | 'html' | 'txt'
  content: string
  createdAt: number
  locale?: UiLocale
}): string {
  const locale: UiLocale = opts.locale ?? 'en'
  const dateLocale = t(locale, 'renderer.dateLocale')
  const title = `${opts.group} / ${opts.filename}`
  const timeStr = new Date(opts.createdAt).toLocaleString(dateLocale, { hour12: false })
  const bodyHtml =
    opts.format === 'md'
      ? `<div class="md">${renderMarkdownHtml(opts.content, locale)}</div>`
      : `<pre class="raw-view">${escapeHtml(opts.content)}</pre>`
  const qg = encodeURIComponent(opts.group)
  const qf = encodeURIComponent(opts.filename)

  return `<!doctype html>
<html lang="${escapeHtml(t(locale, 'renderer.htmlLang'))}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)} — Intranet Share</title>
<style>
${SHARED_STYLES}
.doc-wrap { max-width: 960px; margin: 22px auto 48px; padding: 0 16px; }
.doc-card { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 26px 30px; box-shadow: var(--shadow); }
.raw-view { background: var(--code-bg); color: var(--code-text); padding: 16px; border-radius: 9px; overflow-x: auto; font-size: 13px; white-space: pre-wrap; word-break: break-word; }
@media (max-width: 720px) { .doc-card { padding: 16px 18px; } }
</style>
</head>
<body>
<header class="topbar">
  <span class="crumb">📁 ${escapeHtml(opts.group)}</span>
  <span class="muted">/</span>
  <span class="title-main">${escapeHtml(opts.filename)}</span>
  <span class="muted">${escapeHtml(timeStr)}</span>
  <span class="spacer"></span>
  <button class="btn" type="button" onclick="toggleTheme()">${escapeHtml(t(locale, 'renderer.toggleTheme'))}</button>
  <a class="btn" href="/raw/${qg}/${qf}">${escapeHtml(t(locale, 'renderer.viewRaw'))}</a>
  <a class="btn primary" href="/download/${qg}/${qf}">${escapeHtml(t(locale, 'renderer.downloadFile'))}</a>
</header>
<main class="doc-wrap">
  <article class="doc-card">${bodyHtml}</article>
</main>
${buildSharedScript(locale)}
</body>
</html>`
}

export function renderIndexPage(
  items: Array<{
    id: string
    group: string
    filename: string
    createdAt: number
    sourceKind?: string
    chatMeta?: { title: string; agent: string; messageCount: number }
  }>,
  filterGroup?: string,
  locale: UiLocale = 'en'
): string {
  const dateLocale = t(locale, 'renderer.dateLocale')
  const scoped = filterGroup ? items.filter((it) => it.group === filterGroup) : items
  const byGroup = new Map<string, typeof scoped>()
  for (const it of scoped) {
    const g = it.group || 'default'
    const list = byGroup.get(g) || []
    list.push(it)
    byGroup.set(g, list)
  }

  const sections = byGroup.size
    ? Array.from(byGroup.entries())
        .map(([g, list]) => {
          const qg = encodeURIComponent(g)
          const rows = list
            .map((it) => {
              const qf = encodeURIComponent(it.filename)
              const icon = it.sourceKind === 'chat' ? '💬' : '📄'
              const label = it.chatMeta?.title || it.filename
              const badge = it.chatMeta
                ? `<span class="pill">${escapeHtml(t(locale, 'renderer.indexChatBadge', { agent: it.chatMeta.agent, count: it.chatMeta.messageCount }))}</span>`
                : ''
              return `<li class="idx-row">
                <a class="idx-link" href="/s/${qg}/${qf}">${icon} ${escapeHtml(label)}</a>
                ${badge}
                <span class="spacer"></span>
                <span class="muted">${escapeHtml(new Date(it.createdAt).toLocaleString(dateLocale, { hour12: false }))}</span>
                <a class="btn" href="/download/${qg}/${qf}">${escapeHtml(t(locale, 'renderer.downloadShort'))}</a>
              </li>`
            })
            .join('\n')
          return `<section class="dir-card"><h2>📁 <a href="/d/${qg}/">${escapeHtml(g)}/</a> <span class="muted">(${list.length})</span></h2><ul class="idx-list">${rows}</ul></section>`
        })
        .join('\n')
    : `<div class="dir-card muted">${escapeHtml(t(locale, 'renderer.indexEmpty'))}</div>`

  const heading = filterGroup ? `📁 ${escapeHtml(filterGroup)}/` : escapeHtml(t(locale, 'renderer.indexTitle'))

  return `<!doctype html>
<html lang="${escapeHtml(t(locale, 'renderer.htmlLang'))}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(filterGroup ? `${filterGroup} — Intranet Share` : 'Orca Intranet Share')}</title>
<style>
${SHARED_STYLES}
.idx-wrap { max-width: 900px; margin: 22px auto 48px; padding: 0 16px; display: flex; flex-direction: column; gap: 16px; }
.dir-card { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 18px 22px; box-shadow: var(--shadow); }
.dir-card h2 { margin: 0 0 12px; font-size: 15px; border-bottom: 1px solid var(--border); padding-bottom: 8px; }
.dir-card h2 a { color: var(--text); text-decoration: none; }
.dir-card h2 a:hover { color: var(--accent); }
.idx-list { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 8px; }
.idx-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 8px 10px; border-radius: 8px; background: var(--surface-2); }
.idx-link { font-weight: 600; color: var(--accent); text-decoration: none; font-size: 14px; }
.idx-link:hover { text-decoration: underline; }
</style>
</head>
<body>
<header class="topbar">
  ${filterGroup ? `<a class="crumb" href="/">${escapeHtml(t(locale, 'renderer.indexAllDirs'))}</a><span class="muted">/</span>` : ''}
  <span class="title-main">${heading}</span>
  <span class="spacer"></span>
  <button class="btn" type="button" onclick="toggleTheme()">${escapeHtml(t(locale, 'renderer.toggleTheme'))}</button>
</header>
<main class="idx-wrap">${sections}</main>
${buildSharedScript(locale)}
</body>
</html>`
}
