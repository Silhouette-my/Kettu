import { DatabaseSync, backup } from 'node:sqlite'
import type { BigIntStats } from 'node:fs'
import { copyFile, link, lstat, mkdir, mkdtemp, readdir, rmdir, rm, utimes } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isSafeAgySessionId } from './agy-store'

async function stableSourceCopy(source: string, directory: string): Promise<string> {
  const beforeDb = await lstat(source, { bigint: true })
  if (beforeDb.isSymbolicLink() || !beforeDb.isFile())
    throw new Error('Unsafe Antigravity SQLite database')
  try {
    const journal = await lstat(`${source}-journal`)
    if (journal.size > 0)
      throw new Error('Antigravity SQLite database has an active rollback journal')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const sourceWal = `${source}-wal`
  let beforeWal: BigIntStats | null = null
  try {
    const walInfo = await lstat(sourceWal, { bigint: true })
    if (walInfo.isSymbolicLink() || !walInfo.isFile())
      throw new Error('Unsafe Antigravity SQLite WAL')
    beforeWal = walInfo
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const copied = path.join(directory, 'source.db')
  await copyFile(source, copied)
  if (beforeWal && beforeWal.size > 0n) await copyFile(sourceWal, `${copied}-wal`)
  const afterDb = await lstat(source, { bigint: true })
  let afterWal: BigIntStats | null = null
  try {
    const walInfo = await lstat(sourceWal, { bigint: true })
    if (walInfo.isSymbolicLink() || !walInfo.isFile())
      throw new Error('Unsafe Antigravity SQLite WAL')
    afterWal = walInfo
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const sameStat = (a: BigIntStats | null, b: BigIntStats | null): boolean =>
    a === null || b === null
      ? a === b
      : a.dev === b.dev &&
        a.ino === b.ino &&
        a.size === b.size &&
        a.mtimeNs === b.mtimeNs &&
        a.ctimeNs === b.ctimeNs
  if (!sameStat(beforeDb, afterDb) || !sameStat(beforeWal, afterWal)) {
    throw new Error('Antigravity database changed while its import snapshot was being prepared')
  }
  return copied
}

async function consistentSnapshot(
  source: string,
  target: string,
  directory: string,
): Promise<void> {
  const copiedSource = await stableSourceCopy(source, directory)
  const db = new DatabaseSync(copiedSource)
  try {
    await backup(db, target)
  } finally {
    db.close()
  }
}

/** Reads an online-consistent snapshot without opening the source database for writes. */
export async function withAgySnapshot<T>(file: string, read: (db: DatabaseSync) => T): Promise<T> {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-read-'))
  try {
    const snapshotFile = await stableSourceCopy(file, temporary)
    const db = new DatabaseSync(snapshotFile, { readOnly: true })
    try {
      return read(db)
    } finally {
      db.close()
    }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

async function existingDirectory(directory: string): Promise<boolean> {
  try {
    const info = await lstat(directory)
    if (info.isSymbolicLink() || !info.isDirectory())
      throw new Error(`Unsafe directory: ${directory}`)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export async function copyTree(source: string, target: string): Promise<void> {
  const info = await lstat(source)
  if (info.isSymbolicLink()) throw new Error(`Refusing symlink in Antigravity artifacts: ${source}`)
  if (info.isDirectory()) {
    await mkdir(target)
    for (const entry of await readdir(source)) {
      await copyTree(path.join(source, entry), path.join(target, entry))
    }
    return
  }
  if (!info.isFile()) throw new Error(`Unsupported Antigravity artifact: ${source}`)
  await copyFile(source, target)
}

/**
 * Copies one idle desktop trajectory into the CLI store without opening the source for writing.
 * The returned rollback removes only paths created by this invocation.
 */
export async function copyAgyDesktopSession(
  geminiDir: string,
  sessionId: string,
): Promise<() => Promise<void>> {
  if (!isSafeAgySessionId(sessionId)) throw new Error('Invalid Antigravity session ID')
  const desktop = path.join(geminiDir, 'antigravity')
  const cli = path.join(geminiDir, 'antigravity-cli')
  if (!(await existingDirectory(geminiDir)) || !(await existingDirectory(desktop))) {
    throw new Error('Antigravity desktop store is unavailable')
  }
  const sourceDir = path.join(desktop, 'conversations')
  if (!(await existingDirectory(sourceDir)))
    throw new Error('Desktop conversation store is unavailable')
  const sourceDb = path.join(sourceDir, `${sessionId}.db`)
  const targetDir = path.join(cli, 'conversations')
  const sourceInfo = await lstat(sourceDb)
  if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink())
    throw new Error('Desktop conversation database is unavailable')
  let madeCli = false
  let madeTargetDir = false
  let madeBrainParent = false
  let createdDb: BigIntStats | null = null
  let createdBrain: BigIntStats | null = null
  let stageDir: string | null = null
  const targetDb = path.join(targetDir, `${sessionId}.db`)
  const sourceBrain = path.join(desktop, 'brain', sessionId)
  const targetBrain = path.join(cli, 'brain', sessionId)
  const rollback = async () => {
    const sameObject = async (file: string, created: BigIntStats | null) => {
      if (!created) return false
      try {
        const current = await lstat(file, { bigint: true })
        return current.dev === created.dev && current.ino === created.ino
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw error
      }
    }
    if (await sameObject(targetBrain, createdBrain))
      await rm(targetBrain, { recursive: true, force: true })
    if (await sameObject(targetDb, createdDb)) await rm(targetDb, { force: true })
    if (stageDir) await rm(stageDir, { recursive: true, force: true })
    if (madeBrainParent) await rmdir(path.dirname(targetBrain)).catch(() => {})
    if (madeTargetDir) await rmdir(targetDir).catch(() => {})
    if (madeCli) await rmdir(cli).catch(() => {})
  }
  try {
    if (!(await existingDirectory(cli))) {
      try {
        await mkdir(cli)
        madeCli = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        await existingDirectory(cli)
      }
    }
    if (!(await existingDirectory(targetDir))) {
      try {
        await mkdir(targetDir)
        madeTargetDir = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        await existingDirectory(targetDir)
      }
    }
    for (const suffix of ['.db', '.pb', '.db-wal', '.db-shm', '.db-journal']) {
      try {
        await lstat(path.join(targetDir, `${sessionId}${suffix}`))
        throw new Error(`Antigravity destination already has ${suffix}`)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    stageDir = await mkdtemp(path.join(cli, '.agy-import-'))
    const stagedDb = path.join(stageDir, 'conversation.db')
    await consistentSnapshot(sourceDb, stagedDb, stageDir)
    const snapshot = new DatabaseSync(stagedDb, { readOnly: true })
    try {
      const result = snapshot.prepare('PRAGMA integrity_check').get() as {
        integrity_check?: unknown
      }
      if (result.integrity_check !== 'ok')
        throw new Error('Antigravity snapshot failed integrity check')
    } finally {
      snapshot.close()
    }
    await utimes(stagedDb, sourceInfo.atime, sourceInfo.mtime)
    let brainExists = false
    try {
      await existingDirectory(path.dirname(sourceBrain))
      const brainInfo = await lstat(sourceBrain)
      if (brainInfo.isSymbolicLink() || !brainInfo.isDirectory())
        throw new Error('Unsafe Antigravity brain directory')
      brainExists = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (brainExists) {
      const brainParent = path.dirname(targetBrain)
      if (!(await existingDirectory(brainParent))) {
        try {
          await mkdir(brainParent)
          madeBrainParent = true
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          await existingDirectory(brainParent)
        }
      }
      try {
        await mkdir(targetBrain)
        createdBrain = await lstat(targetBrain, { bigint: true })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST')
          throw new Error('Antigravity brain directory is already present in the CLI store', {
            cause: error,
          })
        throw error
      }
      // Populate the directory reserved exclusively above; never merge with existing user data.
      for (const entry of await readdir(sourceBrain)) {
        await copyTree(path.join(sourceBrain, entry), path.join(targetBrain, entry))
      }
    }
    try {
      await link(stagedDb, targetDb)
      createdDb = await lstat(targetDb, { bigint: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new Error('Antigravity conversation is already present in the CLI store', {
          cause: error,
        })
      throw error
    }
    await rm(stageDir, { recursive: true, force: true })
    stageDir = null
    return rollback
  } catch (error) {
    await rollback()
    throw error
  }
}
