// Offline lab only. Each side runs in its own disposable Gemini root, and a
// handoff publishes a new generation instead of editing either open store.
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rmdir,
  rm,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { copyTree, withAgySnapshot } from './agy-snapshot'
import { DEFAULT_AGY_APP_DATA_DIR, IDE_AGY_APP_DATA_DIR, isSafeAgySessionId } from './agy-store'

const stores = { desktop: IDE_AGY_APP_DATA_DIR, cli: DEFAULT_AGY_APP_DATA_DIR }
type Side = keyof typeof stores
type Branch = { generation: string; baseline: string }
type Head = { version: 1; id: string; desktop: Branch; cli: Branch }
const fileName = 'kettu-handoff.json'

async function entry(file: string) {
  try {
    return await lstat(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function directory(dir: string) {
  if (!(await lstat(dir)).isDirectory()) throw new Error('Expected a directory, not a link')
  const canonical = await realpath(dir)
  if (canonical.toLowerCase().split(path.sep).includes('.gemini')) {
    throw new Error('Use a separate lab directory outside .gemini')
  }
  return canonical
}

async function readHead(lab: string): Promise<Head> {
  const file = path.join(lab, fileName)
  if (!(await lstat(file)).isFile()) throw new Error('Invalid handoff manifest')
  const head = JSON.parse(await readFile(file, 'utf8')) as Head
  if (head?.version !== 1 || !isSafeAgySessionId(head.id))
    throw new Error('Invalid handoff session')
  if (head.desktop?.generation === head.cli?.generation)
    throw new Error('The two branches must have independent roots')
  for (const side of ['desktop', 'cli'] as const) {
    const branch = head[side]
    if (
      typeof branch?.generation !== 'string' ||
      !/^[0-9a-f-]{36}$/.test(branch.generation) ||
      typeof branch.baseline !== 'string' ||
      !/^[a-f0-9]{64}$/.test(branch.baseline)
    ) {
      throw new Error('Invalid handoff branch')
    }
    const root = await directory(path.join(lab, branch.generation))
    const store = await directory(path.join(root, stores[side]))
    await directory(path.join(store, 'conversations'))
    if (await entry(path.join(store, 'brain'))) await directory(path.join(store, 'brain'))
  }
  return head
}

function paths(root: string, side: Side, id: string) {
  const store = path.join(root, stores[side])
  return {
    root,
    store,
    db: path.join(store, 'conversations', id + '.db'),
    brain: path.join(store, 'brain', id),
  }
}
type Files = ReturnType<typeof paths>

async function checkIdle(files: Files, id: string) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (await entry(files.db + suffix))
      throw new Error('Busy: close the agent and checkpoint its database first')
  }
  const summary = path.join(files.store, 'conversation_summaries.db')
  if (await entry(summary)) {
    const row = await withAgySnapshot(summary, (db) =>
      db
        .prepare(
          'SELECT status, not_fully_idle, killed FROM conversation_summaries WHERE conversation_id = ?',
        )
        .get(id),
    )
    if (
      row &&
      (row.not_fully_idle ||
        row.killed ||
        (row.status !== '' && row.status !== 'CASCADE_RUN_STATUS_IDLE'))
    ) {
      throw new Error('Busy or interrupted Antigravity session')
    }
  }
}

// A sync conflict can be an edit at an existing step or an artifact change
// without a new step. Never decide which branch won from mtime or row count.
async function revision(files: Files): Promise<string> {
  const digest = createHash('sha256')
  async function include(file: string, name: string) {
    const info = await lstat(file)
    if (info.isDirectory()) {
      digest.update(JSON.stringify(['dir', name]))
      for (const child of (await readdir(file)).sort())
        await include(path.join(file, child), name + '/' + child)
    } else if (info.isFile()) {
      digest.update(JSON.stringify(['file', name, info.size]))
      for await (const chunk of createReadStream(file)) digest.update(chunk)
    } else throw new Error('Unsupported file or link in handoff')
  }
  await include(files.db, 'db')
  if (await entry(files.brain)) await include(files.brain, 'brain')
  return digest.digest('hex')
}

async function validate(dbFile: string, id: string) {
  return withAgySnapshot(dbFile, (db) => {
    if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok')
      throw new Error('Damaged trajectory database')
    const meta = db.prepare('SELECT cascade_id FROM trajectory_meta').all()
    if (meta.length !== 1 || meta[0]?.cascade_id !== id) throw new Error('Trajectory ID mismatch')
    if (
      db.prepare('SELECT 1 FROM parent_references LIMIT 1').get() ||
      db.prepare('SELECT 1 FROM steps WHERE has_subtrajectory LIMIT 1').get()
    ) {
      throw new Error('Only standalone trajectories can be handed off')
    }
    const steps = db.prepare('SELECT count(*) AS n FROM steps').get()!.n
    if (!steps) throw new Error('Empty trajectory')
    return Number(steps)
  })
}

async function stage(
  lab: string,
  side: Side,
  id: string,
  source: Files,
  expected: string,
): Promise<Branch> {
  const generation = randomUUID()
  const files = paths(path.join(lab, generation), side, id)
  await mkdir(files.root, { mode: 0o700 })
  try {
    await mkdir(path.dirname(files.db), { recursive: true })
    // Only closed, checkpointed files enter the lab. Preserve their exact bytes
    // so a newly staged branch must match the approved revision before publish.
    await copyTree(source.db, files.db)
    await validate(files.db, id)
    if (await entry(source.brain)) {
      await mkdir(path.dirname(files.brain))
      await copyTree(source.brain, files.brain)
    }
    if ((await revision(files)) !== expected) throw new Error('Snapshot changed during transfer')
    return { generation, baseline: expected }
  } catch (error) {
    await rm(files.root, { recursive: true, force: true })
    throw error
  }
}

async function publish(lab: string, head: Head) {
  const temp = path.join(lab, '.head-' + randomUUID())
  try {
    await writeFile(temp, JSON.stringify(head, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    })
    await rename(temp, path.join(lab, fileName))
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

export async function startHandoff(parent: string, seed: string) {
  const id = path.basename(seed, '.db')
  const store = path.dirname(path.dirname(seed))
  if (
    !isSafeAgySessionId(id) ||
    path.basename(seed) !== id + '.db' ||
    path.basename(path.dirname(seed)) !== 'conversations' ||
    !(await lstat(seed)).isFile()
  ) {
    throw new Error('Expected a standalone conversations/<id>.db seed')
  }
  const source = {
    store,
    root: path.dirname(store),
    db: seed,
    brain: path.join(store, 'brain', id),
  }
  if ((await entry(path.dirname(source.brain)))?.isSymbolicLink())
    throw new Error('Unsafe brain root')
  const output = await directory(parent)
  const rel = path.relative(await realpath(store), output)
  if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep))
    throw new Error('Choose a lab parent outside the source store and its brain directory')
  const checkSeed = async () => {
    if ((await entry(seed + '-wal'))?.size || (await entry(seed + '-journal'))?.size)
      throw new Error('Use a closed seed without pending SQLite changes')
  }
  await checkSeed()
  const lab = await mkdtemp(path.join(output, 'kettu-handoff-'))
  try {
    const before = await revision(source)
    const desktop = await stage(lab, 'desktop', id, source, before)
    await checkSeed()
    if ((await revision(source)) !== before) throw new Error('Seed changed during capture')
    const cli = await stage(
      lab,
      'cli',
      id,
      paths(path.join(lab, desktop.generation), 'desktop', id),
      before,
    )
    await publish(lab, { version: 1, id, desktop, cli })
    return lab
  } catch (error) {
    await rm(lab, { recursive: true, force: true })
    throw error
  }
}

async function exclusive<T>(folder: string, run: (lab: string, head: Head) => Promise<T>) {
  const lab = await directory(folder)
  if (!path.basename(lab).startsWith('kettu-handoff-')) throw new Error('Not a handoff lab')
  await readHead(lab)
  const lock = path.join(lab, '.busy')
  try {
    await mkdir(lock)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new Error('Busy: a session or handoff is active', { cause: error })
    throw error
  }
  try {
    return await run(lab, await readHead(lab))
  } finally {
    await rmdir(lock)
  }
}

function branchFiles(lab: string, head: Head, side: Side) {
  return paths(path.join(lab, head[side].generation), side, head.id)
}

async function inspect(lab: string, head: Head) {
  const inspectSide = async (side: Side) => {
    const files = branchFiles(lab, head, side)
    await checkIdle(files, head.id)
    const steps = await validate(files.db, head.id)
    const current = await revision(files)
    return {
      generation: head[side].generation,
      steps,
      current,
      changed: current !== head[side].baseline,
    }
  }
  const desktop = await inspectSide('desktop')
  const cli = await inspectSide('cli')
  const action =
    desktop.changed && cli.changed
      ? 'conflict'
      : desktop.changed
        ? 'to-cli'
        : cli.changed
          ? 'to-desktop'
          : 'in-sync'
  const token = createHash('sha256')
    .update(JSON.stringify([head, desktop, cli]))
    .digest('hex')
  return { action, desktop, cli, token }
}

export function handoffStatus(lab: string) {
  return exclusive(lab, inspect)
}

export function applyHandoff(folder: string, token: string, confirmDesktop = false) {
  return exclusive(folder, async (lab, head) => {
    const plan = await inspect(lab, head)
    if (plan.token !== token) throw new Error('Stale preview: inspect both branches again')
    if (plan.action === 'conflict')
      throw new Error('Conflict: both branches were kept; no merge performed')
    if (plan.action === 'in-sync') return plan
    if (plan.action === 'to-desktop' && !confirmDesktop)
      throw new Error('Returning to the desktop copy requires --confirm-desktop')
    const from = plan.desktop.changed ? 'desktop' : 'cli'
    const to = from === 'desktop' ? 'cli' : 'desktop'
    const next = await stage(lab, to, head.id, branchFiles(lab, head, from), plan[from].current)
    try {
      const latest = await readHead(lab)
      if ((await inspect(lab, latest)).token !== plan.token)
        throw new Error('A branch changed during handoff')
      head[from].baseline = plan[from].current
      head[to] = next
      await publish(lab, head)
    } catch (error) {
      await rm(path.join(lab, next.generation), { recursive: true, force: true })
      throw error
    }
    return inspect(lab, head)
  })
}

// The worker may also write summaries, settings and logs outside conversations/.
// Do not let links in a modified lab redirect any of those writes.
async function checkPrivateTree(dir: string): Promise<void> {
  for (const name of await readdir(dir)) {
    const file = path.join(dir, name)
    const info = await lstat(file)
    if (info.isDirectory()) await checkPrivateTree(file)
    else if (!info.isFile() || info.nlink !== 1)
      throw new Error('Linked or special file in handoff lab')
  }
}

// agy can leave both sidecars after a read-only replay. Let SQLite close its
// own WAL under the lease; never unlink a journal to force readiness.
async function checkpoint(files: Files) {
  if (!(await entry(files.db + '-wal')) && !(await entry(files.db + '-shm'))) return
  await checkPrivateTree(files.root)
  const db = new DatabaseSync(files.db, { timeout: 0 })
  try {
    if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy !== 0) {
      throw new Error('Busy: cannot checkpoint the handoff branch')
    }
  } finally {
    db.close()
  }
}

export function withHandoffAgent<T>(
  folder: string,
  side: Side,
  run: (root: string, store: string, id: string) => Promise<T>,
) {
  return exclusive(folder, async (lab, head) => {
    const files = branchFiles(lab, head, side)
    await checkPrivateTree(files.root)
    await validate(files.db, head.id)
    try {
      return await run(files.root, stores[side], head.id)
    } finally {
      await checkpoint(files)
    }
  })
}
