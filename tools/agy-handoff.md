# Antigravity handoff lab

Use this developer tool to exercise one conversation across two isolated
`agy acp` stores. It does not install a sync service, modify Kettu's index or
write back to the seed. The **desktop** side is an `antigravity` directory
managed by the CLI, not the desktop application. A successful replay here
does not establish that the desktop application will accept an import.

## Run a round trip

Use the repository's locked dependencies and a signed-in `agy` on PATH.
Start with a closed, standalone SQLite conversation. Keep its
`brain/<id>` next to the `conversations` directory in the copied store.
Choose a private output folder outside both the source and the repository.
The lab contains private data, including every previous generation.

```sh
lab=$(node tools/agy-handoff.mjs init /path/to/copy/conversations/ID.db /private/output)
node tools/agy-handoff.mjs status "$lab"
```

Use the following command as your ACP client's server, substituting the
absolute path to the script and the lab. Select the existing conversation
by its original ID rather than creating a new session. Only one worker may
run at a time. The worker uses the normal agy sign-in; conversations and
settings are isolated, but this is not a sandbox for tool calls or billing.

```sh
node tools/agy-handoff.mjs acp "$lab" desktop
```

After the worker exits, run `status` again. Review the direction and step
counts. The preview token binds the operation to both current generations,
the databases and the entire artifact trees. Run only the matching command:

```sh
# to-cli: publish to a new CLI generation
node tools/agy-handoff.mjs apply "$lab" PREVIEW_TOKEN

# After using the ACP server with "cli" instead of "desktop", get a new preview.
# to-desktop: explicit confirmation, still only the lab's desktop copy
node tools/agy-handoff.mjs apply "$lab" NEW_PREVIEW_TOKEN --confirm-desktop
```

The manifest switches to the new generation only after staging and a second
check. Each fresh store lets agy rebuild its own summary index on startup.
Do not launch external writers directly against a generation. Step counts
are informational: equal counts do not rule out edits or rewinds.

## Conflicts and recovery

- **in-sync**: no changes since the last handoff. **conflict**: both copies
  changed. Neither is replaced. Inspect each side separately; there is no
  automatic merge. To keep both lines of work, create a separate lab from
  each closed branch using `init`.
- **Stale preview**: request a fresh status. **Busy**: stop the ACP client
  and wait for its worker to exit. Do not delete SQLite journal files.
- After a hard interruption, keep the whole lab. The authoritative heads are
  in `kettu-handoff.json`; an unreferenced generation is not a committed
  handoff. Only after verifying no wrapper or child process still uses this
  lab, remove a stale **empty** lock with `rmdir "$lab/.busy"`. If WAL files
  remain, reopen and cleanly close that lab side via the ACP wrapper so
  SQLite can checkpoint it. Never use this procedure on a live product store.
- Each generation is under `<lab>/<generation>/<store>/`. No old generation
  is pruned automatically. Keep a copy before disposing of the lab.

Run the offline regression suite with
`pnpm exec vitest run src/agent-host/acp/agy-handoff.test.ts`.
