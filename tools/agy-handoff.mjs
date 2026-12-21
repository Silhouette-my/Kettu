// Developer entry point for the isolated Antigravity handoff experiment.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runnerImport } from 'vite'

const usage = `Run with node tools/agy-handoff.mjs:
  init <store/conversations/id.db> [parent-folder]
  status <lab>
  apply <lab> <preview-token> [--confirm-desktop]
  acp <lab> <desktop|cli>

Only generated lab copies are writable. "desktop" is an isolated agy store,
not the running Antigravity desktop application.`

async function main([command, folder, arg, flag, ...extra]) {
  if (!command || command === '--help') return console.log(usage)
  if (!folder || extra.length) throw new Error(usage)
  const { module: lab } = await runnerImport(
    fileURLToPath(new URL('../src/agent-host/acp/agy-handoff.ts', import.meta.url)),
    { configFile: false },
  )
  const input = resolve(folder)
  if (command === 'init' && !flag) {
    const root = await lab.startHandoff(resolve(arg ?? tmpdir()), input)
    return console.log(root)
  }
  if (command === 'acp' && (arg === 'cli' || arg === 'desktop') && !flag) {
    return lab.withHandoffAgent(input, arg, async (root, store) => {
      const child = spawn(
        'agy',
        ['acp', '--disable-telemetry', '--gemini-dir', root, '--app-data-dir', store],
        {
          cwd: root,
          stdio: 'inherit',
        },
      )
      const stop = () => child.kill('SIGTERM')
      process.on('SIGINT', stop)
      process.on('SIGTERM', stop)
      try {
        const [code, signal] = await once(child, 'exit')
        if (code !== 0) throw new Error(`agy exited with ${signal ?? code}`)
      } finally {
        process.off('SIGINT', stop)
        process.off('SIGTERM', stop)
      }
    })
  }
  let result
  if (command === 'status' && !arg && !flag) {
    result = await lab.handoffStatus(input)
  } else if (command === 'apply' && arg && (!flag || flag === '--confirm-desktop')) {
    result = await lab.applyHandoff(input, arg, flag === '--confirm-desktop')
  } else {
    throw new Error(usage)
  }
  console.log(JSON.stringify(result, null, 2))
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
