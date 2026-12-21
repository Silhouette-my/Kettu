import { lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { copyAgyDesktopSession, withAgySnapshot } from './agy-snapshot'

const roots: string[] = []
const sessionId = 'fake-session-01'

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function makeStore(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-snapshot-'))
  roots.push(root)
  const desktop = path.join(root, 'antigravity')
  await mkdir(path.join(desktop, 'conversations'), { recursive: true })
  const db = new DatabaseSync(path.join(desktop, 'conversations', `${sessionId}.db`))
  try {
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE turns (body TEXT);')
    db.prepare('INSERT INTO turns VALUES (?)').run('snapshot')
  } finally {
    db.close()
  }
  return root
}

describe('copyAgyDesktopSession', () => {
  it('makes a consistent CLI snapshot and copies brain artifacts; rollback removes only its copies', async () => {
    const geminiDir = await makeStore()
    const sourceDb = path.join(geminiDir, 'antigravity', 'conversations', `${sessionId}.db`)
    const brain = path.join(geminiDir, 'antigravity', 'brain', sessionId)
    await mkdir(path.join(brain, '.system_generated', 'logs'), { recursive: true })
    await writeFile(path.join(brain, '.system_generated', 'logs', 'transcript.jsonl'), 'history')
    const rollback = await copyAgyDesktopSession(geminiDir, sessionId)
    const targetDb = path.join(geminiDir, 'antigravity-cli', 'conversations', `${sessionId}.db`)
    const copied = new DatabaseSync(targetDb, { readOnly: true })
    try {
      expect((copied.prepare('SELECT body FROM turns').get() as { body: string }).body).toBe(
        'snapshot',
      )
    } finally {
      copied.close()
    }
    expect(
      await readFile(
        path.join(
          geminiDir,
          'antigravity-cli',
          'brain',
          sessionId,
          '.system_generated',
          'logs',
          'transcript.jsonl',
        ),
        'utf8',
      ),
    ).toBe('history')
    expect((await lstat(sourceDb)).isFile()).toBe(true)
    await rollback()
    await expect(lstat(targetDb)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(
      lstat(path.join(geminiDir, 'antigravity-cli', 'brain', sessionId)),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not overwrite a destination database', async () => {
    const geminiDir = await makeStore()
    const targetDir = path.join(geminiDir, 'antigravity-cli', 'conversations')
    await mkdir(targetDir, { recursive: true })
    const target = path.join(targetDir, `${sessionId}.db`)
    await writeFile(target, 'keep')
    await expect(copyAgyDesktopSession(geminiDir, sessionId)).rejects.toThrow(/already has \.db/)
    expect(await readFile(target, 'utf8')).toBe('keep')
  })

  it('does not delete a destination replaced after import when rollback runs', async () => {
    const geminiDir = await makeStore()
    const rollback = await copyAgyDesktopSession(geminiDir, sessionId)
    const target = path.join(geminiDir, 'antigravity-cli', 'conversations', `${sessionId}.db`)
    const moved = `${target}.held`
    await rename(target, moved)
    await writeFile(target, 'replacement')
    await rollback()
    expect(await readFile(target, 'utf8')).toBe('replacement')
    expect(await lstat(moved)).toBeTruthy()
  })

  it('rejects a non-empty source rollback journal and destination journal sidecars', async () => {
    const geminiDir = await makeStore()
    const source = path.join(geminiDir, 'antigravity', 'conversations', `${sessionId}.db`)
    await writeFile(`${source}-journal`, 'active')
    await expect(copyAgyDesktopSession(geminiDir, sessionId)).rejects.toThrow(/rollback journal/)
    await rm(`${source}-journal`)
    const targetDir = path.join(geminiDir, 'antigravity-cli', 'conversations')
    await mkdir(targetDir, { recursive: true })
    await writeFile(path.join(targetDir, `${sessionId}.db-journal`), 'active')
    await expect(copyAgyDesktopSession(geminiDir, sessionId)).rejects.toThrow(/\.db-journal/)
  })

  it('reads a consistent WAL-backed snapshot from a live source connection', async () => {
    const geminiDir = await makeStore()
    const source = path.join(geminiDir, 'antigravity', 'conversations', `${sessionId}.db`)
    const writer = new DatabaseSync(source)
    try {
      writer.prepare('INSERT INTO turns VALUES (?)').run('committed-in-wal')
      const rows = await withAgySnapshot(
        source,
        (db) =>
          db.prepare('SELECT body FROM turns ORDER BY rowid').all() as Array<{ body: string }>,
      )
      expect(rows.map((row) => row.body)).toEqual(['snapshot', 'committed-in-wal'])
    } finally {
      writer.close()
    }
  })

  it('does not create WAL or SHM files beside a closed source database', async () => {
    const geminiDir = await makeStore()
    const source = path.join(geminiDir, 'antigravity', 'conversations', `${sessionId}.db`)
    const sourceDir = path.dirname(source)
    await withAgySnapshot(source, (db) => db.prepare('SELECT count(*) FROM turns').get())
    await expect(lstat(`${source}-wal`)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(lstat(`${source}-shm`)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await lstat(sourceDir)).isDirectory()).toBe(true)
  })

  it('rolls back the database when an unsafe brain symlink is encountered', async () => {
    const geminiDir = await makeStore()
    const brainParent = path.join(geminiDir, 'antigravity', 'brain')
    await mkdir(brainParent)
    await symlink(os.tmpdir(), path.join(brainParent, sessionId))
    await expect(copyAgyDesktopSession(geminiDir, sessionId)).rejects.toThrow(/Unsafe/)
    await expect(
      lstat(path.join(geminiDir, 'antigravity-cli', 'conversations', `${sessionId}.db`)),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects traversal identifiers before touching the store', async () => {
    const geminiDir = await makeStore()
    await expect(copyAgyDesktopSession(geminiDir, '../escape')).rejects.toThrow(/Invalid/)
  })
})
