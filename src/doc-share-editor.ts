// Custom editor frame for 1-click Intranet Share directly from any opened .md / .html document
// (works identically for local workspaces, SSH hosts, and paired remote Orca servers).
import type { EditorDocument } from 'orca/frame'
import { resolveLocale, t, type UiLocale } from './i18n'
import type { ShareFormat, ShareRecord, ShareResult } from './protocol'
import { escapeHtml, renderMarkdownHtml } from './renderer'

function stripLeadingHtmlPrologue(raw: string): string {
  let s = String(raw || '').replace(/^\uFEFF/, '').trimStart()
  while (s.length > 0) {
    if (s.startsWith('<!--')) {
      const end = s.indexOf('-->', 4)
      if (end < 0) return ''
      s = s.slice(end + 3).trimStart()
      continue
    }
    if (/^<\?xml\b/i.test(s)) {
      const end = s.indexOf('?>', 5)
      if (end < 0) return ''
      s = s.slice(end + 2).trimStart()
      continue
    }
    return s
  }
  return s
}

export function detectDocumentFormat(text: string, fileType?: string): ShareFormat {
  const ft = String(fileType || '')
    .trim()
    .toLowerCase()
    .replace(/^\./, '')
  if (ft === 'html' || ft === 'htm') return 'html'
  if (ft === 'md' || ft === 'markdown') return 'md'
  if (ft === 'txt') return 'txt'

  // Linear O(n) prologue scan (BOM, whitespace, HTML comments, XML PI) so Markdown docs containing
  // ```html <html>...</html> ``` code snippets stay Markdown with zero regex backtracking risk.
  const bodyStart = stripLeadingHtmlPrologue(text)
  if (/^(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)/i.test(bodyStart)) {
    return 'html'
  }
  return 'md'
}

function sanitizeStem(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/[`*_~#[\]()]/g, ' ')
    .trim()
    .replace(/[^A-Za-z0-9\u4e00-\u9fff._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 48)
}

export function inferDocumentFilename(text: string, format: ShareFormat): string {
  const ext = format === 'html' ? '.html' : format === 'txt' ? '.txt' : '.md'
  const src = String(text || '')

  if (format === 'html') {
    const titleMatch = src.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
    const h1Match = src.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)
    const stem = sanitizeStem(titleMatch?.[1] || h1Match?.[1] || '')
    return `${stem || 'document'}${ext}`
  }

  for (const line of src.replace(/\r\n/g, '\n').split('\n').slice(0, 30)) {
    const m = line.match(/^#{1,3}\s+(.+?)\s*#*\s*$/)
    if (m) {
      const stem = sanitizeStem(m[1])
      if (stem) return `${stem}${ext}`
    }
  }
  return `document${ext}`
}

export function formatDocSize(text: string): string {
  const bytes = new TextEncoder().encode(text).length
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function stripInlineEventHandlers(html: string): string {
  return String(html || '').replace(/\s+onclick="[^"]*"/gi, '')
}

export interface DocShareSessionState {
  text: string
  version: number
  readOnly: boolean
  format: ShareFormat
  filename: string
  locale: UiLocale
  loaded: boolean
}

/** Headless document bridge (used by the browser frame and unit-tested with `mockEditorHost`). */
export function connectDocumentBridge(
  onUpdate: (snap: DocShareSessionState) => void,
  opts: {
    requestShare?: (input: {
      content: string
      format: ShareFormat
      copyUrl: boolean
      sourceKind: 'file'
      filename?: string
      group?: string
    }) => Promise<ShareResult>
  } = {}
): {
  dispose(): void
  shareNow(opts?: {
    filename?: string
    group?: string
    format?: ShareFormat
  }): Promise<ShareResult>
  getSnapshot(): DocShareSessionState
} {
  let snap: DocShareSessionState = {
    text: '',
    version: 0,
    readOnly: true,
    format: 'md',
    filename: 'document.md',
    locale: resolveLocale('auto', typeof orca !== 'undefined' ? orca.locale : 'en'),
    loaded: false
  }
  let disposed = false

  const applyDoc = (doc: EditorDocument) => {
    if (disposed) return
    // Guard against duplicate replay (onDidChange + get) and stale out-of-order get() resolution
    if (snap.loaded && doc.version <= snap.version) return
    const text = doc.content.kind === 'text' ? doc.content.text : ''
    const nextFormat = detectDocumentFormat(text, doc.fileType)
    const nextFilename = inferDocumentFilename(text, nextFormat)
    snap = {
      ...snap,
      text,
      version: doc.version,
      readOnly: doc.readOnly,
      format: nextFormat,
      filename: nextFilename,
      loaded: true
    }
    onUpdate(snap)
  }

  const subs: Array<{ dispose(): void }> = []
  if (typeof orca !== 'undefined' && orca.document) {
    subs.push(orca.document.onDidChange(applyDoc))
    void orca.document.get().then(applyDoc).catch(() => {})
  }

  return {
    dispose() {
      disposed = true
      for (const s of subs) s.dispose()
    },
    getSnapshot() {
      return snap
    },
    async shareNow(shareOpts = {}) {
      // Per-call overrides without freezing future document-driven format/filename auto-detection
      const grp = (shareOpts.group || '').trim()
      const fn = (shareOpts.filename !== undefined ? shareOpts.filename : snap.filename).trim()
      const fmt = shareOpts.format ?? snap.format
      const payload = {
        content: snap.text,
        format: fmt,
        copyUrl: true,
        sourceKind: 'file' as const,
        ...(fn ? { filename: fn } : {}),
        ...(grp ? { group: grp } : {})
      }
      if (opts.requestShare) {
        return opts.requestShare(payload)
      }
      return orca.plugin.request('share.text', payload)
    }
  }
}

const EDITOR_STYLES = `
:root {
  color-scheme: light dark;
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  height: 100%;
  background: var(--orca-background, #0f172a);
  color: var(--orca-foreground, #e2e8f0);
  font-family: var(--orca-font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif);
  -webkit-font-smoothing: antialiased;
}
.shell {
  display: flex;
  flex-direction: column;
  height: 100vh;
  overflow: hidden;
}
.topbar {
  flex-shrink: 0;
  background: var(--orca-card, var(--orca-background));
  border-bottom: 1px solid var(--orca-border, rgba(148, 163, 184, 0.25));
  padding: 10px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-weight: 700;
  font-size: 13.5px;
}
.sub {
  color: var(--orca-muted-foreground, #94a3b8);
  font-size: 12px;
}
.spacer { flex: 1; }
.seg {
  display: inline-flex;
  border: 1px solid var(--orca-border, rgba(148, 163, 184, 0.25));
  border-radius: calc(var(--orca-radius, 6px));
  overflow: hidden;
  background: var(--orca-muted, rgba(148, 163, 184, 0.1));
}
.seg button {
  border: none;
  background: transparent;
  color: var(--orca-muted-foreground, #94a3b8);
  padding: 4px 10px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.seg button.active {
  background: var(--orca-card, #1e293b);
  color: var(--orca-foreground, #f8fafc);
}
.ctrl {
  border: 1px solid var(--orca-input, var(--orca-border, rgba(148, 163, 184, 0.3)));
  background: var(--orca-background, transparent);
  color: var(--orca-foreground, inherit);
  border-radius: calc(var(--orca-radius, 6px));
  padding: 5px 9px;
  font-size: 12.5px;
  font-family: inherit;
  min-width: 0;
}
.ctrl:focus {
  outline: 2px solid var(--orca-ring, #3b82f6);
  outline-offset: -1px;
}
.ctrl-name { flex: 1 1 180px; max-width: 280px; }
.ctrl-folder { flex: 0 1 155px; }
.ctrl-fmt { flex: 0 0 auto; }
.btn {
  border: 1px solid var(--orca-border, rgba(148, 163, 184, 0.3));
  background: var(--orca-secondary, transparent);
  color: var(--orca-secondary-foreground, var(--orca-foreground));
  border-radius: calc(var(--orca-radius, 6px));
  padding: 5px 11px;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}
.btn:hover:not(:disabled) {
  background: var(--orca-accent, rgba(148, 163, 184, 0.16));
  color: var(--orca-accent-foreground, var(--orca-foreground));
}
.btn:disabled { opacity: 0.55; cursor: not-allowed; }
.btn-primary {
  background: var(--orca-primary, #2563eb);
  color: var(--orca-primary-foreground, #ffffff);
  border-color: var(--orca-primary, #2563eb);
}
.btn-primary:hover:not(:disabled) {
  filter: brightness(0.95);
  background: var(--orca-primary, #2563eb);
  color: var(--orca-primary-foreground, #ffffff);
}
.banner {
  display: none;
  flex-direction: column;
  gap: 6px;
  padding: 8px 11px;
  border-radius: calc(var(--orca-radius, 6px));
  border: 1px solid var(--orca-border, rgba(148, 163, 184, 0.3));
  background: var(--orca-muted, rgba(148, 163, 184, 0.12));
  font-size: 12.5px;
}
.banner.show { display: flex; }
.banner.danger {
  border-color: var(--orca-destructive, #ef4444);
  color: var(--orca-destructive, #ef4444);
}
.banner-title { font-weight: 600; }
.banner-url {
  font-family: var(--orca-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 12px;
  padding: 4px 8px;
  border-radius: 5px;
  background: var(--orca-background, rgba(0, 0, 0, 0.2));
  border: 1px solid var(--orca-border, rgba(148, 163, 184, 0.2));
  word-break: break-all;
  user-select: all;
}
.content {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 18px 20px 36px;
}
.preview-card {
  max-width: 920px;
  margin: 0 auto;
  background: var(--orca-card, transparent);
  border: 1px solid var(--orca-border, rgba(148, 163, 184, 0.2));
  border-radius: 10px;
  padding: 22px 26px;
}
.html-frame {
  width: 100%;
  height: calc(100vh - 150px);
  min-height: 320px;
  border: 1px solid var(--orca-border, rgba(148, 163, 184, 0.25));
  border-radius: 8px;
  background: #ffffff;
}
.source-view {
  max-width: 980px;
  margin: 0 auto;
  padding: 14px 16px;
  border-radius: 8px;
  border: 1px solid var(--orca-border, rgba(148, 163, 184, 0.25));
  background: var(--orca-card, rgba(0, 0, 0, 0.15));
  font-family: var(--orca-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 12.5px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-x: auto;
}
.empty-note {
  max-width: 640px;
  margin: 36px auto;
  text-align: center;
  color: var(--orca-muted-foreground, #94a3b8);
  font-size: 13px;
}
.md { line-height: 1.7; font-size: 14px; word-break: break-word; }
.md > *:first-child { margin-top: 0; }
.md > *:last-child { margin-bottom: 0; }
.md h1, .md h2, .md h3, .md h4 { margin: 16px 0 8px; line-height: 1.35; font-weight: 700; }
.md h1 { font-size: 1.45em; border-bottom: 1px solid var(--orca-border, rgba(148,163,184,0.25)); padding-bottom: 5px; }
.md h2 { font-size: 1.22em; border-bottom: 1px solid var(--orca-border, rgba(148,163,184,0.2)); padding-bottom: 4px; }
.md a { color: var(--orca-primary, #3b82f6); text-decoration: none; }
.md a:hover { text-decoration: underline; }
.md p { margin: 8px 0; }
.md hr { border: none; border-top: 1px solid var(--orca-border, rgba(148,163,184,0.25)); margin: 14px 0; }
.md blockquote {
  margin: 10px 0;
  padding: 6px 12px;
  border-left: 3px solid var(--orca-primary, #3b82f6);
  color: var(--orca-muted-foreground, #94a3b8);
  background: var(--orca-muted, rgba(148,163,184,0.1));
  border-radius: 0 6px 6px 0;
}
.md code.inline-code {
  background: var(--orca-muted, rgba(148,163,184,0.16));
  padding: 2px 5px;
  border-radius: 4px;
  font-family: var(--orca-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 0.88em;
}
.code-wrap {
  margin: 10px 0;
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--orca-border, rgba(148,163,184,0.25));
  background: var(--orca-background, #020617);
}
.code-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 5px 10px;
  background: var(--orca-muted, rgba(148,163,184,0.12));
  color: var(--orca-muted-foreground, #94a3b8);
  font-size: 11px;
}
.code-lang {
  font-family: var(--orca-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  text-transform: uppercase;
}
.copy-code-btn {
  border: 1px solid var(--orca-border, rgba(148,163,184,0.3));
  background: transparent;
  color: var(--orca-foreground, inherit);
  border-radius: 4px;
  padding: 2px 7px;
  font-size: 11px;
  cursor: pointer;
}
.code-wrap pre {
  margin: 0;
  padding: 11px 13px;
  overflow-x: auto;
  font-size: 12.5px;
  line-height: 1.5;
  font-family: var(--orca-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
}
.table-wrap { overflow-x: auto; margin: 10px 0; border: 1px solid var(--orca-border, rgba(148,163,184,0.25)); border-radius: 6px; }
.md table { border-collapse: collapse; width: 100%; font-size: 13px; }
.md th, .md td { border-bottom: 1px solid var(--orca-border, rgba(148,163,184,0.2)); border-right: 1px solid var(--orca-border, rgba(148,163,184,0.2)); padding: 7px 10px; text-align: left; }
.md th:last-child, .md td:last-child { border-right: none; }
.md tr:last-child td { border-bottom: none; }
.md th { background: var(--orca-muted, rgba(148,163,184,0.12)); font-weight: 600; }
.md ul, .md ol { padding-left: 22px; margin: 8px 0; }
.md li { margin: 4px 0; }
.chk { display: inline-block; width: 15px; text-align: center; font-weight: 700; color: var(--orca-muted-foreground, #94a3b8); }
.chk.done { color: #16a34a; }
`

function computeDefaultFolder(granularity: unknown): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  return granularity === 'hour' ? `${day}-${p(d.getHours())}` : day
}

function bootstrapEditorFrame(): void {
  const styleEl = document.createElement('style')
  styleEl.textContent = EDITOR_STYLES
  document.head.appendChild(styleEl)

  let locale: UiLocale = resolveLocale('auto', orca.locale)
  let defaultFolder = ''
  let viewMode: 'preview' | 'source' = 'preview'
  let isBusy = false
  let lastSharedItem: ShareRecord | null = null
  let lastSharedVersion = -1
  let bannerTone: 'success' | 'danger' | 'neutral' = 'neutral'
  let bannerText = ''
  let userEditedFilename = false
  let userEditedFormat = false

  const shell = document.createElement('div')
  shell.className = 'shell'

  const topbar = document.createElement('header')
  topbar.className = 'topbar'

  // Row 1: Title, stats, Preview/Source toggle, primary Share button
  const rowTop = document.createElement('div')
  rowTop.className = 'row'

  const brand = document.createElement('span')
  brand.className = 'brand'
  const statsEl = document.createElement('span')
  statsEl.className = 'sub'
  const spacer = document.createElement('span')
  spacer.className = 'spacer'

  const seg = document.createElement('div')
  seg.className = 'seg'
  const previewBtn = document.createElement('button')
  previewBtn.type = 'button'
  const sourceBtn = document.createElement('button')
  sourceBtn.type = 'button'
  seg.append(previewBtn, sourceBtn)

  const shareBtn = document.createElement('button')
  shareBtn.type = 'button'
  shareBtn.className = 'btn btn-primary'

  rowTop.append(brand, statsEl, spacer, seg, shareBtn)

  // Row 2: Editable filename, optional folder, format selector
  const rowCtrls = document.createElement('div')
  rowCtrls.className = 'row'

  const filenameInput = document.createElement('input')
  filenameInput.type = 'text'
  filenameInput.className = 'ctrl ctrl-name'

  const folderInput = document.createElement('input')
  folderInput.type = 'text'
  folderInput.className = 'ctrl ctrl-folder'

  const formatSelect = document.createElement('select')
  formatSelect.className = 'ctrl ctrl-fmt'
  const optMd = document.createElement('option')
  optMd.value = 'md'
  const optHtml = document.createElement('option')
  optHtml.value = 'html'
  const optTxt = document.createElement('option')
  optTxt.value = 'txt'
  formatSelect.append(optMd, optHtml, optTxt)

  rowCtrls.append(filenameInput, folderInput, formatSelect)

  // Result / status banner
  const banner = document.createElement('div')
  banner.className = 'banner'
  const bannerTitle = document.createElement('div')
  bannerTitle.className = 'banner-title'
  const bannerUrl = document.createElement('code')
  bannerUrl.className = 'banner-url'
  const bannerActions = document.createElement('div')
  bannerActions.className = 'row'
  const copyBtn = document.createElement('button')
  copyBtn.type = 'button'
  copyBtn.className = 'btn'
  const openBtn = document.createElement('button')
  openBtn.type = 'button'
  openBtn.className = 'btn'
  bannerActions.append(copyBtn, openBtn)
  banner.append(bannerTitle, bannerUrl, bannerActions)

  topbar.append(rowTop, rowCtrls, banner)

  const contentArea = document.createElement('main')
  contentArea.className = 'content'

  shell.append(topbar, contentArea)
  document.body.innerHTML = ''
  document.body.appendChild(shell)

  let currentSnap: DocShareSessionState = {
    text: '',
    version: 0,
    readOnly: true,
    format: 'md',
    filename: 'document.md',
    locale,
    loaded: false
  }

  function applyCopyLabels(): void {
    brand.textContent = `🔗 ${t(locale, 'editor.title')}`
    brand.title = t(locale, 'editor.subtitle')
    previewBtn.textContent = t(locale, 'editor.viewPreview')
    sourceBtn.textContent = t(locale, 'editor.viewSource')
    shareBtn.textContent = isBusy ? t(locale, 'editor.sharingBtn') : t(locale, 'editor.shareBtn')
    filenameInput.placeholder = t(locale, 'editor.filenamePlaceholder')
    folderInput.placeholder = t(locale, 'editor.folderPlaceholder', {
      folder: defaultFolder || t(locale, 'panel.defaultFolderFallback')
    })
    optMd.textContent = t(locale, 'panel.format.md')
    optHtml.textContent = t(locale, 'panel.format.html')
    optTxt.textContent = t(locale, 'panel.format.txt')
    copyBtn.textContent = t(locale, 'editor.copyLink')
    openBtn.textContent = t(locale, 'editor.openBrowser')
  }

  function renderBanner(): void {
    if (!bannerText) {
      banner.className = 'banner'
      return
    }
    banner.className = `banner show${bannerTone === 'danger' ? ' danger' : ''}`
    bannerTitle.textContent = bannerText
    if (lastSharedItem && bannerTone !== 'danger') {
      bannerUrl.style.display = ''
      bannerUrl.textContent = lastSharedItem.url
      bannerActions.style.display = ''
      openBtn.style.display = orca.shell?.openExternal ? '' : 'none'
    } else {
      bannerUrl.style.display = 'none'
      bannerActions.style.display = 'none'
    }
  }

  function renderPreview(): void {
    previewBtn.className = viewMode === 'preview' ? 'active' : ''
    sourceBtn.className = viewMode === 'source' ? 'active' : ''
    shareBtn.disabled = isBusy || !currentSnap.loaded || !currentSnap.text.trim()

    if (!currentSnap.loaded) {
      statsEl.textContent = t(locale, 'editor.loadingDoc')
      contentArea.innerHTML = `<div class="empty-note">${escapeHtml(t(locale, 'editor.loadingDoc'))}</div>`
      return
    }

    const lines = currentSnap.text ? currentSnap.text.replace(/\r\n/g, '\n').split('\n').length : 0
    statsEl.textContent = t(locale, 'editor.docStats', { lines, size: formatDocSize(currentSnap.text) })

    if (!currentSnap.text.trim()) {
      contentArea.innerHTML = `<div class="empty-note">${escapeHtml(t(locale, 'editor.emptyDoc'))}</div>`
      return
    }

    const activeFmt = (formatSelect.value as ShareFormat) || currentSnap.format
    if (viewMode === 'source' || activeFmt === 'txt') {
      const pre = document.createElement('pre')
      pre.className = 'source-view'
      pre.textContent = currentSnap.text
      contentArea.innerHTML = ''
      contentArea.appendChild(pre)
      return
    }

    if (activeFmt === 'html') {
      // Strictly sandboxed iframe prevents untrusted HTML documents from executing scripts or accessing window.orca
      const iframe = document.createElement('iframe')
      iframe.className = 'html-frame'
      iframe.setAttribute('sandbox', '')
      iframe.setAttribute('title', t(locale, 'editor.viewPreview'))
      iframe.srcdoc = currentSnap.text
      contentArea.innerHTML = ''
      contentArea.appendChild(iframe)
      return
    }

    const card = document.createElement('article')
    card.className = 'preview-card'
    const mdWrap = document.createElement('div')
    mdWrap.className = 'md'
    mdWrap.innerHTML = stripInlineEventHandlers(renderMarkdownHtml(currentSnap.text, locale))
    card.appendChild(mdWrap)
    contentArea.innerHTML = ''
    contentArea.appendChild(card)
  }

  const bridge = connectDocumentBridge((snap) => {
    const prevVersion = currentSnap.version
    currentSnap = snap
    if (!userEditedFormat) {
      formatSelect.value = snap.format
    }
    if (!userEditedFilename) {
      filenameInput.value = snap.filename
    }
    if (lastSharedItem && lastSharedVersion >= 0 && snap.version !== prevVersion && snap.version !== lastSharedVersion) {
      bannerTone = 'neutral'
      bannerText = t(locale, 'editor.outdatedNotice')
      renderBanner()
    }
    renderPreview()
  })

  // Load saved language & folder granularity settings without blocking on remote-host worker scans
  async function syncEditorSettings(): Promise<void> {
    try {
      const [langSetting, granSetting] = await Promise.all([
        orca.settings.get('language'),
        orca.settings.get('folderGranularity')
      ])
      locale = resolveLocale(typeof langSetting === 'string' ? langSetting : 'auto', orca.locale)
      defaultFolder = computeDefaultFolder(granSetting)
    } catch {
      locale = resolveLocale('auto', orca.locale)
      defaultFolder = computeDefaultFolder('day')
    }
    applyCopyLabels()
    renderPreview()
  }

  void syncEditorSettings()

  orca.settings.onDidChange(({ key }) => {
    if (key !== 'language' && key !== 'folderGranularity') return
    void syncEditorSettings()
  })

  orca.on('theme', () => {
    // Theme CSS variables update in place on :root
  })

  filenameInput.addEventListener('input', () => {
    userEditedFilename = true
  })

  formatSelect.addEventListener('change', () => {
    userEditedFormat = true
    if (!userEditedFilename) {
      filenameInput.value = inferDocumentFilename(currentSnap.text, formatSelect.value as ShareFormat)
    }
    renderPreview()
  })

  previewBtn.addEventListener('click', () => {
    viewMode = 'preview'
    renderPreview()
  })

  sourceBtn.addEventListener('click', () => {
    viewMode = 'source'
    renderPreview()
  })

  // Delegated click handler for code-block copy buttons (zero inline onclick)
  contentArea.addEventListener('click', (ev) => {
    const target = ev.target as HTMLElement | null
    const btn = target?.closest('.copy-code-btn') as HTMLButtonElement | null
    if (!btn) return
    const codeEl = btn.closest('.code-wrap')?.querySelector('pre code')
    const codeText = codeEl?.textContent || ''
    if (!codeText) return
    void orca.plugin
      .request('share.copy', { text: codeText })
      .then((res) => {
        if (!res?.ok) return
        const prev = btn.textContent
        btn.textContent = t(locale, 'renderer.copiedCode')
        setTimeout(() => {
          btn.textContent = prev || t(locale, 'renderer.copyCode')
        }, 1400)
      })
      .catch(() => {})
  })

  shareBtn.addEventListener('click', () => {
    if (isBusy || !currentSnap.text.trim()) return
    isBusy = true
    applyCopyLabels()
    shareBtn.disabled = true
    void bridge
      .shareNow({
        filename: filenameInput.value.trim(),
        group: folderInput.value.trim(),
        format: formatSelect.value as ShareFormat
      })
      .then((res) => {
        if (res.ok && res.item) {
          lastSharedItem = res.item
          lastSharedVersion = currentSnap.version
          bannerTone = 'success'
          const base = res.deduplicated ? t(locale, 'editor.deduplicated') : t(locale, 'editor.sharedSuccess')
          const suffix = res.copied ? t(locale, 'editor.copiedSuffix') : ''
          bannerText = `${base}${suffix}`
        } else {
          bannerTone = 'danger'
          bannerText = res.error || t(locale, 'editor.shareFailed')
        }
        renderBanner()
      })
      .catch((err) => {
        bannerTone = 'danger'
        bannerText = `${t(locale, 'editor.shareFailed')}: ${String(err)}`
        renderBanner()
      })
      .finally(() => {
        isBusy = false
        applyCopyLabels()
        renderPreview()
      })
  })

  copyBtn.addEventListener('click', () => {
    if (!lastSharedItem) return
    void orca.plugin
      .request('share.copy', { text: lastSharedItem.url })
      .then((res) => {
        bannerTone = res.ok ? 'success' : 'danger'
        bannerText = res.ok ? t(locale, 'editor.copied') : res.error || t(locale, 'editor.copyFailed')
        renderBanner()
      })
      .catch((err) => {
        bannerTone = 'danger'
        bannerText = `${t(locale, 'editor.copyFailed')}: ${String(err)}`
        renderBanner()
      })
  })

  openBtn.addEventListener('click', () => {
    if (!lastSharedItem) return
    if (!orca.shell?.openExternal) {
      bannerTone = 'danger'
      bannerText = t(locale, 'editor.openFailed')
      renderBanner()
      return
    }
    void orca.shell.openExternal(lastSharedItem.url).catch(() => {})
  })

  applyCopyLabels()
  renderPreview()

  window.addEventListener('unload', () => bridge.dispose())
}

if (
  typeof document !== 'undefined' &&
  typeof window !== 'undefined' &&
  typeof orca !== 'undefined' &&
  Boolean(orca.document)
) {
  bootstrapEditorFrame()
}
