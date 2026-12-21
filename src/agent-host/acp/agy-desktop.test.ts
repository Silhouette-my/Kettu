import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { desktopSessions, listAgyImports, requireAgyCliCopy } from './agy-desktop'
import { encodeAgyStoreCursor } from './agy-store'

describe('Antigravity import store isolation', () => {
  let home: string
  let desktop: string
  let cli: string
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'agy-stores-'))
    desktop = path.join(home, '.gemini', 'antigravity')
    cli = path.join(home, '.gemini', 'antigravity-cli')
    for (const dir of [desktop, cli])
      await mkdir(path.join(dir, 'conversations'), { recursive: true })
    await writeFile(path.join(desktop, 'conversations', 'old.pb'), 'legacy')
    await writeFile(path.join(desktop, 'conversations', 'outside.db'), 'original')
    await writeFile(path.join(cli, 'conversations', 'native.db'), 'native')
  })
  afterEach(async () => {
    await rm(home, { recursive: true, force: true })
  })

  async function list(cursor: string | null = null) {
    const errors: string[] = []
    const stores: string[] = []
    const page = await listAgyImports({
      home,
      cwd: null,
      cursor,
      routing: true,
      resolveOwner: async () => null,
      onStoreError: (store) => {
        errors.push(store)
      },
      fetchStore: async (store) => {
        stores.push(store)
        return {
          sessions: ['outside', 'old', 'native'].map((sessionId) => ({
            sessionId,
            cwd: '/repo',
            updatedAt: null,
            title: sessionId,
          })),
          nextCursor: null,
        }
      },
    })
    return { errors, stores, ids: page.sessions.map((item) => item.sessionId) }
  }

  it('excludes desktop fallback rows even without an index or on an old cursor', async () => {
    expect(await list()).toEqual({ errors: [], stores: ['antigravity-cli'], ids: ['native'] })
    expect(await list(encodeAgyStoreCursor({ antigravity: 'page-2' }))).toEqual({
      errors: [],
      stores: [],
      ids: [],
    })
  })

  it('preserves CLI imports when the desktop summary cannot be read', async () => {
    await writeFile(path.join(desktop, 'conversation_summaries.db'), 'corrupt')
    expect(await list()).toEqual({
      errors: ['antigravity'],
      stores: ['antigravity-cli'],
      ids: ['native'],
    })
  })

  it('matches a moved workspace only with one surviving root for the same project ID', async () => {
    const live = path.join(home, 'new', '学习 project')
    const old = path.join(home, 'old', '学习 project')
    const other = path.join(home, 'other')
    await mkdir(live, { recursive: true })
    await mkdir(other)
    const db = new DatabaseSync(path.join(desktop, 'conversation_summaries.db'))
    db.exec(`BEGIN; CREATE TABLE conversation_summaries (conversation_id, project_id, workspace_uris,
      title, preview, step_count, last_modified_time, parent_conversation_id, nesting_depth,
      status, not_fully_idle, killed)`)
    for (const [id, project, dirs] of [
      ['prior', 'moved', [old]],
      ['current', 'moved', [live]],
      ['same-name', 'separate', [old]],
      ['unknown', '', [old]],
      ['missing', 'moved', []],
      ['multi', 'multi-root', [old, other]],
      ['single', 'multi-root', [old]],
      ['ambiguous', 'two', [old]],
      ['a', 'two', [live]],
      ['b', 'two', [other]],
    ] as const) {
      await writeFile(path.join(desktop, 'conversations', id + '.db'), 'db')
      db.prepare(
        `INSERT INTO conversation_summaries VALUES (?,?,?,'','',2,'','',0,'CASCADE_RUN_STATUS_IDLE',0,0)`,
      ).run(id, project, JSON.stringify(dirs.map((d) => pathToFileURL(d).href)))
    }
    db.exec('COMMIT')
    db.close()
    const scan = (cwd: string | null) =>
      desktopSessions(
        path.join(home, '.gemini'),
        cwd,
        process.platform as 'darwin' | 'linux' | 'win32',
      )
    const forProject = await scan(live)
    expect(forProject.sessions.map((s) => s.sessionId).sort()).toEqual(['a', 'current', 'prior'])
    expect(forProject.sessions.find((s) => s.sessionId === 'prior')).toMatchObject({
      cwd: live,
      originalCwd: old,
    })
    expect((await scan(other)).sessions.map((s) => s.sessionId).sort()).toEqual(['b', 'multi'])
    await mkdir(old, { recursive: true })
    expect((await scan(live)).sessions.map((s) => s.sessionId).sort()).toEqual(['a', 'current'])
  })

  it('never resumes a missing snapshot from the desktop or another account', async () => {
    await expect(requireAgyCliCopy({ home }, 'outside')).rejects.toThrow()
    await expect(
      requireAgyCliCopy({ home, agyGeminiDir: path.join(home, 'isolated') }, 'native'),
    ).rejects.toThrow()
  })
})
