import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  EmptyState,
  env,
  Heading,
  IconButton,
  Input,
  List,
  ListItem,
  on,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  shell,
  Stack,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import { resolveLocale, t, type MessageKey, type UiLocale } from './i18n'
import type { ShareFormat, ShareRecord, ShareResult, ShareState } from './protocol'

const state = atom<ShareState | null>(null)
const chatQuery = atom('')
const customGroup = atom('')
const sessionIdInput = atom('')
const tokenInput = atom('')
const format = atom<ShareFormat>('format', 'md', { persist: 'plugin' })
const draft = atom('')
const busy = atom(false)
const lastItem = atom<ShareRecord | null>(null)
const notice = atom<{ tone: 'success' | 'danger' | 'neutral'; text: string } | null>(null)

let panelSignal: AbortSignal | undefined
let refreshInFlight: Promise<void> | null = null

function activeLocale(st: ShareState | null): UiLocale {
  return resolveLocale(st?.language ?? 'auto', env.locale)
}

function refresh(): Promise<void> {
  if (refreshInFlight) return refreshInFlight
  const loc = activeLocale(read(state))
  const signal = panelSignal
  const req = env.locale
    ? plugin.request('share.state', { locale: env.locale }, signal ? { signal } : undefined)
    : plugin.request('share.state', undefined, signal ? { signal } : undefined)
  const current = req
    .then((next) => {
      if (!signal?.aborted) set(state, next)
    })
    .catch((err) => {
      if (!signal?.aborted) {
        set(notice, { tone: 'danger', text: t(loc, 'panel.notice.stateFailed', { error: String(err) }) })
      }
    })
    .finally(() => {
      if (refreshInFlight === current) refreshInFlight = null
    })
  refreshInFlight = current
  return current
}

function showResult(res: ShareResult, okKey: MessageKey): void {
  const loc = activeLocale(read(state))
  if (res.ok && res.item) {
    set(lastItem, res.item)
    const baseLabel = res.deduplicated ? t(loc, 'panel.notice.deduplicated') : t(loc, okKey)
    const copiedSuffix = res.copied ? t(loc, 'panel.notice.copiedSuffix') : ''
    set(notice, { tone: 'success', text: `${baseLabel}${copiedSuffix}` })
  } else {
    set(notice, { tone: 'danger', text: res.error || t(loc, 'panel.notice.shareFailed') })
  }
}

async function runShareAction(action: () => Promise<ShareResult>, okKey: MessageKey): Promise<boolean> {
  if (read(busy)) return false
  const loc = activeLocale(read(state))
  set(busy, true)
  set(notice, null)
  try {
    const res = await action()
    showResult(res, okKey)
    return res.ok
  } catch (err) {
    set(notice, { tone: 'danger', text: `${t(loc, 'panel.notice.shareFailed')}: ${String(err)}` })
    return false
  } finally {
    set(busy, false)
  }
}

async function handleShareClipboard(): Promise<void> {
  const grp = read(customGroup).trim()
  await runShareAction(
    () =>
      plugin.request('share.clipboard', {
        format: read(format),
        ...(grp ? { group: grp } : {})
      }),
    'panel.notice.sharedClipboard'
  )
}

async function handleShareFile(absPath: string): Promise<void> {
  const grp = read(customGroup).trim()
  await runShareAction(
    () =>
      plugin.request('share.file', {
        filePath: absPath,
        copyUrl: true,
        ...(grp ? { group: grp } : {})
      }),
    'panel.notice.sharedFile'
  )
}

async function handleShareTerminal(terminalId: string, title: string): Promise<void> {
  const grp = read(customGroup).trim()
  await runShareAction(
    () =>
      plugin.request('share.terminal', {
        terminalId,
        title,
        maxLines: 300,
        copyUrl: true,
        ...(grp ? { group: grp } : {})
      }),
    'panel.notice.sharedTerminal'
  )
}

async function handleShareChat(sessionId: string, title: string, agent: string): Promise<void> {
  const grp = read(customGroup).trim()
  await runShareAction(
    () =>
      plugin.request('share.chat', {
        sessionId,
        title,
        agent,
        limit: 100,
        copyUrl: true,
        ...(grp ? { group: grp } : {})
      }),
    'panel.notice.sharedChat'
  )
}

async function handleShareDraft(): Promise<void> {
  const grp = read(customGroup).trim()
  const ok = await runShareAction(
    () =>
      plugin.request('share.text', {
        content: read(draft),
        format: read(format),
        copyUrl: true,
        ...(grp ? { group: grp } : {})
      }),
    'panel.notice.sharedText'
  )
  if (ok) set(draft, '')
}

async function handleCopy(url: string): Promise<void> {
  const loc = activeLocale(read(state))
  try {
    const res = await plugin.request('share.copy', { text: url })
    set(
      notice,
      res.ok
        ? { tone: 'success', text: t(loc, 'panel.notice.copied') }
        : { tone: 'danger', text: res.error || t(loc, 'panel.notice.copyFailed') }
    )
  } catch (err) {
    set(notice, { tone: 'danger', text: `${t(loc, 'panel.notice.copyFailed')}: ${String(err)}` })
  }
}

async function handleRemove(id: string): Promise<void> {
  const loc = activeLocale(read(state))
  try {
    await plugin.request('share.remove', { id })
    if (read(lastItem)?.id === id) {
      set(lastItem, null)
      set(notice, null)
    }
  } catch (err) {
    set(notice, { tone: 'danger', text: t(loc, 'panel.notice.removeFailed', { error: String(err) }) })
  }
}

async function handleSaveToken(): Promise<void> {
  const tok = read(tokenInput).trim()
  if (!tok || read(busy)) return
  const loc = activeLocale(read(state))
  set(busy, true)
  try {
    await plugin.request('share.setToken', { token: tok })
    set(tokenInput, '')
    set(lastItem, null)
    set(notice, { tone: 'success', text: t(loc, 'panel.notice.tokenSaved') })
  } catch (err) {
    set(notice, { tone: 'danger', text: t(loc, 'panel.notice.tokenFailed', { error: String(err) }) })
  } finally {
    set(busy, false)
  }
}

async function handleClearToken(): Promise<void> {
  if (read(busy)) return
  const loc = activeLocale(read(state))
  set(busy, true)
  try {
    await plugin.request('share.setToken', { token: '' })
    set(tokenInput, '')
    set(lastItem, null)
    set(notice, { tone: 'neutral', text: t(loc, 'panel.notice.tokenCleared') })
  } catch (err) {
    set(notice, { tone: 'danger', text: t(loc, 'panel.notice.tokenFailed', { error: String(err) }) })
  } finally {
    set(busy, false)
  }
}

async function handleShareSessionId(): Promise<void> {
  const sid = read(sessionIdInput).trim()
  if (!sid) return
  const grp = read(customGroup).trim()
  const ok = await runShareAction(
    () =>
      plugin.request('share.chat', {
        sessionId: sid,
        copyUrl: true,
        ...(grp ? { group: grp } : {})
      }),
    'panel.notice.sharedChat'
  )
  if (ok) set(sessionIdInput, '')
}

export function setup(ctx: PanelContext): void {
  panelSignal = ctx.signal
  ctx.subscriptions.push({
    dispose() {
      if (panelSignal === ctx.signal) panelSignal = undefined
      refreshInFlight = null
    }
  })
  ctx.subscriptions.push(plugin.on('share.updated', (next) => set(state, next)))
  ctx.subscriptions.push(on('workspace.changed', () => void refresh()))
  void refresh()
}

export default function Panel() {
  const st = read(state)
  const loc = activeLocale(st)
  const isBusy = read(busy)
  const msg = read(notice)
  const recent = read(lastItem)
  const items = st?.items || []
  const chats = st?.chats || []
  const q = read(chatQuery).trim().toLowerCase()
  const filteredChats = q
    ? chats.filter(
        (c) =>
          c.title.toLowerCase().includes(q) ||
          c.agent.toLowerCase().includes(q) ||
          (c.workspace || '').toLowerCase().includes(q)
      )
    : chats
  const recentFiles = st?.recentFiles || []
  const terminals = st?.terminals || []
  const folderLabel = st?.defaultFolder || t(loc, 'panel.defaultFolderFallback')
  const modeLabel = !st
    ? '...'
    : st.mode === 'http-put'
      ? t(loc, 'panel.mode.httpPut')
      : st.serverRunning
        ? t(loc, 'panel.mode.lanOnline')
        : t(loc, 'panel.mode.lanReady')

  const grouped = new Map<string, ShareRecord[]>()
  for (const it of items) {
    const list = grouped.get(it.group) || []
    list.push(it)
    grouped.set(it.group, list)
  }

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>{t(loc, 'panel.title')}</Heading>
        <Row gap="xs" align="center">
          <Badge tone={st?.serverRunning || st?.mode === 'http-put' ? 'success' : 'neutral'}>{modeLabel}</Badge>
          <IconButton icon="refresh" label={t(loc, 'panel.refresh')} variant="ghost" size="sm" onPress={() => void refresh()} />
        </Row>
      </Row>

      <Stack gap="xs">
        <Button icon="copy" disabled={isBusy} onPress={handleShareClipboard}>
          {t(loc, 'panel.shareClipboardBtn', { folder: folderLabel })}
        </Button>
        <Text muted size="xs">
          {t(loc, 'panel.shareClipboardHint')}
        </Text>
      </Stack>

      {msg && (
        <Callout tone={msg.tone} title={msg.text}>
          {recent && msg.tone === 'success' ? (
            <Stack gap="xs">
              <Code>{recent.url}</Code>
              <Row gap="xs">
                <Button size="xs" variant="outline" icon="copy" onPress={() => handleCopy(recent.url)}>
                  {t(loc, 'panel.copyLink')}
                </Button>
                <Button size="xs" variant="ghost" icon="open-external" onPress={() => shell.openExternal(recent.url)}>
                  {t(loc, 'panel.openBrowser')}
                </Button>
              </Row>
            </Stack>
          ) : null}
        </Callout>
      )}

      {chats.length > 0 && (
        <Collapsible title={t(loc, 'panel.chatsTitle', { count: chats.length })} defaultOpen>
          <Stack gap="xs">
            <Input
              label={t(loc, 'panel.searchChatsLabel')}
              labelHidden
              type="search"
              placeholder={t(loc, 'panel.searchChatsPlaceholder')}
              value={read(chatQuery)}
              onChange={(v) => set(chatQuery, v)}
            />
            <Box maxHeight={240} scroll="y" border radius="sm" padding="xs">
              {filteredChats.length > 0 ? (
                <List label={t(loc, 'panel.chatsListLabel')}>
                  {filteredChats.map((c) => (
                    <ListItem
                      key={`${c.sessionId}:${c.paneKey || ''}`}
                      icon="agent"
                      title={c.title}
                      description={`${c.agent}${c.workspace ? ` · ${c.workspace}` : ''}`}
                      disabled={isBusy}
                      onPress={() => handleShareChat(c.sessionId, c.title, c.agent)}
                    />
                  ))}
                </List>
              ) : (
                <Text muted size="xs">
                  {t(loc, 'panel.noMatchingChats')}
                </Text>
              )}
            </Box>
          </Stack>
        </Collapsible>
      )}

      {recentFiles.length > 0 && (
        <Collapsible title={t(loc, 'panel.recentFilesTitle', { count: recentFiles.length })}>
          <Box maxHeight={200} scroll="y" border radius="sm" padding="xs">
            <List label={t(loc, 'panel.recentFilesListLabel')}>
              {recentFiles.map((f) => (
                <ListItem
                  key={f.absPath}
                  icon="file-text"
                  title={f.name}
                  description={f.relPath}
                  disabled={isBusy}
                  onPress={() => handleShareFile(f.absPath)}
                />
              ))}
            </List>
          </Box>
        </Collapsible>
      )}

      {terminals.length > 0 && (
        <Collapsible title={t(loc, 'panel.terminalsTitle', { count: terminals.length })}>
          <Box maxHeight={180} scroll="y" border radius="sm" padding="xs">
            <List label={t(loc, 'panel.terminalsListLabel')}>
              {terminals.map((term) => (
                <ListItem
                  key={term.id}
                  icon="terminal"
                  title={term.title}
                  description={t(loc, 'panel.terminalShareHint')}
                  disabled={isBusy}
                  onPress={() => handleShareTerminal(term.id, term.title)}
                />
              ))}
            </List>
          </Box>
        </Collapsible>
      )}

      {st?.mode === 'http-put' && (
        <Collapsible title={t(loc, 'panel.authTitle')}>
          <Stack gap="xs">
            <Input
              label={t(loc, 'panel.authLabel')}
              type="password"
              placeholder={
                st.hasAuthToken ? t(loc, 'panel.authPlaceholderSaved') : t(loc, 'panel.authPlaceholderEmpty')
              }
              value={read(tokenInput)}
              onChange={(v) => set(tokenInput, v)}
            />
            <Row gap="xs">
              <Button size="sm" variant="outline" disabled={isBusy || !read(tokenInput).trim()} onPress={handleSaveToken}>
                {t(loc, 'panel.authSave')}
              </Button>
              {st.hasAuthToken && (
                <Button size="sm" variant="ghost" tone="danger" disabled={isBusy} onPress={handleClearToken}>
                  {t(loc, 'panel.authClear')}
                </Button>
              )}
            </Row>
          </Stack>
        </Collapsible>
      )}

      <Collapsible title={t(loc, 'panel.manualTitle')}>
        <Stack gap="sm">
          <Row gap="xs" align="end">
            <Input
              label={t(loc, 'panel.sessionIdLabel')}
              placeholder={t(loc, 'panel.sessionIdPlaceholder')}
              value={read(sessionIdInput)}
              onChange={(v) => set(sessionIdInput, v)}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={isBusy || !read(sessionIdInput).trim()}
              onPress={handleShareSessionId}
            >
              {t(loc, 'panel.shareSessionBtn')}
            </Button>
          </Row>
          <Row gap="xs">
            <Input
              label={t(loc, 'panel.customFolderLabel')}
              placeholder={t(loc, 'panel.customFolderPlaceholder', { folder: folderLabel })}
              value={read(customGroup)}
              onChange={(v) => set(customGroup, v)}
            />
            <Select
              label={t(loc, 'panel.formatLabel')}
              value={read(format)}
              options={[
                { value: 'md', label: t(loc, 'panel.format.md') },
                { value: 'txt', label: t(loc, 'panel.format.txt') },
                { value: 'html', label: t(loc, 'panel.format.html') }
              ]}
              onChange={(v) => set(format, v as ShareFormat)}
            />
          </Row>
          <Textarea
            label={t(loc, 'panel.pasteLabel')}
            placeholder={t(loc, 'panel.pastePlaceholder')}
            rows={4}
            value={read(draft)}
            onChange={(v) => set(draft, v)}
          />
          <Button size="sm" icon="link" disabled={isBusy || !read(draft).trim()} onPress={handleShareDraft}>
            {t(loc, 'panel.shareDraftBtn')}
          </Button>
        </Stack>
      </Collapsible>

      <Separator />

      <Stack gap="xs">
        <Row justify="between" align="center">
          <Heading level={3}>{t(loc, 'panel.archiveTitle', { count: items.length })}</Heading>
          {st?.mode === 'builtin-lan' && st.allowDirectoryBrowse && st.serverRunning && (
            <Button size="xs" variant="ghost" icon="open-external" onPress={() => shell.openExternal(`${st.serverUrl}/`)}>
              {t(loc, 'panel.openRootIndex')}
            </Button>
          )}
        </Row>

        {!items.length ? (
          <EmptyState
            icon="folder"
            title={t(loc, 'panel.emptyTitle')}
            description={t(loc, 'panel.emptyDescription')}
          />
        ) : (
          <Stack gap="xs">
            {Array.from(grouped.entries()).map(([grp, list], idx) => (
              <Collapsible key={grp} title={`📁 ${grp}/ (${list.length})`} defaultOpen={idx === 0}>
                <Box maxHeight={260} scroll="y" padding="xs">
                  <Stack gap="sm">
                    {list.map((item) => (
                      <Card key={item.id} title={item.chatMeta?.title || item.filename}>
                        <Stack gap="xs">
                          <Row justify="between" align="center">
                            <Badge tone="neutral">
                              {item.sourceKind === 'chat'
                                ? t(loc, 'panel.badge.chat')
                                : item.sourceKind === 'terminal'
                                  ? t(loc, 'panel.badge.terminal')
                                  : item.format.toUpperCase()}
                            </Badge>
                            <RelativeTime at={item.createdAt} muted />
                          </Row>
                          <Code>{item.url}</Code>
                          <Row gap="xs">
                            <Button size="xs" variant="outline" icon="copy" onPress={() => handleCopy(item.url)}>
                              {t(loc, 'panel.copy')}
                            </Button>
                            <Button size="xs" variant="ghost" icon="open-external" onPress={() => shell.openExternal(item.url)}>
                              {t(loc, 'panel.open')}
                            </Button>
                            <Button size="xs" variant="ghost" tone="danger" icon="delete" onPress={() => handleRemove(item.id)}>
                              {t(loc, 'panel.unshare')}
                            </Button>
                          </Row>
                        </Stack>
                      </Card>
                    ))}
                  </Stack>
                </Box>
              </Collapsible>
            ))}
          </Stack>
        )}
      </Stack>
    </Stack>
  )
}
