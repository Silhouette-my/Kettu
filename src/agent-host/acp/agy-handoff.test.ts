import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, readFile, readdir, rm, stat, writeFile, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applyHandoff, handoffStatus, startHandoff, withHandoffAgent } from './agy-handoff'

const fixtures: string[] = []
const ID = 'lab-session-0001'

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture() {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'agy-offline-handoff-'))
  fixtures.push(parent)
  const seed = path.join(parent, 'antigravity', 'conversations', `${ID}.db`)
  await mkdir(path.dirname(seed), { recursive: true })
  const db = new DatabaseSync(seed)
  db.exec(`
    CREATE TABLE trajectory_meta (cascade_id TEXT NOT NULL);
    INSERT INTO trajectory_meta VALUES ('${ID}');
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, has_subtrajectory INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE parent_references (idx INTEGER PRIMARY KEY);
  `)
  db.prepare('INSERT INTO steps (idx) VALUES (?)').run(0)
  db.close()
  const brain = path.join(parent, 'antigravity', 'brain', ID)
  await mkdir(brain, { recursive: true })
  await writeFile(path.join(brain, 'transcript.txt'), 'seed')
  const lab = await startHandoff(parent, seed)
  return { parent, seed, lab, brain }
}

async function addStep(dbFile: string, idx: number) {
  const db = new DatabaseSync(dbFile)
  try {
    db.prepare('INSERT INTO steps (idx) VALUES (?)').run(idx)
  } finally {
    db.close()
  }
}

async function generations(lab: string) {
  return (await readdir(lab)).filter((name) => /^[0-9a-f-]{36}$/.test(name)).sort()
}

describe('isolated Antigravity handoff', () => {
  it('reconciles exclusive desktop then CLI edits by publishing new generations', async () => {
    const { lab } = await fixture()
    expect((await handoffStatus(lab)).action).toBe('in-sync')
    let desktopRoot = ''
    await withHandoffAgent(lab, 'desktop', async (root) => {
      desktopRoot = root
    })
    await addStep(path.join(desktopRoot, 'antigravity', 'conversations', `${ID}.db`), 1)
    await writeFile(
      path.join(desktopRoot, 'antigravity', 'brain', ID, 'transcript.txt'),
      'desktop edit',
    )

    const desktopEdit = await handoffStatus(lab)
    expect(desktopEdit.action).toBe('to-cli')
    const first = await applyHandoff(lab, desktopEdit.token)
    expect(first.action).toBe('in-sync')
    expect(first.desktop.steps).toBe(2)
    const firstGenerations = await generations(lab)
    expect(firstGenerations).toHaveLength(3)

    let cliRoot = ''
    await withHandoffAgent(lab, 'cli', async (root) => {
      cliRoot = root
      expect(
        await readFile(path.join(root, 'antigravity-cli', 'brain', ID, 'transcript.txt'), 'utf8'),
      ).toBe('desktop edit')
    })
    await addStep(path.join(cliRoot, 'antigravity-cli', 'conversations', `${ID}.db`), 2)
    await writeFile(
      path.join(cliRoot, 'antigravity-cli', 'brain', ID, 'transcript.txt'),
      'cli edit',
    )

    const cliEdit = await handoffStatus(lab)
    expect(cliEdit.action).toBe('to-desktop')
    await expect(applyHandoff(lab, cliEdit.token)).rejects.toThrow(/confirm-desktop/)
    expect(await generations(lab)).toEqual(firstGenerations)

    const returned = await applyHandoff(lab, cliEdit.token, true)
    expect(returned.action).toBe('in-sync')
    expect(returned.desktop.steps).toBe(3)
    await withHandoffAgent(lab, 'desktop', async (root) => {
      expect(
        await readFile(path.join(root, 'antigravity', 'brain', ID, 'transcript.txt'), 'utf8'),
      ).toBe('cli edit')
    })
  })

  it('reports concurrent edits as a preserved conflict instead of choosing by length', async () => {
    const { lab } = await fixture()
    let desktopRoot = ''
    let cliRoot = ''
    await withHandoffAgent(lab, 'desktop', async (root) => {
      desktopRoot = root
    })
    await withHandoffAgent(lab, 'cli', async (root) => {
      cliRoot = root
    })
    await addStep(path.join(desktopRoot, 'antigravity', 'conversations', `${ID}.db`), 1)
    await addStep(path.join(cliRoot, 'antigravity-cli', 'conversations', `${ID}.db`), 1)
    const plan = await handoffStatus(lab)
    expect(plan.action).toBe('conflict')
    const before = await generations(lab)
    await expect(applyHandoff(lab, plan.token)).rejects.toThrow(/Conflict/)
    expect(await generations(lab)).toEqual(before)
    expect((await handoffStatus(lab)).desktop.steps).toBe(2)
    expect((await handoffStatus(lab)).cli.steps).toBe(2)
  })

  it('includes brain-only changes and rejects stale previews', async () => {
    const { lab } = await fixture()
    let cliRoot = ''
    await withHandoffAgent(lab, 'cli', async (root) => {
      cliRoot = root
    })
    await writeFile(
      path.join(cliRoot, 'antigravity-cli', 'brain', ID, 'transcript.txt'),
      'attachment only',
    )
    const plan = await handoffStatus(lab)
    expect(plan.action).toBe('to-desktop')
    await writeFile(
      path.join(cliRoot, 'antigravity-cli', 'brain', ID, 'transcript.txt'),
      'changed again',
    )
    const before = await generations(lab)
    await expect(applyHandoff(lab, plan.token, true)).rejects.toThrow(/Stale preview/)
    expect(await generations(lab)).toEqual(before)
  })

  it('blocks a concurrent writer and refuses unsafe or invalid seed locations', async () => {
    const { parent, seed, lab } = await fixture()
    await withHandoffAgent(lab, 'cli', async () => {
      await expect(handoffStatus(lab)).rejects.toThrow(/Busy/)
      await expect(withHandoffAgent(lab, 'desktop', async () => {})).rejects.toThrow(/Busy/)
    })
    await expect(startHandoff(parent, path.join(parent, 'missing', `${ID}.db`))).rejects.toThrow()
    const metadata = path.join(lab, 'kettu-handoff.json')
    const state = await readFile(metadata, 'utf8')
    await writeFile(
      metadata,
      JSON.stringify({
        version: 1,
        id: ID,
        desktop: { generation: '../escape', baseline: '0'.repeat(64) },
        cli: JSON.parse(state).cli,
      }),
    )
    await expect(handoffStatus(lab)).rejects.toThrow()
    await writeFile(metadata, state)
    const wal = seed + '-wal'
    await writeFile(wal, Buffer.alloc(32))
    await expect(startHandoff(parent, seed)).rejects.toThrow(/pending SQLite changes/i)
    expect((await stat(wal)).size).toBe(32)
  })

  it('refuses to place the lab inside the seed brain directory', async () => {
    const { seed, brain } = await fixture()
    const before = await readdir(brain)
    await expect(startHandoff(brain, seed)).rejects.toThrow()
    expect(await readdir(brain)).toEqual(before)
  })

  it('refuses a busy target even after the ACP process exits', async () => {
    const { lab } = await fixture()
    await withHandoffAgent(lab, 'desktop', async (root, store, id) => {
      const db = new DatabaseSync(path.join(root, store, 'conversation_summaries.db'))
      db.exec(
        'CREATE TABLE conversation_summaries (conversation_id, status, not_fully_idle, killed)',
      )
      db.prepare(
        "INSERT INTO conversation_summaries VALUES (?, 'CASCADE_RUN_STATUS_IDLE',1,0)",
      ).run(id)
      db.close()
    })
    await expect(handoffStatus(lab)).rejects.toThrow(/Busy/)
    expect(await generations(lab)).toHaveLength(2)
  })

  it('rejects a damaged source and leaves its files alone', async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), 'agy-offline-damaged-'))
    fixtures.push(parent)
    const seed = path.join(parent, 'antigravity', 'conversations', `${ID}.db`)
    await mkdir(path.dirname(seed), { recursive: true })
    const content = 'not a SQLite database'
    await writeFile(seed, content)
    await expect(startHandoff(parent, seed)).rejects.toThrow()
    expect(await readFile(seed, 'utf8')).toBe(content)
    expect(await readdir(parent)).toEqual(['antigravity'])
  })
})
