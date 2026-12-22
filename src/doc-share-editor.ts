// Custom editor frame for 1-click SharePod directly from any opened .md / .html document (SharePod v0.9).
// Works identically for local workspaces, SSH hosts, and paired remote Orca servers.
// - Bounded 16 KiB prefix format/filename detection (O(1) on multi-MB docs)
// - Bounded 64 KiB Preview & Source DOM views (never stuffs huge docs into iframe.srcdoc or <pre>)
// - Captures submittedVersion BEFORE async upload (eliminates version race)
// - Detached operationId polling + Cancel button + saved-file hint above 1 MiB
import type { EditorDocument } from 'orca/frame'
import {
  isTerminalPhase,
  shareTextWithChunking,
  utf8ByteLength,
  type ShareTextTransport
} from './chunk-upload'
import { resolveLocale, t, type UiLocale } from './i18n'
import type { OperationSnapshot, ShareFormat, ShareRecord, ShareResult } from './protocol'
import { escapeHtml, renderMarkdownHtmlBounded } from './renderer'

export const PREFIX_SCAN_MAX_CHARS = 16 * 1024
export const EDITOR_PREVIEW_MAX_CHARS = 64 * 1024
export const LARGE_DOC_HINT_BYTES = 1024 * 1024

function stripLeadingHtmlPrologue(raw: string): string {
  let s = String(raw || '').slice(0, PREFIX_SCAN_MAX_CHARS).replace(/^\uFEFF/, '').trimStart()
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

  // O(1) bounded prefix scan so Markdown docs with ```html fences remain Markdown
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
  const prefix = String(text || '').slice(0, PREFIX_SCAN_MAX_CHARS)

  if (format === 'html') {
    const titleMatch = prefix.match(/<title[^>]*>([\s\S]{0,200}?)<\/title>/i)
    const h1Match = prefix.match(/<h1[^>]*>([\s\S]{0,200}?)<\/h1>/i)
    const stem = sanitizeStem(titleMatch?.[1] || h1Match?.[1] || '')
    return `${stem || 'document'}${ext}`
  }

  let pos = 0
  for (let seen = 0; seen < 30 && pos < prefix.length; seen++) {
    const nl = prefix.indexOf('\n', pos)
    const end = nl >= 0 ? nl : prefix.length
    const line = prefix.slice(pos, end).replace(/\r$/, '')
    pos = nl >= 0 ? nl + 1 : prefix.length
    const m = line.match(/^#{1,3}\s+(.+?)\s*#*\s*$/)
    if (m) {
      const stem = sanitizeStem(m[1])
      if (stem) return `${stem}${ext}`
    }
  }
  return `document${ext}`
}

/** O(n) single-pass line count + estimated UTF-8 byte size without allocating intermediate split arrays. */
export function computeDocStats(text: string): { lines: number; bytes: number } {
  if (!text) return { lines: 0, bytes: 0 }
  let lines = 1
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 10) lines += 1
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4
      i += 1
    } else bytes += 3
  }
  return { lines, bytes }
}

export function formatDocSize(textOrBytes: string | number): string {
  const bytes = typeof textOrBytes === 'number' ? textOrBytes : computeDocStats(textOrBytes).bytes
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

function defaultFrameTransport(): ShareTextTransport {
  return {
    startShare: (req) => orca.plugin.request('share.start', req),
    beginUpload: (req) => orca.plugin.request('share.upload.begin', req),
    sendChunk: (req) => orca.plugin.request('share.upload.chunk', req),
    commitUpload: (req) => orca.plugin.request('share.upload.commit', req),
    abortUpload: (req) => orca.plugin.request('share.upload.abort', req),
    getStatus: (req) => orca.plugin.request('share.status', req),
    cancelOperation: (req) => orca.plugin.request('share.cancel', req)
  }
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
    transport?: ShareTextTransport
  } = {}
): {
  dispose(): void
  shareNow(opts?: {
    filename?: string
    group?: string
    format?: ShareFormat
    signal?: AbortSignal
    onProgress?: (percent: number) => void
    onOperation?: (snap: OperationSnapshot) => void
  }): Promise<{ result: ShareResult; submittedVersion: number }>
  cancelActive(operationId: string): Promise<void>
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
    async cancelActive(operationId: string) {
      const transport = opts.transport ?? defaultFrameTransport()
      await transport.cancelOperation({ operationId }).catch(() => {})
    },
    async shareNow(shareOpts = {}) {
      // Capture submittedVersion BEFORE async upload starts (eliminates post-share version race!)
      const submittedVersion = snap.version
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
        const result = await opts.requestShare(payload)
        return { result, submittedVersion }
      }
      const transport = opts.transport ?? defaultFrameTransport()
      const result = await shareTextWithChunking(payload, transport, {
        ...(shareOpts.signal ? { signal: shareOpts.signal } : {}),
        ...(shareOpts.onProgress ? { onProgress: shareOpts.onProgress } : {}),
        ...(shareOpts.onOperation ? { onOperation: shareOpts.onOperation } : {})
      })
      return { result, submittedVersion }
    }
  }
}

const EDITOR_STYLES = `
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; height: 100%; background: var(--orca-background, #0f172a); color: var(--orca-foreground, #e2e8f0); font-family: var(--orca-font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif); -webkit-font-smoothing: antialiased; }
.shell { display: flex; flex-direction: column; height: 100vh; overflow: hidden; }
.topbar { flex-shrink: 0; background: var(--orca-card, var(--orca-background)); border-bottom: 1px solid var(--orca-border, rgba(148,163,184,0.25)); padding: 10px 14px; display: flex; flex-direction: column; gap: 8px; }
.row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.brand { display: inline-flex; align-items: center; gap: 7px; font-weight: 700; font-size: 13.5px; }
.sub { color: var(--orca-muted-foreground, #94a3b8); font-size: 12px; }
.spacer { flex: 1; }
.seg { display: inline-flex; border: 1px solid var(--orca-border, rgba(148,163,184,0.25)); border-radius: calc(var(--orca-radius, 6px)); overflow: hidden; background: var(--orca-muted, rgba(148,163,184,0.1)); }
.seg button { border: none; background: transparent; color: var(--orca-muted-foreground, #94a3b8); padding: 4px 10px; font-size: 12px; font-weight: 500; cursor: pointer; }
.seg button.active { background: var(--orca-card, #1e293b); color: var(--orca-foreground, #f8fafc); }
.ctrl { border: 1px solid var(--orca-input, var(--orca-border, rgba(148,163,184,0.3))); background: var(--orca-background, transparent); color: var(--orca-foreground, inherit); border-radius: calc(var(--orca-radius, 6px)); padding: 5px 9px; font-size: 12.5px; font-family: inherit; min-width: 0; }
.ctrl:focus { outline: 2px solid var(--orca-ring, #3b82f6); outline-offset: -1px; }
.ctrl-name { flex: 1 1 180px; max-width: 280px; }
.ctrl-folder { flex: 0 1 155px; }
.ctrl-fmt { flex: 0 0 auto; }
.btn { border: 1px solid var(--orca-border, rgba(148,163,184,0.3)); background: var(--orca-secondary, transparent); color: var(--orca-secondary-foreground, var(--orca-foreground)); border-radius: calc(var(--orca-radius, 6px)); padding: 5px 11px; font-size: 12.5px; font-weight: 600; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
.btn:hover:not(:disabled) { background: var(--orca-accent, rgba(148,163,184,0.16)); }
.btn:disabled { opacity: 0.55; cursor: not-allowed; }
.btn-primary { background: var(--orca-primary, #2563eb); color: var(--orca-primary-foreground, #ffffff); border-color: var(--orca-primary, #2563eb); }
.btn-danger { border-color: var(--orca-destructive, #ef4444); color: var(--orca-destructive, #ef4444); }
.hint { font-size: 11.5px; color: var(--orca-muted-foreground, #94a3b8); padding: 4px 8px; border-radius: 5px; background: var(--orca-muted, rgba(148,163,184,0.1)); }
.banner { display: none; flex-direction: column; gap: 6px; padding: 8px 11px; border-radius: calc(var(--orca-radius, 6px)); border: 1px solid var(--orca-border, rgba(148,163,184,0.3)); background: var(--orca-muted, rgba(148,163,184,0.12)); font-size: 12.5px; }
.banner.show { display: flex; }
.banner.danger { border-color: var(--orca-destructive, #ef4444); color: var(--orca-destructive, #ef4444); }
.banner-title { font-weight: 600; }
.banner-url { font-family: var(--orca-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-size: 12px; padding: 4px 8px; border-radius: 5px; background: var(--orca-background, rgba(0,0,0,0.2)); border: 1px solid var(--orca-border, rgba(148,163,184,0.2)); word-break: break-all; user-select: all; }
.content { flex: 1; min-height: 0; overflow: auto; padding: 18px 20px 36px; }
.preview-card { max-width: 920px; margin: 0 auto; background: var(--orca-card, transparent); border: 1px solid var(--orca-border, rgba(148,163,184,0.2)); border-radius: 10px; padding: 22px 26px; }
.html-frame { width: 100%; height: calc(100vh - 150px); min-height: 320px; border: 1px solid var(--orca-border, rgba(148,163,184,0.25)); border-radius: 8px; background: #ffffff; }
.source-view { max-width: 980px; margin: 0 auto; padding: 14px 16px; border-radius: 8px; border: 1px solid var(--orca-border, rgba(148,163,184,0.25)); background: var(--orca-card, rgba(0,0,0,0.15)); font-family: var(--orca-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-size: 12.5px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; overflow-x: auto; }
.empty-note { max-width: 640px; margin: 36px auto; text-align: center; color: var(--orca-muted-foreground, #94a3b8); font-size: 13px; }
.trunc-note { max-width: 980px; margin: 0 auto 10px; font-size: 12px; color: var(--orca-muted-foreground, #94a3b8); }
.md { line-height: 1.7; font-size: 14px; word-break: break-word; }
.md h1, .md h2, .md h3 { margin: 16px 0 8px; font-weight: 700; }
.md code.inline-code { background: var(--orca-muted, rgba(148,163,184,0.16)); padding: 2px 5px; border-radius: 4px; font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 0.88em; }
.code-wrap { margin: 10px 0; border-radius: 8px; overflow: hidden; border: 1px solid var(--orca-border, rgba(148,163,184,0.25)); background: var(--orca-background, #020617); }
.code-bar { display: flex; justify-content: space-between; align-items: center; padding: 5px 10px; background: var(--orca-muted, rgba(148,163,184,0.12)); font-size: 11px; }
.code-wrap pre { margin: 0; padding: 11px 13px; overflow-x: auto; font-size: 12.5px; }
.table-wrap { overflow-x: auto; margin: 10px 0; }
.md table { border-collapse: collapse; width: 100%; font-size: 13px; }
.md th, .md td { border: 1px solid var(--orca-border, rgba(148,163,184,0.2)); padding: 7px 10px; text-align: left; }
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
  let uploadPercent: number | null = null
  let activeAbort: AbortController | null = null
  let activeOpId = ''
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
  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'btn btn-danger'
  cancelBtn.style.display = 'none'
  const shareBtn = document.createElement('button')
  shareBtn.type = 'button'
  shareBtn.className = 'btn btn-primary'
  rowTop.append(brand, statsEl, spacer, seg, cancelBtn, shareBtn)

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
  const optMd = document.createElement('option'); optMd.value = 'md'
  const optHtml = document.createElement('option'); optHtml.value = 'html'
  const optTxt = document.createElement('option'); optTxt.value = 'txt'
  formatSelect.append(optMd, optHtml, optTxt)
  rowCtrls.append(filenameInput, folderInput, formatSelect)

  const largeHint = document.createElement('div')
  largeHint.className = 'hint'
  largeHint.style.display = 'none'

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

  topbar.append(rowTop, rowCtrls, largeHint, banner)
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
    cancelBtn.textContent = t(locale, 'editor.cancelBtn')
    cancelBtn.style.display = isBusy ? '' : 'none'
    shareBtn.textContent = isBusy
      ? uploadPercent !== null
        ? t(locale, 'editor.sharingProgressBtn', { percent: uploadPercent })
        : t(locale, 'editor.sharingBtn')
      : t(locale, 'editor.shareBtn')
    filenameInput.placeholder = t(locale, 'editor.filenamePlaceholder')
    folderInput.placeholder = t(locale, 'editor.folderPlaceholder', {
      folder: defaultFolder || t(locale, 'panel.defaultFolderFallback')
    })
    largeHint.textContent = t(locale, 'editor.largeDocHint')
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
      largeHint.style.display = 'none'
      contentArea.innerHTML = `<div class="empty-note">${escapeHtml(t(locale, 'editor.loadingDoc'))}</div>`
      return
    }

    const stats = computeDocStats(currentSnap.text)
    statsEl.textContent = t(locale, 'editor.docStats', { lines: stats.lines, size: formatDocSize(stats.bytes) })
    largeHint.style.display = stats.bytes > LARGE_DOC_HINT_BYTES ? '' : 'none'

    if (!currentSnap.text.trim()) {
      contentArea.innerHTML = `<div class="empty-note">${escapeHtml(t(locale, 'editor.emptyDoc'))}</div>`
      return
    }

    const isTruncated = currentSnap.text.length > EDITOR_PREVIEW_MAX_CHARS
    const previewSlice = isTruncated ? currentSnap.text.slice(0, EDITOR_PREVIEW_MAX_CHARS) : currentSnap.text
    const activeFmt = (formatSelect.value as ShareFormat) || currentSnap.format

    contentArea.innerHTML = ''
    if (isTruncated) {
      const note = document.createElement('div')
      note.className = 'trunc-note'
      note.textContent = t(locale, 'editor.previewTruncated')
      contentArea.appendChild(note)
    }

    if (viewMode === 'source' || activeFmt === 'txt' || (activeFmt === 'html' && isTruncated)) {
      const pre = document.createElement('pre')
      pre.className = 'source-view'
      pre.textContent = previewSlice
      contentArea.appendChild(pre)
      return
    }

    if (activeFmt === 'html') {
      const iframe = document.createElement('iframe')
      iframe.className = 'html-frame'
      iframe.setAttribute('sandbox', '')
      iframe.setAttribute('title', t(locale, 'editor.viewPreview'))
      iframe.srcdoc = previewSlice
      contentArea.appendChild(iframe)
      return
    }

    const card = document.createElement('article')
    card.className = 'preview-card'
    const mdWrap = document.createElement('div')
    mdWrap.className = 'md'
    const rendered = renderMarkdownHtmlBounded(previewSlice, locale)
    mdWrap.innerHTML = stripInlineEventHandlers(rendered.html)
    card.appendChild(mdWrap)
    contentArea.appendChild(card)
  }

  const bridge = connectDocumentBridge((snap) => {
    const prevVersion = currentSnap.version
    currentSnap = snap
    if (!userEditedFormat) formatSelect.value = snap.format
    if (!userEditedFilename) filenameInput.value = snap.filename
    if (lastSharedItem && lastSharedVersion >= 0 && snap.version !== prevVersion && snap.version !== lastSharedVersion) {
      bannerTone = 'neutral'
      bannerText = t(locale, 'editor.outdatedNotice')
      renderBanner()
    }
    renderPreview()
  })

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
    if (key === 'language' || key === 'folderGranularity') void syncEditorSettings()
  })
  orca.on('theme', () => {})

  filenameInput.addEventListener('input', () => { userEditedFilename = true })
  formatSelect.addEventListener('change', () => {
    userEditedFormat = true
    if (!userEditedFilename) filenameInput.value = inferDocumentFilename(currentSnap.text, formatSelect.value as ShareFormat)
    renderPreview()
  })
  previewBtn.addEventListener('click', () => { viewMode = 'preview'; renderPreview() })
  sourceBtn.addEventListener('click', () => { viewMode = 'source'; renderPreview() })

  contentArea.addEventListener('click', (ev) => {
    const target = ev.target as HTMLElement | null
    const btn = target?.closest('.copy-code-btn') as HTMLButtonElement | null
    if (!btn) return
    const codeText = btn.closest('.code-wrap')?.querySelector('pre code')?.textContent || ''
    if (!codeText) return
    const markCopied = () => {
      const prev = btn.textContent
      btn.textContent = t(locale, 'renderer.copiedCode')
      setTimeout(() => { btn.textContent = prev || t(locale, 'renderer.copyCode') }, 1400)
    }
    if (utf8ByteLength(codeText) > 96 * 1024 && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(codeText).then(markCopied).catch(() => {})
      return
    }
    void orca.plugin.request('share.copy', { text: codeText }).then((res) => { if (res?.ok) markCopied() }).catch(() => {
      if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(codeText).then(markCopied).catch(() => {})
    })
  })

  cancelBtn.addEventListener('click', () => {
    activeAbort?.abort()
    if (activeOpId) void bridge.cancelActive(activeOpId)
  })

  shareBtn.addEventListener('click', () => {
    if (isBusy || !currentSnap.text.trim()) return
    isBusy = true
    uploadPercent = null
    activeAbort = new AbortController()
    activeOpId = ''
    applyCopyLabels()
    shareBtn.disabled = true

    void bridge
      .shareNow({
        filename: filenameInput.value.trim(),
        group: folderInput.value.trim(),
        format: formatSelect.value as ShareFormat,
        signal: activeAbort.signal,
        onProgress: (percent) => {
          uploadPercent = percent
          applyCopyLabels()
        },
        onOperation: (opSnap) => {
          if (!isTerminalPhase(opSnap.phase)) activeOpId = opSnap.operationId
        }
      })
      .then(({ result, submittedVersion }) => {
        if (result.ok && result.item) {
          lastSharedItem = result.item
          lastSharedVersion = submittedVersion
          if (currentSnap.version !== submittedVersion) {
            bannerTone = 'neutral'
            bannerText = t(locale, 'editor.outdatedNotice')
          } else {
            bannerTone = 'success'
            const base = result.deduplicated ? t(locale, 'editor.deduplicated') : t(locale, 'editor.sharedSuccess')
            const suffix = result.copied ? t(locale, 'editor.copiedSuffix') : ''
            bannerText = `${base}${suffix}`
          }
        } else {
          bannerTone = 'danger'
          bannerText = result.error || t(locale, 'editor.shareFailed')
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
        uploadPercent = null
        activeAbort = null
        activeOpId = ''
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
  window.addEventListener('unload', () => {
    activeAbort?.abort()
    bridge.dispose()
  })
}

if (
  typeof document !== 'undefined' &&
  typeof window !== 'undefined' &&
  typeof orca !== 'undefined' &&
  Boolean(orca.document)
) {
  bootstrapEditorFrame()
}
