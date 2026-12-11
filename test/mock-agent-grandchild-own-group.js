#!/usr/bin/env node
// Simulates an agent like Claude Code, whose Bash tool runs each
// command (a test run, a dev server) in a NEW process group. A
// kill sent to the agent's own group never reaches it. The
// grandchild ignores SIGTERM and never exits on its own, and its
// pid is written to ./grandchild.pid (relative to this process's
// cwd) so a test can confirm it was killed, not orphaned.
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const pidFile = join(process.cwd(), 'grandchild.pid')

const grandchild = spawn(process.execPath, [
    '-e',
    'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)',
], {
    stdio: 'ignore',
    detached: true,
})

writeFileSync(pidFile, String(grandchild.pid))

process.stdin.resume()
setInterval(() => {}, 1000)
