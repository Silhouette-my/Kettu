import { lstat, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import type { ListedSession } from '../connection'
import { isAbsolutePath, normalizeReportedCwd, samePath } from '../paths'
import { withAgySnapshot } from './agy-snapshot'
import {
  AGY_IDE_APP_DATA_DIR,
  AGY_IDEA_APP_DATA_DIR,
  DEFAULT_AGY_APP_DATA_DIR,
  IDE_AGY_APP_DATA_DIR,
  agyGeminiDir,
  hasAgyStoreConversations,
  isSafeAgySessionId,
  listAgySessionsAcrossStores,
  type AgyStoreListPage,
  type MergedAgySessions,
} from './agy-store'

export async function requireAgyCliCopy(
  hooks: { home?: string; agyGeminiDir?: string },
  id: string,
) {
  const root = hooks.agyGeminiDir ?? agyGeminiDir(hooks.home)
  if (
    !isSafeAgySessionId(id) ||
    !(await lstat(path.join(root, DEFAULT_AGY_APP_DATA_DIR, 'conversations', id + '.db'))).isFile()
  ) {
    throw new Error('Missing Antigravity CLI snapshot')
  }
}

async function files(folder: string): Promise<Set<string>> {
  try {
    const entries = await readdir(folder, { withFileTypes: true })
    return new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set()
    throw error
  }
}

function folders(raw: unknown, platform: Platform): string[] {
  if (typeof raw !== 'string' || !raw) return []
  let values: unknown
  try {
    values = JSON.parse(raw)
  } catch (error) {
    if (error instanceof SyntaxError) return []
    throw error
  }
  if (!Array.isArray(values)) return []
  return values.flatMap((value: unknown) => {
    if (typeof value !== 'string') return []
    const cwd = normalizeReportedCwd(value, platform)
    return isAbsolutePath(cwd, platform) ? [cwd] : []
  })
}

// A project can legitimately span several folders. A rename is unambiguous only
// when single-root records share an ID and every alternative but one is gone.
async function movedRoots(records: { project: string; paths: string[] }[]) {
  const roots = new Map<string, Set<string>>()
  const multi = new Set<string>()
  for (const { project, paths } of records) {
    if (!project || !paths.length) continue
    if (paths.length > 1) multi.add(project)
    const group = roots.get(project) ?? new Set<string>()
    group.add(paths[0]!)
    roots.set(project, group)
  }
  const moved = new Map<string, string>()
  for (const [project, paths] of roots) {
    if (multi.has(project) || paths.size < 2) continue
    let current: string | undefined
    for (const folder of paths) {
      try {
        if (!(await stat(folder)).isDirectory()) continue
        if (current) {
          current = undefined
          break
        }
        current = folder
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        // Permission errors do not establish that a folder was moved.
        current = undefined
        break
      }
    }
    if (current) moved.set(project, current)
  }
  return moved
}

export async function desktopSessions(
  root: string,
  cwd: string | null,
  platform: Platform,
  firstPage = true,
) {
  const desktop = path.join(root, IDE_AGY_APP_DATA_DIR)
  const summary = path.join(desktop, 'conversation_summaries.db')
  const [source, cli] = await Promise.all([
    files(path.join(desktop, 'conversations')),
    files(path.join(root, DEFAULT_AGY_APP_DATA_DIR, 'conversations')),
  ])
  const sessions: ListedSession[] = []
  const isCli = (id: string) => cli.has(id + '.db') || cli.has(id + '.pb')
  // Some CLI versions also return desktop rows via session/list. Never attach
  // those directly, even if a child, a busy row or a missing index hid it here.
  const isDesktop = (id: string) => (source.has(id + '.db') || source.has(id + '.pb')) && !isCli(id)
  const movedCli = new Map<string, { originalCwd: string; cwd: string }>()
  const result = { sessions, isCli, isDesktop, movedCli }
  if (!source.size || (!firstPage && !cli.size)) return result
  try {
    if (!(await lstat(summary)).isFile()) return result
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result
    throw error
  }
  const rows = await withAgySnapshot(summary, (db) =>
    db
      .prepare(
        `SELECT conversation_id, project_id, title, substr(preview, 1, 160) AS preview, step_count,
                      last_modified_time, workspace_uris
                 FROM conversation_summaries
                WHERE coalesce(parent_conversation_id, '') = '' AND coalesce(nesting_depth, 0) = 0
                  AND status = 'CASCADE_RUN_STATUS_IDLE' AND NOT not_fully_idle AND NOT killed`,
      )
      .all(),
  )
  const records = rows.map((row) => ({
    row,
    project: typeof row.project_id === 'string' ? row.project_id.trim() : '',
    paths: folders(row.workspace_uris, platform),
  }))
  const moved = await movedRoots(records)
  for (const { row, project, paths } of records) {
    const id = row.conversation_id
    if (!isSafeAgySessionId(id) || !source.has(id + '.db')) continue
    const destination = paths.length === 1 ? moved.get(project) : undefined
    const originalCwd = destination && destination !== paths[0] ? paths[0] : undefined
    if (isCli(id)) {
      if (originalCwd && destination) movedCli.set(id, { originalCwd, cwd: destination })
      continue
    }
    if (!firstPage) continue
    const folder = destination ?? (cwd ? paths.find((p) => samePath(p, cwd, platform)) : paths[0])
    if (cwd && (!folder || !samePath(folder, cwd, platform))) continue
    const title = typeof row.title === 'string' ? row.title.trim() : ''
    const preview = typeof row.preview === 'string' ? row.preview.trim() : ''
    const time =
      typeof row.last_modified_time === 'string' ? Date.parse(row.last_modified_time) : NaN
    sessions.push({
      sessionId: id,
      title: title || preview || id.slice(0, 8),
      cwd: folder ?? '',
      ...(originalCwd ? { originalCwd } : {}),
      updatedAt: Number.isFinite(time) ? new Date(time).toISOString() : null,
      agySource: 'desktop',
      agyDesktopRoot: root,
      ...(typeof row.step_count === 'number' ? { stepCount: row.step_count } : {}),
    })
  }
  return result
}

/** Keep the existing IDE and JetBrains routes, but never spawn a worker in the desktop store. */
export async function listAgyImports(options: {
  home?: string
  geminiDir?: string
  platform?: Platform
  routing: boolean
  cwd: string | null
  cursor: string | null
  fetchStore: (store: string, cursor: string | null) => Promise<AgyStoreListPage>
  resolveOwner: (id: string) => Promise<string | null>
  onStoreError: (store: string, error: unknown) => void
}): Promise<MergedAgySessions> {
  const root = options.geminiDir ?? agyGeminiDir(options.home)
  const platform = options.platform ?? (process.platform as Platform)
  const extra = [AGY_IDE_APP_DATA_DIR, AGY_IDEA_APP_DATA_DIR]
  const probe = options.routing && !options.geminiDir
  const merged = await listAgySessionsAcrossStores({
    ...options,
    extraAppDataDirs: async () => {
      if (!probe) return []
      const present = await Promise.all(
        extra.map((dir) => hasAgyStoreConversations(dir, options.home)),
      )
      return extra.filter((_, i) => present[i])
    },
    fetchStore: (store, cursor) => {
      // A continuation token can come from an older client or be supplied by a caller.
      if (store !== DEFAULT_AGY_APP_DATA_DIR && !(probe && extra.includes(store))) {
        return Promise.resolve({ sessions: [], nextCursor: null })
      }
      return options.fetchStore(store, cursor)
    },
  })
  let desktop
  try {
    desktop = await desktopSessions(root, options.cwd, platform, options.cursor === null)
  } catch (error) {
    // If the desktop index is busy or unreadable, keep confirmed native CLI rows.
    // Returning the unfiltered ACP page could expose desktop fallback rows for direct writes.
    options.onStoreError(IDE_AGY_APP_DATA_DIR, error)
    const cli = await files(path.join(root, DEFAULT_AGY_APP_DATA_DIR, 'conversations'))
    const sessions = merged.sessions
      .filter(({ sessionId }) => cli.has(sessionId + '.db') || cli.has(sessionId + '.pb'))
      .map((item) => ({ ...item, agySource: 'cli' as const }))
    if (!sessions.length && !merged.nextCursor) throw error
    return { ...merged, sessions }
  }
  const sessions = merged.sessions.filter((s) => !desktop.isDesktop(s.sessionId))
  for (const item of sessions) {
    if (desktop.isCli(item.sessionId)) {
      item.agySource = 'cli'
      const moved = desktop.movedCli.get(item.sessionId)
      if (moved && samePath(item.cwd, moved.originalCwd, platform)) Object.assign(item, moved)
    }
  }
  if (options.cursor === null && desktop.sessions.length) {
    sessions.push(...desktop.sessions)
    sessions.sort(
      (a, b) => (Date.parse(b.updatedAt ?? '') || 0) - (Date.parse(a.updatedAt ?? '') || 0),
    )
  }
  return { ...merged, sessions }
}
