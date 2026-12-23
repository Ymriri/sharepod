// Offline zero-CDN renderer for Markdown documents, styled Conversation Threads, Date-Directory indexes,
// and instant Large Document Shell — with in-loop structural & byte budgets (never unbounded construction).
import { t, type UiLocale } from './i18n'
import type { ChatTurn } from './protocol'

export const MAX_RENDER_MARKDOWN_BYTES = 2 * 1024 * 1024
export const MAX_RENDER_TURNS_BYTES = 2 * 1024 * 1024
export const MAX_RENDER_TURNS = 2000
export const MAX_RENDER_BLOCKS = 40_000
export const MAX_RENDER_LINE_CHARS = 16 * 1024
export const MAX_RENDER_HTML_BYTES = 8 * 1024 * 1024
export const MAX_INDEX_ITEMS = 200
export const MAX_INDEX_HTML_BYTES = 512 * 1024

export function escapeHtml(input: string): string {
  return String(input || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function isSafeLinkHref(rawHref: string): boolean {
  if (/[\u0000-\u001f\u007f]/.test(rawHref)) return false
  const trimmed = rawHref.trim()
  return /^(?:https?:\/\/|mailto:|\/(?!\/)|#)/i.test(trimmed)
}

const _utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null

function utf8ByteLength(text: string): number {
  if (!text) return 0
  if (typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function') {
    return Buffer.byteLength(text, 'utf8')
  }
  if (_utf8Encoder) {
    return _utf8Encoder.encode(text).length
  }
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i += 1
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

function renderEmphasis(escapedText: string): string {
  return escapedText
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(?<![A-Za-z0-9])__([^_]+)__(?![A-Za-z0-9])/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
}

function renderInline(rawLine: string): string {
  const text = rawLine.length > MAX_RENDER_LINE_CHARS ? rawLine.slice(0, MAX_RENDER_LINE_CHARS) : rawLine
  const inlineCode: string[] = []
  const links: string[] = []

  let s = text.replace(/`([^`\n]+)`/g, (_, code: string) => {
    inlineCode.push(`<code class="inline-code">${escapeHtml(code)}</code>`)
    return `\x00IC_${inlineCode.length - 1}\x00`
  })

  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label: string, href: string) => {
    if (!isSafeLinkHref(href)) return label
    const safeLabel = renderEmphasis(escapeHtml(label))
    links.push(`<a href="${escapeHtml(href.trim())}" target="_blank" rel="noopener noreferrer">${safeLabel}</a>`)
    return `\x00LK_${links.length - 1}\x00`
  })

  s = renderEmphasis(escapeHtml(s))
  s = s.replace(/\x00LK_(\d+)\x00/g, (_, idx: string) => links[Number(idx)] ?? '')
  s = s.replace(/\x00IC_(\d+)\x00/g, (_, idx: string) => inlineCode[Number(idx)] ?? '')
  return s
}

function readNextLineBounded(src: string, pos: number): { line: string; nextPos: number; lineTruncated: boolean } {
  const nl = src.indexOf('\n', pos)
  const rawEnd = nl >= 0 ? nl : src.length
  const nextPos = nl >= 0 ? nl + 1 : src.length
  let sliceEnd = rawEnd
  if (sliceEnd > pos && src.charCodeAt(sliceEnd - 1) === 13) sliceEnd -= 1
  if (sliceEnd - pos > MAX_RENDER_LINE_CHARS) {
    return {
      line: src.slice(pos, pos + MAX_RENDER_LINE_CHARS),
      nextPos,
      lineTruncated: true
    }
  }
  return { line: src.slice(pos, sliceEnd), nextPos, lineTruncated: false }
}

/**
 * Single-pass streaming Markdown -> HTML emitter enforcing line, block, and output byte budgets IN LOOP.
 * Never allocates intermediate split arrays or placeholder replacement passes across the full document.
 */
export function renderMarkdownHtmlBounded(
  markdown: string,
  locale: UiLocale = 'en',
  opts: { maxOutputBytes?: number; maxBlocks?: number } = {}
): { html: string; truncated: boolean; outputBytes: number } {
  const copyLabel = escapeHtml(t(locale, 'renderer.copyCode'))
  const src = String(markdown || '').replace(/^\uFEFF/, '')
  const maxOut = opts.maxOutputBytes ?? MAX_RENDER_HTML_BYTES
  const maxBlocks = opts.maxBlocks ?? MAX_RENDER_BLOCKS

  const out: string[] = []
  let outputBytes = 0
  let blockCount = 0
  let truncated = false

  const emit = (chunk: string): boolean => {
    if (!chunk) return true
    const chunkBytes = utf8ByteLength(chunk)
    if (outputBytes + chunkBytes > maxOut) {
      truncated = true
      return false
    }
    out.push(chunk)
    outputBytes += chunkBytes
    return true
  }

  let pos = 0
  while (pos < src.length) {
    if (blockCount >= maxBlocks) {
      truncated = true
      break
    }
    const prevPos = pos
    const cur = readNextLineBounded(src, pos)
    if (cur.lineTruncated) truncated = true
    let line = cur.line
    pos = cur.nextPos

    if (!line.trim()) continue
    blockCount += 1

    // Fenced code block (``` / ```` / ~~~ / ~~~~ with up to 3 leading spaces)
    const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})([^\n]*)$/)
    if (openMatch) {
      const fenceChar = openMatch[1][0]
      const fenceLen = openMatch[1].length
      const info = openMatch[2].trim().split(/\s+/)[0] || 'text'
      const cleanLang = escapeHtml(info)
      const langClass = escapeHtml(info.replace(/[^A-Za-z0-9_-]/g, '-'))
      if (
        !emit(
          `<div class="code-wrap"><div class="code-bar"><span class="code-lang">${cleanLang}</span><button class="copy-code-btn" type="button" onclick="copyCode(this)">${copyLabel}</button></div><pre><code class="lang-${langClass}">`
        )
      ) {
        break
      }
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`)
      let closedClean = false
      while (pos < src.length) {
        const cPrev = pos
        const codeCur = readNextLineBounded(src, pos)
        if (codeCur.lineTruncated) truncated = true
        pos = codeCur.nextPos
        if (closeRe.test(codeCur.line)) {
          closedClean = true
          break
        }
        if (!emit(`${escapeHtml(codeCur.line)}\n`)) {
          closedClean = true
          break
        }
        if (pos <= cPrev) {
          truncated = true
          break
        }
      }
      emit('</code></pre></div>\n')
      if (truncated && !closedClean) break
      continue
    }

    const h = line.match(/^(#{1,6})\s+(.*)$/)
    if (h) {
      if (!emit(`<h${h[1].length}>${renderInline(h[2])}</h${h[1].length}>\n`)) break
      continue
    }

    if (/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line)) {
      if (!emit('<hr/>\n')) break
      continue
    }

    if (line.startsWith('>')) {
      let ok = emit('<blockquote>')
      let firstLine = true
      while (ok) {
        const piece = `${firstLine ? '' : '<br/>'}${renderInline(line.replace(/^>\s?/, ''))}`
        firstLine = false
        ok = emit(piece)
        if (!ok || pos >= src.length || blockCount >= maxBlocks) break
        const peek = readNextLineBounded(src, pos)
        if (!peek.line.startsWith('>')) break
        if (peek.lineTruncated) truncated = true
        pos = peek.nextPos
        line = peek.line
        blockCount += 1
      }
      emit('</blockquote>\n')
      if (!ok) break
      continue
    }

    // Tables (peek next line without splitting entire document)
    if (line.includes('|') && pos < src.length) {
      const sepPeek = readNextLineBounded(src, pos)
      if (/^\s*\|?[\s:-]+\|[\s|:-]*$/.test(sepPeek.line)) {
        const parseRow = (r: string) =>
          r
            .trim()
            .replace(/^\||\|$/g, '')
            .split('|')
            .slice(0, 64)
            .map((c) => c.trim())
        const headers = parseRow(line)
        pos = sepPeek.nextPos
        let ok = emit(
          '<div class="table-wrap"><table><thead><tr>' +
            headers.map((c) => `<th>${renderInline(c)}</th>`).join('') +
            '</tr></thead><tbody>'
        )
        while (ok && pos < src.length && blockCount < maxBlocks) {
          const rowPeek = readNextLineBounded(src, pos)
          if (!rowPeek.line.includes('|') || !rowPeek.line.trim()) break
          if (rowPeek.lineTruncated) truncated = true
          pos = rowPeek.nextPos
          blockCount += 1
          ok = emit('<tr>' + parseRow(rowPeek.line).map((c) => `<td>${renderInline(c)}</td>`).join('') + '</tr>')
        }
        emit('</tbody></table></div>\n')
        if (!ok) break
        continue
      }
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      let ok = emit('<ul>')
      const emitLi = (rawLi: string) => {
        const body = rawLi.replace(/^\s*[-*+]\s+/, '')
        const chkDone = body.match(/^\[x\]\s+(.*)$/i)
        const chkOpen = body.match(/^\[ \]\s+(.*)$/)
        if (chkDone) return emit(`<li><span class="chk done">✓</span> ${renderInline(chkDone[1])}</li>`)
        if (chkOpen) return emit(`<li><span class="chk">○</span> ${renderInline(chkOpen[1])}</li>`)
        return emit(`<li>${renderInline(body)}</li>`)
      }
      ok = ok && emitLi(line)
      while (ok && pos < src.length && blockCount < maxBlocks) {
        const peek = readNextLineBounded(src, pos)
        if (!/^\s*[-*+]\s+/.test(peek.line)) break
        if (peek.lineTruncated) truncated = true
        pos = peek.nextPos
        blockCount += 1
        ok = emitLi(peek.line)
      }
      emit('</ul>\n')
      if (!ok) break
      continue
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      let ok = emit(`<ol><li>${renderInline(line.replace(/^\s*\d+\.\s+/, ''))}</li>`)
      while (ok && pos < src.length && blockCount < maxBlocks) {
        const peek = readNextLineBounded(src, pos)
        if (!/^\s*\d+\.\s+/.test(peek.line)) break
        if (peek.lineTruncated) truncated = true
        pos = peek.nextPos
        blockCount += 1
        ok = emit(`<li>${renderInline(peek.line.replace(/^\s*\d+\.\s+/, ''))}</li>`)
      }
      emit('</ol>\n')
      if (!ok) break
      continue
    }

    // Paragraph (emit incrementally per line so output byte budget stops immediately even on huge single paragraphs!)
    let ok = emit('<p>')
    let firstPara = true
    while (ok) {
      const piece = `${firstPara ? '' : '<br/>'}${renderInline(line)}`
      firstPara = false
      ok = emit(piece)
      if (!ok || pos >= src.length || blockCount >= maxBlocks) break
      const peek = readNextLineBounded(src, pos)
      const peekStartsTable =
        peek.line.includes('|') &&
        peek.nextPos < src.length &&
        /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(readNextLineBounded(src, peek.nextPos).line)
      if (
        !peek.line.trim() ||
        peekStartsTable ||
        /^(#{1,6}\s|>| {0,3}(?:`{3,}|~{3,})| {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$|\s*[-*+]\s|\s*\d+\.\s)/.test(peek.line)
      ) {
        break
      }
      if (peek.lineTruncated) truncated = true
      pos = peek.nextPos
      line = peek.line
      blockCount += 1
    }
    emit('</p>\n')
    if (!ok) break

    // Forward-progress guard
    if (pos <= prevPos) {
      truncated = true
      break
    }
  }

  return { html: out.join(''), truncated, outputBytes }
}

export function renderMarkdownHtml(markdown: string, locale: UiLocale = 'en'): string {
  return renderMarkdownHtmlBounded(markdown, locale).html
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
.warn-bar { padding: 10px 14px; border-radius: 8px; background: var(--accent-soft); border: 1px solid var(--accent-border); font-size: 13px; margin-bottom: 12px; }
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

function formatByteLabel(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.floor(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

/**
 * Instant < 4 KiB offline shell for documents exceeding render budgets (zero parent links!).
 */
export function renderLargeDocumentShell(opts: {
  group: string
  filename: string
  size: number
  locale?: UiLocale
}): string {
  const locale: UiLocale = opts.locale ?? 'en'
  const qg = encodeURIComponent(opts.group)
  const qf = encodeURIComponent(opts.filename)
  const labelName = opts.filename.length > 64 ? `${opts.filename.slice(0, 63)}…` : opts.filename
  const sizeText = formatByteLabel(opts.size)
  return `<!doctype html><html lang="${escapeHtml(t(locale, 'renderer.htmlLang'))}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(labelName)} — SharePod</title><style>body{margin:0;font-family:-apple-system,sans-serif;background:#f4f6f9;color:#0f172a}.b{background:#fff;border-bottom:1px solid #e2e8f0;padding:8px 14px;display:flex;gap:8px;align-items:center;flex-wrap:wrap}.s{flex:1}.a{border:1px solid #cbd5e1;color:#0f172a;border-radius:6px;padding:4px 9px;font-size:12px;text-decoration:none}.p{background:#2563eb;color:#fff;border-color:#2563eb}.w{max-width:960px;margin:16px auto;padding:0 12px}.c{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:14px}iframe{width:100%;height:65vh;border:1px solid #e2e8f0;border-radius:6px;margin-top:10px;background:#fff}</style></head><body><header class="b"><span>${escapeHtml(opts.group)} / <strong>${escapeHtml(labelName)}</strong></span><span class="s"></span><a class="a" href="/preview/${qg}/${qf}">${escapeHtml(t(locale, 'renderer.viewPreview'))}</a><a class="a" href="/raw/${qg}/${qf}">${escapeHtml(t(locale, 'renderer.viewRaw'))}</a><a class="a p" href="/download/${qg}/${qf}">${escapeHtml(t(locale, 'renderer.downloadFile'))}</a></header><main class="w"><section class="c"><h1 style="margin:0 0 6px;font-size:15px">${escapeHtml(t(locale, 'renderer.largeShellTitle'))}</h1><p style="margin:0;color:#64748b;font-size:12.5px">${escapeHtml(t(locale, 'renderer.largeShellHint', { size: sizeText }))}</p><iframe src="/preview/${qg}/${qf}" title="${escapeHtml(t(locale, 'renderer.viewPreview'))}"></iframe></section></main></body></html>`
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
  const turnParts: string[] = []
  let qIndex = 0
  let totalHtmlBytes = 0
  let truncated = opts.turns.length > MAX_RENDER_TURNS
  const renderCount = Math.min(opts.turns.length, MAX_RENDER_TURNS)

  for (let idx = 0; idx < renderCount; idx++) {
    const remainingBudget = MAX_RENDER_HTML_BYTES - totalHtmlBytes
    if (remainingBudget <= 1024) {
      truncated = true
      break
    }
    const turn = opts.turns[idx]
    const isUser = turn.role === 'user'
    let anchorId = `turn-${idx + 1}`
    if (isUser) {
      qIndex += 1
      anchorId = `q-${qIndex}`
      const collapsed = turn.text.slice(0, 200).replace(/\s+/g, ' ').trim()
      const preview = collapsed.slice(0, 46)
      tocItems.push(
        `<li><a href="#${anchorId}"><span class="toc-idx">Q${qIndex}</span><span>${escapeHtml(preview)}${collapsed.length > 46 ? '…' : ''}</span></a></li>`
      )
    }
    const avatar = isUser ? '👤' : '🤖'
    const roleLabel = isUser
      ? escapeHtml(t(locale, 'renderer.roleUser'))
      : escapeHtml(t(locale, 'renderer.roleAi', { agent: opts.agent || 'Assistant' }))
    const body = renderMarkdownHtmlBounded(turn.text, locale, { maxOutputBytes: Math.max(512, remainingBudget - 512) })
    if (body.truncated) truncated = true
    const card = `<article id="${anchorId}" class="turn ${isUser ? 'turn-user' : 'turn-ai'}">
      <div class="turn-head">
        <span class="avatar ${isUser ? 'av-user' : 'av-ai'}">${avatar}</span>
        <span class="role-name">${roleLabel}</span>
        <span class="turn-num">#${idx + 1}</span>
      </div>
      <div class="turn-body md">${body.html}</div>
    </article>`
    turnParts.push(card)
    totalHtmlBytes += utf8ByteLength(card)
    if (truncated && totalHtmlBytes >= MAX_RENDER_HTML_BYTES - 1024) break
  }

  const turnCards = turnParts.length
    ? turnParts.join('\n')
    : `<div class="empty">${escapeHtml(t(locale, 'renderer.emptyChat'))}</div>`
  const truncBanner = truncated
    ? `<div class="warn-bar">${escapeHtml(t(locale, 'renderer.renderTruncatedNote'))}</div>`
    : ''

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
    ${truncBanner}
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
  let bodyHtml = ''
  let truncated = false
  if (opts.format === 'md') {
    const rendered = renderMarkdownHtmlBounded(opts.content, locale)
    bodyHtml = `<div class="md">${rendered.html}</div>`
    truncated = rendered.truncated
  } else {
    const parts: string[] = []
    let bytes = 0
    let pos = 0
    while (pos < opts.content.length) {
      const next = Math.min(opts.content.length, pos + MAX_RENDER_LINE_CHARS)
      const escaped = escapeHtml(opts.content.slice(pos, next))
      const eb = utf8ByteLength(escaped)
      if (bytes + eb > MAX_RENDER_HTML_BYTES || pos >= MAX_RENDER_MARKDOWN_BYTES) {
        truncated = true
        break
      }
      parts.push(escaped)
      bytes += eb
      pos = next
    }
    bodyHtml = `<pre class="raw-view">${parts.join('')}</pre>`
  }
  const truncBanner = truncated
    ? `<div class="warn-bar">${escapeHtml(t(locale, 'renderer.renderTruncatedNote'))}</div>`
    : ''
  const qg = encodeURIComponent(opts.group)
  const qf = encodeURIComponent(opts.filename)

  return `<!doctype html>
<html lang="${escapeHtml(t(locale, 'renderer.htmlLang'))}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)} — SharePod</title>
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
  <article class="doc-card">${truncBanner}${bodyHtml}</article>
</main>
${buildSharedScript(locale)}
</body>
</html>`
}

export function renderIndexPage(
  items: ReadonlyArray<{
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
  const capped = scoped.slice(0, MAX_INDEX_ITEMS)
  const byGroup = new Map<string, typeof capped>()
  for (const it of capped) {
    const g = it.group || 'default'
    const list = byGroup.get(g) || []
    list.push(it)
    byGroup.set(g, list)
  }

  let usedBytes = 0
  let shownCount = 0
  const sectionParts: string[] = []
  for (const [g, list] of byGroup.entries()) {
    const qg = encodeURIComponent(g)
    const rowParts: string[] = []
    for (const it of list) {
      const qf = encodeURIComponent(it.filename)
      const icon = it.sourceKind === 'chat' ? '💬' : '📄'
      const label = (it.chatMeta?.title || it.filename).slice(0, 160)
      const badge = it.chatMeta
        ? `<span class="pill">${escapeHtml(t(locale, 'renderer.indexChatBadge', { agent: it.chatMeta.agent, count: it.chatMeta.messageCount }))}</span>`
        : ''
      const row = `<li class="idx-row">
        <a class="idx-link" href="/s/${qg}/${qf}">${icon} ${escapeHtml(label)}</a>
        ${badge}
        <span class="spacer"></span>
        <span class="muted">${escapeHtml(new Date(it.createdAt).toLocaleString(dateLocale, { hour12: false }))}</span>
        <a class="btn" href="/download/${qg}/${qf}">${escapeHtml(t(locale, 'renderer.downloadShort'))}</a>
      </li>`
      const rowBytes = utf8ByteLength(row)
      if (usedBytes + rowBytes > MAX_INDEX_HTML_BYTES) break
      rowParts.push(row)
      usedBytes += rowBytes
      shownCount += 1
    }
    if (rowParts.length > 0) {
      sectionParts.push(
        `<section class="dir-card"><h2>📁 <a href="/d/${qg}/">${escapeHtml(g)}/</a> <span class="muted">(${list.length})</span></h2><ul class="idx-list">${rowParts.join('\n')}</ul></section>`
      )
    }
    if (usedBytes >= MAX_INDEX_HTML_BYTES) break
  }

  const sections = sectionParts.length
    ? sectionParts.join('\n')
    : `<div class="dir-card muted">${escapeHtml(t(locale, 'renderer.indexEmpty'))}</div>`
  const truncNotice =
    scoped.length > shownCount
      ? `<div class="warn-bar">${escapeHtml(t(locale, 'renderer.indexTruncated', { shown: shownCount, total: scoped.length }))}</div>`
      : ''
  const heading = filterGroup ? `📁 ${escapeHtml(filterGroup)}/` : escapeHtml(t(locale, 'renderer.indexTitle'))

  return `<!doctype html>
<html lang="${escapeHtml(t(locale, 'renderer.htmlLang'))}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(filterGroup ? `${filterGroup} — SharePod` : 'SharePod')}</title>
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
<main class="idx-wrap">${truncNotice}${sections}</main>
${buildSharedScript(locale)}
</body>
</html>`
}
