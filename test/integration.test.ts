import { type Test } from '@substrate-system/tapzero'
import { test } from './shard.js'
import {
    mkdtempSync, mkdirSync, writeFileSync,
    appendFileSync, copyFileSync, cpSync,
    readFileSync, existsSync, rmSync, chmodSync,
    symlinkSync, readdirSync, realpathSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import {
    execFile, execFileSync, execSync, spawn,
    type ChildProcess,
} from 'node:child_process'
import {
    findFeatureDirs,
    resolveIssuesDir,
    getScriptDir,
} from '../src/resolve.js'
import { setup, SKILL_DIRS } from '../src/setup.js'
import { ticketLabel, type Display } from '../src/display.js'
import {
    runWavesIsolated,
    scanTickets,
    spawnAgent,
    killRunningAgents,
    killProcessGroup,
    descendantsOf,
    ticketKey,
    blockerLabel,
    renderFinishSummary,
    type Ticket,
} from '../src/orchestrator.js'
import type { BlockerRef } from '../src/blockers.js'
import { parseEntries, readEntries } from '../src/learnings.js'
import {
    readProgress, generateProgress, checkTicket, writeProgress,
} from '../src/progress.js'
import {
    parseReviewEntries,
    parseTicketReviewLog,
    ticketReviewPath,
    type TicketRoundEntry,
} from '../src/review.js'
import { subagentRule, CONTINUE_RULE } from '../src/rules.js'
import { renderRunStats } from '../src/stats.js'

function tmp ():string {
    return mkdtempSync(
        join(tmpdir(), 'redeye-int-test-')
    )
}

test('getScriptDir - derives dir from a file:// module URL', t => {
    const result = getScriptDir(
        'file:///opt/redeye/dist/index.js'
    )
    t.equal(result, '/opt/redeye/dist',
        'strips the filename, keeping the containing dir')
})

test('findFeatureDirs - no .scratch dir', t => {
    const dir = tmp()
    try {
        const result = findFeatureDirs(dir)
        t.deepEqual(result, [],
            'returns empty array when .scratch/ missing')
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

test('findFeatureDirs - dirs without issues/', t => {
    const dir = tmp()
    try {
        const scratch = join(dir, '.scratch')
        mkdirSync(join(scratch, 'feat-a'), {
            recursive: true,
        })
        mkdirSync(join(scratch, 'feat-b'), {
            recursive: true,
        })
        const result = findFeatureDirs(dir)
        t.deepEqual(result, [],
            'returns empty when no issues/ subdirs')
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

test('findFeatureDirs - valid feature dirs', t => {
    const dir = tmp()
    try {
        const scratch = join(dir, '.scratch')
        mkdirSync(
            join(scratch, 'feat-x', 'issues'),
            { recursive: true },
        )
        writeFileSync(
            join(scratch, 'feat-x', 'spec.md'),
            '# spec',
        )

        const result = findFeatureDirs(dir)
        t.equal(result.length, 1, 'finds one feature')
        t.equal(result[0].name, 'feat-x',
            'correct name')
        t.equal(result[0].dir,
            join(scratch, 'feat-x', 'issues'),
            'correct dir path')
        t.equal(result[0].spec,
            join(scratch, 'feat-x', 'spec.md'),
            'correct spec path')
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

test('findFeatureDirs - ignores non-directory entries',
    t => {
        const dir = tmp()
        try {
            const scratch = join(dir, '.scratch')
            mkdirSync(scratch, { recursive: true })
            writeFileSync(
                join(scratch, 'not-a-dir.txt'),
                'just a file',
            )
            mkdirSync(
                join(scratch, 'real-feat', 'issues'),
                { recursive: true },
            )

            const result = findFeatureDirs(dir)
            t.equal(result.length, 1,
                'only returns the directory entry')
            t.equal(result[0].name, 'real-feat',
                'returns the valid feature')
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

test('findFeatureDirs - excludes completed specs', t => {
    const dir = tmp()
    try {
        const scratch = join(dir, '.scratch')
        mkdirSync(
            join(scratch, 'done-feat', 'issues'),
            { recursive: true },
        )
        writeFileSync(
            join(scratch, 'done-feat', 'spec.md'),
            '# spec',
        )
        writeFileSync(
            join(scratch, 'done-feat', 'progress.md'),
            [
                '# Progress: done-feat',
                '',
                'Started: 2026-01-01T00:00:00.000Z',
                '',
                '- [x] 01-task.md',
                '  branch: repo--01-task',
                '  exit: 0',
                '  completed: 2026-01-01T00:01:00.000Z',
            ].join('\n') + '\n',
        )

        mkdirSync(
            join(scratch, 'open-feat', 'issues'),
            { recursive: true },
        )
        writeFileSync(
            join(scratch, 'open-feat', 'spec.md'),
            '# spec',
        )

        const result = findFeatureDirs(dir)
        t.equal(result.length, 1,
            'only the incomplete spec is returned')
        t.equal(result[0].name, 'open-feat',
            'returns the open feature')
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

test('resolveIssuesDir - resolves name to .scratch/',
    async t => {
        const dir = tmp()
        try {
            const result = await resolveIssuesDir(
                'my-feature',
                dir,
            )
            t.equal(
                result[0].dir,
                join(dir, '.scratch', 'my-feature',
                    'issues'),
                'dir resolves to .scratch/<name>/issues',
            )
            t.equal(
                result[0].spec,
                join(dir, '.scratch', 'my-feature',
                    'spec.md'),
                'spec resolves to .scratch/<name>/spec.md',
            )
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

// -- subprocess CLI smoke tests --

const CLI = join(process.cwd(), 'dist', 'index.js')
const MOCK_AGENT = join(
    process.cwd(), 'test', 'mock-agent-pass.js'
)
const MOCK_ECHO = join(
    process.cwd(), 'test', 'mock-agent-echo-args.js'
)
const MOCK_AGENT_FAIL = join(
    process.cwd(), 'test', 'mock-agent-fail.js'
)

function spawnCli (
    args:string[],
    opts?:{
        cwd?:string
        env?:NodeJS.ProcessEnv
        closeStdin?:boolean
        cliPath?:string
        onSpawn?:(child:ChildProcess) => void
        timeoutMs?:number
    },
):Promise<{
    code:number
    stdout:string
    stderr:string
}> {
    return new Promise(resolve => {
        const child = execFile(
            process.execPath,
            [opts?.cliPath ?? CLI, ...args],
            {
                timeout: opts?.timeoutMs ?? 30_000,
                cwd: opts?.cwd,
                env: opts?.env,
            },
            (err, stdout, stderr) => {
                const code = err && 'code' in err ?
                    (err as { code:number }).code :
                    (err ? 1 : 0)
                resolve({
                    code: code as number,
                    stdout,
                    stderr,
                })
            },
        )
        opts?.onSpawn?.(child)
        if (opts?.closeStdin) child.stdin?.end()
    })
}

// SIGKILL is delivered and the dead process reaped asynchronously,
// so a pid can still answer kill(pid, 0) for a few ms after the
// kill. Polls until it is gone; false means it outlived `ms`.
async function processGone (pid:number, ms = 5000):Promise<boolean> {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
        try {
            process.kill(pid, 0)
        } catch {
            return true
        }
        await new Promise(r => setTimeout(r, 20))
    }
    return false
}

// True when some line of `text` is a stack frame.
function hasStackLine (text:string):boolean {
    return text.split('\n').some(l => l.startsWith('    at '))
}

function makeTicketBody (opts:{
    status:string
    blockers?:number[]
}):string {
    const lines = [
        '# Test ticket',
        '',
        `**Status:** ${opts.status}`,
    ]
    if (opts.blockers && opts.blockers.length > 0) {
        lines.push(
            `**Blocked by:** ${opts.blockers.join(', ')}`
        )
    }
    return lines.join('\n')
}

const FEAT = 'test-feat'

function scratchDirs (projectDir:string):{
    issuesDir:string
    specPath:string
    logsDir:string
} {
    const base = join(
        projectDir, '.scratch', FEAT
    )
    const issuesDir = join(base, 'issues')
    const specPath = join(base, 'spec.md')
    const logsDir = join(base, 'logs')
    mkdirSync(issuesDir, { recursive: true })
    writeFileSync(specPath, '# Test spec')
    return { issuesDir, specPath, logsDir }
}

test('CLI subprocess - --model flag forwarded to agent',
    async t => {
        const projectDir = tmp()
        try {
            const { issuesDir, logsDir } =
                scratchDirs(projectDir)

            writeFileSync(
                join(issuesDir, '01-echo.md'),
                makeTicketBody({
                    status: 'ready-for-agent',
                }),
            )

            const { code } = await spawnCli([
                MOCK_ECHO,
                '--spec', FEAT,
                '--timeout', '10',
                '-m', 'test-model',
            ], { cwd: projectDir })

            t.equal(code, 0, 'exit code 0')

            const logPath = join(logsDir, '01-echo.log')
            t.ok(
                existsSync(logPath),
                'log file created',
            )

            const logContent = readFileSync(
                logPath, 'utf8'
            )
            t.ok(
                logContent.includes('--model'),
                'log contains --model flag',
            )
            t.ok(
                logContent.includes('test-model'),
                'log contains model value',
            )
        } finally {
            rmSync(projectDir, {
                recursive: true, force: true,
            })
        }
    })

test('CLI subprocess - --dry-run output', async t => {
    const projectDir = tmp()
    try {
        const { issuesDir } = scratchDirs(projectDir)

        writeFileSync(
            join(issuesDir, '01-alpha.md'),
            makeTicketBody({ status: 'ready-for-agent' }),
        )
        writeFileSync(
            join(issuesDir, '02-beta.md'),
            makeTicketBody({
                status: 'ready-for-agent',
                blockers: [1],
            }),
        )

        const { code, stdout } = await spawnCli([
            MOCK_AGENT,
            '--spec', FEAT,
            '--dry-run',
        ], { cwd: projectDir })

        t.equal(code, 0, 'exit code 0')

        t.ok(
            stdout.includes('Wave 1:') &&
            stdout.includes('01-alpha.md'),
            'stdout contains Wave 1 with first ticket',
        )
        t.ok(
            stdout.includes('Wave 2:') &&
            stdout.includes('02-beta.md'),
            'stdout contains Wave 2 with second ticket',
        )
        t.ok(
            stdout.includes('AGENT INSTRUCTIONS'),
            'stdout contains prompt preview',
        )

        const ticket1 = readFileSync(
            join(issuesDir, '01-alpha.md'), 'utf8'
        )
        t.ok(
            ticket1.includes('**Status:** ready-for-agent'),
            'ticket 1 NOT modified',
        )
        const ticket2 = readFileSync(
            join(issuesDir, '02-beta.md'), 'utf8'
        )
        t.ok(
            ticket2.includes('**Status:** ready-for-agent'),
            'ticket 2 NOT modified',
        )
    } finally {
        rmSync(projectDir, {
            recursive: true, force: true,
        })
    }
})

test('CLI subprocess - no tickets exits gracefully',
    async t => {
        const projectDir = tmp()
        try {
            scratchDirs(projectDir)

            const { code, stdout } = await spawnCli([
                MOCK_AGENT,
                '--spec', FEAT,
            ], { cwd: projectDir })

            t.equal(code, 0, 'exit code 0 (graceful)')
            t.ok(
                stdout.includes('No ticket files found'),
                'stdout contains no-tickets message',
            )
        } finally {
            rmSync(projectDir, {
                recursive: true, force: true,
            })
        }
    })

test('CLI subprocess - error for nonexistent feature',
    async t => {
        const projectDir = tmp()
        try {
            const { code, stderr } = await spawnCli([
                MOCK_AGENT,
                '--spec', 'nonexistent',
            ], { cwd: projectDir })

            t.ok(code !== 0, 'exit code is non-zero')
            t.ok(
                stderr.includes('not found'),
                'stderr contains not found',
            )
        } finally {
            rmSync(projectDir, {
                recursive: true, force: true,
            })
        }
    })

test('CLI subprocess - unknown blocker keeps the ticket from running',
    async t => {
        const projectDir = tmp()
        try {
            const { issuesDir, logsDir } =
                scratchDirs(projectDir)

            writeFileSync(
                join(issuesDir, '01-task.md'),
                makeTicketBody({
                    status: 'ready-for-agent',
                    blockers: [99],
                }),
            )

            const { code, stdout, stderr } = await spawnCli([
                MOCK_AGENT,
                '--spec', FEAT,
                '--timeout', '10',
            ], { cwd: projectDir })

            // Positive control: the run loaded the ticket and ended
            // normally, so the assertions below are not explained by
            // an early failure (exit 2) or a timeout.
            t.equal(code, 0, 'nothing to run is not an error')
            t.ok(
                stdout.includes('Found 1 tickets'),
                'the CLI scanned the ticket',
            )
            const combined = stdout + stderr
            t.ok(
                combined.includes('99'),
                'the summary names blocker 99',
            )
            t.ok(
                combined.includes('not found'),
                'the summary says it was not found',
            )

            const ticket = readFileSync(
                join(issuesDir, '01-task.md'), 'utf8'
            )
            t.ok(
                ticket.includes('**Status:** ready-for-agent'),
                'ticket is still waiting on its blocker',
            )
            t.ok(
                !existsSync(join(logsDir, '01-task.log')),
                'no agent ran',
            )
        } finally {
            rmSync(projectDir, {
                recursive: true, force: true,
            })
        }
    })

test('CLI subprocess - dry-run deadlock detection',
    async t => {
        const projectDir = tmp()
        try {
            const { issuesDir } = scratchDirs(projectDir)

            writeFileSync(
                join(issuesDir, '01-alpha.md'),
                makeTicketBody({
                    status: 'ready-for-agent',
                    blockers: [2],
                }),
            )
            writeFileSync(
                join(issuesDir, '02-beta.md'),
                makeTicketBody({
                    status: 'ready-for-agent',
                    blockers: [1],
                }),
            )

            const { code, stdout } = await spawnCli([
                MOCK_AGENT,
                '--spec', FEAT,
                '--dry-run',
            ], { cwd: projectDir })

            t.equal(code, 0, 'exit code 0')
            t.ok(
                stdout.includes('Deadlocked tickets'),
                'output contains Deadlocked tickets',
            )
            t.ok(
                stdout.includes(`${FEAT}/01`),
                'deadlock lists first ticket',
            )
            t.ok(
                stdout.includes(`${FEAT}/02`),
                'deadlock lists second ticket',
            )
        } finally {
            rmSync(projectDir, {
                recursive: true, force: true,
            })
        }
    })

test('CLI subprocess - AC2.9: the finish summary repeats a typo ' +
    'warning', async t => {
    const projectDir = tmp()
    try {
        const { issuesDir } = scratchDirs(projectDir)

        writeFileSync(
            join(issuesDir, '01-done.md'),
            makeTicketBody({ status: 'done' }),
        )
        // The typo ref falls back to own ticket 01, which is done,
        // so 02 runs and the warning only shows in the summary.
        writeFileSync(
            join(issuesDir, '02-typo.md'),
            '# Test ticket\n\n**Status:** ready-for-agent\n' +
            '**Blocked by:** nwsletter-audit 01\n',
        )

        const { code, stdout, stderr } = await spawnCli([
            MOCK_AGENT,
            '--spec', FEAT,
            '--timeout', '10',
        ], { cwd: projectDir })

        t.equal(code, 0, 'exit code 0')
        t.ok(
            (stdout + stderr).includes('nwsletter-audit'),
            'the summary names the misspelt feature',
        )
    } finally {
        rmSync(projectDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - execute smoke test', async t => {
    const projectDir = tmp()
    try {
        const { issuesDir, logsDir } =
            scratchDirs(projectDir)

        writeFileSync(
            join(issuesDir, '01-first.md'),
            makeTicketBody({ status: 'ready-for-agent' }),
        )
        writeFileSync(
            join(issuesDir, '02-second.md'),
            makeTicketBody({
                status: 'ready-for-agent',
                blockers: [1],
            }),
        )

        const { code } = await spawnCli([
            MOCK_AGENT,
            '--spec', FEAT,
            '--timeout', '10',
        ], { cwd: projectDir })

        t.equal(code, 0, 'exit code 0')

        const ticket1 = readFileSync(
            join(issuesDir, '01-first.md'), 'utf8'
        )
        t.ok(
            ticket1.includes('**Status:** done'),
            'ticket 1 marked done',
        )

        const ticket2 = readFileSync(
            join(issuesDir, '02-second.md'), 'utf8'
        )
        t.ok(
            ticket2.includes('**Status:** done'),
            'ticket 2 marked done',
        )

        t.ok(
            existsSync(join(logsDir, '01-first.log')),
            'log file created for ticket 1',
        )
        t.ok(
            existsSync(join(logsDir, '02-second.log')),
            'log file created for ticket 2',
        )
    } finally {
        rmSync(projectDir, {
            recursive: true, force: true,
        })
    }
})

// -- runWavesIsolated integration tests --

const MOCK_PASS = join(
    process.cwd(), 'test', 'mock-agent-pass.js'
)
const MOCK_NOOP = join(
    process.cwd(), 'test', 'mock-agent-noop.js'
)
const MOCK_DIRTY = join(
    process.cwd(), 'test', 'mock-agent-dirty.js'
)
const MOCK_FAIL = join(
    process.cwd(), 'test', 'mock-agent-fail.js'
)
const MOCK_HANG = join(
    process.cwd(), 'test', 'mock-agent-hang.js'
)
const MOCK_COMMIT_THEN_HANG = join(
    process.cwd(), 'test', 'mock-agent-commit-then-hang.js'
)
const MOCK_GRANDCHILD_HANG = join(
    process.cwd(), 'test', 'mock-agent-grandchild-hang.js'
)
const MOCK_GRANDCHILD_OWN_GROUP = join(
    process.cwd(), 'test', 'mock-agent-grandchild-own-group.js'
)
const MOCK_GRANDCHILD_EXIT = join(
    process.cwd(), 'test', 'mock-agent-grandchild-exit.js'
)
const MOCK_FAIL_TICKET_01 = join(
    process.cwd(), 'test', 'mock-agent-fail-ticket-01.js'
)
const MOCK_DELETE_WORKTREE_01 = join(
    process.cwd(), 'test', 'mock-agent-delete-worktree-01.js'
)
const MOCK_DIRTY_THEN_FAIL = join(
    process.cwd(), 'test', 'mock-agent-dirty-then-fail.js'
)
const MOCK_NOTES = join(
    process.cwd(), 'test', 'mock-agent-notes.js'
)

const GIT_ENV = {
    ...process.env,
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
}

function commitAll (dir:string, message:string):void {
    execSync('git add -A', { cwd: dir })
    execSync(
        `git commit -m "${message}" --no-verify`,
        { cwd: dir, env: GIT_ENV }
    )
}

// With `templateDir`, the repo also ignores the machine's git
// template and global excludes file, so neither can hide paths
// from `git add -A` or receive writes meant for this repo.
function initTempGitRepo (opts?:{ templateDir?:string }):string {
    const dir = tmp()
    if (opts?.templateDir) {
        execFileSync(
            'git', ['init', `--template=${opts.templateDir}`],
            { cwd: dir, stdio: 'ignore' }
        )
        execSync('git config core.excludesFile /dev/null', { cwd: dir })
    } else {
        execSync('git init', { cwd: dir })
    }
    execSync(
        'git config user.email test@example.com',
        { cwd: dir }
    )
    execSync(
        'git config user.name "Test User"',
        { cwd: dir }
    )
    execSync(
        'git config core.hooksPath /dev/null',
        { cwd: dir }
    )
    execSync(
        'git commit --allow-empty -m "init" --no-verify',
        {
            cwd: dir,
            env: {
                ...process.env,
                GIT_COMMITTER_NAME: 'Test',
                GIT_COMMITTER_EMAIL: 'test@example.com',
                GIT_AUTHOR_NAME: 'Test',
                GIT_AUTHOR_EMAIL: 'test@example.com',
            },
        }
    )
    return dir
}

test('runWavesIsolated - two independent tickets ' +
    'run in parallel worktrees', async t => {
    const projectDir = initTempGitRepo()
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)

        writeFileSync(
            join(issuesDir, '01-first.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(issuesDir, '02-second.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )

        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        // Change to project directory for git operations
        const originalCwd = process.cwd()
        process.chdir(projectDir)

        try {
            await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_PASS,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature',
                conflictStrategy: 'respawn',
                testCmd: 'true',
            })

            t.equal(
                tickets[0].status,
                'done',
                'ticket 1 should be done'
            )
            t.equal(
                tickets[1].status,
                'done',
                'ticket 2 should be done'
            )

            t.ok(
                existsSync(join(logsDir, '01-first.log')),
                'log file for ticket 1 created'
            )
            t.ok(
                existsSync(join(logsDir, '02-second.log')),
                'log file for ticket 2 created'
            )

            const progressPath = join(
                projectDir, 'progress.md'
            )
            t.ok(
                existsSync(progressPath),
                'progress.md should be created'
            )

            const progressContent = readFileSync(
                progressPath, 'utf8'
            )
            t.ok(
                progressContent.includes('[x] 01-first.md'),
                'progress should show ticket 1 as done'
            )
            t.ok(
                progressContent.includes('[x] 02-second.md'),
                'progress should show ticket 2 as done'
            )
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        try {
            execSync(
                'git worktree list --porcelain',
                { cwd: projectDir }
            ).toString()
                .split('\n')
                .filter(l => l.startsWith('worktree '))
                .map(l => l.substring('worktree '.length))
                .filter(p => p !== projectDir)
                .forEach(p => rmSync(p, {
                    recursive: true, force: true
                }))
        } catch {
        }
        rmSync(projectDir, { recursive: true, force: true })
    }
})

test('runWavesIsolated - a failed ticket is not re-run ' +
    'in a later wave', async t => {
    const projectDir = initTempGitRepo()
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)

        writeFileSync(
            join(issuesDir, '01-fail.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(issuesDir, '02-pass.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(issuesDir, '03-dependent.md'),
            makeTicketBody({
                status: 'ready-for-agent',
                blockers: [2],
            })
        )

        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')
        const invocationLog = join(
            projectDir, 'invocations.log'
        )

        const originalCwd = process.cwd()
        const originalEnv = process.env.MOCK_INVOCATION_LOG
        process.env.MOCK_INVOCATION_LOG = invocationLog
        process.chdir(projectDir)

        try {
            await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_FAIL_TICKET_01,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature-no-rerun',
                conflictStrategy: 'respawn',
                retries: 0,
                testCmd: 'true',
            })

            t.equal(
                tickets[0].status,
                'ready-for-agent',
                'failed ticket stays ready-for-agent'
            )
            t.equal(
                tickets[2].status,
                'done',
                'dependent ticket ran in a later wave'
            )

            const invocations = existsSync(invocationLog) ?
                readFileSync(invocationLog, 'utf8')
                    .split('\n').filter(Boolean).length :
                0
            t.equal(
                invocations, 1,
                'failed ticket was only attempted once ' +
                'across the whole run'
            )
        } finally {
            process.chdir(originalCwd)
            if (originalEnv === undefined) {
                delete process.env.MOCK_INVOCATION_LOG
            } else {
                process.env.MOCK_INVOCATION_LOG = originalEnv
            }
        }
    } finally {
        try {
            execSync(
                'git worktree list --porcelain',
                { cwd: projectDir }
            ).toString()
                .split('\n')
                .filter(l => l.startsWith('worktree '))
                .map(l => l.substring('worktree '.length))
                .filter(p => p !== projectDir)
                .forEach(p => rmSync(p, {
                    recursive: true, force: true
                }))
        } catch {
        }
        rmSync(projectDir, { recursive: true, force: true })
    }
})

test('runWavesIsolated - failing test command keeps the ' +
    'ticket ready-for-agent', async t => {
    const projectDir = initTempGitRepo()
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)
        writeFileSync(
            join(issuesDir, '01-first.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        const originalCwd = process.cwd()
        process.chdir(projectDir)
        try {
            const result = await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_PASS,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature',
                conflictStrategy: 'respawn',
                testCmd: 'echo suite failed; exit 1',
            })

            t.equal(result.allDone, false, 'run not done')
            t.equal(
                tickets[0].status,
                'ready-for-agent',
                'ticket left for retry'
            )
            const testLog = join(logsDir, '01-first.test.log')
            t.ok(existsSync(testLog), 'test log written')
            t.ok(
                readFileSync(testLog, 'utf8')
                    .includes('suite failed'),
                'test log holds command output'
            )
            const progress = readFileSync(
                join(projectDir, 'progress.md'), 'utf8'
            )
            t.ok(
                !progress.includes('[x] 01-first.md'),
                'progress does not show the ticket done'
            )
            const log = execSync(
                'git log --oneline', { cwd: projectDir }
            ).toString()
            t.ok(
                !log.includes('mock agent change'),
                'branch was not merged into base'
            )
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        try {
            execSync(
                'git worktree list --porcelain',
                { cwd: projectDir }
            ).toString()
                .split('\n')
                .filter(l => l.startsWith('worktree '))
                .map(l => l.substring('worktree '.length))
                .filter(p => p !== projectDir)
                .forEach(p => rmSync(p, {
                    recursive: true, force: true
                }))
        } catch {
        }
        rmSync(projectDir, { recursive: true, force: true })
    }
})

test('runWavesIsolated - passing test command runs in the ' +
    'worktree and the ticket completes', async t => {
    const projectDir = initTempGitRepo()
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)
        writeFileSync(
            join(issuesDir, '01-first.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        const originalCwd = process.cwd()
        process.chdir(projectDir)
        try {
            const recording = recordingDisplay()
            const result = await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_PASS,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature',
                conflictStrategy: 'respawn',
                // Only succeeds inside the worktree where
                // the mock agent wrote its file.
                testCmd: 'ls mock-agent-change-*.txt',
                display: recording.display,
            })

            t.equal(result.allDone, true, 'run done')
            t.equal(tickets[0].status, 'done', 'ticket done')
            t.ok(
                existsSync(join(logsDir, '01-first.test.log')),
                'test log written on success too'
            )
            const lines = recording.calls
                .filter(call => call.method === 'log')
                .map(call => String(call.args[0]))
            const start = lines.findIndex(line =>
                line.includes('starting tests:') &&
                line.includes('attempt 1'))
            const end = lines.findIndex(line =>
                line.includes('tests passed'))
            t.ok(start >= 0 && end > start,
                'display reports gate start before completion')
            t.ok(lines[end]?.includes('.test.log'),
                'completion identifies saved output')
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        try {
            execSync(
                'git worktree list --porcelain',
                { cwd: projectDir }
            ).toString()
                .split('\n')
                .filter(l => l.startsWith('worktree '))
                .map(l => l.substring('worktree '.length))
                .filter(p => p !== projectDir)
                .forEach(p => rmSync(p, {
                    recursive: true, force: true
                }))
        } catch {
        }
        rmSync(projectDir, { recursive: true, force: true })
    }
})

test('runWavesIsolated - an empty test command writes no test ' +
    'log and merges the branch', async t => {
    const templateDir = mkdtempSync(join(tmpdir(), 'redeye-tpl-'))
    const projectDir = initTempGitRepo({ templateDir })
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)
        writeFileSync(
            join(issuesDir, '01-first.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        const originalCwd = process.cwd()
        process.chdir(projectDir)
        try {
            const result = await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_PASS,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature',
                conflictStrategy: 'respawn',
                testCmd: '',
            })

            t.equal(result.allDone, true, 'run done')
            t.equal(tickets[0].status, 'done', 'ticket done')
            t.ok(
                !existsSync(join(logsDir, '01-first.test.log')),
                'no test log without a gate'
            )
            const log = execSync(
                'git log --oneline',
                { cwd: projectDir }
            ).toString()
            t.ok(
                log.includes('mock agent change'),
                'branch with commits is merged'
            )
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('runWavesIsolated - install command runs in the ' +
    'worktree before the test gate', async t => {
    const projectDir = initTempGitRepo()
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)
        writeFileSync(
            join(issuesDir, '01-first.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        const originalCwd = process.cwd()
        process.chdir(projectDir)
        try {
            const result = await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_PASS,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature',
                conflictStrategy: 'respawn',
                installCmd: 'echo ok > install-marker',
                // Only succeeds where the install ran.
                testCmd: 'test -f install-marker',
                retries: 0,
            })

            t.equal(result.allDone, true, 'run done')
            t.equal(tickets[0].status, 'done', 'ticket done')
            t.ok(
                existsSync(
                    join(logsDir, '01-first.install.log')
                ),
                'install log written'
            )
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        try {
            execSync(
                'git worktree list --porcelain',
                { cwd: projectDir }
            ).toString()
                .split('\n')
                .filter(l => l.startsWith('worktree '))
                .map(l => l.substring('worktree '.length))
                .filter(p => p !== projectDir)
                .forEach(p => rmSync(p, {
                    recursive: true, force: true
                }))
        } catch {
        }
        rmSync(projectDir, { recursive: true, force: true })
    }
})

test('runWavesIsolated - a failed install fails the ' +
    'ticket without running the agent', async t => {
    const projectDir = initTempGitRepo()
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)
        writeFileSync(
            join(issuesDir, '01-first.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        const originalCwd = process.cwd()
        process.chdir(projectDir)
        try {
            const result = await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_PASS,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature',
                conflictStrategy: 'respawn',
                installCmd: 'exit 1',
                testCmd: 'true',
                retries: 0,
            })

            t.equal(result.allDone, false, 'run not done')
            t.equal(
                tickets[0].status, 'ready-for-agent',
                'ticket not done'
            )
            t.ok(
                !existsSync(join(logsDir, '01-first.log')),
                'agent never ran'
            )
            t.ok(
                existsSync(
                    join(logsDir, '01-first.install.log')
                ),
                'install log written'
            )
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        try {
            execSync(
                'git worktree list --porcelain',
                { cwd: projectDir }
            ).toString()
                .split('\n')
                .filter(l => l.startsWith('worktree '))
                .map(l => l.substring('worktree '.length))
                .filter(p => p !== projectDir)
                .forEach(p => rmSync(p, {
                    recursive: true, force: true
                }))
        } catch {
        }
        rmSync(projectDir, { recursive: true, force: true })
    }
})

test('runWavesIsolated - agent exits 0 but makes no commits, ' +
    'ticket stays ready-for-agent and worktree is cleaned up',
async t => {
    const projectDir = initTempGitRepo()
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)

        writeFileSync(
            join(issuesDir, '01-noop.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )

        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        const originalCwd = process.cwd()
        process.chdir(projectDir)

        try {
            await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_NOOP,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature-noop',
                conflictStrategy: 'respawn',
                testCmd: 'true',
            })

            t.equal(
                tickets[0].status,
                'ready-for-agent',
                'ticket without commits stays ready-for-agent'
            )

            const repoName = projectDir.split('/').pop()
            const worktreePath = join(
                projectDir, '..',
                `${repoName}.01-noop`
            )
            t.equal(
                existsSync(worktreePath),
                false,
                'worktree cleaned up when agent made no commits'
            )
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        try {
            execSync(
                'git worktree list --porcelain',
                { cwd: projectDir }
            ).toString()
                .split('\n')
                .filter(l => l.startsWith('worktree '))
                .map(l => l.substring('worktree '.length))
                .filter(p => p !== projectDir)
                .forEach(p => rmSync(p, {
                    recursive: true, force: true
                }))
        } catch {
        }
        rmSync(projectDir, { recursive: true, force: true })
    }
})

test('runWavesIsolated - agent leaves uncommitted changes, ' +
    'auto-committed and merged successfully',
async t => {
    const projectDir = initTempGitRepo()
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)

        writeFileSync(
            join(issuesDir, '01-dirty.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )

        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        const originalCwd = process.cwd()
        process.chdir(projectDir)

        try {
            await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_DIRTY,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature-dirty',
                conflictStrategy: 'respawn',
                testCmd: 'true',
            })

            t.equal(
                tickets[0].status,
                'done',
                'ticket with auto-committed changes ' +
                'should be done'
            )

            const repoName = projectDir.split('/').pop()
            const worktreePath = join(
                projectDir, '..',
                `${repoName}.01-dirty`
            )
            t.equal(
                existsSync(worktreePath),
                false,
                'worktree removed after successful merge'
            )

            const logOutput = execSync(
                'git log --oneline',
                { cwd: projectDir }
            ).toString()
            t.ok(
                logOutput.includes('auto-commit'),
                'git log contains auto-commit message'
            )
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        try {
            execSync(
                'git worktree list --porcelain',
                { cwd: projectDir }
            ).toString()
                .split('\n')
                .filter(l => l.startsWith('worktree '))
                .map(l => l.substring('worktree '.length))
                .filter(p => p !== projectDir)
                .forEach(p => rmSync(p, {
                    recursive: true, force: true
                }))
        } catch {
        }
        rmSync(projectDir, { recursive: true, force: true })
    }
})

test('runWavesIsolated - agent killed at the timeout keeps ' +
    'its committed and uncommitted work', async t => {
    const projectDir = initTempGitRepo()
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)

        writeFileSync(
            join(issuesDir, '01-slow.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )

        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        const originalCwd = process.cwd()
        process.chdir(projectDir)

        try {
            await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_COMMIT_THEN_HANG,
                model: null,
                // Room for the agent to commit before it is killed,
                // even on a loaded machine
                timeout: 6,
                logsDir,
                featureName: 'test-feature-timeout',
                conflictStrategy: 'respawn',
                testCmd: 'true',
            })

            t.equal(
                tickets[0].status,
                'done',
                'timed-out agent with new commits still ' +
                'completes the ticket'
            )
            t.ok(
                existsSync(join(projectDir, 'committed.txt')),
                'work the agent committed is merged into ' +
                'the base branch'
            )
            t.ok(
                existsSync(join(projectDir, 'uncommitted.txt')),
                'work the agent left uncommitted is ' +
                'auto-committed and merged'
            )
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        try {
            execSync(
                'git worktree list --porcelain',
                { cwd: projectDir }
            ).toString()
                .split('\n')
                .filter(l => l.startsWith('worktree '))
                .map(l => l.substring('worktree '.length))
                .filter(p => p !== projectDir)
                .forEach(p => rmSync(p, {
                    recursive: true, force: true
                }))
        } catch {
        }
        rmSync(projectDir, { recursive: true, force: true })
    }
})

test('runWavesIsolated - worktrees removed after successful merge',
    async t => {
        const projectDir = initTempGitRepo()
        try {
            const issuesDir = join(projectDir, 'issues')
            const logsDir = join(projectDir, '.logs')
            mkdirSync(issuesDir)

            writeFileSync(
                join(issuesDir, '01-first.md'),
                makeTicketBody({ status: 'ready-for-agent' })
            )
            writeFileSync(
                join(issuesDir, '02-second.md'),
                makeTicketBody({ status: 'ready-for-agent' })
            )

            const tickets = scanTickets(issuesDir)
            commitAll(projectDir, 'add tickets')

            const originalCwd = process.cwd()
            process.chdir(projectDir)

            try {
                await runWavesIsolated({
                    tickets,
                    specBody: 'test spec',
                    agentCmd: MOCK_PASS,
                    model: null,
                    timeout: 10,
                    logsDir,
                    featureName: 'test-feature-cleanup',
                    conflictStrategy: 'respawn',
                    testCmd: 'true',
                })

                t.equal(
                    tickets[0].status,
                    'done',
                    'ticket 1 should be done'
                )
                t.equal(
                    tickets[1].status,
                    'done',
                    'ticket 2 should be done'
                )

                const repoName = projectDir.split('/').pop()
                const worktreePath1 = join(
                    projectDir, '..', `${repoName}.01-first`
                )
                const worktreePath2 = join(
                    projectDir, '..', `${repoName}.02-second`
                )
                t.equal(
                    existsSync(worktreePath1),
                    false,
                    'worktree 1 removed after successful merge'
                )
                t.equal(
                    existsSync(worktreePath2),
                    false,
                    'worktree 2 removed after successful merge'
                )
            } finally {
                process.chdir(originalCwd)
            }
        } finally {
            try {
                execSync(
                    'git worktree list --porcelain',
                    { cwd: projectDir }
                ).toString()
                    .split('\n')
                    .filter(l => l.startsWith('worktree '))
                    .map(l => l.substring('worktree '.length))
                    .filter(p => p !== projectDir)
                    .forEach(p => rmSync(p, {
                        recursive: true, force: true
                    }))
            } catch {
            }
            rmSync(projectDir, { recursive: true, force: true })
        }
    })

test('runWavesIsolated - two-wave scenario with dependency',
    async t => {
        const projectDir = initTempGitRepo()
        try {
            const issuesDir = join(projectDir, 'issues')
            const logsDir = join(projectDir, '.logs')
            mkdirSync(issuesDir)

            writeFileSync(
                join(issuesDir, '01-base.md'),
                makeTicketBody({ status: 'ready-for-agent' })
            )
            writeFileSync(
                join(issuesDir, '02-depends-on-1.md'),
                makeTicketBody({
                    status: 'ready-for-agent',
                    blockers: [1],
                })
            )

            const tickets = scanTickets(issuesDir)
            commitAll(projectDir, 'add tickets')

            const originalCwd = process.cwd()
            process.chdir(projectDir)

            try {
                await runWavesIsolated({
                    tickets,
                    specBody: 'test spec',
                    agentCmd: MOCK_PASS,
                    model: null,
                    timeout: 10,
                    logsDir,
                    featureName: 'test-feature-waves',
                    conflictStrategy: 'respawn',
                    testCmd: 'true',
                })

                t.equal(
                    tickets[0].status,
                    'done',
                    'ticket 1 done'
                )
                t.equal(
                    tickets[1].status,
                    'done',
                    'ticket 2 done'
                )

                // Verify log files exist for both
                t.ok(
                    existsSync(join(logsDir, '01-base.log')),
                    'log file for ticket 1'
                )
                t.ok(
                    existsSync(join(logsDir, '02-depends-on-1.log')),
                    'log file for ticket 2'
                )
            } finally {
                process.chdir(originalCwd)
            }
        } finally {
            try {
                execSync(
                    'git worktree list --porcelain',
                    { cwd: projectDir }
                ).toString()
                    .split('\n')
                    .filter(l => l.startsWith('worktree '))
                    .map(l => l.substring('worktree '.length))
                    .filter(p => p !== projectDir)
                    .forEach(p => rmSync(p, {
                        recursive: true, force: true
                    }))
            } catch {
            }
            rmSync(projectDir, { recursive: true, force: true })
        }
    })

test('runWavesIsolated - progress.md committed after each ticket',
    async t => {
        const projectDir = initTempGitRepo()
        try {
            const issuesDir = join(projectDir, 'issues')
            const logsDir = join(projectDir, '.logs')
            mkdirSync(issuesDir)

            writeFileSync(
                join(issuesDir, '01-ticket-a.md'),
                makeTicketBody({ status: 'ready-for-agent' })
            )
            writeFileSync(
                join(issuesDir, '02-ticket-b.md'),
                makeTicketBody({ status: 'ready-for-agent' })
            )

            const tickets = scanTickets(issuesDir)
            commitAll(projectDir, 'add tickets')

            const originalCwd = process.cwd()
            process.chdir(projectDir)

            try {
                await runWavesIsolated({
                    tickets,
                    specBody: 'test spec',
                    agentCmd: MOCK_PASS,
                    model: null,
                    timeout: 10,
                    logsDir,
                    featureName: 'test-feature-progress',
                    conflictStrategy: 'respawn',
                    testCmd: 'true',
                })

                // Check git log for progress commits
                const logOutput = execSync(
                    'git log --oneline',
                    { cwd: projectDir }
                ).toString()

                t.ok(
                    logOutput.includes('redeye: start'),
                    'should have initial progress commit'
                )
                t.ok(
                    logOutput.includes('01-ticket-a.md done'),
                    'should have commit for ticket a done'
                )
                t.ok(
                    logOutput.includes('02-ticket-b.md done'),
                    'should have commit for ticket b done'
                )

                // Verify progress.md content
                const progressPath = join(
                    projectDir, 'progress.md'
                )
                const content = readFileSync(
                    progressPath, 'utf8'
                )
                t.ok(
                    content.includes('[x] 01-ticket-a.md'),
                    'progress shows a done'
                )
                t.ok(
                    content.includes('[x] 02-ticket-b.md'),
                    'progress shows b done'
                )
                t.ok(
                    content.includes('branch:'),
                    'progress includes branch info'
                )
            } finally {
                process.chdir(originalCwd)
            }
        } finally {
            try {
                execSync(
                    'git worktree list --porcelain',
                    { cwd: projectDir }
                ).toString()
                    .split('\n')
                    .filter(l => l.startsWith('worktree '))
                    .map(l => l.substring('worktree '.length))
                    .filter(p => p !== projectDir)
                    .forEach(p => rmSync(p, {
                        recursive: true, force: true
                    }))
            } catch {
            }
            rmSync(projectDir, { recursive: true, force: true })
        }
    })

test('runWavesIsolated - failed ticket worktree is cleaned up',
    async t => {
        const projectDir = initTempGitRepo()
        try {
            const issuesDir = join(projectDir, 'issues')
            const logsDir = join(projectDir, '.logs')
            mkdirSync(issuesDir)

            writeFileSync(
                join(issuesDir, '01-will-fail.md'),
                makeTicketBody({ status: 'ready-for-agent' })
            )

            const tickets = scanTickets(issuesDir)
            commitAll(projectDir, 'add tickets')

            const originalCwd = process.cwd()
            process.chdir(projectDir)

            try {
                await runWavesIsolated({
                    tickets,
                    specBody: 'test spec',
                    agentCmd: MOCK_FAIL,
                    model: null,
                    timeout: 10,
                    logsDir,
                    featureName: 'test-feature-fail',
                    conflictStrategy: 'respawn',
                    testCmd: 'true',
                })

                t.equal(
                    tickets[0].status,
                    'ready-for-agent',
                    'failed ticket keeps ready status'
                )

                // Verify worktree is cleaned up after failure
                const repoName = projectDir
                    .split('/').pop()
                const worktreePath = join(
                    projectDir, '..',
                    `${repoName}.01-will-fail`
                )
                t.equal(
                    existsSync(worktreePath),
                    false,
                    'worktree should be removed after failure'
                )
            } finally {
                process.chdir(originalCwd)
            }
        } finally {
            try {
                execSync(
                    'git worktree list --porcelain',
                    { cwd: projectDir }
                ).toString()
                    .split('\n')
                    .filter(l => l.startsWith('worktree '))
                    .map(l => l.substring('worktree '.length))
                    .filter(p => p !== projectDir)
                    .forEach(p => rmSync(p, {
                        recursive: true, force: true
                    }))
            } catch {
            }
            rmSync(projectDir, { recursive: true, force: true })
        }
    })

test('runWavesIsolated - dirty worktree from failed agent is ' +
    'cleaned up', async t => {
    const projectDir = initTempGitRepo()
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)

        writeFileSync(
            join(issuesDir, '01-dirty-fail.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )

        writeFileSync(
            join(issuesDir, '02-clean-pass.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )

        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        const originalCwd = process.cwd()
        process.chdir(projectDir)

        try {
            await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_DIRTY_THEN_FAIL,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-dirty-fail',
                conflictStrategy: 'respawn',
                retryDelay: 0,
                retries: 0,
                testCmd: 'true',
            })

            t.equal(
                tickets[0].status,
                'ready-for-agent',
                'failed dirty ticket keeps ready status'
            )

            t.equal(
                tickets[1].status,
                'done',
                'clean ticket still completes'
            )

            const repoName = projectDir
                .split('/').pop()
            const worktreePath = join(
                projectDir, '..',
                `${repoName}.01-dirty-fail`
            )
            t.equal(
                existsSync(worktreePath),
                false,
                'dirty worktree removed after failed agent'
            )
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        try {
            execSync(
                'git worktree list --porcelain',
                { cwd: projectDir }
            ).toString()
                .split('\n')
                .filter(l => l.startsWith('worktree '))
                .map(l => l.substring('worktree '.length))
                .filter(p => p !== projectDir)
                .forEach(p => rmSync(p, {
                    recursive: true, force: true
                }))
        } catch {
        }
        rmSync(projectDir, { recursive: true, force: true })
    }
})

test('runWavesIsolated - re-run after a prior failed run does not ' +
    'crash when the branch already exists', async t => {
    const projectDir = initTempGitRepo()
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)

        writeFileSync(
            join(issuesDir, '01-retry.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )

        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')
        const repoName = projectDir.split('/').pop()

        // Simulate a branch left over from a prior failed run,
        // with no worktree currently attached to it.
        execSync(
            `git branch ${repoName}--01-retry`,
            { cwd: projectDir }
        )

        const originalCwd = process.cwd()
        process.chdir(projectDir)

        try {
            const result = await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_PASS,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature-retry',
                conflictStrategy: 'respawn',
                testCmd: 'true',
            })

            t.equal(
                result.allDone,
                true,
                'run completes instead of crashing on the ' +
                'pre-existing branch'
            )
            t.equal(
                tickets[0].status,
                'done',
                'ticket completes on the re-run'
            )
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        try {
            execSync(
                'git worktree list --porcelain',
                { cwd: projectDir }
            ).toString()
                .split('\n')
                .filter(l => l.startsWith('worktree '))
                .map(l => l.substring('worktree '.length))
                .filter(p => p !== projectDir)
                .forEach(p => rmSync(p, {
                    recursive: true, force: true
                }))
        } catch {
        }
        rmSync(projectDir, { recursive: true, force: true })
    }
})

test('runWavesIsolated returns allDone:false when agent fails',
    async t => {
        const projectDir = initTempGitRepo()
        try {
            const issuesDir = join(projectDir, 'issues')
            const logsDir = join(projectDir, '.logs')
            mkdirSync(issuesDir)

            writeFileSync(
                join(issuesDir, '01-fail.md'),
                makeTicketBody({ status: 'ready-for-agent' })
            )

            const tickets = scanTickets(issuesDir)
            commitAll(projectDir, 'add tickets')

            const originalCwd = process.cwd()
            process.chdir(projectDir)

            try {
                const result = await runWavesIsolated({
                    tickets,
                    specBody: 'test spec',
                    agentCmd: MOCK_FAIL,
                    model: null,
                    timeout: 10,
                    logsDir,
                    featureName: 'test-fail-result',
                    conflictStrategy: 'respawn',
                    testCmd: 'true',
                })
                t.equal(
                    result.allDone, false,
                    'allDone is false when agent fails'
                )
            } finally {
                process.chdir(originalCwd)
            }
        } finally {
            try {
                execSync(
                    'git worktree list --porcelain',
                    { cwd: projectDir }
                ).toString()
                    .split('\n')
                    .filter(l => l.startsWith('worktree '))
                    .map(l => l.substring(
                        'worktree '.length
                    ))
                    .filter(p => p !== projectDir)
                    .forEach(p => rmSync(p, {
                        recursive: true, force: true,
                    }))
            } catch {
            }
            rmSync(projectDir, {
                recursive: true, force: true,
            })
        }
    })

test('runWavesIsolated - conflictStrategy stop halts on first failure',
    async t => {
        const projectDir = initTempGitRepo()
        try {
            const issuesDir = join(projectDir, 'issues')
            const logsDir = join(projectDir, '.logs')
            mkdirSync(issuesDir)

            writeFileSync(
                join(issuesDir, '01-first.md'),
                makeTicketBody({ status: 'ready-for-agent' })
            )
            writeFileSync(
                join(issuesDir, '02-second.md'),
                makeTicketBody({ status: 'ready-for-agent' })
            )

            const tickets = scanTickets(issuesDir)
            commitAll(projectDir, 'add tickets')

            const originalCwd = process.cwd()
            process.chdir(projectDir)

            try {
                await runWavesIsolated({
                    tickets,
                    specBody: 'test spec',
                    agentCmd: MOCK_FAIL,
                    model: null,
                    timeout: 10,
                    logsDir,
                    featureName: 'test-feature-stop',
                    conflictStrategy: 'stop',
                    testCmd: 'true',
                })

                t.equal(
                    tickets[0].status,
                    'ready-for-agent',
                    'first ticket fails and stays ready'
                )
                t.equal(
                    tickets[1].status,
                    'ready-for-agent',
                    'second ticket not attempted when stop strategy'
                )
            } finally {
                process.chdir(originalCwd)
            }
        } finally {
            try {
                execSync(
                    'git worktree list --porcelain',
                    { cwd: projectDir }
                ).toString()
                    .split('\n')
                    .filter(l => l.startsWith('worktree '))
                    .map(l => l.substring('worktree '.length))
                    .filter(p => p !== projectDir)
                    .forEach(p => rmSync(p, {
                        recursive: true, force: true
                    }))
            } catch {
            }
            rmSync(projectDir, { recursive: true, force: true })
        }
    })

test('runWavesIsolated - conflictStrategy stop cleans up ' +
    'worktrees for un-merged branches', async t => {
    const projectDir = initTempGitRepo()
    const repoName = projectDir.split('/').pop()
    const failBranch = `${repoName}--01-first`
    const fakeGit = installMergeFailingGit(failBranch)
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)

        writeFileSync(
            join(issuesDir, '01-first.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(issuesDir, '02-second.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )

        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        const originalCwd = process.cwd()
        process.chdir(projectDir)

        try {
            await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_PASS,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature-stop-cleanup',
                conflictStrategy: 'stop',
                testCmd: 'true',
            })

            t.equal(
                tickets[0].status,
                'ready-for-agent',
                'ticket whose merge failed stays ready'
            )
            t.equal(
                tickets[1].status,
                'ready-for-agent',
                'ticket after the stop point stays ready'
            )

            const worktreePath1 = join(
                projectDir, '..',
                `${repoName}.01-first`
            )
            const worktreePath2 = join(
                projectDir, '..',
                `${repoName}.02-second`
            )
            t.equal(
                existsSync(worktreePath1),
                false,
                'worktree 1 removed after merge stopped'
            )
            t.equal(
                existsSync(worktreePath2),
                false,
                'worktree 2 removed for un-attempted branch'
            )
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        fakeGit.restore()
        try {
            execSync(
                'git worktree list --porcelain',
                { cwd: projectDir }
            ).toString()
                .split('\n')
                .filter(l => l.startsWith('worktree '))
                .map(l => l.substring('worktree '.length))
                .filter(p => p !== projectDir)
                .forEach(p => rmSync(p, {
                    recursive: true, force: true
                }))
        } catch {
        }
        rmSync(projectDir, { recursive: true, force: true })
    }
})

function installMergeFailingGit (failBranch:string):{
    restore:() => void
} {
    const realGit = execSync('command -v git')
        .toString().trim()
    const binDir = mkdtempSync(
        join(tmpdir(), 'redeye-fake-git-')
    )
    writeFileSync(
        join(binDir, 'git'),
        '#!/bin/sh\n' +
        'if [ "$1" = "merge" ] && [ "$2" = "' +
            failBranch + '" ]; then\n' +
        '  exit 1\n' +
        'fi\n' +
        'exec "' + realGit + '" "$@"\n'
    )
    chmodSync(join(binDir, 'git'), 0o755)

    const originalPath = process.env.PATH
    process.env.PATH = binDir + ':' + originalPath

    return {
        restore: () => {
            process.env.PATH = originalPath
        },
    }
}

test('runWavesIsolated - agent succeeds but merge conflicts, ' +
    'ticket stays ready-for-agent', async t => {
    const projectDir = initTempGitRepo()
    const repoName = projectDir.split('/').pop()
    const failBranch = `${repoName}--01-conflict`
    const fakeGit = installMergeFailingGit(failBranch)
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)

        writeFileSync(
            join(issuesDir, '01-conflict.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )

        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        const originalCwd = process.cwd()
        process.chdir(projectDir)

        try {
            await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_PASS,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature-conflict',
                conflictStrategy: 'respawn',
                testCmd: 'true',
            })

            t.equal(
                tickets[0].status,
                'ready-for-agent',
                'agent-succeeded but merge-conflicted ticket ' +
                'stays ready-for-agent'
            )

            const worktreePath = join(
                projectDir, '..',
                `${repoName}.01-conflict`
            )
            t.ok(
                existsSync(worktreePath),
                'worktree should still exist after merge conflict'
            )
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        fakeGit.restore()
        try {
            execSync(
                'git worktree list --porcelain',
                { cwd: projectDir }
            ).toString()
                .split('\n')
                .filter(l => l.startsWith('worktree '))
                .map(l => l.substring('worktree '.length))
                .filter(p => p !== projectDir)
                .forEach(p => rmSync(p, {
                    recursive: true, force: true
                }))
        } catch {
        }
        rmSync(projectDir, { recursive: true, force: true })
    }
})

// -- session list and blocked reporting (runWavesIsolated) --

type DisplayCall = { method:string; args:Array<unknown> }

// Records every Display call, in order, so tests can assert on
// call order and arguments rather than rendered text.
function recordingDisplay ():{
    display:Display
    calls:Array<DisplayCall>
} {
    const calls:Array<DisplayCall> = []
    const record = (method:string) => (...args:Array<unknown>) => {
        calls.push({ method, args })
    }
    return {
        calls,
        display: {
            startRun: record('startRun'),
            startWave: record('startWave'),
            setTicketStatus: record('setTicketStatus'),
            setBlocked: record('setBlocked'),
            setTicketStats: record('setTicketStats'),
            setPhase: record('setPhase'),
            log: record('log'),
            cleanup: record('cleanup'),
        },
    }
}

// Fixture lookup that fails loudly, naming the missing ticket,
// instead of crashing later on an undefined value.
function mustFind (
    tickets:ReadonlyArray<Ticket>,
    num:number,
):Ticket {
    const found = tickets.find(t => t.num === num)
    if (!found) throw new Error(`fixture has no ticket ${num}`)
    return found
}

// The ticket numbers passed to one startRun or startWave call.
function refNums (tickets:unknown):Array<number> {
    return (tickets as ReadonlyArray<{ num:number }>)
        .map(r => r.num)
}

function removeWorktreesAndRepo (projectDir:string):void {
    try {
        execSync(
            'git worktree list --porcelain',
            { cwd: projectDir }
        ).toString()
            .split('\n')
            .filter(l => l.startsWith('worktree '))
            .map(l => l.substring('worktree '.length))
            .filter(p => p !== projectDir)
            .forEach(p => rmSync(p, {
                recursive: true, force: true
            }))
    } catch {
    }
    rmSync(projectDir, { recursive: true, force: true })
}

test('runWavesIsolated - AC4.2 AC4.3: startRun once with the ' +
    'session set, then setBlocked for human and failed ' +
    'blockers', async t => {
    const projectDir = initTempGitRepo()
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)

        writeFileSync(
            join(issuesDir, '01-fail.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(issuesDir, '02-after-fail.md'),
            makeTicketBody({
                status: 'ready-for-agent',
                blockers: [1],
            })
        )
        writeFileSync(
            join(issuesDir, '03-after-human.md'),
            makeTicketBody({
                status: 'ready-for-agent',
                blockers: [4],
            })
        )
        writeFileSync(
            join(issuesDir, '04-human.md'),
            makeTicketBody({ status: 'ready-for-human' })
        )

        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')
        const { display, calls } = recordingDisplay()

        const originalCwd = process.cwd()
        process.chdir(projectDir)
        try {
            await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_FAIL_TICKET_01,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature-blocked',
                conflictStrategy: 'respawn',
                retries: 0,
                testCmd: 'true',
                display,
            })
        } finally {
            process.chdir(originalCwd)
        }

        const startRuns = calls.filter(c => c.method === 'startRun')
        t.equal(startRuns.length, 1, 'exactly one startRun call')
        const startRunIndex = calls.findIndex(
            c => c.method === 'startRun'
        )
        const firstWave = calls.findIndex(
            c => c.method === 'startWave'
        )
        t.ok(
            startRunIndex >= 0 && firstWave > startRunIndex,
            'startRun comes before the first startWave'
        )
        t.deepEqual(
            refNums(startRuns[0]?.args[0] ?? []),
            [1, 2, 3],
            'session set is tickets 1, 2, 3 in order'
        )
        // Ticket 4 (human) is outside the session, so it counts
        // toward neither the completed nor the total figure.
        t.deepEqual(
            calls[firstWave]?.args[3],
            { completed: 0, total: 3 },
            'wave progress counts only the session set'
        )

        const blockedThree = calls.findIndex(c => (
            c.method === 'setBlocked' && c.args[0] === 3
        ))
        t.ok(
            blockedThree > startRunIndex &&
            blockedThree < firstWave,
            'ticket 3 is reported blocked before the first wave'
        )
        t.deepEqual(
            calls[blockedThree]?.args[2],
            [ticketLabel(mustFind(tickets, 4))],
            'ticket 3 names ticket 4'
        )

        const blockedTwo = calls.findIndex((c, i) => (
            i > firstWave &&
            c.method === 'setBlocked' &&
            c.args[0] === 2
        ))
        t.ok(
            blockedTwo > firstWave,
            'ticket 2 is reported blocked after the first wave'
        )
        t.deepEqual(
            calls[blockedTwo]?.args[2],
            [ticketLabel(mustFind(tickets, 1))],
            'ticket 2 names ticket 1'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
    }
})

test('runWavesIsolated - AC2.2 AC2.4 AC2.5: blocked rows name ' +
    'outside, missing and chained blockers', async t => {
    const projectDir = initTempGitRepo()
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)

        for (const name of [
            '01-ready.md', '02-pending.md', '03-missing.md',
            '04-chain.md', '05-mid.md',
        ]) {
            writeFileSync(
                join(issuesDir, name),
                makeTicketBody({ status: 'ready-for-agent' })
            )
        }

        const tickets = scanTickets(issuesDir)
        const pendingRef:BlockerRef = {
            feature: 'other',
            num: 7,
            where: 'pending',
            status: 'ready-for-agent',
        }
        const missingRef:BlockerRef = {
            feature: 'other', num: 9, where: 'missing',
        }
        const chainRef:BlockerRef = {
            feature: 'other',
            num: 8,
            where: 'pending',
            status: 'ready-for-human',
        }
        mustFind(tickets, 2).blockers = [pendingRef]
        mustFind(tickets, 3).blockers = [missingRef]
        mustFind(tickets, 4).blockers = [
            { feature: '', num: 5, where: 'run' },
        ]
        mustFind(tickets, 5).blockers = [chainRef]
        commitAll(projectDir, 'add tickets')
        const { display, calls } = recordingDisplay()

        const originalCwd = process.cwd()
        process.chdir(projectDir)
        try {
            await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_PASS,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature-outside',
                conflictStrategy: 'respawn',
                retries: 0,
                testCmd: 'true',
                display,
            })
        } finally {
            process.chdir(originalCwd)
        }

        const labelsFor = (n:number) => calls.find(c => (
            c.method === 'setBlocked' && c.args[0] === n
        ))?.args[2]
        t.deepEqual(
            labelsFor(2), [blockerLabel(pendingRef)],
            'ticket 2 names the outside ticket and its status'
        )
        t.deepEqual(
            labelsFor(3), [blockerLabel(missingRef)],
            'ticket 3 names the blocker that was not found'
        )
        t.deepEqual(
            labelsFor(4), [blockerLabel(chainRef)],
            'ticket 4 names the outside ticket behind ticket 5'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
    }
})

test('runWavesIsolated - AC4.3: a dependent of a failed ' +
    'ticket is reported blocked before the next wave', async t => {
    const projectDir = initTempGitRepo()
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)

        // Wave 1 is {1, 3}: ticket 1 fails, ticket 3 passes. That
        // is progress, so wave 2 runs {4}, and ticket 2 must be
        // reported blocked between the two waves.
        writeFileSync(
            join(issuesDir, '01-fail.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(issuesDir, '02-after-fail.md'),
            makeTicketBody({
                status: 'ready-for-agent',
                blockers: [1],
            })
        )
        writeFileSync(
            join(issuesDir, '03-pass.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(issuesDir, '04-after-pass.md'),
            makeTicketBody({
                status: 'ready-for-agent',
                blockers: [3],
            })
        )

        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')
        const { display, calls } = recordingDisplay()

        const originalCwd = process.cwd()
        process.chdir(projectDir)
        try {
            await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_FAIL_TICKET_01,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature-blocked-between',
                conflictStrategy: 'respawn',
                retries: 0,
                testCmd: 'true',
                display,
            })
        } finally {
            process.chdir(originalCwd)
        }

        const waveIndexes = calls
            .map((c, i) => (c.method === 'startWave' ? i : -1))
            .filter(i => i >= 0)
        t.equal(waveIndexes.length, 2, 'two waves run')
        t.deepEqual(
            waveIndexes.map(i => refNums(calls[i]?.args[2] ?? [])),
            [[1, 3], [4]],
            'wave 1 is tickets 1 and 3, wave 2 is ticket 4'
        )

        const blockedTwo = calls.findIndex(c => (
            c.method === 'setBlocked' && c.args[0] === 2
        ))
        const [firstWave = -1, secondWave = -1] = waveIndexes
        t.ok(
            blockedTwo > firstWave && blockedTwo < secondWave,
            'ticket 2 is first reported blocked between wave 1 ' +
            'and wave 2'
        )
        t.deepEqual(
            calls[blockedTwo]?.args,
            [
                2,
                mustFind(tickets, 2).feature,
                [ticketLabel(mustFind(tickets, 1))],
            ],
            'ticket 2 is blocked by ticket 1'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
    }
})

test('runWavesIsolated - AC4.4: no runnable tickets never ' +
    'starts a run or a wave', async t => {
    const projectDir = initTempGitRepo()
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)

        writeFileSync(
            join(issuesDir, '01-done.md'),
            makeTicketBody({ status: 'done' })
        )
        writeFileSync(
            join(issuesDir, '02-human.md'),
            makeTicketBody({ status: 'ready-for-human' })
        )
        // Ready-for-agent but blocked by the human ticket: nothing
        // is ready, yet any blocked report outside a wave would
        // call setBlocked for it.
        writeFileSync(
            join(issuesDir, '03-waiting.md'),
            makeTicketBody({
                status: 'ready-for-agent',
                blockers: [2],
            })
        )

        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')
        const { display, calls } = recordingDisplay()

        const originalCwd = process.cwd()
        process.chdir(projectDir)
        try {
            await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_PASS,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature-none-runnable',
                conflictStrategy: 'respawn',
                testCmd: 'true',
                display,
            })
        } finally {
            process.chdir(originalCwd)
        }

        const methods = calls.map(c => c.method)
        t.ok(!methods.includes('startRun'), 'startRun never called')
        t.ok(
            !methods.includes('startWave'),
            'startWave never called'
        )
        t.ok(
            !methods.includes('setBlocked'),
            'setBlocked never called'
        )
        const logged = calls
            .filter(c => c.method === 'log')
            .map(c => String(c.args[0]))
            .join('\n')
        t.ok(
            logged.includes('02-human.md'),
            'finish summary is logged and names the human ticket'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
    }
})

// Shared setup for the AC2.6 tests: the merge of ticket 1's
// branch always fails, and ticket 2 depends on ticket 1.
async function runWithFailedMerge (
    conflictStrategy:'respawn'|'stop',
):Promise<{
    calls:Array<DisplayCall>
    tickets:ReturnType<typeof scanTickets>
}> {
    const projectDir = initTempGitRepo()
    const repoName = projectDir.split('/').pop()
    const failBranch = `${repoName}--01-conflict`
    const fakeGit = installMergeFailingGit(failBranch)
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)

        writeFileSync(
            join(issuesDir, '01-conflict.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(issuesDir, '02-after.md'),
            makeTicketBody({
                status: 'ready-for-agent',
                blockers: [1],
            })
        )

        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')
        const { display, calls } = recordingDisplay()

        const originalCwd = process.cwd()
        process.chdir(projectDir)
        try {
            await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_PASS,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature-merge-blocked',
                conflictStrategy,
                testCmd: 'true',
                display,
            })
        } finally {
            process.chdir(originalCwd)
        }
        return { calls, tickets }
    } finally {
        fakeGit.restore()
        removeWorktreesAndRepo(projectDir)
    }
}

test('runWavesIsolated - AC2.6: an unrecovered merge failure ' +
    'marks the ticket failed and blocks its dependents',
async t => {
    const { calls, tickets } = await runWithFailedMerge('respawn')
    const one = mustFind(tickets, 1)

    t.ok(
        calls.some(c => (
            c.method === 'setTicketStatus' &&
            c.args[0] === 1 &&
            c.args[1] === 'failed'
        )),
        'ticket 1 row is set to failed'
    )
    const blockedTwo = calls.find(c => (
        c.method === 'setBlocked' && c.args[0] === 2
    ))
    t.deepEqual(
        blockedTwo?.args[2],
        [ticketLabel(one)],
        'ticket 2 is reported blocked by ticket 1'
    )
})

test('runWavesIsolated - AC2.6: with the stop strategy the ' +
    'merge failure still blocks dependents', async t => {
    const { calls, tickets } = await runWithFailedMerge('stop')
    const one = mustFind(tickets, 1)

    const blockedTwo = calls.find(c => (
        c.method === 'setBlocked' && c.args[0] === 2
    ))
    t.deepEqual(
        blockedTwo?.args[2],
        [ticketLabel(one)],
        'ticket 2 is reported blocked by ticket 1'
    )
})

// -- US-005: respawn on merge conflict --

const MOCK_ONCE = join(
    process.cwd(), 'test', 'mock-agent-once.js'
)

// Installs a fake `git` on PATH whose `git merge
// <failBranch>` fails the first time it is called and
// succeeds on every subsequent call, simulating a
// conflict that the respawned agent resolves.
function installMergeFailOnceGit (failBranch:string):{
    restore:() => void
} {
    const realGit = execSync('command -v git')
        .toString().trim()
    const binDir = mkdtempSync(
        join(tmpdir(), 'redeye-fake-git-once-')
    )
    const counterFile = join(binDir, 'calls')
    writeFileSync(
        join(binDir, 'git'),
        '#!/bin/sh\n' +
        'COUNTER="' + counterFile + '"\n' +
        'if [ "$1" = "merge" ] && [ "$2" = "' +
            failBranch + '" ]; then\n' +
        '  if [ ! -f "$COUNTER" ]; then\n' +
        '    echo called > "$COUNTER"\n' +
        '    exit 1\n' +
        '  fi\n' +
        'fi\n' +
        'exec "' + realGit + '" "$@"\n'
    )
    chmodSync(join(binDir, 'git'), 0o755)

    const originalPath = process.env.PATH
    process.env.PATH = binDir + ':' + originalPath

    return {
        restore: () => {
            process.env.PATH = originalPath
        },
    }
}

test('runWavesIsolated - two-branch wave, second branch ' +
    'conflicts, agent respawned and succeeds on retry',
async t => {
    const projectDir = initTempGitRepo()
    const repoName = projectDir.split('/').pop()
    const failBranch = `${repoName}--02-second`
    const fakeGit = installMergeFailOnceGit(failBranch)
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)

        writeFileSync(
            join(issuesDir, '01-first.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(issuesDir, '02-second.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )

        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        const originalCwd = process.cwd()
        process.chdir(projectDir)

        try {
            await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_PASS,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature-respawn',
                conflictStrategy: 'respawn',
                testCmd: 'true',
            })

            t.equal(
                tickets[0].status,
                'done',
                'ticket 1 should be done'
            )
            t.equal(
                tickets[1].status,
                'done',
                'ticket 2 should be done after respawn retry'
            )

            const repoNameLocal = repoName
            const worktreePath2 = join(
                projectDir, '..',
                `${repoNameLocal}.02-second`
            )
            t.equal(
                existsSync(worktreePath2),
                false,
                'worktree 2 removed after respawn success'
            )
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        fakeGit.restore()
        try {
            execSync(
                'git worktree list --porcelain',
                { cwd: projectDir }
            ).toString()
                .split('\n')
                .filter(l => l.startsWith('worktree '))
                .map(l => l.substring('worktree '.length))
                .filter(p => p !== projectDir)
                .forEach(p => rmSync(p, {
                    recursive: true, force: true
                }))
        } catch {
        }
        rmSync(projectDir, { recursive: true, force: true })
    }
})

test('runWavesIsolated - respawned agent fails, ' +
    'ticket stays ready-for-agent', async t => {
    const projectDir = initTempGitRepo()
    const repoName = projectDir.split('/').pop()
    const failBranch = `${repoName}--01-conflict`
    const fakeGit = installMergeFailingGit(failBranch)
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)

        writeFileSync(
            join(issuesDir, '01-conflict.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )

        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        const originalCwd = process.cwd()
        process.chdir(projectDir)

        try {
            await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_ONCE,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature-respawn-fail',
                conflictStrategy: 'respawn',
                testCmd: 'true',
            })

            t.equal(
                tickets[0].status,
                'ready-for-agent',
                'ticket stays ready-for-agent when the ' +
                'respawned agent fails'
            )

            const worktreePath = join(
                projectDir, '..',
                `${repoName}.01-conflict`
            )
            t.ok(
                existsSync(worktreePath),
                'worktree should still exist after ' +
                'respawn failure'
            )
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        fakeGit.restore()
        try {
            execSync(
                'git worktree list --porcelain',
                { cwd: projectDir }
            ).toString()
                .split('\n')
                .filter(l => l.startsWith('worktree '))
                .map(l => l.substring('worktree '.length))
                .filter(p => p !== projectDir)
                .forEach(p => rmSync(p, {
                    recursive: true, force: true
                }))
        } catch {
        }
        rmSync(projectDir, { recursive: true, force: true })
    }
})

test('runWavesIsolated - test gate runs again after a ' +
    'merge-conflict respawn', async t => {
    const projectDir = initTempGitRepo()
    const repoName = projectDir.split('/').pop()
    const failBranch = `${repoName}--01-first`
    const fakeGit = installMergeFailOnceGit(failBranch)
    // Lives outside the worktree so the gate cannot dirty
    // the tree it is judging.
    const counter = join(
        mkdtempSync(join(tmpdir(), 'redeye-gate-')),
        'count'
    )
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)
        writeFileSync(
            join(issuesDir, '01-first.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )

        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        const originalCwd = process.cwd()
        process.chdir(projectDir)

        try {
            // Green on the first run, red on the second:
            // the merge conflict happens in between, so
            // only the post-respawn gate can reject this.
            const result = await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_PASS,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature-respawn-gate',
                conflictStrategy: 'respawn',
                testCmd: `n=$(cat ${counter} ` +
                    '2>/dev/null || echo 0); ' +
                    `echo $((n + 1)) > ${counter}; ` +
                    'test "$n" -lt 1',
            })

            t.equal(result.allDone, false, 'run not done')
            t.equal(
                tickets[0].status,
                'ready-for-agent',
                'ticket not marked done when the suite ' +
                'is red after the respawn'
            )
            t.equal(
                readFileSync(counter, 'utf8').trim(),
                '2',
                'gate ran twice: once per agent run'
            )

            const log = execSync(
                'git log --oneline', { cwd: projectDir }
            ).toString()
            t.ok(
                !log.includes('mock agent change'),
                'branch was not merged into base'
            )
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        fakeGit.restore()
        try {
            execSync(
                'git worktree list --porcelain',
                { cwd: projectDir }
            ).toString()
                .split('\n')
                .filter(l => l.startsWith('worktree '))
                .map(l => l.substring('worktree '.length))
                .filter(p => p !== projectDir)
                .forEach(p => rmSync(p, {
                    recursive: true, force: true
                }))
        } catch {
        }
        rmSync(projectDir, { recursive: true, force: true })
    }
})

// -- US-010: setup-then-execute composition --

const DIST_DIR = join(process.cwd(), 'dist')

test('setup-then-execute composition', async t => {
    const projectDir = tmp()
    try {
        setup({
            bundledSkillsDir: join(DIST_DIR, 'skills'),
            docsTemplatesDir: join(
                DIST_DIR, 'docs-templates'
            ),
            projectDir,
            tracker: 'local',
        })

        const feature = 'my-feature'
        const issuesDir = join(
            projectDir, '.scratch', feature, 'issues'
        )
        const specPath = join(
            projectDir, '.scratch', feature, 'spec.md'
        )
        mkdirSync(issuesDir, { recursive: true })
        writeFileSync(specPath, '# Feature spec\nDo things.')

        writeFileSync(
            join(issuesDir, '01-alpha.md'),
            makeTicketBody({ status: 'ready-for-agent' }),
        )
        writeFileSync(
            join(issuesDir, '02-beta.md'),
            makeTicketBody({
                status: 'ready-for-agent',
                blockers: [1],
            }),
        )

        const { code, stdout, stderr } = await spawnCli([
            MOCK_AGENT,
            '--spec', feature,
            '--timeout', '10',
        ], { cwd: projectDir })

        t.equal(code, 0, 'exit code 0: ' + stdout + stderr)

        const ticket1 = readFileSync(
            join(issuesDir, '01-alpha.md'), 'utf8'
        )
        t.ok(
            ticket1.includes('**Status:** done'),
            'ticket 1 marked done',
        )

        const ticket2 = readFileSync(
            join(issuesDir, '02-beta.md'), 'utf8'
        )
        t.ok(
            ticket2.includes('**Status:** done'),
            'ticket 2 marked done',
        )

        const logsDir = join(
            projectDir, '.scratch', feature, 'logs'
        )
        t.ok(
            existsSync(join(logsDir, '01-alpha.log')),
            'log file created for ticket 1',
        )
        t.ok(
            existsSync(join(logsDir, '02-beta.log')),
            'log file created for ticket 2',
        )

        t.ok(
            existsSync(join(
                projectDir, 'docs', 'agents',
                'issue-tracker.md',
            )),
            'docs/agents/issue-tracker.md exists from setup',
        )

        for (const skill of SKILL_DIRS) {
            t.ok(
                existsSync(join(
                    projectDir, '.agents', 'skills',
                    skill,
                )),
                `.agents/skills/${skill}/ exists from setup`,
            )
        }
    } finally {
        rmSync(projectDir, { recursive: true, force: true })
    }
})

// -- US-003: provider adapter integration --

test('spawnAgent - claude provider prepends --print ' +
    'to spawned process args', async t => {
    const binDir = mkdtempSync(
        join(tmpdir(), 'redeye-provider-test-')
    )
    const logDir = mkdtempSync(
        join(tmpdir(), 'redeye-provider-log-')
    )
    try {
        symlinkSync(MOCK_ECHO, join(binDir, 'claude'))
        chmodSync(join(binDir, 'claude'), 0o755)

        const logPath = join(logDir, 'claude.log')
        const result = await spawnAgent({
            prompt: 'test prompt',
            agentCmd: join(binDir, 'claude'),
            model: 'test-model',
            timeout: 10,
            logPath,
        })

        t.equal(result.exitCode, 0, 'agent exits 0')

        const log = readFileSync(logPath, 'utf8')
        const args = JSON.parse(log.trim())
        t.ok(
            args.includes('--print'),
            'spawned process received --print'
        )
        t.ok(
            args.includes('--model') &&
            args.includes('test-model'),
            '--model still forwarded after --print'
        )
    } finally {
        rmSync(binDir, { recursive: true, force: true })
        rmSync(logDir, { recursive: true, force: true })
    }
})

test('spawnAgent - codex provider prepends exec ' +
    'to spawned process args', async t => {
    const binDir = mkdtempSync(
        join(tmpdir(), 'redeye-provider-test-')
    )
    const logDir = mkdtempSync(
        join(tmpdir(), 'redeye-provider-log-')
    )
    try {
        symlinkSync(MOCK_ECHO, join(binDir, 'codex'))
        chmodSync(join(binDir, 'codex'), 0o755)

        const logPath = join(logDir, 'codex.log')
        const result = await spawnAgent({
            prompt: 'test prompt',
            agentCmd: join(binDir, 'codex'),
            model: null,
            timeout: 10,
            logPath,
        })

        t.equal(result.exitCode, 0, 'agent exits 0')

        const log = readFileSync(logPath, 'utf8')
        const args = JSON.parse(log.trim())
        t.ok(
            args.includes('exec'),
            'spawned process received exec'
        )
    } finally {
        rmSync(binDir, { recursive: true, force: true })
        rmSync(logDir, { recursive: true, force: true })
    }
})

test('spawnAgent - agent that never exits is killed at ' +
    'the timeout and the timeout is reported', async t => {
    const logDir = mkdtempSync(
        join(tmpdir(), 'redeye-timeout-log-')
    )
    try {
        const logPath = join(logDir, 'hang.log')
        const lines:string[] = []
        const result = await spawnAgent({
            prompt: 'test prompt',
            agentCmd: MOCK_HANG,
            model: null,
            timeout: 1,
            logPath,
            onLine: line => lines.push(line),
        })

        t.equal(
            result.timedOut, true,
            'result reports the timeout'
        )
        t.ok(
            result.exitCode !== 0,
            'a killed agent does not count as exit 0'
        )
        t.ok(
            lines.some(l => /timed out/i.test(l)),
            'timeout is reported through onLine so the ' +
            'display shows it'
        )
        const log = readFileSync(logPath, 'utf8')
        t.ok(
            /timed out/i.test(log),
            'timeout is recorded in the agent log'
        )
    } finally {
        rmSync(logDir, { recursive: true, force: true })
    }
})

test('spawnAgent - an agent that exits before reading ' +
    'stdin does not crash the run', async t => {
    const logDir = mkdtempSync(
        join(tmpdir(), 'redeye-epipe-log-')
    )
    const MOCK_EXIT_BEFORE_READING = join(
        process.cwd(), 'test',
        'mock-agent-exit-before-reading.js'
    )
    try {
        const logPath = join(logDir, 'epipe.log')
        // Large enough that the OS pipe buffer cannot
        // absorb it in one write, so the writer observes
        // EPIPE once the reader has exited and closed its
        // end of the pipe.
        const bigPrompt = 'x'.repeat(2 * 1024 * 1024)
        const result = await spawnAgent({
            prompt: bigPrompt,
            agentCmd: MOCK_EXIT_BEFORE_READING,
            model: null,
            timeout: 10,
            logPath,
        })

        t.equal(
            result.exitCode, 1,
            'resolves with the process exit code, not a crash'
        )
        t.equal(
            result.timedOut, false,
            'this is not a timeout'
        )
    } finally {
        rmSync(logDir, { recursive: true, force: true })
    }
})

test('spawnAgent - timeout kills the process group, ' +
    'so spawnAgent still resolves promptly when a ' +
    'grandchild holds the stdout pipe open', async t => {
    const logDir = mkdtempSync(
        join(tmpdir(), 'redeye-grandchild-log-')
    )
    try {
        const logPath = join(logDir, 'grandchild.log')
        const pidFile = join(logDir, 'grandchild.pid')
        const start = Date.now()
        const result = await spawnAgent({
            prompt: 'test prompt',
            agentCmd: MOCK_GRANDCHILD_HANG,
            model: null,
            timeout: 1,
            logPath,
            cwd: logDir,
        })
        const elapsedMs = Date.now() - start

        t.equal(
            result.timedOut, true,
            'result reports the timeout'
        )
        t.ok(
            elapsedMs < 6000,
            'spawnAgent resolves within a few seconds of ' +
            'the timeout even though a grandchild holds ' +
            `the pipe open (took ${elapsedMs}ms)`
        )

        const grandchildPid = Number(
            readFileSync(pidFile, 'utf8').trim()
        )
        t.equal(
            await processGone(grandchildPid), true,
            'the grandchild process was killed along with ' +
            'the agent'
        )
    } finally {
        rmSync(logDir, { recursive: true, force: true })
    }
})

test('killRunningAgents - kills a tracked agent\'s ' +
    'process group and lets spawnAgent resolve', async t => {
    const logDir = mkdtempSync(
        join(tmpdir(), 'redeye-killrunning-log-')
    )
    try {
        const logPath = join(logDir, 'hang.log')
        const resultPromise = spawnAgent({
            prompt: 'test prompt',
            agentCmd: MOCK_HANG,
            model: null,
            timeout: 30,
            logPath,
        })

        // Give the process a moment to actually spawn and
        // register itself before we try to kill it.
        await new Promise(r => setTimeout(r, 300))

        const killed = killRunningAgents()
        t.ok(killed >= 1, `killRunningAgents returns a count (${killed})`)

        const start = Date.now()
        const result = await resultPromise
        const elapsedMs = Date.now() - start

        t.ok(
            result.exitCode !== 0,
            'a killed agent does not count as exit 0'
        )
        t.equal(
            result.timedOut, false,
            'killRunningAgents is not the timeout path'
        )
        t.ok(
            elapsedMs < 6000,
            `spawnAgent resolved promptly (${elapsedMs}ms)`
        )
    } finally {
        rmSync(logDir, { recursive: true, force: true })
    }
})

test('killRunningAgents - is a no-op when no agents ' +
    'are running', t => {
    let threw = false
    try {
        killRunningAgents()
    } catch {
        threw = true
    }
    t.equal(
        threw, false,
        'calling with an empty registry does not throw'
    )
    t.equal(
        killRunningAgents(), 0,
        'empty registry reports a count of 0'
    )
})

test('descendantsOf - follows parent links into ' +
    'other process groups', t => {
    const table = [
        { pid: 10, ppid: 1, pgid: 10 },
        // same group as the agent
        { pid: 11, ppid: 10, pgid: 10 },
        // a shell the agent started in its own group, and its child
        { pid: 12, ppid: 10, pgid: 12 },
        { pid: 13, ppid: 12, pgid: 12 },
        // unrelated
        { pid: 20, ppid: 1, pgid: 20 },
        { pid: 21, ppid: 20, pgid: 20 },
    ]
    t.deepEqual(
        descendantsOf(10, table)
            .map(r => r.pid)
            .sort((a, b) => a - b),
        [11, 12, 13],
        'every descendant is found, whatever its group'
    )
    t.deepEqual(
        descendantsOf(99, table), [],
        'an unknown pid has no descendants'
    )
})

test('spawnAgent - timeout also kills a grandchild ' +
    'in its own process group', async t => {
    const logDir = mkdtempSync(
        join(tmpdir(), 'redeye-owngroup-log-')
    )
    let grandchildPid:number|undefined
    try {
        const result = await spawnAgent({
            prompt: 'test prompt',
            agentCmd: MOCK_GRANDCHILD_OWN_GROUP,
            model: null,
            timeout: 5,
            logPath: join(logDir, 'agent.log'),
            cwd: logDir,
        })
        t.equal(result.timedOut, true, 'result reports the timeout')

        grandchildPid = Number(
            readFileSync(join(logDir, 'grandchild.pid'), 'utf8').trim()
        )
        t.equal(
            await processGone(grandchildPid), true,
            'the grandchild in its own group was killed too'
        )
    } finally {
        // never leave the grandchild behind when the test fails
        if (grandchildPid) {
            try {
                process.kill(grandchildPid, 'SIGKILL')
            } catch {
                // already gone
            }
        }
        rmSync(logDir, { recursive: true, force: true })
    }
})

test('killProcessGroup - falls back to a direct kill ' +
    'when the pid is not a group leader', async t => {
    // The child was not spawned detached, so it is not its own
    // process group leader; the group kill (-pid) fails and the
    // fallback must kill the child directly.
    const child = spawn('sleep', ['30'])
    t.ok(child.pid, 'child spawned')
    killProcessGroup(child.pid)
    const signal = await new Promise<string|null>(
        resolve => child.once('exit', (_c, s) => resolve(s))
    )
    t.equal(
        signal, 'SIGKILL',
        'child was killed by the direct-kill fallback'
    )
})

test('spawnAgent - unknown provider passes through ' +
    'with no extra args', async t => {
    const logDir = mkdtempSync(
        join(tmpdir(), 'redeye-provider-log-')
    )
    try {
        const logPath = join(logDir, 'unknown.log')
        const result = await spawnAgent({
            prompt: 'test prompt',
            agentCmd: MOCK_ECHO,
            model: 'm1',
            timeout: 10,
            logPath,
        })

        t.equal(result.exitCode, 0, 'agent exits 0')

        const log = readFileSync(logPath, 'utf8')
        const args:string[] = JSON.parse(log.trim())
        t.ok(
            !args.includes('--print') &&
            !args.includes('exec'),
            'no provider-specific args injected'
        )
        t.ok(
            args.includes('--model') &&
            args.includes('m1'),
            '--model still forwarded for unknown provider'
        )
    } finally {
        rmSync(logDir, { recursive: true, force: true })
    }
})

// -- exit code tests --

test('CLI subprocess - SIGINT kills the running ' +
    'agent and its child processes', async t => {
    const projectDir = tmp()
    try {
        const { issuesDir } = scratchDirs(projectDir)

        writeFileSync(
            join(issuesDir, '01-hang.md'),
            makeTicketBody({ status: 'ready-for-agent' }),
        )

        const child = spawn(process.execPath, [
            CLI, MOCK_GRANDCHILD_HANG,
            '--spec', FEAT,
            '--timeout', '30',
        ], { cwd: projectDir })

        const pidFile = join(projectDir, 'grandchild.pid')
        const deadline = Date.now() + 15_000
        while (
            !existsSync(pidFile) &&
            Date.now() < deadline
        ) {
            await new Promise(r => setTimeout(r, 100))
        }
        t.ok(
            existsSync(pidFile),
            'agent\'s grandchild process started'
        )
        const grandchildPid = Number(
            readFileSync(pidFile, 'utf8').trim()
        )

        child.kill('SIGINT')

        const exitCode:number = await new Promise(resolve => {
            child.on('exit', code => resolve(code ?? -1))
        })

        t.equal(
            exitCode, 130,
            'CLI exits 130 on SIGINT'
        )

        t.equal(
            await processGone(grandchildPid), true,
            'the agent\'s child process was killed too'
        )
    } finally {
        rmSync(projectDir, {
            recursive: true, force: true,
        })
    }
})

test('CLI subprocess - SIGINT kills an agent\'s ' +
    'child in its own process group', async t => {
    const projectDir = tmp()
    let grandchildPid:number|undefined
    try {
        const { issuesDir } = scratchDirs(projectDir)

        writeFileSync(
            join(issuesDir, '01-hang.md'),
            makeTicketBody({ status: 'ready-for-agent' }),
        )

        const child = spawn(process.execPath, [
            CLI, MOCK_GRANDCHILD_OWN_GROUP,
            '--spec', FEAT,
            '--timeout', '30',
        ], { cwd: projectDir })

        const pidFile = join(projectDir, 'grandchild.pid')
        const deadline = Date.now() + 15_000
        while (
            !existsSync(pidFile) &&
            Date.now() < deadline
        ) {
            await new Promise(r => setTimeout(r, 100))
        }
        t.ok(
            existsSync(pidFile),
            'agent\'s grandchild process started'
        )
        grandchildPid = Number(
            readFileSync(pidFile, 'utf8').trim()
        )

        child.kill('SIGINT')

        const exitCode:number = await new Promise(resolve => {
            child.on('exit', code => resolve(code ?? -1))
        })

        t.equal(exitCode, 130, 'CLI exits 130 on SIGINT')
        t.equal(
            await processGone(grandchildPid), true,
            'the child in its own process group was killed'
        )
    } finally {
        // never leave the grandchild behind when the test fails
        if (grandchildPid) {
            try {
                process.kill(grandchildPid, 'SIGKILL')
            } catch {
                // already gone
            }
        }
        rmSync(projectDir, {
            recursive: true, force: true,
        })
    }
})

test('CLI subprocess exits 1 when agent fails',
    async t => {
        const projectDir = tmp()
        try {
            const { issuesDir } = scratchDirs(projectDir)

            writeFileSync(
                join(issuesDir, '01-fail.md'),
                makeTicketBody({
                    status: 'ready-for-agent',
                }),
            )

            const { code } = await spawnCli([
                MOCK_AGENT_FAIL,
                '--spec', FEAT,
                '--timeout', '10',
                '--retry-delay', '0',
            ], { cwd: projectDir })

            t.ok(
                code !== 0,
                'exit code is nonzero when agent fails'
            )
        } finally {
            rmSync(projectDir, {
                recursive: true, force: true,
            })
        }
    })

test('CLI subprocess exits 0 when all tickets complete',
    async t => {
        const projectDir = tmp()
        try {
            const { issuesDir } = scratchDirs(projectDir)

            writeFileSync(
                join(issuesDir, '01-pass.md'),
                makeTicketBody({
                    status: 'ready-for-agent',
                }),
            )

            const { code } = await spawnCli([
                MOCK_AGENT,
                '--spec', FEAT,
                '--timeout', '10',
            ], { cwd: projectDir })

            t.equal(code, 0,
                'exit code 0 when all tickets done')
        } finally {
            rmSync(projectDir, {
                recursive: true, force: true,
            })
        }
    })

// -- effort escalation --

test('spawnAgent - effort maps to --thinking for pi provider',
    async t => {
        const binDir = mkdtempSync(
            join(tmpdir(), 'redeye-provider-test-')
        )
        const logDir = mkdtempSync(
            join(tmpdir(), 'redeye-provider-log-')
        )
        try {
            symlinkSync(MOCK_ECHO, join(binDir, 'pi'))
            chmodSync(join(binDir, 'pi'), 0o755)

            const logPath = join(logDir, 'pi.log')
            const result = await spawnAgent({
                prompt: 'test prompt',
                agentCmd: join(binDir, 'pi'),
                model: null,
                timeout: 10,
                logPath,
                effort: 'high',
            })

            t.equal(result.exitCode, 0, 'agent exits 0')

            const log = readFileSync(logPath, 'utf8')
            const args = JSON.parse(log.trim().split('\n')[0])
            const idx = args.indexOf('--thinking')
            t.ok(idx >= 0, 'spawned process received --thinking')
            t.equal(
                args[idx + 1], 'high',
                'the level follows the flag'
            )
        } finally {
            rmSync(binDir, { recursive: true, force: true })
            rmSync(logDir, { recursive: true, force: true })
        }
    })

test('spawnAgent - codex provider receives ' +
    'model_reasoning_effort via -c flag',
async t => {
    const binDir = mkdtempSync(
        join(tmpdir(), 'redeye-provider-test-')
    )
    const logDir = mkdtempSync(
        join(tmpdir(), 'redeye-provider-log-')
    )
    try {
        symlinkSync(MOCK_ECHO, join(binDir, 'codex'))
        chmodSync(join(binDir, 'codex'), 0o755)

        const logPath = join(logDir, 'codex.log')
        await spawnAgent({
            prompt: 'test prompt',
            agentCmd: join(binDir, 'codex'),
            model: null,
            timeout: 10,
            logPath,
            effort: 'high',
        })

        const log = readFileSync(logPath, 'utf8')
        const args = JSON.parse(log.trim())
        const idx = args.indexOf('-c')
        t.ok(idx >= 0, 'spawned process received -c')
        t.equal(
            args[idx + 1],
            'model_reasoning_effort=high',
            'the reasoning effort config follows -c'
        )
    } finally {
        rmSync(binDir, { recursive: true, force: true })
        rmSync(logDir, { recursive: true, force: true })
    }
})

const MOCK_FAIL_THEN_PASS = join(
    process.cwd(), 'test', 'mock-agent-fail-then-pass.js'
)

function cleanupWorktrees (projectDir:string):void {
    try {
        execSync(
            'git worktree list --porcelain',
            { cwd: projectDir }
        ).toString()
            .split('\n')
            .filter(l => l.startsWith('worktree '))
            .map(l => l.substring('worktree '.length))
            .filter(p => p !== projectDir)
            .forEach(p => rmSync(p, {
                recursive: true, force: true
            }))
    } catch {
    }
}

test('runWavesIsolated - a failed pi agent is retried with ' +
    'escalated effort and the retry can succeed', async t => {
    const projectDir = initTempGitRepo()
    const binDir = mkdtempSync(
        join(tmpdir(), 'redeye-provider-test-')
    )
    try {
        symlinkSync(MOCK_FAIL_THEN_PASS, join(binDir, 'pi'))
        chmodSync(join(binDir, 'pi'), 0o755)

        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)
        writeFileSync(
            join(issuesDir, '01-flaky.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        const originalCwd = process.cwd()
        process.chdir(projectDir)
        try {
            const result = await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: join(binDir, 'pi'),
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature',
                conflictStrategy: 'respawn',
                retries: 2,
                retryDelay: 0,
                testCmd: 'true',
            })

            t.equal(result.allDone, true, 'run reports all done')
            t.equal(
                tickets[0].status, 'done',
                'ticket is done after the retry'
            )
            t.ok(
                existsSync(join(logsDir, '01-flaky.log')),
                'first attempt log exists'
            )
            t.ok(
                existsSync(join(logsDir, '01-flaky.attempt2.log')),
                'second attempt gets its own log'
            )
            t.equal(
                existsSync(join(logsDir, '01-flaky.attempt3.log')),
                false,
                'no third attempt once the retry succeeds'
            )
            const progressContent = readFileSync(
                join(projectDir, 'progress.md'), 'utf8'
            )
            t.ok(
                progressContent.includes('[x] 01-flaky.md'),
                'progress records the ticket as done'
            )
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        cleanupWorktrees(projectDir)
        rmSync(projectDir, { recursive: true, force: true })
        rmSync(binDir, { recursive: true, force: true })
    }
})

test('runWavesIsolated - retries:0 disables the retry so the ' +
    'failure stands', async t => {
    const projectDir = initTempGitRepo()
    const binDir = mkdtempSync(
        join(tmpdir(), 'redeye-provider-test-')
    )
    try {
        symlinkSync(MOCK_FAIL_THEN_PASS, join(binDir, 'pi'))
        chmodSync(join(binDir, 'pi'), 0o755)

        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)
        writeFileSync(
            join(issuesDir, '01-flaky.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        const originalCwd = process.cwd()
        process.chdir(projectDir)
        try {
            const result = await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: join(binDir, 'pi'),
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature',
                conflictStrategy: 'respawn',
                retries: 0,
                testCmd: 'true',
            })

            t.equal(result.allDone, false, 'run is not all done')
            t.equal(
                tickets[0].status, 'ready-for-agent',
                'ticket stays ready-for-agent'
            )
            t.equal(
                existsSync(join(logsDir, '01-flaky.attempt2.log')),
                false,
                'no second attempt was made'
            )
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        cleanupWorktrees(projectDir)
        rmSync(projectDir, { recursive: true, force: true })
        rmSync(binDir, { recursive: true, force: true })
    }
})

test('runWavesIsolated - omitting retryDelay does not ' +
    'wait between retries', async t => {
    const projectDir = initTempGitRepo()
    const binDir = mkdtempSync(
        join(tmpdir(), 'redeye-provider-test-')
    )
    try {
        symlinkSync(MOCK_FAIL_THEN_PASS, join(binDir, 'pi'))
        chmodSync(join(binDir, 'pi'), 0o755)

        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)
        writeFileSync(
            join(issuesDir, '01-flaky.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        const originalCwd = process.cwd()
        process.chdir(projectDir)
        try {
            const started = Date.now()
            const result = await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: join(binDir, 'pi'),
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature',
                conflictStrategy: 'respawn',
                retries: 2,
                testCmd: 'true',
            })
            const elapsed = Date.now() - started

            t.equal(result.allDone, true, 'run reports all done')
            // The CLI default is 30s; well under it means no delay
            t.ok(
                elapsed < 25_000,
                'retried without the CLI default delay ' +
                `(elapsed ${elapsed}ms)`
            )
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        cleanupWorktrees(projectDir)
        rmSync(projectDir, { recursive: true, force: true })
        rmSync(binDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - --effort is forwarded to a pi agent',
    async t => {
        const projectDir = tmp()
        const binDir = mkdtempSync(
            join(tmpdir(), 'redeye-provider-test-')
        )
        try {
            symlinkSync(MOCK_ECHO, join(binDir, 'pi'))
            chmodSync(join(binDir, 'pi'), 0o755)
            const { issuesDir, logsDir } =
                scratchDirs(projectDir)
            writeFileSync(
                join(issuesDir, '01-echo.md'),
                makeTicketBody({ status: 'ready-for-agent' }),
            )

            const { code } = await spawnCli([
                join(binDir, 'pi'),
                '--spec', FEAT,
                '--timeout', '10',
                '--effort', 'medium',
            ], { cwd: projectDir })

            t.equal(code, 0, 'exit code 0')
            const logContent = readFileSync(
                join(logsDir, '01-echo.log'), 'utf8'
            )
            const args = JSON.parse(
                logContent.trim().split('\n')[0]
            )
            const idx = args.indexOf('--thinking')
            t.ok(idx >= 0, 'agent received --thinking')
            t.equal(args[idx + 1], 'medium', 'with the level')
        } finally {
            rmSync(projectDir, { recursive: true, force: true })
            rmSync(binDir, { recursive: true, force: true })
        }
    })

test('CLI subprocess - --effort rejects an unknown level',
    async t => {
        const projectDir = tmp()
        try {
            const { issuesDir } = scratchDirs(projectDir)
            writeFileSync(
                join(issuesDir, '01-echo.md'),
                makeTicketBody({ status: 'ready-for-agent' }),
            )
            const { code } = await spawnCli([
                MOCK_ECHO,
                '--spec', FEAT,
                '--effort', 'galaxy-brain',
            ], { cwd: projectDir })
            t.notEqual(code, 0, 'non-zero exit')
        } finally {
            rmSync(projectDir, { recursive: true, force: true })
        }
    })

test('CLI subprocess - --retries 0 disables the retry',
    async t => {
        const projectDir = tmp()
        const binDir = mkdtempSync(
            join(tmpdir(), 'redeye-provider-test-')
        )
        try {
            symlinkSync(MOCK_FAIL_THEN_PASS, join(binDir, 'pi'))
            chmodSync(join(binDir, 'pi'), 0o755)
            const { issuesDir, logsDir } =
                scratchDirs(projectDir)
            writeFileSync(
                join(issuesDir, '01-flaky.md'),
                makeTicketBody({ status: 'ready-for-agent' }),
            )

            const { code } = await spawnCli([
                join(binDir, 'pi'),
                '--spec', FEAT,
                '--timeout', '10',
                '--retries', '0',
            ], { cwd: projectDir })

            t.equal(code, 1, 'run fails')
            t.equal(
                existsSync(join(logsDir, '01-flaky.attempt2.log')),
                false,
                'no retry happened'
            )
        } finally {
            rmSync(projectDir, { recursive: true, force: true })
            rmSync(binDir, { recursive: true, force: true })
        }
    })

test('CLI subprocess - default retries recover a flaky pi agent',
    async t => {
        const projectDir = tmp()
        const binDir = mkdtempSync(
            join(tmpdir(), 'redeye-provider-test-')
        )
        try {
            symlinkSync(MOCK_FAIL_THEN_PASS, join(binDir, 'pi'))
            chmodSync(join(binDir, 'pi'), 0o755)
            const { issuesDir, logsDir } =
                scratchDirs(projectDir)
            writeFileSync(
                join(issuesDir, '01-flaky.md'),
                makeTicketBody({ status: 'ready-for-agent' }),
            )

            const { code } = await spawnCli([
                join(binDir, 'pi'),
                '--spec', FEAT,
                '--timeout', '10',
                '--retry-delay', '0',
            ], { cwd: projectDir })

            t.equal(code, 0, 'run succeeds with default retries')
            t.ok(
                existsSync(join(logsDir, '01-flaky.attempt2.log')),
                'second attempt ran'
            )
        } finally {
            rmSync(projectDir, { recursive: true, force: true })
            rmSync(binDir, { recursive: true, force: true })
        }
    })

test('CLI subprocess - --dry-run in a git repo prints effort ' +
    'and retries', async t => {
    const projectDir = initTempGitRepo()
    try {
        const { issuesDir } = scratchDirs(projectDir)
        writeFileSync(
            join(issuesDir, '01-alpha.md'),
            makeTicketBody({ status: 'ready-for-agent' }),
        )
        commitAll(projectDir, 'add tickets')

        const { code, stdout } = await spawnCli([
            MOCK_AGENT,
            '--spec', FEAT,
            '--dry-run',
            '--effort', 'low',
            '--retries', '3',
            '--retry-delay', '15',
        ], { cwd: projectDir })

        t.equal(code, 0, 'exit code 0')
        t.ok(
            /Effort:\s+low/.test(stdout),
            'prints the starting effort level'
        )
        t.ok(
            /Retries:\s+3/.test(stdout),
            'prints the retry cap'
        )
        t.ok(
            /Retry delay:\s+15s/.test(stdout),
            'prints the retry delay'
        )
    } finally {
        rmSync(projectDir, { recursive: true, force: true })
    }
})

test('runWavesIsolated - a red test gate on the first attempt ' +
    'is retried from a fresh worktree', async t => {
    const projectDir = initTempGitRepo()
    const markerDir = mkdtempSync(
        join(tmpdir(), 'redeye-gate-marker-')
    )
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)
        writeFileSync(
            join(issuesDir, '01-gate.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        // Fails the first time it runs, passes afterwards.
        const marker = join(markerDir, 'seen')
        const testCmd =
            `test -f ${marker} || { touch ${marker}; false; }`

        const originalCwd = process.cwd()
        process.chdir(projectDir)
        try {
            const result = await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_PASS,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature',
                conflictStrategy: 'respawn',
                testCmd,
                retries: 1,
                retryDelay: 0,
            })

            t.equal(result.allDone, true, 'run reports all done')
            t.equal(tickets[0].status, 'done', 'ticket is done')
            t.ok(
                existsSync(join(logsDir, '01-gate.test.log')),
                'first attempt test log kept'
            )
            t.ok(
                existsSync(
                    join(logsDir, '01-gate.attempt2.test.log')
                ),
                'second attempt test log written'
            )
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        cleanupWorktrees(projectDir)
        rmSync(projectDir, { recursive: true, force: true })
        rmSync(markerDir, { recursive: true, force: true })
    }
})

// -- US-008: A throw inside an attempt fails that attempt, not the wave --

test('runWavesIsolated - agent that deletes its worktree ' +
    'fails its ticket but the other ticket succeeds', async t => {
    const projectDir = initTempGitRepo()
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)

        writeFileSync(
            join(issuesDir, '01-doomed.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(issuesDir, '02-survivor.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )

        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        const originalCwd = process.cwd()
        process.chdir(projectDir)

        try {
            const result = await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_DELETE_WORKTREE_01,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature',
                conflictStrategy: 'respawn',
                retries: 0,
                retryDelay: 0,
                testCmd: 'true',
            })

            t.equal(
                tickets[0].status,
                'ready-for-agent',
                'ticket 01 stays ready-for-agent ' +
                '(error failed the ticket, not the wave)'
            )
            t.equal(
                tickets[1].status,
                'done',
                'ticket 02 completes successfully'
            )
            t.equal(
                result.allDone,
                false,
                'run reports not all done'
            )
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        cleanupWorktrees(projectDir)
        rmSync(projectDir, { recursive: true, force: true })
    }
})

test('spawnAgent - grace timer kills process group ' +
    'when agent exits but grandchild holds stdout', async t => {
    const logDir = mkdtempSync(
        join(tmpdir(), 'redeye-grandchild-exit-')
    )
    try {
        const logPath = join(logDir, 'exit.log')
        const pidFile = join(logDir, 'grandchild.pid')
        const start = Date.now()
        const result = await spawnAgent({
            prompt: 'test prompt',
            agentCmd: MOCK_GRANDCHILD_EXIT,
            model: null,
            timeout: 30,
            logPath,
            cwd: logDir,
        })
        const elapsedMs = Date.now() - start

        t.equal(
            result.exitCode, 0,
            'agent exited 0'
        )
        t.equal(
            result.timedOut, false,
            'not a timeout -- agent exited voluntarily'
        )
        t.ok(
            elapsedMs < 10000,
            'spawnAgent resolves within 10s ' +
            `(took ${elapsedMs}ms)`
        )

        const grandchildPid = Number(
            readFileSync(pidFile, 'utf8').trim()
        )
        t.equal(
            await processGone(grandchildPid), true,
            'grandchild process is no longer alive'
        )
    } finally {
        rmSync(logDir, { recursive: true, force: true })
    }
})

test('runWavesIsolated - no-commits outcome is recorded ' +
    'in progress.md with exit code 0',
async t => {
    const projectDir = initTempGitRepo()
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)

        writeFileSync(
            join(issuesDir, '01-noop.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )

        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        const progressPath = join(
            projectDir, 'progress.md'
        )

        const originalCwd = process.cwd()
        process.chdir(projectDir)

        try {
            await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_NOOP,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature',
                conflictStrategy: 'respawn',
                testCmd: 'true',
            })

            t.equal(
                existsSync(progressPath),
                true,
                'progress.md exists after no-commits outcome'
            )

            const content = readFileSync(
                progressPath, 'utf8'
            )
            t.ok(
                content.includes('- [ ]'),
                'progress.md has unchecked ticket'
            )
            t.ok(
                content.includes('exit: 0'),
                'progress.md records exit code 0'
            )
        } finally {
            process.chdir(originalCwd)
        }
    } finally {
        try {
            execSync(
                'git worktree list --porcelain',
                { cwd: projectDir }
            ).toString()
                .split('\n')
                .filter(l => l.startsWith('worktree '))
                .map(l => l.substring('worktree '.length))
                .filter(p => p !== projectDir)
                .forEach(p => rmSync(p, {
                    recursive: true, force: true
                }))
        } catch {
        }
        rmSync(projectDir, { recursive: true, force: true })
    }
})

// -- concurrency --

const MOCK_CONCURRENT = join(
    process.cwd(), 'test', 'mock-agent-concurrent.js'
)

test('runWavesIsolated never runs more agents than ' +
    'concurrency allows', async t => {
    const projectDir = initTempGitRepo()
    const originalCwd = process.cwd()
    const originalEnv = process.env.MOCK_CONCURRENCY_DIR
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        const markerDir = join(tmpdir(), `nr-markers-${Date.now()}`)
        mkdirSync(issuesDir)
        mkdirSync(markerDir, { recursive: true })

        for (let i = 1; i <= 5; i++) {
            writeFileSync(
                join(issuesDir, `0${i}-t${i}.md`),
                makeTicketBody({ status: 'ready-for-agent' })
            )
        }
        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        process.chdir(projectDir)
        process.env.MOCK_CONCURRENCY_DIR = markerDir
        process.env.MOCK_CONCURRENCY_TOTAL = '5'
        try {
            await runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_CONCURRENT,
                model: null,
                timeout: 10,
                logsDir,
                featureName: 'test-feature',
                conflictStrategy: 'respawn',
                testCmd: 'true',
                retries: 0,
                concurrency: 2,
            })
        } finally {
            process.chdir(originalCwd)
        }

        const peaks = readFileSync(join(markerDir, 'peaks'), 'utf8')
            .trim().split('\n').map(Number)
        t.equal(peaks.length, 5, 'every agent ran')
        const peak = Math.max(...peaks)
        t.ok(peak <= 2,
            `peak concurrent agents ${peak} is at most 2`)
        t.ok(peak >= 2, 'the cap was actually used, not 1')
        rmSync(markerDir, { recursive: true, force: true })
    } finally {
        if (originalEnv === undefined) {
            delete process.env.MOCK_CONCURRENCY_DIR
        } else {
            process.env.MOCK_CONCURRENCY_DIR = originalEnv
        }
        delete process.env.MOCK_CONCURRENCY_TOTAL
        cleanupWorktrees(projectDir)
        rmSync(projectDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - --concurrency is accepted and shown ' +
    'in dry-run output', async t => {
    const projectDir = initTempGitRepo()
    try {
        const { issuesDir } = scratchDirs(projectDir)
        writeFileSync(
            join(issuesDir, '01-alpha.md'),
            makeTicketBody({ status: 'ready-for-agent' }),
        )
        commitAll(projectDir, 'add tickets')

        const { code, stdout, stderr } = await spawnCli([
            MOCK_AGENT,
            '--spec', FEAT,
            '--dry-run',
            '--concurrency', '2',
        ], { cwd: projectDir })

        t.equal(code, 0, `exit code 0 (stderr: ${stderr})`)
        t.ok(
            stdout.includes('Concurrency:  2'),
            'dry-run output shows the concurrency cap',
        )
    } finally {
        rmSync(projectDir, { recursive: true, force: true })
    }
})

test('runWavesIsolated - multi-feature tickets write ' +
    'per-feature progress files', async t => {
    const projectDir = initTempGitRepo()
    const originalCwd = process.cwd()
    try {
        const authDir = join(
            projectDir, '.scratch', 'auth', 'issues'
        )
        const payDir = join(
            projectDir, '.scratch', 'payments', 'issues'
        )
        mkdirSync(authDir, { recursive: true })
        mkdirSync(payDir, { recursive: true })

        writeFileSync(
            join(authDir, '01-login.md'),
            makeTicketBody({ status: 'ready-for-agent' }),
        )
        writeFileSync(
            join(payDir, '01-stripe.md'),
            makeTicketBody({ status: 'ready-for-agent' }),
        )

        const authTickets = scanTickets(authDir, 'auth')
        const payTickets = scanTickets(payDir, 'payments')
        const allTickets = [...authTickets, ...payTickets]

        commitAll(projectDir, 'add tickets')

        const logsDir = join(projectDir, '.scratch', 'logs')
        const authProgressPath = join(
            projectDir, '.scratch', 'auth', 'progress.md'
        )
        const payProgressPath = join(
            projectDir, '.scratch', 'payments',
            'progress.md'
        )

        const specBodies = new Map([
            ['auth', '# Auth spec'],
            ['payments', '# Payments spec'],
        ])
        const progressPaths = new Map([
            ['auth', authProgressPath],
            ['payments', payProgressPath],
        ])

        const logs:string[] = []
        const display = {
            startRun () {},
            startWave () {},
            setTicketStatus () {},
            setBlocked () {},
            setTicketStats () {},
            setPhase () {},
            log (m:string) { logs.push(m) },
            cleanup () {},
        }

        process.chdir(projectDir)

        await runWavesIsolated({
            tickets: allTickets,
            specBody: '# fallback',
            specBodies,
            agentCmd: MOCK_PASS,
            model: null,
            timeout: 30,
            logsDir,
            featureName: 'auth',
            conflictStrategy: 'respawn',
            display,
            testCmd: 'true',
            retries: 0,
            progressPaths,
        })

        t.ok(
            existsSync(authProgressPath),
            'auth progress file created'
        )
        t.ok(
            existsSync(payProgressPath),
            'payments progress file created'
        )

        const authProgress = readFileSync(
            authProgressPath, 'utf8'
        )
        const payProgress = readFileSync(
            payProgressPath, 'utf8'
        )
        t.ok(
            authProgress.includes('auth'),
            'auth progress names the feature'
        )
        t.ok(
            payProgress.includes('payments'),
            'payments progress names the feature'
        )
    } finally {
        process.chdir(originalCwd)
        cleanupWorktrees(projectDir)
        rmSync(projectDir, { recursive: true, force: true })
    }
})

// -- attempt learnings, end to end (runWavesIsolated) --

type NotesRecord = {
    time:number
    cwd:string
    token:string
    prompt:string
}

function toNotesRecord (value:unknown):NotesRecord {
    if (
        typeof value === 'object' && value !== null &&
        'time' in value && typeof value.time === 'number' &&
        'cwd' in value && typeof value.cwd === 'string' &&
        'token' in value && typeof value.token === 'string' &&
        'prompt' in value && typeof value.prompt === 'string'
    ) {
        return {
            time: value.time,
            cwd: value.cwd,
            token: value.token,
            prompt: value.prompt,
        }
    }
    throw new Error('malformed mock-agent-notes record')
}

// Every record the notes mock wrote, oldest first
function readNotesRecords (dir:string):NotesRecord[] {
    return readdirSync(dir)
        .filter(f => f.endsWith('.json'))
        .map(f => toNotesRecord(
            JSON.parse(readFileSync(join(dir, f), 'utf8'))
        ))
        .sort((a, b) => a.time - b.time)
}

// Records from agents that ran in one ticket's worktree, which is
// named `<repo>.<NN>-<slug>` after the ticket file
function recordsFor (
    records:NotesRecord[],
    filename:string
):NotesRecord[] {
    const suffix = '.' + filename.replace(/\.md$/, '')
    return records.filter(r => basename(r.cwd).endsWith(suffix))
}

function gitOut (cwd:string, args:string[]):string {
    return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

function restoreEnv (name:string, value:string|undefined):void {
    if (value === undefined) {
        Reflect.deleteProperty(process.env, name)
    } else {
        process.env[name] = value
    }
}

type RunIsolatedOpts = Parameters<typeof runWavesIsolated>[0]

type NotesRepo = {
    projectDir:string
    issuesDir:string
    recordDir:string
    learningsPath:string
    addTicket:(filename:string, blockers?:number[]) => void
    run:(
        tickets:Ticket[],
        overrides?:Partial<RunIsolatedOpts>
    ) => Promise<{ allDone:boolean }>
}

// A hermetic repo driven by the notes mock: MOCK_RECORD_DIR points
// at a fresh dir, and cwd, env and temp dirs are restored after.
// The test sets MOCK_MODE itself.
async function withNotesRepo (
    fn:(repo:NotesRepo) => Promise<void>
):Promise<void> {
    const templateDir = mkdtempSync(join(tmpdir(), 'redeye-tpl-'))
    const recordDir = mkdtempSync(join(tmpdir(), 'redeye-rec-'))
    const originalCwd = process.cwd()
    const savedRecordDir = process.env.MOCK_RECORD_DIR
    const savedMode = process.env.MOCK_MODE
    let projectDir = ''
    try {
        projectDir = initTempGitRepo({ templateDir })
        const issuesDir = join(projectDir, 'issues')
        mkdirSync(issuesDir)
        const logsDir = join(projectDir, '.logs')
        process.env.MOCK_RECORD_DIR = recordDir
        process.chdir(projectDir)
        await fn({
            projectDir,
            issuesDir,
            recordDir,
            learningsPath: join(projectDir, 'learnings.md'),
            addTicket: (filename, blockers) => {
                writeFileSync(
                    join(issuesDir, filename),
                    makeTicketBody({
                        status: 'ready-for-agent',
                        blockers,
                    })
                )
            },
            run: (tickets, overrides) => runWavesIsolated({
                tickets,
                specBody: 'test spec',
                agentCmd: MOCK_NOTES,
                model: null,
                timeout: 30,
                logsDir,
                featureName: 'test-feature-learnings',
                conflictStrategy: 'respawn',
                display: recordingDisplay().display,
                testCmd: 'true',
                retries: 0,
                retryDelay: 0,
                ...overrides,
            }),
        })
    } finally {
        process.chdir(originalCwd)
        restoreEnv('MOCK_RECORD_DIR', savedRecordDir)
        restoreEnv('MOCK_MODE', savedMode)
        if (projectDir) removeWorktreesAndRepo(projectDir)
        rmSync(recordDir, { recursive: true, force: true })
        rmSync(templateDir, { recursive: true, force: true })
    }
}

// The base-branch commit right before the agent's work landed:
// the first parent of the oldest first-parent commit whose tree
// holds a file the notes mock committed
function commitBeforeAgentWork (dir:string):string {
    const commits = gitOut(dir, [
        'log', '--first-parent', '--reverse', '--format=%H', 'HEAD',
    ]).split('\n').filter(Boolean)
    const landed = commits.find(c => {
        return gitOut(dir, ['ls-tree', '--name-only', c])
            .split('\n')
            .some(f => f.startsWith('mock-agent-change-'))
    })
    if (!landed) throw new Error('the agent work never landed')
    return gitOut(dir, ['rev-parse', `${landed}^1`]).trim()
}

function learningsAt (dir:string, commit:string):string {
    try {
        return gitOut(dir, ['show', `${commit}:learnings.md`])
    } catch {
        return ''
    }
}

test('runWavesIsolated - AC5.1 AC5.2 AC7.1 AC7.2: a retry sees ' +
    'its first attempt\'s notes and the log is committed',
async t => {
    await withNotesRepo(async repo => {
        process.env.MOCK_MODE = 'fail-once'
        repo.addTicket('01-flaky.md')
        const tickets = scanTickets(repo.issuesDir)
        commitAll(repo.projectDir, 'add tickets')

        t.ok(
            !existsSync(join(
                repo.projectDir, '.git', 'info', 'exclude'
            )),
            'the repo has no template exclude file to lean on'
        )

        await repo.run(tickets, { retries: 1 })

        const records = readNotesRecords(repo.recordDir)
        t.equal(records.length, 2, 'the agent ran twice')
        t.ok(
            !records[0].prompt.includes(records[1].token),
            'the first prompt does not carry later notes'
        )
        t.ok(
            records[1].prompt.includes(records[0].token),
            'the retry prompt carries the first attempt\'s notes'
        )

        const key = ticketKey(tickets[0].feature, tickets[0].num)
        const entries = readEntries(repo.learningsPath)
            .filter(e => e.key === key)
        t.deepEqual(
            entries.map(e => [e.attempt, e.outcome]),
            [[1, 'exit'], [2, 'done']],
            'one entry per attempt, in order, with its outcome'
        )
        t.equal(tickets[0].status, 'done', 'the retry finished it')

        const paths = gitOut(repo.projectDir, [
            'log', '--all', '--name-only', '--format=',
        ]).split('\n')
        t.ok(
            paths.some(p => p.startsWith('mock-agent-change-')),
            'the agent\'s `git add -A` commit is in the history'
        )
        t.deepEqual(
            paths.filter(p => p.startsWith('.redeye/')),
            [],
            'no commit on any ref contains a .redeye/ path'
        )

        t.ok(
            gitOut(repo.projectDir, ['ls-files', 'learnings.md'])
                .trim(),
            'learnings.md is tracked'
        )
        t.equal(
            gitOut(repo.projectDir, [
                'status', '--porcelain', '--', 'learnings.md',
            ]),
            '',
            'learnings.md has no uncommitted changes'
        )

        // The log is committed before the merge, not only by a
        // later progress commit, so the base tree is clean while
        // the branch merges
        const beforeMerge = commitBeforeAgentWork(repo.projectDir)
        const committed = parseEntries(
            learningsAt(repo.projectDir, beforeMerge)
        ).filter(e => e.key === key)
        t.equal(
            committed.length, 2,
            'both entries were committed before the branch merged'
        )
    })
})

test('runWavesIsolated - AC5.3: a downstream ticket\'s prompt ' +
    'carries its blocker\'s notes', async t => {
    await withNotesRepo(async repo => {
        process.env.MOCK_MODE = 'pass'
        repo.addTicket('01-first.md')
        repo.addTicket('02-second.md', [1])
        const tickets = scanTickets(repo.issuesDir)
        commitAll(repo.projectDir, 'add tickets')

        await repo.run(tickets)

        const records = readNotesRecords(repo.recordDir)
        const first = recordsFor(records, '01-first.md')
        const second = recordsFor(records, '02-second.md')
        t.equal(first.length, 1, 'ticket 1 ran once')
        t.equal(second.length, 1, 'ticket 2 ran once')
        t.ok(
            second[0]?.prompt.includes(first[0]?.token ?? '-'),
            'ticket 2\'s prompt carries ticket 1\'s notes'
        )
        t.ok(
            !first[0]?.prompt.includes(second[0]?.token ?? '-'),
            'ticket 1\'s prompt does not carry ticket 2\'s notes'
        )
    })
})

test('runWavesIsolated - AC5.4: a second run\'s first prompt ' +
    'carries notes from the first run', async t => {
    await withNotesRepo(async repo => {
        repo.addTicket('01-again.md')
        // Keeps the first run's logs from dirtying the base tree,
        // which would make the second run refuse to start
        writeFileSync(
            join(repo.projectDir, '.gitignore'), '.logs/\n'
        )
        commitAll(repo.projectDir, 'add tickets')

        process.env.MOCK_MODE = 'fail'
        await repo.run(scanTickets(repo.issuesDir))
        const firstRun = readNotesRecords(repo.recordDir)
        t.equal(firstRun.length, 1, 'the first run ran once')

        process.env.MOCK_MODE = 'pass'
        const tickets = scanTickets(repo.issuesDir)
        await repo.run(tickets)
        const secondRun = readNotesRecords(repo.recordDir)
            .slice(firstRun.length)

        t.equal(secondRun.length, 1, 'the second run ran once')
        t.ok(
            secondRun[0]?.prompt.includes(firstRun[0]?.token ?? '-'),
            'the second run\'s prompt carries the first run\'s notes'
        )
        t.equal(tickets[0].status, 'done', 'the second run finished')
    })
})

test('runWavesIsolated - AC6.1: notes written before a timeout ' +
    'kill reach a timed-out entry', async t => {
    await withNotesRepo(async repo => {
        process.env.MOCK_MODE = 'hang'
        repo.addTicket('01-slow.md')
        const tickets = scanTickets(repo.issuesDir)
        commitAll(repo.projectDir, 'add tickets')

        await repo.run(tickets, { timeout: 2 })

        const records = readNotesRecords(repo.recordDir)
        t.equal(
            records.length, 1,
            'the agent left its notes before the kill'
        )
        const key = ticketKey(tickets[0].feature, tickets[0].num)
        const entries = readEntries(repo.learningsPath)
            .filter(e => e.key === key)
        t.equal(entries.length, 1, 'one entry for the attempt')
        t.equal(entries[0]?.timedOut, true, 'marked timed out')
        t.ok(
            entries[0]?.body.includes(records[0]?.token ?? '-'),
            'the entry holds the notes written before the kill'
        )
    })
})

test('runWavesIsolated - AC6.2: a red test gate\'s entry has ' +
    'outcome tests and the test log tail', async t => {
    await withNotesRepo(async repo => {
        process.env.MOCK_MODE = 'pass'
        repo.addTicket('01-red.md')
        const tickets = scanTickets(repo.issuesDir)
        commitAll(repo.projectDir, 'add tickets')
        const testToken = randomUUID()

        await repo.run(tickets, {
            testCmd: `echo ${testToken}; exit 1`,
        })

        const key = ticketKey(tickets[0].feature, tickets[0].num)
        const entries = readEntries(repo.learningsPath)
            .filter(e => e.key === key)
        t.deepEqual(
            entries.map(e => e.outcome), ['tests'],
            'one entry, with outcome tests'
        )
        t.ok(
            entries[0]?.body.includes(testToken),
            'the entry holds the tail of the test log'
        )
    })
})

test('runWavesIsolated - AC6.3: an unrecovered merge failure ' +
    'appends a merge entry', async t => {
    await withNotesRepo(async repo => {
        const repoName = basename(repo.projectDir)
        const fakeGit = installMergeFailingGit(
            `${repoName}--01-clash`
        )
        try {
            process.env.MOCK_MODE = 'pass'
            repo.addTicket('01-clash.md')
            const tickets = scanTickets(repo.issuesDir)
            commitAll(repo.projectDir, 'add tickets')

            await repo.run(tickets, { conflictStrategy: 'stop' })

            const key = ticketKey(
                tickets[0].feature, tickets[0].num
            )
            const outcomes = readEntries(repo.learningsPath)
                .filter(e => e.key === key)
                .map(e => e.outcome)
            t.deepEqual(
                outcomes, ['done', 'merge'],
                'the attempt entry is followed by a merge entry'
            )
            t.equal(
                tickets[0].status, 'ready-for-agent',
                'the merge was not recovered'
            )
        } finally {
            fakeGit.restore()
        }
    })
})

test('runWavesIsolated - AC7.3: an unwritable learnings.md never ' +
    'fails the ticket or the progress commit', async t => {
    await withNotesRepo(async repo => {
        process.env.MOCK_MODE = 'pass'
        repo.addTicket('01-steady.md')
        const tickets = scanTickets(repo.issuesDir)
        commitAll(repo.projectDir, 'add tickets')
        // An empty directory is invisible to `git status`, so the
        // dirty-tree check still passes
        mkdirSync(repo.learningsPath)

        await repo.run(tickets)

        t.equal(tickets[0].status, 'done', 'the ticket finished')
        t.equal(
            gitOut(repo.projectDir, [
                'status', '--porcelain', '--', 'progress.md',
            ]),
            '',
            'the final progress state is committed'
        )
        const progress = readProgress(
            join(repo.projectDir, 'progress.md')
        )
        t.deepEqual(
            progress?.tickets.map(p => [p.num, p.done]),
            [[tickets[0].num, true]],
            'progress.md records the ticket as done'
        )
    })
})

test('runWavesIsolated - AC6: an attempt that throws appends ' +
    'an error entry', async t => {
    await withNotesRepo(async repo => {
        repo.addTicket('01-vanish.md')
        const tickets = scanTickets(repo.issuesDir)
        commitAll(repo.projectDir, 'add tickets')

        await repo.run(tickets, { agentCmd: MOCK_DELETE_WORKTREE_01 })

        const key = ticketKey(tickets[0].feature, tickets[0].num)
        t.deepEqual(
            readEntries(repo.learningsPath)
                .filter(e => e.key === key)
                .map(e => [e.attempt, e.outcome]),
            [[1, 'error']],
            'one entry, with outcome error'
        )
        t.equal(
            tickets[0].status, 'ready-for-agent',
            'the ticket did not finish'
        )
    })
})

test('runWavesIsolated - AC6: a failed install appends an ' +
    'install entry with the install log tail', async t => {
    await withNotesRepo(async repo => {
        process.env.MOCK_MODE = 'pass'
        repo.addTicket('01-deps.md')
        const tickets = scanTickets(repo.issuesDir)
        commitAll(repo.projectDir, 'add tickets')
        const installToken = randomUUID()

        await repo.run(tickets, {
            installCmd: `echo ${installToken}; exit 1`,
        })

        t.deepEqual(
            readNotesRecords(repo.recordDir), [],
            'the agent never ran'
        )
        const key = ticketKey(tickets[0].feature, tickets[0].num)
        const entries = readEntries(repo.learningsPath)
            .filter(e => e.key === key)
        t.deepEqual(
            entries.map(e => e.outcome), ['install'],
            'one entry, with outcome install'
        )
        t.ok(
            entries[0]?.body.includes('01-deps.install.log'),
            'the entry names the install log'
        )
        t.ok(
            entries[0]?.body.includes(installToken),
            'the entry holds the tail of the install log'
        )
    })
})

test('runWavesIsolated - AC6: an attempt with no commits ' +
    'appends a no-commits entry with its notes', async t => {
    await withNotesRepo(async repo => {
        process.env.MOCK_MODE = 'no-commit'
        repo.addTicket('01-idle.md')
        const tickets = scanTickets(repo.issuesDir)
        commitAll(repo.projectDir, 'add tickets')

        await repo.run(tickets)

        const records = readNotesRecords(repo.recordDir)
        t.equal(records.length, 1, 'the agent ran once')
        const key = ticketKey(tickets[0].feature, tickets[0].num)
        const entries = readEntries(repo.learningsPath)
            .filter(e => e.key === key)
        t.deepEqual(
            entries.map(e => e.outcome), ['no-commits'],
            'one entry, with outcome no-commits'
        )
        t.ok(
            entries[0]?.body.includes(records[0]?.token ?? '-'),
            'the entry holds the notes the agent left'
        )
    })
})

// A git repo on `main` with the scratch layout and its logs
// ignored, ready for CLI runs that use worktrees.
function cliGitRepo ():{
    projectDir:string
    issuesDir:string
    templateDir:string
} {
    const templateDir = mkdtempSync(join(tmpdir(), 'redeye-tpl-'))
    const projectDir = initTempGitRepo({ templateDir })
    execSync('git branch -M main', { cwd: projectDir })
    writeFileSync(
        join(projectDir, '.gitignore'), '.scratch/*/logs/\n'
    )
    const { issuesDir } = scratchDirs(projectDir)
    return { projectDir, issuesDir, templateDir }
}

// Blocked by ticket 01 of other-feat, a feature outside the run.
const BLOCKED_BODY = '# Test ticket\n\n**Status:** ready-for-agent\n' +
    '**Blocked by:** other-feat 01\n'

// cliGitRepo plus test-feat/01 (`ticket01Body`) and an unselected
// feature other-feat whose ticket 01 has `otherStatus`, committed.
function twoFeatureRepo (ticket01Body:string, otherStatus:string):{
    projectDir:string
    issuesDir:string
    templateDir:string
} {
    const repo = cliGitRepo()
    writeFileSync(join(repo.issuesDir, '01-first.md'), ticket01Body)
    const otherDir = join(repo.projectDir, '.scratch', 'other-feat')
    mkdirSync(join(otherDir, 'issues'), { recursive: true })
    writeFileSync(join(otherDir, 'spec.md'), '# Other spec')
    writeFileSync(
        join(otherDir, 'issues', '01-other.md'),
        makeTicketBody({ status: otherStatus })
    )
    commitAll(repo.projectDir, 'add tickets')
    return repo
}

function integrationBranches (projectDir:string):string {
    return gitOut(projectDir, [
        'branch', '--list', '--format=%(refname:short)',
        'redeye--*',
    ]).trim()
}

test('CLI subprocess - AC3.1 nothing ready stops before any branch ' +
    'work', async t => {
    const { projectDir, issuesDir, templateDir } =
        twoFeatureRepo(BLOCKED_BODY, 'ready-for-agent')
    try {
        const { code, stdout } = await spawnCli([
            MOCK_AGENT, '--spec', FEAT,
        ], { cwd: projectDir })

        t.equal(code, 0, 'exit 0')
        t.ok(stdout.includes('other-feat/01'), 'names the blocker')
        t.equal(integrationBranches(projectDir), '', 'no new branch')
        t.equal(headBranch(projectDir), 'main', 'still on main')
        t.ok(
            readFileSync(join(issuesDir, '01-first.md'), 'utf8')
                .includes('**Status:** ready-for-agent'),
            'the ticket is unchanged'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - AC3.2 nothing ready stops before provider ' +
    'preflight', async t => {
    const { projectDir, templateDir } =
        twoFeatureRepo(BLOCKED_BODY, 'ready-for-agent')
    try {
        const { code } = await spawnCli([
            'redeye-no-such-provider', '--spec', FEAT,
        ], { cwd: projectDir })

        t.equal(code, 0, 'exit 0 with an unknown provider')
        t.equal(integrationBranches(projectDir), '', 'no new branch')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - AC3.3 a dry run with nothing ready explains ' +
    'why', async t => {
    const { projectDir, templateDir } =
        twoFeatureRepo(BLOCKED_BODY, 'ready-for-agent')
    try {
        const { code, stdout } = await spawnCli([
            MOCK_AGENT, '--spec', FEAT, '--dry-run',
        ], { cwd: projectDir })

        t.equal(code, 0, 'exit 0')
        t.ok(stdout.includes('other-feat/01'), 'names the blocker')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - AC3.4 a resumed branch with nothing ready ' +
    'goes back to the launch branch', async t => {
    const { projectDir, issuesDir, templateDir } = twoFeatureRepo(
        makeTicketBody({ status: 'ready-for-agent' }), 'ready-for-agent'
    )
    try {
        execSync('git checkout -q -b redeye--test-feat', {
            cwd: projectDir,
        })
        writeFileSync(join(issuesDir, '01-first.md'), BLOCKED_BODY)
        commitAll(projectDir, 'block ticket 01')
        execSync('git checkout -q main', { cwd: projectDir })

        const { code, stdout } = await spawnCli([
            MOCK_AGENT, '--spec', FEAT,
        ], { cwd: projectDir })

        t.equal(code, 0, 'exit 0')
        t.equal(headBranch(projectDir), 'main', 'back on main')
        t.equal(
            integrationBranches(projectDir), 'redeye--test-feat',
            'the integration branch is kept'
        )
        t.ok(stdout.includes('other-feat/01'), 'names the blocker')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - a resumed run leaves the zero-ready check to ' +
    'the re-scan', async t => {
    const { projectDir, templateDir } =
        twoFeatureRepo(BLOCKED_BODY, 'ready-for-agent')
    try {
        execSync('git branch redeye--test-feat', { cwd: projectDir })

        const { code, stdout } = await spawnCli([
            MOCK_AGENT, '--spec', FEAT,
        ], { cwd: projectDir })

        t.equal(code, 0, 'exit 0')
        t.equal(headBranch(projectDir), 'main', 'back on main')
        t.ok(stdout.includes('Resumed'), 'the branch was resumed first')
        t.ok(stdout.includes('other-feat/01'), 'names the blocker')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - AC3.5 a resumed branch with no open tickets ' +
    'carries on', async t => {
    const { projectDir, issuesDir, templateDir } = twoFeatureRepo(
        makeTicketBody({ status: 'ready-for-agent' }), 'ready-for-agent'
    )
    try {
        execSync('git checkout -q -b redeye--test-feat', {
            cwd: projectDir,
        })
        writeFileSync(
            join(issuesDir, '01-first.md'),
            makeTicketBody({ status: 'done' })
        )
        commitAll(projectDir, 'finish ticket 01')
        execSync('git checkout -q main', { cwd: projectDir })

        const { code } = await spawnCli([
            MOCK_AGENT, '--spec', FEAT,
        ], { cwd: projectDir })

        t.equal(code, 0, 'exit 0')
        t.equal(
            headBranch(projectDir), 'redeye--test-feat',
            'the run stayed on the integration branch'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - AC3.6 a ready ticket runs as before', async t => {
    const { projectDir, templateDir } =
        twoFeatureRepo(BLOCKED_BODY, 'done')
    try {
        const { code } = await spawnCli([
            MOCK_AGENT, '--spec', FEAT,
            '--retry-delay', '0', '--test-cmd', 'true', '--no-review',
        ], { cwd: projectDir })

        t.equal(code, 0, 'exit 0')
        t.equal(
            integrationBranches(projectDir), 'redeye--test-feat',
            'the integration branch was created'
        )
        t.ok(
            gitOut(projectDir, [
                'show',
                'redeye--test-feat:.scratch/test-feat/issues/' +
                    '01-first.md',
            ]).includes('**Status:** done'),
            'the ticket is done on the integration branch'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - AC1.4 a provider not on PATH fails before ' +
    'git state changes', async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')

        const missing = 'redeye-no-such-provider'
        const { code, stderr } = await spawnCli([
            missing, '--spec', FEAT,
        ], { cwd: projectDir })

        t.equal(code, 2, 'exit 2')
        t.ok(stderr.includes(missing), 'stderr names the provider')
        t.equal(
            gitOut(projectDir, ['branch', '--list', 'redeye--*'])
                .trim(),
            '',
            'no integration branch created'
        )
        t.equal(
            gitOut(projectDir, ['rev-parse', '--abbrev-ref', 'HEAD'])
                .trim(),
            'main',
            'still on main'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - AC1.5 an absolute path to a provider runs',
    async t => {
        const projectDir = tmp()
        try {
            const { issuesDir, logsDir } = scratchDirs(projectDir)
            writeFileSync(
                join(issuesDir, '01-task.md'),
                makeTicketBody({ status: 'ready-for-agent' })
            )

            const { code } = await spawnCli([
                MOCK_AGENT, '--spec', FEAT, '--timeout', '10',
            ], { cwd: projectDir })

            t.equal(code, 0, 'exit 0')
            t.ok(
                existsSync(join(logsDir, '01-task.log')),
                'agent ran and wrote its log'
            )
        } finally {
            rmSync(projectDir, { recursive: true, force: true })
        }
    })

test('CLI subprocess - AC1.6 dry-run with a provider not on PATH',
    async t => {
        const projectDir = tmp()
        try {
            const { issuesDir } = scratchDirs(projectDir)
            writeFileSync(
                join(issuesDir, '01-task.md'),
                makeTicketBody({ status: 'ready-for-agent' })
            )

            const { code, stdout } = await spawnCli([
                'redeye-no-such-provider',
                '--spec', FEAT,
                '--dry-run',
            ], { cwd: projectDir })

            t.equal(code, 0, 'exit 0')
            t.ok(stdout.includes('Provider:'), 'prints a Provider line')
            t.ok(stdout.includes('not found'), 'says it was not found')
        } finally {
            rmSync(projectDir, { recursive: true, force: true })
        }
    })

test('CLI subprocess - extra args after -- are accepted',
    async t => {
        const projectDir = tmp()
        try {
            const { issuesDir } = scratchDirs(projectDir)
            writeFileSync(
                join(issuesDir, '01-task.md'),
                makeTicketBody({ status: 'ready-for-agent' })
            )
            const base = ['pi', '--spec', FEAT, '--dry-run']

            const plain = await spawnCli(base, { cwd: projectDir })
            t.equal(plain.code, 0, 'exit 0 without --')

            const extra = await spawnCli(
                [...base, '--', '--no-skills'],
                { cwd: projectDir }
            )
            t.equal(extra.code, 0, 'exit 0 with -- --no-skills')
        } finally {
            rmSync(projectDir, { recursive: true, force: true })
        }
    })

test('CLI subprocess - tokens after -- are not redeye options',
    async t => {
        const projectDir = tmp()
        try {
            const { issuesDir } = scratchDirs(projectDir)
            writeFileSync(
                join(issuesDir, '01-task.md'),
                makeTicketBody({ status: 'ready-for-agent' })
            )
            // Unknown flags and extra positionals would trip
            // .strict(), and `--turns abc` would fail the number
            // check, if yargs parsed them.
            const { code } = await spawnCli([
                'pi', '--spec', FEAT, '--dry-run', '--',
                '--bogus-flag', 'stray', 'positional', '-X',
                '--timeout', 'abc',
            ], { cwd: projectDir })
            t.equal(code, 0, 'exit 0')
        } finally {
            rmSync(projectDir, { recursive: true, force: true })
        }
    })

test('CLI subprocess - AC1.4 a path provider that is not ' +
    'executable fails with a clear reason', async t => {
    const projectDir = tmp()
    try {
        const { issuesDir } = scratchDirs(projectDir)
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        const noexec = join(projectDir, 'noexec-agent.js')
        writeFileSync(noexec, '#!/bin/sh\nexit 0\n')
        chmodSync(noexec, 0o644)

        const { code, stderr } = await spawnCli([
            noexec, '--spec', FEAT,
        ], { cwd: projectDir })

        t.equal(code, 2, 'exit 2')
        t.ok(stderr.includes(noexec), 'stderr names the provider')
        t.ok(stderr.includes('not executable'), 'says not executable')
    } finally {
        rmSync(projectDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - a relative provider path runs from the ' +
    'launch directory, not the worktree', async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    try {
        // bin/ is ignored, so the agent exists in the launch
        // directory only and never in a worktree
        writeFileSync(
            join(projectDir, '.gitignore'),
            '.scratch/*/logs/\nbin/\n'
        )
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')
        mkdirSync(join(projectDir, 'bin'))
        const agent = join(projectDir, 'bin', 'agent.mjs')
        copyFileSync(MOCK_AGENT, agent)
        chmodSync(agent, 0o755)

        const { code } = await spawnCli([
            './bin/agent.mjs', ...NO_GATE_RUN_ARGS,
        ], { cwd: projectDir })

        t.equal(code, 0, 'exit 0')
        t.ok(
            gitOut(projectDir, ['log', '--format=%s'])
                .includes('mock agent change'),
            'the ticket was merged onto the integration branch'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - AC2.1 a run from main lands on the ' +
    'integration branch', async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    try {
        writeFileSync(
            join(issuesDir, '01-pass.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')
        const mainBefore = gitOut(projectDir, ['rev-parse', 'main'])

        const { code } = await spawnCli([
            MOCK_AGENT,
            '--spec', FEAT,
            '--timeout', '10',
            '--retry-delay', '0',
            '--test-cmd', 'true',
            '--no-review',
        ], { cwd: projectDir })

        t.equal(code, 0, 'exit 0')
        t.equal(
            gitOut(projectDir, ['rev-parse', '--abbrev-ref', 'HEAD'])
                .trim(),
            `redeye--${FEAT}`,
            'left on the integration branch'
        )
        t.equal(gitOut(projectDir, ['rev-parse', 'main']), mainBefore,
            'main did not move')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - AC2.2 a run from main resumes the ' +
    'integration branch without redoing done tickets', async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    const recordDir = mkdtempSync(join(tmpdir(), 'redeye-rec-'))
    try {
        writeFileSync(
            join(issuesDir, '01-first.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(issuesDir, '02-second.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')
        execSync(`git checkout -b redeye--${FEAT}`,
            { cwd: projectDir })
        writeFileSync(
            join(issuesDir, '01-first.md'),
            makeTicketBody({ status: 'done' })
        )
        commitAll(projectDir, 'first is done')
        execSync('git checkout main', { cwd: projectDir })

        const { code } = await spawnCli([
            MOCK_NOTES,
            '--spec', FEAT,
            '--timeout', '10',
            '--retry-delay', '0',
            '--test-cmd', 'true',
            '--no-review',
        ], {
            cwd: projectDir,
            env: {
                ...process.env,
                MOCK_RECORD_DIR: recordDir,
                MOCK_MODE: 'pass',
            },
        })

        t.equal(code, 0, 'exit 0')
        const records = readNotesRecords(recordDir)
        t.equal(records.length, 1, 'only one agent ran')
        t.ok(records[0].prompt.includes('02-second.md'),
            'it ran the ticket that was not done')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(recordDir, { recursive: true, force: true })
        rmSync(templateDir, { recursive: true, force: true })
    }
})

// Fast CLI run flags: no retries, no install, no review.
const NO_GATE_RUN_ARGS = [
    '--spec', FEAT,
    '--retries', '0',
    '--install-cmd', '',
    '--timeout', '30',
    '--no-review',
]

function writePackageJson (dir:string, body:string):void {
    writeFileSync(join(dir, 'package.json'), body + '\n')
}

const NO_TEST_SCRIPT = '{"name":"p","private":true}'
const FAILING_TEST_SCRIPT =
    '{"name":"p","private":true,"scripts":{"test":"exit 7"}}'

function logFiles (logsDir:string):string[] {
    return existsSync(logsDir) ? readdirSync(logsDir) : []
}

test('CLI subprocess - AC2.4 --test-cmd "" completes a ticket ' +
    'in a project with no test script', async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    try {
        writePackageJson(projectDir, NO_TEST_SCRIPT)
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')
        const logsDir = join(projectDir, '.scratch', FEAT, 'logs')

        const { code } = await spawnCli([
            MOCK_AGENT, ...NO_GATE_RUN_ARGS, '--test-cmd', '',
        ], { cwd: projectDir })

        t.equal(code, 0, 'exit 0')
        t.ok(
            gitOut(projectDir, ['log', '--oneline'])
                .includes('mock agent change'),
            'the ticket branch merged'
        )
        t.ok(
            !logFiles(logsDir).some(f => f.endsWith('.test.log')),
            'no test log was written'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - AC2.9 an isolated run repeats a typo ' +
    'warning in the finish summary', async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    try {
        writePackageJson(projectDir, NO_TEST_SCRIPT)
        writeFileSync(
            join(issuesDir, '01-done.md'),
            makeTicketBody({ status: 'done' })
        )
        // The typo ref falls back to own ticket 01, which is done.
        writeFileSync(
            join(issuesDir, '02-typo.md'),
            '# Test ticket\n\n**Status:** ready-for-agent\n' +
            '**Blocked by:** nwsletter-audit 01\n'
        )
        commitAll(projectDir, 'add tickets')

        const { code, stdout, stderr } = await spawnCli([
            MOCK_AGENT, ...NO_GATE_RUN_ARGS, '--test-cmd', '',
        ], { cwd: projectDir })

        t.equal(code, 0, 'exit 0')
        t.ok(
            gitOut(projectDir, ['log', '--oneline'])
                .includes('mock agent change'),
            'the ticket ran in a worktree and merged'
        )
        t.ok(
            (stdout + stderr).includes('nwsletter-audit'),
            'the summary names the misspelt feature'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - AC2.5 no flag and no test script warns ' +
    'once and completes the ticket', async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    try {
        writePackageJson(projectDir, NO_TEST_SCRIPT)
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')

        const { code, stdout } = await spawnCli([
            MOCK_AGENT, ...NO_GATE_RUN_ARGS,
        ], { cwd: projectDir })

        t.equal(code, 0, 'exit 0')
        t.ok(
            gitOut(projectDir, ['log', '--oneline'])
                .includes('mock agent change'),
            'the ticket branch merged'
        )
        t.equal(
            stdout.split('No test command detected').length - 1,
            1,
            'the warning prints once'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - AC2.6 a test script with no flag still ' +
    'runs npm test as the gate', async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    try {
        writePackageJson(projectDir, FAILING_TEST_SCRIPT)
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')
        const logsDir = join(projectDir, '.scratch', FEAT, 'logs')

        const { code, stdout } = await spawnCli([
            MOCK_AGENT, ...NO_GATE_RUN_ARGS,
        ], { cwd: projectDir })

        t.ok(code !== 0, 'the failing gate fails the run')
        t.ok(
            !stdout.includes('No test command detected'),
            'no detection warning'
        )
        t.ok(
            existsSync(join(logsDir, '01-task.test.log')),
            'the gate wrote its log'
        )
        t.ok(
            !gitOut(projectDir, ['log', '--oneline'])
                .includes('mock agent change'),
            'the ticket did not merge'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - AC2.7 --dry-run prints Test command: ' +
    '(none) for an empty command', async t => {
    const plain = tmp()
    try {
        const { issuesDir } = scratchDirs(plain)
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        const { stdout } = await spawnCli([
            MOCK_AGENT, '--spec', FEAT, '--dry-run', '--test-cmd', '',
        ], { cwd: plain })
        t.ok(stdout.includes('Test command: (none)'),
            'in-place printer prints (none)')
    } finally {
        rmSync(plain, { recursive: true, force: true })
    }

    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')
        const { stdout } = await spawnCli([
            MOCK_AGENT, '--spec', FEAT, '--dry-run', '--test-cmd', '',
        ], { cwd: projectDir })
        t.ok(stdout.includes('Test command: (none)'),
            'isolated printer prints (none)')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - AC2.8 --test-cmd "" on a project with a ' +
    'failing test script runs no gate and no warning', async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    try {
        writePackageJson(projectDir, FAILING_TEST_SCRIPT)
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')
        const logsDir = join(projectDir, '.scratch', FEAT, 'logs')

        const { code, stdout } = await spawnCli([
            MOCK_AGENT, ...NO_GATE_RUN_ARGS, '--test-cmd', '',
        ], { cwd: projectDir })

        t.equal(code, 0, 'exit 0')
        t.ok(
            gitOut(projectDir, ['log', '--oneline'])
                .includes('mock agent change'),
            'the ticket branch merged'
        )
        t.ok(
            !logFiles(logsDir).some(f => f.endsWith('.test.log')),
            'no test log was written'
        )
        t.ok(
            !stdout.includes('No test command detected'),
            'no detection warning'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
    }
})

const MOCK_REVIEW_AGENT = join(
    process.cwd(), 'test', 'mock-agent-review.js'
)

function headBranch (dir:string):string {
    return gitOut(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()
}

function countReviewerRuns (recordDir:string):number {
    return readdirSync(recordDir).filter(f => {
        const rec = JSON.parse(
            readFileSync(join(recordDir, f), 'utf8')
        ) as { role:string }
        return rec.role === 'reviewer'
    }).length
}

test('CLI subprocess - a stale integration branch is reported and ' +
    'the launch branch is checked back out', async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    try {
        writeFileSync(
            join(issuesDir, '01-pass.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')
        // The branch forks before the tickets exist and has a commit
        // of its own, so it is neither current nor an ancestor of main
        execSync(`git checkout -q -b redeye--${FEAT} HEAD~1`,
            { cwd: projectDir })
        writeFileSync(join(projectDir, 'other.txt'), 'x')
        commitAll(projectDir, 'unrelated work')
        execSync('git checkout -q main', { cwd: projectDir })

        const { code } = await spawnCli([
            MOCK_AGENT,
            '--spec', FEAT,
            '--timeout', '10',
            '--retry-delay', '0',
            '--test-cmd', 'true',
            '--no-review',
        ], { cwd: projectDir })

        t.equal(code, 2, 'exit 2')
        t.equal(headBranch(projectDir), 'main',
            'the launch branch is checked out again')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - a review runs once across a run and its ' +
    'resume', async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    const recordDir = mkdtempSync(join(tmpdir(), 'redeye-rec-'))
    try {
        writeFileSync(
            join(issuesDir, '01-pass.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')
        const args = [
            MOCK_REVIEW_AGENT,
            '--spec', FEAT,
            '--timeout', '30',
            '--retry-delay', '0',
            '--test-cmd', 'true',
        ]
        const env = {
            ...process.env,
            MOCK_RECORD_DIR: recordDir,
            MOCK_REVIEW: 'clean',
            MOCK_FIX: 'pass',
            MOCK_TICKET: 'pass',
        }

        const first = await spawnCli(args, { cwd: projectDir, env })
        t.equal(first.code, 0, 'first run exits 0')
        t.equal(headBranch(projectDir), `redeye--${FEAT}`,
            'left on the integration branch')
        const entries = parseReviewEntries(gitOut(projectDir, [
            'show', `HEAD:.scratch/${FEAT}/review.md`,
        ]))
        t.deepEqual(entries.map(e => e.status), ['clean'],
            'one committed clean entry')
        t.equal(countReviewerRuns(recordDir), 1, 'reviewed once')

        execSync('git checkout -q main', { cwd: projectDir })
        const second = await spawnCli(args, { cwd: projectDir, env })
        t.equal(second.code, 0, 'second run exits 0')
        t.equal(countReviewerRuns(recordDir), 1,
            'a resume with nothing new does not review again')
        t.equal(gitOut(projectDir, ['status', '--porcelain']), '',
            'working tree is clean')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(recordDir, { recursive: true, force: true })
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - a dry run from main changes no branch',
    async t => {
        const { projectDir, issuesDir, templateDir } = cliGitRepo()
        try {
            writeFileSync(
                join(issuesDir, '01-pass.md'),
                makeTicketBody({ status: 'ready-for-agent' })
            )
            commitAll(projectDir, 'add tickets')

            const { code } = await spawnCli([
                MOCK_AGENT,
                '--spec', FEAT,
                '--dry-run',
            ], { cwd: projectDir })

            t.equal(code, 0, 'exit 0')
            t.equal(headBranch(projectDir), 'main', 'still on main')
            t.equal(
                gitOut(projectDir, ['branch', '--list', 'redeye--*'])
                    .trim(),
                '', 'no integration branch created'
            )
        } finally {
            removeWorktreesAndRepo(projectDir)
            rmSync(templateDir, { recursive: true, force: true })
        }
    })

test('CLI subprocess - AC3.1 a dirty tree on a feature branch exits ' +
    '2 with one error line and no help or stack', async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    try {
        execFileSync(
            'git', ['checkout', '-b', 'feature'],
            { cwd: projectDir, env: GIT_ENV }
        )
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')
        appendFileSync(
            join(projectDir, '.scratch', FEAT, 'spec.md'),
            '\nuncommitted edit\n'
        )

        const { code, stdout, stderr } = await spawnCli([
            MOCK_AGENT, '--spec', FEAT, '--no-review',
        ], { cwd: projectDir })

        t.equal(code, 2, 'exit 2')
        t.ok(
            stderr.includes('Working tree is dirty'),
            'stderr names the dirty tree'
        )
        t.ok(!stderr.includes('Options:'), 'no help text on stderr')
        t.ok(!stdout.includes('Options:'), 'no help text on stdout')
        t.ok(!hasStackLine(stderr), 'no stack frames on stderr')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - AC3.2 a usage error prints help and exits 1',
    async t => {
        const dir = tmp()
        try {
            const { code, stderr } = await spawnCli([], { cwd: dir })

            t.equal(code, 1, 'exit 1')
            t.ok(stderr.includes('Options:'), 'help text on stderr')
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

test('CLI subprocess - AC3.3 a closed feature prompt exits 2 with ' +
    'one line and no stack', async t => {
    const projectDir = tmp()
    try {
        const { issuesDir } = scratchDirs(projectDir)
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        const otherIssues = join(
            projectDir, '.scratch', 'other', 'issues'
        )
        mkdirSync(otherIssues, { recursive: true })
        writeFileSync(
            join(projectDir, '.scratch', 'other', 'spec.md'),
            '# Other spec'
        )
        writeFileSync(
            join(otherIssues, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )

        const { code, stdout, stderr } = await spawnCli([MOCK_AGENT], {
            cwd: projectDir,
            closeStdin: true,
        })

        t.equal(code, 2, 'exit 2')
        t.ok(stdout.trim().length > 0, 'the feature prompt was reached')
        t.equal(
            stderr.trim().split('\n').length, 1,
            'stderr is one line'
        )
        t.ok(!hasStackLine(stderr), 'no stack frames on stderr')
    } finally {
        rmSync(projectDir, { recursive: true, force: true })
    }
})

// -- --prefer-subagent --

const FAKE_CLAUDE = join(process.cwd(), 'test', 'fake-claude', 'claude')
const FAKE_HERMES = join(
    process.cwd(), 'test', 'fake-hermes', 'hermes'
)

const FAKE_HERMES_KEYS = [
    'FAKE_HERMES_ARGV_LOG',
    'FAKE_HERMES_CWD_LOG',
    'FAKE_HERMES_STDIN_LOG',
    'FAKE_HERMES_EXIT',
    'FAKE_HERMES_NO_WORK',
    'FAKE_HERMES_WAIT_FILE',
    'FAKE_HERMES_READY_FILE',
    'FAKE_HERMES_OUTPUT',
    'FAKE_HERMES_STDERR',
    'FAKE_HERMES_CHILD_PID_FILE',
    'FAKE_HERMES_WORK_BEFORE_WAIT',
]

function fakeHermesEnv (
    extra:Record<string, string> = {}
):NodeJS.ProcessEnv {
    const env = { ...process.env }
    for (const key of FAKE_HERMES_KEYS) delete env[key]
    return { ...env, ...extra }
}
const SUBAGENT_RULE = subagentRule('haiku')
const FAKE_CLAUDE_KEYS = [
    'CLAUDE_CODE_SUBAGENT_MODEL',
    'FAKE_CLAUDE_ARGV_LOG',
    'FAKE_CLAUDE_DELEGATE',
    'FAKE_CLAUDE_ENV_LOG',
    'FAKE_CLAUDE_FAIL_ONCE',
    'FAKE_CLAUDE_HANG',
    'FAKE_CLAUDE_PROMPT_DIR',
    'FAKE_CLAUDE_STREAM',
]

function hasEveryRuleLine (text:string):boolean {
    return SUBAGENT_RULE.every(line => text.includes(line))
}

function hasNoRuleLine (text:string):boolean {
    return SUBAGENT_RULE.every(line => !text.includes(line))
}

// The CLI's env without anything the fake claude reads, plus `extra`
function fakeClaudeEnv (
    extra:Record<string, string> = {}
):NodeJS.ProcessEnv {
    const env = { ...process.env }
    for (const key of FAKE_CLAUDE_KEYS) delete env[key]
    return { ...env, ...extra }
}

// Every prompt the fake claude wrote to FAKE_CLAUDE_PROMPT_DIR
function readPrompts (dir:string):string[] {
    return readdirSync(dir).map(name => {
        return readFileSync(join(dir, name), 'utf8')
    })
}

function readEnvLog (path:string):unknown[] {
    return readFileSync(path, 'utf8')
        .split('\n')
        .filter(line => line !== '')
        .map(line => JSON.parse(line))
}

// The dry-run cases for one project: the flag, no flag, and `""`
async function checkPreferSubagentDryRun (
    t:Test,
    projectDir:string
):Promise<void> {
    const base = [FAKE_CLAUDE, '--spec', FEAT, '--dry-run']
    const env = fakeClaudeEnv()

    const on = await spawnCli(
        [...base, '--prefer-subagent', 'haiku'],
        { cwd: projectDir, env }
    )
    t.equal(on.code, 0, 'AC1.1 exit 0')
    t.ok(on.stdout.includes('Prefer subagent: haiku'),
        'AC1.1 the dry run names the model')
    t.ok(hasEveryRuleLine(on.stdout),
        'AC1.1 the printed prompt carries the subagent rule')

    const off = await spawnCli(base, { cwd: projectDir, env })
    t.equal(off.code, 0, 'AC1.2 exit 0')
    t.ok(off.stdout.includes('Prefer subagent: (none)'),
        'AC1.2 the dry run says none')
    t.ok(hasNoRuleLine(off.stdout),
        'AC1.2 the printed prompt has no subagent rule')

    const empty = await spawnCli(
        [...base, '--prefer-subagent', ''],
        { cwd: projectDir, env }
    )
    t.equal(empty.code, 0, 'AC1.7 exit 0')
    t.equal(empty.stdout, off.stdout,
        'AC1.7 an empty value prints what no flag prints')
}

test('CLI subprocess - prefer-subagent AC1.1 AC1.2 AC1.7 in-place ' +
    'dry run', async t => {
    const projectDir = tmp()
    try {
        const { issuesDir } = scratchDirs(projectDir)
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        await checkPreferSubagentDryRun(t, projectDir)
    } finally {
        rmSync(projectDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - prefer-subagent AC1.1 AC1.2 AC1.7 isolated ' +
    'dry run', async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')
        await checkPreferSubagentDryRun(t, projectDir)
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - prefer-subagent AC1.3 AC1.7 other providers ' +
    'warn once and drop it', async t => {
    const projectDir = tmp()
    try {
        const { issuesDir } = scratchDirs(projectDir)
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        const env = fakeClaudeEnv()

        for (const provider of ['codex', 'pi']) {
            const { code, stdout, stderr } = await spawnCli([
                provider, '--spec', FEAT, '--dry-run',
                '--prefer-subagent', 'haiku',
            ], { cwd: projectDir, env })
            t.equal(code, 0, `AC1.3 ${provider}: exit 0`)
            t.equal(stderr.split('--prefer-subagent').length, 2,
                `AC1.3 ${provider}: one warning`)
            t.ok(stdout.includes('Prefer subagent: (none)'),
                `AC1.3 ${provider}: the value is dropped`)
            t.ok(hasNoRuleLine(stdout),
                `AC1.3 ${provider}: the prompt has no subagent rule`)
        }

        const { code, stderr } = await spawnCli([
            'codex', '--spec', FEAT, '--dry-run',
            '--prefer-subagent', '',
        ], { cwd: projectDir, env })
        t.equal(code, 0, 'AC1.7 codex with "": exit 0')
        t.ok(!stderr.includes('--prefer-subagent'),
            'AC1.7 codex with "": no warning')
    } finally {
        rmSync(projectDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - prefer-subagent AC1.6 AC1.7 in-place run ' +
    'passes the model to the agent', async t => {
    const projectDir = tmp()
    const logDir = tmp()
    try {
        const { issuesDir } = scratchDirs(projectDir)
        const ticketPath = join(issuesDir, '01-task.md')
        const run = async (
            value:string,
            envLog:string,
            promptDir:string
        ) => {
            writeFileSync(
                ticketPath,
                makeTicketBody({ status: 'ready-for-agent' })
            )
            mkdirSync(promptDir)
            return spawnCli([
                FAKE_CLAUDE, '--spec', FEAT, '--timeout', '10',
                '--prefer-subagent', value, '--test-cmd', '',
            ], {
                cwd: projectDir,
                env: fakeClaudeEnv({
                    FAKE_CLAUDE_ENV_LOG: envLog,
                    FAKE_CLAUDE_PROMPT_DIR: promptDir,
                }),
            })
        }

        const onLog = join(logDir, 'on.log')
        const onPrompts = join(logDir, 'on-prompts')
        const on = await run('haiku', onLog, onPrompts)
        t.equal(on.code, 0, 'AC1.6 exit 0')
        t.deepEqual(readEnvLog(onLog), ['haiku'],
            'AC1.6 the agent gets the model')
        const promptsOn = readPrompts(onPrompts)
        t.equal(promptsOn.length, 1, 'AC1.6 one prompt')
        t.ok(promptsOn.every(hasEveryRuleLine),
            'AC1.6 the ticket prompt carries the subagent rule')

        const emptyLog = join(logDir, 'empty.log')
        const emptyPrompts = join(logDir, 'empty-prompts')
        const empty = await run('', emptyLog, emptyPrompts)
        t.equal(empty.code, 0, 'AC1.7 exit 0')
        t.deepEqual(readEnvLog(emptyLog), [null],
            'AC1.7 an empty value sets nothing')
        const promptsEmpty = readPrompts(emptyPrompts)
        t.equal(promptsEmpty.length, 1, 'AC1.7 one prompt')
        t.ok(promptsEmpty.every(hasNoRuleLine),
            'AC1.7 the ticket prompt has no subagent rule')
    } finally {
        rmSync(projectDir, { recursive: true, force: true })
        rmSync(logDir, { recursive: true, force: true })
    }
})

// One isolated CLI run in a fresh repo with `--prefer-subagent value`
async function runIsolatedPreferSubagent (value:string):Promise<{
    code:number
    envValues:unknown[]
    prompts:string[]
}> {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    const logDir = tmp()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')
        const envLog = join(logDir, 'env.log')
        const promptDir = join(logDir, 'prompts')
        mkdirSync(promptDir)

        const { code } = await spawnCli([
            FAKE_CLAUDE, '--spec', FEAT, '--timeout', '10',
            '--prefer-subagent', value, '--test-cmd', '',
            '--no-review',
        ], {
            cwd: projectDir,
            env: fakeClaudeEnv({
                FAKE_CLAUDE_ENV_LOG: envLog,
                FAKE_CLAUDE_DELEGATE: MOCK_PASS,
                FAKE_CLAUDE_PROMPT_DIR: promptDir,
            }),
        })
        return {
            code,
            envValues: readEnvLog(envLog),
            prompts: readPrompts(promptDir),
        }
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
        rmSync(logDir, { recursive: true, force: true })
    }
}

test('CLI subprocess - prefer-subagent AC1.6 AC1.7 isolated run ' +
    'passes the model to the agent', async t => {
    const on = await runIsolatedPreferSubagent('haiku')
    t.equal(on.code, 0, 'AC1.6 exit 0')
    t.deepEqual(on.envValues, ['haiku'], 'AC1.6 the agent gets the model')
    t.equal(on.prompts.length, 1, 'AC1.6 one prompt')
    t.ok(on.prompts.every(hasEveryRuleLine),
        'AC1.6 the ticket prompt carries the subagent rule')

    const empty = await runIsolatedPreferSubagent('')
    t.equal(empty.code, 0, 'AC1.7 exit 0')
    t.deepEqual(empty.envValues, [null],
        'AC1.7 an empty value sets nothing')
    t.equal(empty.prompts.length, 1, 'AC1.7 one prompt')
    t.ok(empty.prompts.every(hasNoRuleLine),
        'AC1.7 the ticket prompt has no subagent rule')
})

test('runWavesIsolated - prefer-subagent AC1.6 reaches ticket and ' +
    'merge-respawn agents', async t => {
    const templateDir = mkdtempSync(join(tmpdir(), 'redeye-tpl-'))
    const projectDir = initTempGitRepo({ templateDir })
    const logDir = tmp()
    const repoName = basename(projectDir)
    const fakeGit = installMergeFailOnceGit(`${repoName}--02-second`)
    const saved = FAKE_CLAUDE_KEYS.map(key => {
        return [key, process.env[key]] as const
    })
    const originalCwd = process.cwd()
    try {
        const issuesDir = join(projectDir, 'issues')
        const logsDir = join(projectDir, '.logs')
        mkdirSync(issuesDir)
        writeFileSync(
            join(issuesDir, '01-first.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(issuesDir, '02-second.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        const tickets = scanTickets(issuesDir)
        commitAll(projectDir, 'add tickets')

        const envLog = join(logDir, 'env.log')
        const promptDir = join(logDir, 'prompts')
        mkdirSync(promptDir)
        for (const key of FAKE_CLAUDE_KEYS) delete process.env[key]
        process.env.FAKE_CLAUDE_ENV_LOG = envLog
        process.env.FAKE_CLAUDE_DELEGATE = MOCK_PASS
        process.env.FAKE_CLAUDE_PROMPT_DIR = promptDir
        process.chdir(projectDir)

        await runWavesIsolated({
            tickets,
            specBody: 'test spec',
            agentCmd: FAKE_CLAUDE,
            model: null,
            timeout: 10,
            logsDir,
            featureName: 'test-feature-prefer-subagent',
            conflictStrategy: 'respawn',
            testCmd: 'true',
            preferSubagent: 'haiku',
        })

        t.equal(tickets[0].status, 'done', 'ticket 1 is done')
        t.equal(tickets[1].status, 'done',
            'ticket 2 is done after the respawn')
        t.deepEqual(readEnvLog(envLog), ['haiku', 'haiku', 'haiku'],
            'both tickets and the respawn get the model')
        const prompts = readPrompts(promptDir)
        t.equal(prompts.length, 3, 'three prompts')
        t.ok(prompts.every(hasEveryRuleLine),
            'both ticket prompts and the merge prompt carry the rule')
    } finally {
        process.chdir(originalCwd)
        for (const [key, value] of saved) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
        fakeGit.restore()
        removeWorktreesAndRepo(projectDir)
        rmSync(logDir, { recursive: true, force: true })
        rmSync(templateDir, { recursive: true, force: true })
    }
})

// -- subagent stats tally (runWavesIsolated) --

// One main-loop `Agent` call and a result: each fake claude run
// reports `{ subagents:1, costUsd:0.25 }`
function writeOneSubagentStream (dir:string):string {
    const path = join(dir, 'stream.jsonl')
    const lines = [
        {
            type: 'assistant',
            message: {
                content: [{
                    type: 'tool_use', id: 'toolu_1', name: 'Agent', input: {},
                }],
            },
        },
        {
            type: 'result',
            subtype: 'success',
            total_cost_usd: 0.25,
            subagent_stats: { spawned: 1 },
        },
    ]
    writeFileSync(path, lines.map(l => JSON.stringify(l)).join('\n') + '\n')
    return path
}

// Runs `fn` with only `values` set among the fake claude keys,
// restoring every key afterwards
async function withFakeClaude (
    values:Record<string, string>,
    fn:() => Promise<void>
):Promise<void> {
    const saved = FAKE_CLAUDE_KEYS.map(key => {
        return [key, process.env[key]] as const
    })
    try {
        for (const key of FAKE_CLAUDE_KEYS) delete process.env[key]
        for (const [key, value] of Object.entries(values)) {
            process.env[key] = value
        }
        await fn()
    } finally {
        for (const [key, value] of saved) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
    }
}

function logsOf (calls:ReadonlyArray<DisplayCall>):string[] {
    return calls
        .filter(c => c.method === 'log')
        .map(c => String(c.args[0]))
}

test('runWavesIsolated - logs the stats line after the finish summary',
    async t => {
        const templateDir = mkdtempSync(join(tmpdir(), 'redeye-tpl-'))
        const projectDir = initTempGitRepo({ templateDir })
        const dataDir = tmp()
        const originalCwd = process.cwd()
        try {
            const issuesDir = join(projectDir, 'issues')
            mkdirSync(issuesDir)
            writeFileSync(
                join(issuesDir, '01-only.md'),
                makeTicketBody({ status: 'ready-for-agent' })
            )
            const tickets = scanTickets(issuesDir)
            commitAll(projectDir, 'add tickets')
            const { display, calls } = recordingDisplay()

            await withFakeClaude({
                FAKE_CLAUDE_STREAM: writeOneSubagentStream(dataDir),
                FAKE_CLAUDE_DELEGATE: MOCK_PASS,
            }, async () => {
                process.chdir(projectDir)
                await runWavesIsolated({
                    tickets,
                    specBody: 'test spec',
                    agentCmd: FAKE_CLAUDE,
                    model: null,
                    timeout: 10,
                    logsDir: join(projectDir, '.logs'),
                    featureName: 'test-feature-stats-line',
                    conflictStrategy: 'respawn',
                    testCmd: 'true',
                    display,
                })
            })

            t.equal(tickets[0].status, 'done', 'ticket is done')
            const logs = logsOf(calls)
            const summaryAt = logs.indexOf(
                '\n' + renderFinishSummary(tickets, 1, new Set())
            )
            t.ok(summaryAt >= 0, 'finish summary is logged')
            t.equal(
                logs[summaryAt + 1],
                renderRunStats({
                    agentRuns: 1, withCost: 1, subagents: 1, costUsd: 0.25,
                }),
                'the stats line follows the finish summary'
            )
        } finally {
            process.chdir(originalCwd)
            removeWorktreesAndRepo(projectDir)
            rmSync(dataDir, { recursive: true, force: true })
            rmSync(templateDir, { recursive: true, force: true })
        }
    }
)

test('runWavesIsolated - the stats tally counts merge respawns',
    async t => {
        const templateDir = mkdtempSync(join(tmpdir(), 'redeye-tpl-'))
        const projectDir = initTempGitRepo({ templateDir })
        const dataDir = tmp()
        const repoName = basename(projectDir)
        const fakeGit = installMergeFailOnceGit(`${repoName}--02-second`)
        const originalCwd = process.cwd()
        try {
            const issuesDir = join(projectDir, 'issues')
            mkdirSync(issuesDir)
            writeFileSync(
                join(issuesDir, '01-first.md'),
                makeTicketBody({ status: 'ready-for-agent' })
            )
            writeFileSync(
                join(issuesDir, '02-second.md'),
                makeTicketBody({ status: 'ready-for-agent' })
            )
            const tickets = scanTickets(issuesDir)
            commitAll(projectDir, 'add tickets')
            const { display, calls } = recordingDisplay()

            await withFakeClaude({
                FAKE_CLAUDE_STREAM: writeOneSubagentStream(dataDir),
                FAKE_CLAUDE_DELEGATE: MOCK_PASS,
            }, async () => {
                process.chdir(projectDir)
                await runWavesIsolated({
                    tickets,
                    specBody: 'test spec',
                    agentCmd: FAKE_CLAUDE,
                    model: null,
                    timeout: 10,
                    logsDir: join(projectDir, '.logs'),
                    featureName: 'test-feature-stats-respawn',
                    conflictStrategy: 'respawn',
                    testCmd: 'true',
                    display,
                })
            })

            t.equal(tickets[1].status, 'done',
                'ticket 2 is done after the respawn')
            const expected = renderRunStats({
                agentRuns: 3, withCost: 3, subagents: 3, costUsd: 0.75,
            })
            t.ok(expected !== null, 'a stats line is expected')
            t.ok(
                logsOf(calls).includes(expected as string),
                'both tickets and the respawn are tallied'
            )
        } finally {
            process.chdir(originalCwd)
            fakeGit.restore()
            removeWorktreesAndRepo(projectDir)
            rmSync(dataDir, { recursive: true, force: true })
            rmSync(templateDir, { recursive: true, force: true })
        }
    }
)

test('runWavesIsolated - a ticket row shows the total across attempts',
    async t => {
        const templateDir = mkdtempSync(join(tmpdir(), 'redeye-tpl-'))
        const projectDir = initTempGitRepo({ templateDir })
        const dataDir = tmp()
        const originalCwd = process.cwd()
        try {
            const issuesDir = join(projectDir, 'issues')
            const logsDir = join(projectDir, '.logs')
            mkdirSync(issuesDir)
            writeFileSync(
                join(issuesDir, '01-only.md'),
                makeTicketBody({ status: 'ready-for-agent' })
            )
            const tickets = scanTickets(issuesDir)
            commitAll(projectDir, 'add tickets')
            const { display, calls } = recordingDisplay()

            await withFakeClaude({
                FAKE_CLAUDE_STREAM: writeOneSubagentStream(dataDir),
                FAKE_CLAUDE_FAIL_ONCE: join(dataDir, 'failed-once'),
                FAKE_CLAUDE_DELEGATE: MOCK_PASS,
            }, async () => {
                process.chdir(projectDir)
                await runWavesIsolated({
                    tickets,
                    specBody: 'test spec',
                    agentCmd: FAKE_CLAUDE,
                    model: null,
                    timeout: 10,
                    logsDir,
                    featureName: 'test-feature-stats-retry',
                    conflictStrategy: 'respawn',
                    testCmd: 'true',
                    retries: 1,
                    retryDelay: 0,
                    display,
                })
            })

            t.equal(tickets[0].status, 'done',
                'ticket is done on the second attempt')
            const stats = calls
                .filter(c => c.method === 'setTicketStats')
                .filter(c => c.args[0] === 1)
                .map(c => c.args[2])
            t.deepEqual(
                stats[stats.length - 1],
                { subagents: 2, costUsd: 0.5 },
                'the last row stats are both attempts together'
            )
            t.ok(
                stats.some(s => {
                    return JSON.stringify(s) ===
                        JSON.stringify({ subagents: 2, costUsd: 0.25 })
                }),
                'the retry adds its live count to the first attempt'
            )
            const entries = parseEntries(readFileSync(
                join(projectDir, 'learnings.md'), 'utf8'
            ))
            t.equal(entries.length, 2, 'one entry per attempt')
            t.ok(
                entries.every(e => e.body.includes('Subagents: 1.')),
                'each entry records its own subagent count'
            )
        } finally {
            process.chdir(originalCwd)
            removeWorktreesAndRepo(projectDir)
            rmSync(dataDir, { recursive: true, force: true })
            rmSync(templateDir, { recursive: true, force: true })
        }
    }
)

// -- graph command --

type GraphRow = [num:number, status:string, blockedBy:string]

function graphProject (
    features:Record<string, GraphRow[]>
):string {
    const cwd = tmp()
    for (const [name, rows] of Object.entries(features)) {
        const featureDir = join(cwd, '.scratch', name)
        const issuesDir = join(featureDir, 'issues')
        mkdirSync(issuesDir, { recursive: true })
        writeFileSync(join(featureDir, 'spec.md'), `# ${name}\n`)
        for (const [num, status, blockedBy] of rows) {
            const file = `${String(num).padStart(2, '0')}-t.md`
            writeFileSync(
                join(issuesDir, file),
                `# T\n\n**Status:** ${status}\n` +
                `**Blocked by:** ${blockedBy}\n`
            )
        }
    }
    return cwd
}

const GRAPH_BASE:Record<string, GraphRow[]> = {
    'held-import-review': [
        [1, 'ready-for-agent', 'newsletter-audit 16'],
        [2, 'ready-for-agent', '01'],
    ],
    'newsletter-audit': [[16, 'ready-for-agent', 'None']],
    analytics: [[1, 'ready-for-agent', 'None']],
}

// A feature whose every ticket is done, so its progress.md marks
// the spec complete and the picker and recursive scan skip it.
function markFinished (cwd:string, name:string):void {
    const featureDir = join(cwd, '.scratch', name)
    const issuesDir = join(featureDir, 'issues')
    const data = generateProgress(
        name, scanTickets(issuesDir, name)
    )
    checkTicket(data, 1, { branch: 'b', exitCode: 0, done: true })
    writeProgress(join(featureDir, 'progress.md'), data)
}

test('graph - lists the waiting feature and its blocker',
    async t => {
        const cwd = graphProject(GRAPH_BASE)
        try {
            const { code, stdout } = await spawnCli(
                ['graph'], { cwd }
            )
            t.equal(code, 0, 'exits 0')
            t.ok(stdout.includes('held-import-review/01'),
                'names the waiting ticket')
            t.ok(stdout.includes('newsletter-audit/16'),
                'names the blocker')
            const waiting = stdout.split('\n')
                .filter(l => l.startsWith('held-import-review'))
            t.equal(waiting.length, 1,
                'one line starts with the waiting feature')
            const others = stdout.split('\n').filter(l =>
                l.startsWith('newsletter-audit') ||
                l.startsWith('analytics'))
            t.equal(others.length, 0,
                'unblocked features get no column-0 line')
        } finally {
            rmSync(cwd, { recursive: true, force: true })
        }
    }
)

test('graph --spec - shows the named feature and what it waits on',
    async t => {
        const cwd = graphProject(GRAPH_BASE)
        try {
            const held = await spawnCli(
                ['graph', '--spec', 'held-import-review'], { cwd }
            )
            t.equal(held.code, 0, 'exits 0 for a waiting feature')
            t.ok(held.stdout.includes('held-import-review/01'),
                'shows the waiting ticket')
            t.ok(!held.stdout.includes('analytics'),
                'omits unrelated features')

            const solo = await spawnCli(
                ['graph', '--spec', 'analytics'], { cwd }
            )
            t.equal(solo.code, 0, 'exits 0 for an unblocked feature')
            t.ok(solo.stdout.includes('analytics'),
                'shows the named feature')
            t.ok(!solo.stdout.includes('held-import-review'),
                'omits the feature that waits on it')
            t.ok(!solo.stdout.includes('newsletter-audit/'),
                'omits features it does not wait on')
        } finally {
            rmSync(cwd, { recursive: true, force: true })
        }
    }
)

test('graph --spec - a nested feature is named by its path',
    async t => {
        const cwd = graphProject({
            ...GRAPH_BASE,
            'rollout/billing': [
                [1, 'ready-for-agent', 'newsletter-audit 16'],
            ],
        })
        try {
            const { code, stdout } = await spawnCli(
                ['graph', '--spec', 'rollout/billing'], { cwd }
            )
            t.equal(code, 0, 'exits 0')
            t.ok(stdout.includes('rollout/billing/01'),
                'names the nested ticket')
            t.ok(stdout.includes('newsletter-audit/16'),
                'names the blocker')
        } finally {
            rmSync(cwd, { recursive: true, force: true })
        }
    }
)

test('graph - a Run together hint names a nested feature the picker lacks',
    async t => {
        const cwd = graphProject({
            launch: [[1, 'ready-for-agent', 'rollout/billing 01']],
            'newsletter-audit': [[16, 'ready-for-agent', 'None']],
            'rollout/billing': [
                [1, 'ready-for-agent', 'newsletter-audit 16'],
            ],
        })
        try {
            const { code, stdout } = await spawnCli(
                ['graph'], { cwd, closeStdin: false }
            )
            t.equal(code, 0, 'exits 0 without opening the picker')
            const line = stdout.split('\n')
                .find(l => l.includes('Run together:')) ?? ''
            t.ok(line.includes('rollout/billing'),
                'the Run together line names the nested feature')
            const hint = line.slice(line.lastIndexOf('(') + 1)
            t.ok(hint.includes('rollout/billing'),
                'the parenthetical names the feature the picker lacks')
            t.ok(!hint.includes('launch'),
                'the parenthetical omits features the picker lists')
        } finally {
            rmSync(cwd, { recursive: true, force: true })
        }
    }
)

test('graph --spec - a complete feature is still named explicitly',
    async t => {
        const cwd = graphProject({
            ...GRAPH_BASE,
            finished: [[1, 'ready-for-agent', 'newsletter-audit 16']],
        })
        try {
            markFinished(cwd, 'finished')
            const listed = findFeatureDirs(cwd).map(f => f.name)
            t.ok(!listed.includes('finished'),
                'the complete feature is hidden from discovery')

            const { code, stdout } = await spawnCli(
                ['graph', '--spec', 'finished'], { cwd }
            )
            t.equal(code, 0, 'exits 0')
            t.ok(stdout.includes('finished/01'),
                'shows the named complete feature')
        } finally {
            rmSync(cwd, { recursive: true, force: true })
        }
    }
)

test('graph --spec - an unknown feature exits 2 without a picker',
    async t => {
        const cwd = graphProject(GRAPH_BASE)
        try {
            const { code, stderr, stdout } = await spawnCli(
                ['graph', '--spec', 'nope'], { cwd }
            )
            t.equal(code, 2, 'exits 2')
            t.ok(stderr.includes('nope'), 'names the missing feature')
            t.equal(stdout, '', 'prints nothing to stdout')
        } finally {
            rmSync(cwd, { recursive: true, force: true })
        }
    }
)

test('graph - a repeated --spec exits 2 with no stack trace',
    async t => {
        const cwd = graphProject(GRAPH_BASE)
        try {
            const { code, stderr } = await spawnCli(
                ['graph', '--spec', 'a', '--spec', 'b'], { cwd }
            )
            t.equal(code, 2, 'exits 2 for a runtime error')
            t.ok(stderr.length > 0, 'explains on stderr')
            t.ok(!/^\s+at /m.test(stderr), 'prints no stack frames')
        } finally {
            rmSync(cwd, { recursive: true, force: true })
        }
    }
)

test('graph - exits 2 with no features to show',
    async t => {
        const bare = tmp()
        const complete = graphProject({
            finished: [[1, 'ready-for-agent', 'None']],
        })
        try {
            const none = await spawnCli(['graph'], { cwd: bare })
            t.equal(none.code, 2, 'no .scratch exits 2')
            t.ok(none.stderr.length > 0, 'explains on stderr')
            t.ok(none.stderr.includes('.scratch'),
                'stderr mentions .scratch')

            markFinished(complete, 'finished')
            const done = await spawnCli(
                ['graph'], { cwd: complete }
            )
            t.equal(done.code, 2,
                'a project with only complete features exits 2')
        } finally {
            rmSync(bare, { recursive: true, force: true })
            rmSync(complete, { recursive: true, force: true })
        }
    }
)

test('graph - read-only, git-free, no provider or branch output',
    async t => {
        const cwd = graphProject(GRAPH_BASE)
        try {
            const before = readdirSync(cwd, { recursive: true }).sort()
            const { code, stdout, stderr } = await spawnCli(
                ['graph'], { cwd }
            )
            const after = readdirSync(cwd, { recursive: true }).sort()
            t.deepEqual(after, before, 'writes no files')
            t.equal(code, 0, 'exits 0 outside a git repo')
            const all = stdout + stderr
            t.ok(!all.includes('Provider'), 'no provider preflight line')
            t.ok(!all.includes('redeye--'),
                'no integration branch name')
        } finally {
            rmSync(cwd, { recursive: true, force: true })
        }
    }
)

// --- .redeye.json config loading tests ---

test('CLI subprocess - invalid .redeye.json exits 2 with ' +
    'no branch', async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(projectDir, '.redeye.json'),
            '{ not valid json'
        )
        commitAll(projectDir, 'add tickets and config')

        const { code, stderr } = await spawnCli([
            MOCK_AGENT, '--spec', FEAT,
        ], { cwd: projectDir })

        t.equal(code, 2, 'exits 2')
        t.ok(
            !hasStackLine(stderr),
            'no stack trace'
        )
        t.equal(
            integrationBranches(projectDir), '',
            'no integration branch created'
        )
        t.equal(
            headBranch(projectDir), 'main',
            'still on main'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

test('CLI subprocess - .redeye.json role with unsupported ' +
    'flag exits 2 with no branch', async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(projectDir, '.redeye.json'),
            JSON.stringify({
                adversarial: {
                    implement: 'claude --timeout 60',
                    review: 'pi',
                },
            })
        )
        commitAll(projectDir, 'add tickets and config')

        const { code, stderr } = await spawnCli([
            MOCK_AGENT, '--spec', FEAT,
        ], { cwd: projectDir })

        t.equal(code, 2, 'exits 2')
        t.ok(
            !hasStackLine(stderr),
            'no stack trace'
        )
        t.equal(
            integrationBranches(projectDir), '',
            'no integration branch created'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

test('CLI subprocess - .redeye.json with pi --max-turns ' +
    '40 passes --dry-run', async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(projectDir, '.redeye.json'),
            JSON.stringify({
                adversarial: {
                    implement: 'claude',
                    review: 'pi --max-turns 40',
                },
            })
        )
        commitAll(projectDir, 'add tickets and config')

        const { code } = await spawnCli([
            MOCK_AGENT, '--spec', FEAT, '--dry-run',
        ], { cwd: projectDir })

        t.equal(code, 0, 'exits 0')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

test('CLI subprocess - --dry-run shows adversarial config ' +
    'when present', async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(projectDir, '.redeye.json'),
            JSON.stringify({
                adversarial: {
                    implement: 'claude -m opus --effort high',
                    review: 'pi -m gpt4',
                    maxRounds: 5,
                    minRounds: 2,
                },
            })
        )
        commitAll(projectDir, 'add tickets and config')

        const { code, stdout } = await spawnCli([
            MOCK_AGENT, '--spec', FEAT, '--dry-run',
        ], { cwd: projectDir })

        t.equal(code, 0, 'exits 0')
        t.ok(
            stdout.includes('claude -m opus --effort high'),
            'stdout contains implement role string',
        )
        t.ok(
            stdout.includes('pi -m gpt4'),
            'stdout contains review role string',
        )
        t.ok(
            stdout.includes('5'),
            'stdout contains maxRounds value',
        )
        t.ok(
            stdout.includes('2'),
            'stdout contains minRounds value',
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

test('CLI subprocess - --dry-run without adversarial key ' +
    'does not show review config', async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')

        const { code, stdout } = await spawnCli([
            MOCK_AGENT, '--spec', FEAT, '--dry-run',
        ], { cwd: projectDir })

        t.equal(code, 0, 'exits 0')
        t.ok(
            !stdout.includes('Implement:'),
            'no implement line without adversarial config',
        )
        t.ok(
            !stdout.includes('maxRounds'),
            'no maxRounds without adversarial config',
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

// --- US-004: bare redeye uses implement role ---

test('CLI subprocess - bare redeye with adversarial config ' +
    'uses implement provider in --dry-run', async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(projectDir, '.redeye.json'),
            JSON.stringify({
                adversarial: {
                    implement: 'claude -m opus',
                    review: 'pi -m gpt4',
                },
            })
        )
        commitAll(projectDir, 'add tickets and config')

        const { code, stdout } = await spawnCli([
            '--spec', FEAT, '--dry-run',
        ], { cwd: projectDir })

        t.equal(code, 0, 'exits 0')
        t.ok(
            stdout.includes('claude'),
            'provider line shows implement provider',
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

test('CLI subprocess - CLI provider overrides implement ' +
    'in --dry-run', async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(projectDir, '.redeye.json'),
            JSON.stringify({
                adversarial: {
                    implement: 'claude -m opus',
                    review: 'pi -m gpt4',
                },
            })
        )
        commitAll(projectDir, 'add tickets and config')

        const { code, stdout } = await spawnCli([
            MOCK_AGENT, '--spec', FEAT, '--dry-run',
        ], { cwd: projectDir })

        t.equal(code, 0, 'exits 0')
        t.ok(
            stdout.includes('overrides implement'),
            'stdout says the CLI provider overrides implement',
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

test('CLI subprocess - no config and no provider exits 1 ' +
    'with help text', async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')

        const { code, stderr } = await spawnCli([
            '--spec', FEAT,
        ], { cwd: projectDir })

        t.equal(code, 1, 'exits 1')
        t.ok(
            stderr.includes('provider') ||
            stderr.includes('command'),
            'stderr mentions provider or command',
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

// --- US-006: Preflight both roles and warn on same model ---

test('CLI subprocess - missing review executable exits 2 ' +
    'before any branch', async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(projectDir, '.redeye.json'),
            JSON.stringify({
                adversarial: {
                    implement: MOCK_AGENT,
                    review: 'redeye-no-such-reviewer',
                },
            })
        )
        commitAll(projectDir, 'add tickets and config')

        const { code, stderr } = await spawnCli([
            '--spec', FEAT,
        ], { cwd: projectDir })

        t.equal(code, 2, 'exits 2')
        t.ok(
            stderr.includes('redeye-no-such-reviewer'),
            'stderr names the missing review provider'
        )
        t.equal(
            integrationBranches(projectDir), '',
            'no integration branch created'
        )
        t.equal(
            headBranch(projectDir), 'main',
            'still on main'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

test('CLI subprocess - same provider and model warns ' +
    'and continues', async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(projectDir, '.redeye.json'),
            JSON.stringify({
                adversarial: {
                    implement: 'claude -m opus',
                    review: 'claude -m opus',
                },
            })
        )
        commitAll(projectDir, 'add tickets and config')

        const { code, stdout, stderr } = await spawnCli([
            '--spec', FEAT, '--dry-run',
        ], { cwd: projectDir })

        t.equal(code, 0, 'exits 0 (run continues)')
        const all = stdout + stderr
        t.ok(
            all.includes('same model'),
            'warns about same model'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

test('CLI subprocess - different providers no same-model ' +
    'warning', async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(projectDir, '.redeye.json'),
            JSON.stringify({
                adversarial: {
                    implement: 'claude -m opus',
                    review: 'claude -m sonnet',
                },
            })
        )
        commitAll(projectDir, 'add tickets and config')

        const { code, stdout, stderr } = await spawnCli([
            '--spec', FEAT, '--dry-run',
        ], { cwd: projectDir })

        t.equal(code, 0, 'exits 0')
        const all = stdout + stderr
        t.ok(
            !all.includes('same model'),
            'no same-model warning'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

test('CLI subprocess - in-place path with adversarial ' +
    'logs loop skipped', async t => {
    const projectDir = tmp()
    try {
        const { issuesDir } = scratchDirs(projectDir)
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(projectDir, '.redeye.json'),
            JSON.stringify({
                adversarial: {
                    implement: 'claude -m opus',
                    // The review provider is preflighted, so use
                    // the fake pi, not whatever is on the host PATH
                    review: `${FAKE_PI} -m gpt4`,
                },
            })
        )

        const { code, stdout, stderr } = await spawnCli([
            MOCK_AGENT,
            '--spec', FEAT,
            '--timeout', '10',
        ], { cwd: projectDir })

        t.equal(code, 0, 'exits 0')
        const all = stdout + stderr
        t.ok(
            all.includes('skipped'),
            'mentions the loop is skipped'
        )
    } finally {
        rmSync(projectDir, { recursive: true, force: true })
    }
})

// -- continue-branch tests (US-003) --

const FAKE_PI = join(
    process.cwd(), 'test', 'fake-pi', 'pi'
)
const MOCK_CONTINUE = join(
    process.cwd(), 'test', 'mock-agent-continue.js'
)
const FAKE_PI_KEYS = [
    'FAKE_PI_RECORD_DIR', 'FAKE_PI_RESPONSES',
    'FAKE_PI_COUNTER', 'FAKE_PI_DELEGATE', 'FAKE_PI_ARGV_LOG',
] as const

function readPiRecords (
    dir:string
):Array<{ prompt:string }> {
    return readdirSync(dir)
        .filter(f => f.endsWith('.json'))
        .sort()
        .map(f => JSON.parse(
            readFileSync(join(dir, f), 'utf8')
        ))
}

test('a retry continues the previous attempt\'s branch',
    async t => {
        const templateDir = mkdtempSync(
            join(tmpdir(), 'redeye-tpl-')
        )
        const projectDir = initTempGitRepo({ templateDir })
        const piRecDir = mkdtempSync(
            join(tmpdir(), 'redeye-pirec-')
        )
        try {
            const issuesDir = join(projectDir, 'issues')
            const logsDir = join(projectDir, '.logs')
            mkdirSync(issuesDir)

            writeFileSync(
                join(issuesDir, '01-cont.md'),
                makeTicketBody({ status: 'ready-for-agent' })
            )
            const tickets = scanTickets(issuesDir)
            commitAll(projectDir, 'add tickets')

            const originalCwd = process.cwd()
            process.chdir(projectDir)
            const saved = FAKE_PI_KEYS.map(
                k => [k, process.env[k]] as const
            )
            for (const key of FAKE_PI_KEYS) {
                delete process.env[key]
            }
            process.env.FAKE_PI_DELEGATE = MOCK_CONTINUE
            process.env.FAKE_PI_RECORD_DIR = piRecDir

            try {
            // pass.txt does not exist on the first
            // attempt, so the test command fails;
            // the retry continues the branch where
            // mock-agent-continue sees progress.txt
            // and creates pass.txt, so the test passes
                const result = await runWavesIsolated({
                    tickets,
                    specBody: 'test spec',
                    agentCmd: FAKE_PI,
                    model: null,
                    timeout: 15,
                    logsDir,
                    featureName: 'cont',
                    conflictStrategy: 'respawn',
                    testCmd: 'test -f pass.txt',
                    retries: 1,
                    retryDelay: 0,
                    display: recordingDisplay().display,
                })

                t.equal(
                    result.allDone, true,
                    'run done after retry'
                )
                t.equal(
                    tickets[0].status, 'done',
                    'ticket is done'
                )

                const progressContent = readFileSync(
                    join(projectDir, 'progress.txt'),
                    'utf8'
                )
                t.ok(
                    progressContent.includes('seen'),
                    'progress.txt has seen from the ' +
                'second attempt'
                )

                const records = readPiRecords(piRecDir)
                t.equal(records.length, 2,
                    'two pi invocations')
                const attempt2Prompt = records[1].prompt
                t.ok(
                    attempt2Prompt.includes(
                        CONTINUE_RULE
                    ),
                    'attempt 2 prompt includes ' +
                'CONTINUE_RULE'
                )
                t.ok(
                    !records[0].prompt.includes(
                        CONTINUE_RULE
                    ),
                    'attempt 1 prompt does not include ' +
                'CONTINUE_RULE'
                )
            } finally {
                process.chdir(originalCwd)
                for (const [k, v] of saved) {
                    if (v === undefined) {
                        delete process.env[k]
                    } else {
                        process.env[k] = v
                    }
                }
            }
        } finally {
            removeWorktreesAndRepo(projectDir)
            rmSync(templateDir, {
                recursive: true, force: true,
            })
            rmSync(piRecDir, {
                recursive: true, force: true,
            })
        }
    })

test('a new run continues a leftover branch',
    async t => {
        const templateDir = mkdtempSync(
            join(tmpdir(), 'redeye-tpl-')
        )
        const projectDir = initTempGitRepo({ templateDir })
        const piRecDir = mkdtempSync(
            join(tmpdir(), 'redeye-pirec-')
        )
        try {
            const issuesDir = join(projectDir, 'issues')
            const logsDir = join(projectDir, '.logs')
            mkdirSync(issuesDir)

            writeFileSync(
                join(issuesDir, '01-cont.md'),
                makeTicketBody({ status: 'ready-for-agent' })
            )
            let tickets = scanTickets(issuesDir)
            commitAll(projectDir, 'add tickets')

            const originalCwd = process.cwd()
            process.chdir(projectDir)
            const saved = FAKE_PI_KEYS.map(
                k => [k, process.env[k]] as const
            )
            for (const key of FAKE_PI_KEYS) {
                delete process.env[key]
            }
            process.env.FAKE_PI_DELEGATE = MOCK_CONTINUE
            process.env.FAKE_PI_RECORD_DIR = piRecDir

            try {
            // First run: retries 0, test fails
            // (no pass.txt), ticket stays unfinished
                await runWavesIsolated({
                    tickets,
                    specBody: 'test spec',
                    agentCmd: FAKE_PI,
                    model: null,
                    timeout: 15,
                    logsDir,
                    featureName: 'cont2',
                    conflictStrategy: 'respawn',
                    testCmd: 'test -f pass.txt',
                    retries: 0,
                    retryDelay: 0,
                    display: recordingDisplay().display,
                })

                t.equal(
                    tickets[0].status, 'ready-for-agent',
                    'ticket unfinished after first run'
                )

                // Reset ticket status for second run
                writeFileSync(
                    join(issuesDir, '01-cont.md'),
                    makeTicketBody({
                        status: 'ready-for-agent',
                    })
                )
                tickets = scanTickets(issuesDir)
                commitAll(projectDir, 'ticket status reset')

                // Second run: mock sees progress.txt,
                // creates pass.txt, test passes
                const result = await runWavesIsolated({
                    tickets,
                    specBody: 'test spec',
                    agentCmd: FAKE_PI,
                    model: null,
                    timeout: 15,
                    logsDir,
                    featureName: 'cont2',
                    conflictStrategy: 'respawn',
                    testCmd: 'test -f pass.txt',
                    retries: 0,
                    retryDelay: 0,
                    display: recordingDisplay().display,
                })

                t.equal(
                    result.allDone, true,
                    'second run completes'
                )

                const progressContent = readFileSync(
                    join(projectDir, 'progress.txt'),
                    'utf8'
                )
                t.ok(
                    progressContent.includes('seen'),
                    'progress.txt has seen from second run'
                )
            } finally {
                process.chdir(originalCwd)
                for (const [k, v] of saved) {
                    if (v === undefined) {
                        delete process.env[k]
                    } else {
                        process.env[k] = v
                    }
                }
            }
        } finally {
            removeWorktreesAndRepo(projectDir)
            rmSync(templateDir, {
                recursive: true, force: true,
            })
            rmSync(piRecDir, {
                recursive: true, force: true,
            })
        }
    })

const MOCK_PI_ERROR = join(
    process.cwd(), 'test', 'mock-agent-pi-error.js'
)

test('a provider error keeps the ticket branch',
    async t => {
        const templateDir = mkdtempSync(
            join(tmpdir(), 'redeye-tpl-')
        )
        const projectDir = initTempGitRepo({ templateDir })
        execSync(
            'git branch -M main',
            { cwd: projectDir }
        )
        const piRecDir = mkdtempSync(
            join(tmpdir(), 'redeye-pirec-')
        )
        try {
            const issuesDir = join(projectDir, 'issues')
            const logsDir = join(projectDir, '.logs')
            mkdirSync(issuesDir)

            writeFileSync(
                join(issuesDir, '01-perr.md'),
                makeTicketBody({
                    status: 'ready-for-agent',
                })
            )
            const tickets = scanTickets(issuesDir)
            commitAll(projectDir, 'add tickets')

            const branchName = basename(projectDir) +
                '--01-perr'
            execSync(
                `git checkout -b ${branchName}`,
                { cwd: projectDir, env: GIT_ENV }
            )
            writeFileSync(
                join(projectDir, 'earlier-work.txt'),
                'from prior run'
            )
            commitAll(projectDir, 'earlier work')
            const priorHead = execSync(
                'git rev-parse HEAD',
                { cwd: projectDir }
            ).toString().trim()
            const priorShow = execSync(
                `git show ${branchName}:earlier-work.txt`,
                { cwd: projectDir }
            ).toString()
            execSync(
                'git checkout main',
                { cwd: projectDir, env: GIT_ENV }
            )

            const originalCwd = process.cwd()
            process.chdir(projectDir)
            const saved = FAKE_PI_KEYS.map(
                k => [k, process.env[k]] as const
            )
            for (const key of FAKE_PI_KEYS) {
                delete process.env[key]
            }
            process.env.FAKE_PI_DELEGATE = MOCK_PI_ERROR
            process.env.FAKE_PI_RECORD_DIR = piRecDir

            try {
                const result = await runWavesIsolated({
                    tickets,
                    specBody: 'test spec',
                    agentCmd: FAKE_PI,
                    model: null,
                    timeout: 15,
                    logsDir,
                    featureName: 'perr',
                    conflictStrategy: 'respawn',
                    testCmd: 'true',
                    retries: 2,
                    retryDelay: 0,
                    display: recordingDisplay().display,
                })

                t.equal(
                    result.allDone, false,
                    'run is not done (exit 1)'
                )

                const records = readPiRecords(piRecDir)
                t.equal(
                    records.length, 1,
                    'exactly one invocation (no retry)'
                )

                const isAncestor = (() => {
                    try {
                        execSync(
                            'git merge-base ' +
                            '--is-ancestor ' +
                            `${priorHead} ${branchName}`,
                            { cwd: projectDir }
                        )
                        return true
                    } catch {
                        return false
                    }
                })()
                t.ok(
                    isAncestor,
                    'prior head is ancestor of branch'
                )

                const fileContent = execSync(
                    'git show ' +
                    `${branchName}:earlier-work.txt`,
                    { cwd: projectDir }
                ).toString()
                t.equal(
                    fileContent, priorShow,
                    'earlier work preserved on branch'
                )

                t.equal(
                    tickets[0].status,
                    'ready-for-agent',
                    'ticket status unchanged'
                )
            } finally {
                process.chdir(originalCwd)
                for (const [k, v] of saved) {
                    if (v === undefined) {
                        delete process.env[k]
                    } else {
                        process.env[k] = v
                    }
                }
            }
        } finally {
            removeWorktreesAndRepo(projectDir)
            rmSync(templateDir, {
                recursive: true, force: true,
            })
            rmSync(piRecDir, {
                recursive: true, force: true,
            })
        }
    })

test('a provider error stops the run',
    async t => {
        const templateDir = mkdtempSync(
            join(tmpdir(), 'redeye-tpl-')
        )
        const projectDir = initTempGitRepo({ templateDir })
        execSync(
            'git branch -M main',
            { cwd: projectDir }
        )
        const piRecDir = mkdtempSync(
            join(tmpdir(), 'redeye-pirec-')
        )
        try {
            const issuesDir = join(projectDir, 'issues')
            const logsDir = join(projectDir, '.logs')
            mkdirSync(issuesDir)

            writeFileSync(
                join(issuesDir, '01-first.md'),
                makeTicketBody({
                    status: 'ready-for-agent',
                })
            )
            writeFileSync(
                join(issuesDir, '02-second.md'),
                makeTicketBody({
                    status: 'ready-for-agent',
                })
            )
            const tickets = scanTickets(issuesDir)
            commitAll(projectDir, 'add tickets')

            const originalCwd = process.cwd()
            process.chdir(projectDir)
            const saved = FAKE_PI_KEYS.map(
                k => [k, process.env[k]] as const
            )
            for (const key of FAKE_PI_KEYS) {
                delete process.env[key]
            }
            process.env.FAKE_PI_DELEGATE = MOCK_PI_ERROR
            process.env.FAKE_PI_RECORD_DIR = piRecDir

            try {
                const result = await runWavesIsolated({
                    tickets,
                    specBody: 'test spec',
                    agentCmd: FAKE_PI,
                    model: 'bad-model',
                    timeout: 15,
                    logsDir,
                    featureName: 'stop-run',
                    conflictStrategy: 'respawn',
                    testCmd: 'true',
                    retries: 2,
                    retryDelay: 0,
                    concurrency: 1,
                    display: recordingDisplay().display,
                })

                t.equal(
                    result.allDone, false,
                    'run is not done'
                )

                const records = readPiRecords(piRecDir)
                t.equal(
                    records.length, 1,
                    'exactly one invocation ' +
                    '(second ticket skipped)'
                )

                t.equal(
                    tickets[0].status,
                    'ready-for-agent',
                    'ticket 1 status unchanged'
                )
                t.equal(
                    tickets[1].status,
                    'ready-for-agent',
                    'ticket 2 status unchanged'
                )
            } finally {
                process.chdir(originalCwd)
                for (const [k, v] of saved) {
                    if (v === undefined) {
                        delete process.env[k]
                    } else {
                        process.env[k] = v
                    }
                }
            }
        } finally {
            removeWorktreesAndRepo(projectDir)
            rmSync(templateDir, {
                recursive: true, force: true,
            })
            rmSync(piRecDir, {
                recursive: true, force: true,
            })
        }
    })

test('a branch already merged into base starts fresh',
    async t => {
        const templateDir = mkdtempSync(
            join(tmpdir(), 'redeye-tpl-')
        )
        const projectDir = initTempGitRepo({ templateDir })
        const piRecDir = mkdtempSync(
            join(tmpdir(), 'redeye-pirec-')
        )
        try {
            const issuesDir = join(projectDir, 'issues')
            const logsDir = join(projectDir, '.logs')
            mkdirSync(issuesDir)

            writeFileSync(
                join(issuesDir, '01-cont.md'),
                makeTicketBody({ status: 'ready-for-agent' })
            )
            const tickets = scanTickets(issuesDir)
            commitAll(projectDir, 'add tickets')

            // Create a ticket branch that points at the
            // current base head (no commits ahead), as if
            // a prior run was fully merged
            const repoName = basename(projectDir)
            const branchName =
            `${repoName}--01-cont`
            execSync(
            `git branch ${branchName}`,
            { cwd: projectDir }
            )

            const originalCwd = process.cwd()
            process.chdir(projectDir)
            const saved = FAKE_PI_KEYS.map(
                k => [k, process.env[k]] as const
            )
            for (const key of FAKE_PI_KEYS) {
                delete process.env[key]
            }
            process.env.FAKE_PI_DELEGATE = MOCK_CONTINUE
            process.env.FAKE_PI_RECORD_DIR = piRecDir

            try {
                const result = await runWavesIsolated({
                    tickets,
                    specBody: 'test spec',
                    agentCmd: FAKE_PI,
                    model: null,
                    timeout: 15,
                    logsDir,
                    featureName: 'cont3',
                    conflictStrategy: 'respawn',
                    testCmd: 'true',
                    retries: 0,
                    retryDelay: 0,
                    display: recordingDisplay().display,
                })

                t.equal(result.allDone, true, 'run done')

                const records = readPiRecords(piRecDir)
                t.equal(records.length, 1,
                    'one pi invocation')
                t.ok(
                    !records[0].prompt.includes(
                        CONTINUE_RULE
                    ),
                    'prompt does not include ' +
                'CONTINUE_RULE for a branch at base'
                )
            } finally {
                process.chdir(originalCwd)
                for (const [k, v] of saved) {
                    if (v === undefined) {
                        delete process.env[k]
                    } else {
                        process.env[k] = v
                    }
                }
            }
        } finally {
            removeWorktreesAndRepo(projectDir)
            rmSync(templateDir, {
                recursive: true, force: true,
            })
            rmSync(piRecDir, {
                recursive: true, force: true,
            })
        }
    })

// -- US-002: Execute and merge a Hermes ticket through the
// built CLI --

test('CLI subprocess - US-002: fake hermes executes a ' +
    'ticket, passes test gate, merges and exits 0',
async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    const recordDir = tmp()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')

        const argvLog = join(recordDir, 'argv.log')
        const logsDir = join(
            projectDir, '.scratch', FEAT, 'logs'
        )

        const { code, stderr } = await spawnCli([
            FAKE_HERMES,
            '--spec', FEAT,
            '--concurrency', '1',
            '--timeout', '30',
            '--retries', '0',
            '--no-review',
            '--test-cmd', 'ls hermes-change-*.txt',
        ], {
            cwd: projectDir,
            env: fakeHermesEnv({
                FAKE_HERMES_ARGV_LOG: argvLog,
            }),
        })

        t.equal(code, 0,
            `exit 0 (stderr: ${stderr.slice(0, 200)})`)

        // AC: ticket marked done
        const ticket = readFileSync(
            join(issuesDir, '01-task.md'), 'utf8'
        )
        t.ok(
            ticket.includes('**Status:** done'),
            'ticket marked done'
        )

        // AC: merged file content
        const gitLog = gitOut(projectDir, [
            'log', '--oneline',
        ])
        t.ok(
            gitLog.includes('hermes agent change'),
            'hermes commit merged into base'
        )

        // AC: the hermes change file is on the base branch
        const files = readdirSync(projectDir)
            .filter(f => f.startsWith('hermes-change-'))
        t.equal(files.length, 1,
            'exactly one hermes change file merged')

        // AC: test gate ran and passed
        const testLogs = existsSync(logsDir) ?
            readdirSync(logsDir)
                .filter(f => f.endsWith('.test.log')) :
            []
        t.equal(testLogs.length, 1,
            'test log written (gate ran)')
        const testLog = readFileSync(
            join(logsDir, testLogs[0]), 'utf8'
        )
        t.ok(
            testLog.includes('hermes-change-'),
            'test log shows the hermes change file'
        )

        // AC: exactly one agent turn
        t.ok(existsSync(argvLog), 'argv log exists')
        const turns = readFileSync(argvLog, 'utf8')
            .trim().split('\n').filter(Boolean)
        t.equal(turns.length, 1,
            'exactly one hermes agent turn ran')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(recordDir, {
            recursive: true, force: true,
        })
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

// -- US-003: Guard the non-interactive Hermes launch contract --

const HERMES_REQUIRED_PREFIX = [
    '--yolo', 'chat', '--query-file', '-', '--quiet',
]

test('CLI subprocess - US-003: hermes argv begins with ' +
    '--yolo chat --query-file - --quiet',
async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    const recordDir = tmp()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')

        const argvLog = join(recordDir, 'argv.log')

        const { code, stderr } = await spawnCli([
            FAKE_HERMES,
            '--spec', FEAT,
            '--concurrency', '1',
            '--timeout', '30',
            '--retries', '0',
            '--no-review',
            '--test-cmd', 'ls hermes-change-*.txt',
        ], {
            cwd: projectDir,
            env: fakeHermesEnv({
                FAKE_HERMES_ARGV_LOG: argvLog,
            }),
        })

        t.equal(code, 0,
            `exit 0 (stderr: ${stderr.slice(0, 200)})`)
        t.ok(existsSync(argvLog), 'argv log exists')

        const argv:string[] = JSON.parse(
            readFileSync(argvLog, 'utf8')
                .trim().split('\n')[0]
        )
        const prefix = argv.slice(
            0, HERMES_REQUIRED_PREFIX.length
        )
        t.deepEqual(prefix, HERMES_REQUIRED_PREFIX,
            'argv begins --yolo chat --query-file - --quiet')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(recordDir, {
            recursive: true, force: true,
        })
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

// -- US-004: Deliver the complete ticket prompt once
//            through stdin --

const SPEC_MARKER_004 = 'US004-SPEC-UNIQUE-7f3a2e'
const TICKET_MARKER_004 = 'US004-TICKET-UNIQUE-9b1c4d'

test('CLI subprocess - US-004: hermes receives the ' +
    'complete ticket prompt on stdin',
async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    const recordDir = tmp()
    try {
        const specPath = join(
            projectDir, '.scratch', FEAT, 'spec.md'
        )
        writeFileSync(
            specPath,
            `# Test spec\n\n${SPEC_MARKER_004}\n`
        )
        writeFileSync(
            join(issuesDir, '01-task.md'),
            '# Test ticket\n\n' +
            `${TICKET_MARKER_004}\n\n` +
            '**Status:** ready-for-agent\n'
        )
        commitAll(projectDir, 'add tickets')

        const argvLog = join(recordDir, 'argv.log')
        const stdinLog = join(recordDir, 'stdin.log')

        const { code, stderr } = await spawnCli([
            FAKE_HERMES,
            '--spec', FEAT,
            '--concurrency', '1',
            '--timeout', '30',
            '--retries', '0',
            '--no-review',
            '--test-cmd', 'ls hermes-change-*.txt',
        ], {
            cwd: projectDir,
            env: fakeHermesEnv({
                FAKE_HERMES_ARGV_LOG: argvLog,
                FAKE_HERMES_STDIN_LOG: stdinLog,
            }),
        })

        t.equal(code, 0,
            `exit 0 (stderr: ${stderr.slice(0, 200)})`)

        // AC: stdin was captured (EOF was observed)
        t.ok(existsSync(stdinLog),
            'stdin log exists (EOF observed)')
        const stdin = readFileSync(stdinLog, 'utf8')

        // AC: stdin includes spec context
        t.ok(stdin.includes('---- SPEC CONTEXT ----'),
            'stdin contains spec context section')
        t.ok(stdin.includes(SPEC_MARKER_004),
            'stdin contains spec fixture marker')

        // AC: stdin includes ticket body
        t.ok(stdin.includes('---- TICKET ----'),
            'stdin contains ticket section')
        t.ok(stdin.includes(TICKET_MARKER_004),
            'stdin contains ticket fixture marker')

        // AC: stdin includes agent instructions
        t.ok(
            stdin.includes('---- AGENT INSTRUCTIONS ----'),
            'stdin contains agent instructions section'
        )

        // AC: each fixture marker occurs exactly once
        const specCount = stdin.split(SPEC_MARKER_004)
            .length - 1
        t.equal(specCount, 1,
            'spec marker occurs exactly once')
        const ticketCount = stdin.split(
            TICKET_MARKER_004
        ).length - 1
        t.equal(ticketCount, 1,
            'ticket marker occurs exactly once')

        // AC: prompt content is absent from argv
        t.ok(existsSync(argvLog), 'argv log exists')
        const argv:string[] = JSON.parse(
            readFileSync(argvLog, 'utf8')
                .trim().split('\n')[0]
        )
        const argvStr = argv.join(' ')
        t.ok(
            !argvStr.includes(SPEC_MARKER_004),
            'spec marker absent from argv'
        )
        t.ok(
            !argvStr.includes(TICKET_MARKER_004),
            'ticket marker absent from argv'
        )
        t.ok(
            !argvStr.includes('AGENT INSTRUCTIONS'),
            'prompt text absent from argv'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(recordDir, {
            recursive: true, force: true,
        })
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

// -- US-005: Preserve multiline Markdown and special
//            characters --

const SPEC_MD_005 =
    '# Spec with special characters\n' +
    '\n' +
    'US005-SPEC-FENCE-a1b2c3\n' +
    '\n' +
    '```ts\n' +
    'const x = "hello";\n' +
    "const y = 'world';\n" +
    'const z = `tmpl`;\n' +
    '```\n' +
    '\n' +
    'Unicode: éèê üöä ' +
    '☃ ✔ ❤\n'

const TICKET_MD_005 =
    '# Ticket with Markdown\n' +
    '\n' +
    'US005-TICKET-BODY-d4e5f6\n' +
    '\n' +
    '## Subsection\n' +
    '\n' +
    '- item with "double quotes"\n' +
    "- item with 'single quotes'\n" +
    '- item with `backticks`\n' +
    '\n' +
    '```json\n' +
    '{ "key": "valüé" }\n' +
    '```\n' +
    '\n' +
    '**Status:** ready-for-agent\n'

test('CLI subprocess - US-005: multiline Markdown and ' +
    'special characters are preserved in stdin',
async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    const recordDir = tmp()
    try {
        const specPath = join(
            projectDir, '.scratch', FEAT, 'spec.md'
        )
        writeFileSync(specPath, SPEC_MD_005)
        writeFileSync(
            join(issuesDir, '01-task.md'),
            TICKET_MD_005
        )
        commitAll(projectDir, 'add tickets')

        const argvLog = join(recordDir, 'argv.log')
        const stdinLog = join(recordDir, 'stdin.log')

        const { code, stderr } = await spawnCli([
            FAKE_HERMES,
            '--spec', FEAT,
            '--concurrency', '1',
            '--timeout', '30',
            '--retries', '0',
            '--no-review',
            '--test-cmd', 'ls hermes-change-*.txt',
        ], {
            cwd: projectDir,
            env: fakeHermesEnv({
                FAKE_HERMES_ARGV_LOG: argvLog,
                FAKE_HERMES_STDIN_LOG: stdinLog,
            }),
        })

        t.equal(code, 0,
            `exit 0 (stderr: ${stderr.slice(0, 200)})`)

        t.ok(existsSync(stdinLog),
            'stdin log exists')
        const stdin = readFileSync(stdinLog, 'utf8')

        const specHeader = '---- SPEC CONTEXT ----\n'
        const ticketHeader = '---- TICKET ----\n01-task.md\n'
        const instructionsHeader = '---- AGENT INSTRUCTIONS ----'
        const specStart = stdin.indexOf(specHeader)
        const ticketStart = stdin.indexOf(ticketHeader)
        const instructionsStart = stdin.indexOf(instructionsHeader)
        t.ok(specStart >= 0 && ticketStart > specStart &&
            instructionsStart > ticketStart,
        'prompt sections appear in order')

        const sections = [
            {
                name: 'spec',
                fixture: SPEC_MD_005,
                text: stdin.slice(
                    specStart + specHeader.length, ticketStart
                ),
            },
            {
                name: 'ticket',
                fixture: TICKET_MD_005,
                text: stdin.slice(
                    ticketStart + ticketHeader.length,
                    instructionsStart
                ),
            },
        ]
        for (const { name, fixture, text } of sections) {
            t.equal(text.slice(0, fixture.length), fixture,
                `${name} preserves exact Markdown, Unicode and newlines`)
            t.equal(text.split(fixture).length - 1, 1,
                `${name} fixture occurs once in its prompt section`)
            t.equal(stdin.split(fixture).length - 1, 1,
                `${name} fixture occurs once in the complete prompt`)
        }
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(recordDir, {
            recursive: true, force: true,
        })
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

// -- US-006: Keep prompt text free from shell interpretation --

const SHELL_MARKER_006 = 'US006-SHELL-MARKER-' + randomUUID()

const SPEC_SHELL_006 =
    '# Spec with shell metacharacters\n' +
    '\n' +
    'Run this:\n' +
    '```sh\n' +
    `$(touch /tmp/${SHELL_MARKER_006}-spec-dollar)\n` +
    '```\n' +
    '\n' +
    'Or this:\n' +
    '```sh\n' +
    `\`touch /tmp/${SHELL_MARKER_006}-spec-backtick\`\n` +
    '```\n'

const TICKET_SHELL_006 =
    '# Ticket with shell commands\n' +
    '\n' +
    '**Status:** ready-for-agent\n' +
    '\n' +
    '## Steps\n' +
    '\n' +
    `1. \`$(touch /tmp/${SHELL_MARKER_006}-ticket-dollar)\`\n` +
    `2. \`\`touch /tmp/${SHELL_MARKER_006}` +
    '-ticket-backtick``\n'

test('CLI subprocess - US-006: shell metacharacters in ' +
    'prompt text are not interpreted',
async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    const recordDir = tmp()
    try {
        const specPath = join(
            projectDir, '.scratch', FEAT, 'spec.md'
        )
        writeFileSync(specPath, SPEC_SHELL_006)
        writeFileSync(
            join(issuesDir, '01-task.md'),
            TICKET_SHELL_006
        )
        commitAll(projectDir, 'add tickets')

        const argvLog = join(recordDir, 'argv.log')
        const stdinLog = join(recordDir, 'stdin.log')

        const { code, stderr } = await spawnCli([
            FAKE_HERMES,
            '--spec', FEAT,
            '--concurrency', '1',
            '--timeout', '30',
            '--retries', '0',
            '--no-review',
            '--test-cmd', 'ls hermes-change-*.txt',
        ], {
            cwd: projectDir,
            env: fakeHermesEnv({
                FAKE_HERMES_ARGV_LOG: argvLog,
                FAKE_HERMES_STDIN_LOG: stdinLog,
            }),
        })

        t.equal(code, 0,
            `exit 0 (stderr: ${stderr.slice(0, 200)})`)

        t.ok(existsSync(stdinLog), 'stdin log exists')
        const stdin = readFileSync(stdinLog, 'utf8')

        const dollarSpec =
            `$(touch /tmp/${SHELL_MARKER_006}-spec-dollar)`
        const backtickSpec =
            '`touch /tmp/' +
            SHELL_MARKER_006 + '-spec-backtick`'
        const dollarTicket =
            '$(touch /tmp/' +
            `${SHELL_MARKER_006}-ticket-dollar)`
        const backtickTicket =
            '`touch /tmp/' +
            SHELL_MARKER_006 + '-ticket-backtick`'

        t.ok(stdin.includes(dollarSpec),
            'spec $(...) literal reaches stdin')
        t.equal(stdin.split(dollarSpec).length - 1, 1,
            'spec $(...) occurs exactly once')

        t.ok(stdin.includes(backtickSpec),
            'spec backtick command reaches stdin')
        t.equal(
            stdin.split(backtickSpec).length - 1, 1,
            'spec backtick command occurs exactly once'
        )

        t.ok(stdin.includes(dollarTicket),
            'ticket $(...) literal reaches stdin')
        t.equal(
            stdin.split(dollarTicket).length - 1, 1,
            'ticket $(...) occurs exactly once'
        )

        t.ok(stdin.includes(backtickTicket),
            'ticket backtick command reaches stdin')
        t.equal(
            stdin.split(backtickTicket).length - 1, 1,
            'ticket backtick command occurs exactly once'
        )

        const markerFiles = [
            `/tmp/${SHELL_MARKER_006}-spec-dollar`,
            `/tmp/${SHELL_MARKER_006}-spec-backtick`,
            `/tmp/${SHELL_MARKER_006}-ticket-dollar`,
            `/tmp/${SHELL_MARKER_006}-ticket-backtick`,
        ]
        for (const f of markerFiles) {
            t.ok(!existsSync(f),
                `no marker file: ${basename(f)}`)
        }
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(recordDir, {
            recursive: true, force: true,
        })
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

// -- US-007: Forward the selected Hermes model unchanged --

test('CLI subprocess - US-007: -m model value reaches ' +
    'hermes argv unchanged',
async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    const recordDir = tmp()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')

        const argvLog = join(recordDir, 'argv.log')

        const MODEL = 'anthropic/claude-sonnet-4.6'

        const { code, stderr } = await spawnCli([
            FAKE_HERMES,
            '-m', MODEL,
            '--spec', FEAT,
            '--concurrency', '1',
            '--timeout', '30',
            '--retries', '0',
            '--no-review',
            '--test-cmd', 'ls hermes-change-*.txt',
        ], {
            cwd: projectDir,
            env: fakeHermesEnv({
                FAKE_HERMES_ARGV_LOG: argvLog,
            }),
        })

        t.equal(code, 0,
            `exit 0 (stderr: ${stderr.slice(0, 200)})`)
        t.ok(existsSync(argvLog), 'argv log exists')

        const argv:string[] = JSON.parse(
            readFileSync(argvLog, 'utf8')
                .trim().split('\n')[0]
        )

        // AC: --model follows the chat options
        const modelIdx = argv.indexOf('--model')
        t.ok(modelIdx > -1,
            '--model present in captured argv')
        const chatIdx = argv.indexOf('chat')
        t.ok(
            chatIdx > -1 && modelIdx > chatIdx,
            '--model follows the chat subcommand'
        )

        // AC: value is exactly the requested model
        t.equal(argv[modelIdx + 1], MODEL,
            'model value forwarded unchanged')

        // AC: no rewriting -- provider prefix preserved
        t.ok(
            argv[modelIdx + 1].startsWith('anthropic/'),
            'provider prefix not stripped'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(recordDir, {
            recursive: true, force: true,
        })
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

test('CLI subprocess - US-008: omitted model keeps ' +
    '--model out of hermes argv',
async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    const recordDir = tmp()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')

        const argvLog = join(recordDir, 'argv.log')

        // AC: run the built CLI without -m / --model
        const { code, stderr } = await spawnCli([
            FAKE_HERMES,
            '--spec', FEAT,
            '--concurrency', '1',
            '--timeout', '30',
            '--retries', '0',
            '--no-review',
            '--test-cmd', 'ls hermes-change-*.txt',
        ], {
            cwd: projectDir,
            env: fakeHermesEnv({
                FAKE_HERMES_ARGV_LOG: argvLog,
            }),
        })

        // AC: fake completes its controlled turn normally
        t.equal(code, 0,
            `exit 0 (stderr: ${stderr.slice(0, 200)})`)
        t.ok(existsSync(argvLog), 'argv log exists')

        const argv:string[] = JSON.parse(
            readFileSync(argvLog, 'utf8')
                .trim().split('\n')[0]
        )

        // AC: captured argv contains no --model option
        t.equal(argv.indexOf('--model'), -1,
            '--model absent from captured argv')

        // AC: no empty or synthetic model value supplied
        const modelLike = argv.filter(a =>
            a === '--model' ||
            a === '' ||
            a === 'undefined' ||
            a === 'null'
        )
        t.equal(modelLike.length, 0,
            'no empty or synthetic model value in argv')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(recordDir, {
            recursive: true, force: true,
        })
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

// -- US-009: Support both bare and full-path Hermes executables --

const HERMES_DIR = dirname(FAKE_HERMES)

async function hermesRun (
    t:Test,
    provider:string,
    env:NodeJS.ProcessEnv,
):{
    code:number
    argv:string[]
    stdin:string
} {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    const recordDir = tmp()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')

        const argvLog = join(recordDir, 'argv.log')
        const stdinLog = join(recordDir, 'stdin.log')

        const { code, stderr } = await spawnCli([
            provider,
            '--spec', FEAT,
            '--concurrency', '1',
            '--timeout', '30',
            '--retries', '0',
            '--no-review',
            '--test-cmd', 'ls hermes-change-*.txt',
        ], {
            cwd: projectDir,
            env: {
                ...env,
                FAKE_HERMES_ARGV_LOG: argvLog,
                FAKE_HERMES_STDIN_LOG: stdinLog,
            },
        })

        t.equal(code, 0,
            `exit 0 for ${provider} ` +
            `(stderr: ${stderr.slice(0, 200)})`)

        t.ok(existsSync(argvLog),
            `argv log exists for ${provider}`)
        t.ok(existsSync(stdinLog),
            `stdin log exists for ${provider}`)

        const argv:string[] = JSON.parse(
            readFileSync(argvLog, 'utf8')
                .trim().split('\n')[0]
        )
        const stdin = readFileSync(stdinLog, 'utf8')

        const ticket = readFileSync(
            join(issuesDir, '01-task.md'), 'utf8'
        )
        t.ok(
            ticket.includes('**Status:** done'),
            `ticket done for ${provider}`
        )

        return { code, argv, stdin }
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(recordDir, {
            recursive: true, force: true,
        })
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
}

test('CLI subprocess - US-009: bare hermes resolves ' +
    'through controlled PATH',
async t => {
    const baseEnv = fakeHermesEnv()
    baseEnv.PATH = HERMES_DIR +
        ':' + (baseEnv.PATH ?? '')

    const { argv, stdin } = await hermesRun(
        t, 'hermes', baseEnv,
    )

    // AC: same single-turn launch options
    t.deepEqual(
        argv.slice(0, HERMES_REQUIRED_PREFIX.length),
        HERMES_REQUIRED_PREFIX,
        'bare hermes gets required prefix args'
    )

    // AC: receives the complete fixture prompt on stdin
    t.ok(stdin.length > 0,
        'bare hermes received stdin')
    t.ok(stdin.includes('AGENT INSTRUCTIONS'),
        'bare hermes stdin includes agent instructions')
})

test('CLI subprocess - US-009: full-path hermes ' +
    'preserves behavior',
async t => {
    const baseEnv = fakeHermesEnv()

    const { argv, stdin } = await hermesRun(
        t, FAKE_HERMES, baseEnv,
    )

    // AC: same single-turn launch options
    t.deepEqual(
        argv.slice(0, HERMES_REQUIRED_PREFIX.length),
        HERMES_REQUIRED_PREFIX,
        'full-path hermes gets required prefix args'
    )

    // AC: receives the complete fixture prompt on stdin
    t.ok(stdin.length > 0,
        'full-path hermes received stdin')
    t.ok(stdin.includes('AGENT INSTRUCTIONS'),
        'full-path hermes stdin includes agent instructions')
})

test('CLI subprocess - US-009: bare and full-path ' +
    'hermes produce equivalent launch options',
async t => {
    const bareEnv = fakeHermesEnv()
    bareEnv.PATH = HERMES_DIR +
        ':' + (bareEnv.PATH ?? '')
    const fullEnv = fakeHermesEnv()

    const bare = await hermesRun(
        t, 'hermes', bareEnv,
    )
    const full = await hermesRun(
        t, FAKE_HERMES, fullEnv,
    )

    // AC: both routes capture the same launch options
    t.deepEqual(bare.argv, full.argv,
        'bare and full-path argv are identical')

    // AC: both routes receive the complete prompt
    t.ok(bare.stdin.length > 0,
        'bare stdin non-empty')
    t.ok(full.stdin.length > 0,
        'full stdin non-empty')
    t.ok(
        bare.stdin.includes('AGENT INSTRUCTIONS') &&
        full.stdin.includes('AGENT INSTRUCTIONS'),
        'both routes include agent instructions'
    )
})

// -- US-010: Run Hermes inside its isolated ticket worktree --

test('CLI subprocess - US-010: hermes runs in the ' +
    'ticket worktree, not the base dir',
async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    const recordDir = tmp()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')

        const cwdLog = join(recordDir, 'cwd.log')
        const argvLog = join(recordDir, 'argv.log')

        const { code, stderr } = await spawnCli([
            FAKE_HERMES,
            '--spec', FEAT,
            '--concurrency', '1',
            '--timeout', '30',
            '--retries', '0',
            '--no-review',
            '--test-cmd', 'ls hermes-change-*.txt',
        ], {
            cwd: projectDir,
            env: fakeHermesEnv({
                FAKE_HERMES_CWD_LOG: cwdLog,
                FAKE_HERMES_ARGV_LOG: argvLog,
            }),
        })

        t.equal(code, 0,
            `exit 0 (stderr: ${stderr.slice(0, 200)})`)

        // AC: captured cwd is the ticket worktree,
        // not the base project dir.
        // The worktree is removed after merge, so
        // resolve the parent dir (which still exists)
        // and compare basenames.
        t.ok(existsSync(cwdLog), 'cwd log exists')
        const capturedCwd = readFileSync(
            cwdLog, 'utf8'
        ).trim().split('\n')[0]
        const realProjectDir = realpathSync(projectDir)
        const realParent = realpathSync(
            dirname(capturedCwd)
        )
        const realCwd = join(
            realParent, basename(capturedCwd)
        )
        t.notEqual(
            realCwd, realProjectDir,
            'agent cwd is not the base project dir'
        )
        // The worktree sits beside the repo as
        // <repoName>.<feature>-<num>-<slug>
        const repoName = basename(realProjectDir)
        t.ok(
            basename(realCwd).startsWith(
                repoName + '.'
            ),
            'agent cwd is a worktree sibling of base'
        )

        // AC: the fake commits on the expected ticket
        // branch inside the worktree
        const gitLog = gitOut(projectDir, [
            'log', '--all', '--oneline',
        ])
        t.ok(
            gitLog.includes('hermes agent change'),
            'hermes commit exists in repo history'
        )
        // The ticket branch follows the naming pattern
        const branches = gitOut(projectDir, [
            'branch', '--list', '--format=%(refname:short)',
        ]).trim().split('\n')
        const ticketBranch = branches.find(
            b => b.includes(repoName + '--') &&
                b.includes('01-task')
        )
        t.ok(ticketBranch,
            'ticket branch exists with expected name')

        // AC: captures are stored outside the removable
        // worktree (recordDir is in /tmp, not in the
        // worktree)
        t.ok(
            !cwdLog.startsWith(realCwd),
            'cwd log is outside the worktree'
        )
        t.ok(
            !argvLog.startsWith(realCwd),
            'argv log is outside the worktree'
        )

        // AC: the base gains the ticket change through
        // the merge
        const mergedFiles = readdirSync(projectDir)
            .filter(f => f.startsWith('hermes-change-'))
        t.equal(mergedFiles.length, 1,
            'hermes change file merged into base')

        const ticket = readFileSync(
            join(issuesDir, '01-task.md'), 'utf8'
        )
        t.ok(
            ticket.includes('**Status:** done'),
            'ticket marked done after merge'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(recordDir, {
            recursive: true, force: true,
        })
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

// -- US-011: Preserve autonomous Hermes approval behavior --

test('CLI subprocess - US-011: --yolo precedes chat ' +
    'and scenario completes without interaction',
async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    const recordDir = tmp()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({
                status: 'ready-for-agent',
            })
        )
        commitAll(projectDir, 'add tickets')

        const argvLog = join(recordDir, 'argv.log')

        const { code, stderr } = await spawnCli([
            FAKE_HERMES,
            '--spec', FEAT,
            '--concurrency', '1',
            '--timeout', '30',
            '--retries', '0',
            '--no-review',
            '--test-cmd', 'ls hermes-change-*.txt',
        ], {
            cwd: projectDir,
            env: fakeHermesEnv({
                FAKE_HERMES_ARGV_LOG: argvLog,
            }),
        })

        // AC: completes without terminal interaction
        t.equal(code, 0,
            `exit 0 (stderr: ${stderr.slice(0, 200)})`)
        t.ok(existsSync(argvLog), 'argv log exists')

        const argv:string[] = JSON.parse(
            readFileSync(argvLog, 'utf8')
                .trim().split('\n')[0]
        )

        // AC: --yolo precedes the chat subcommand
        const yoloIdx = argv.indexOf('--yolo')
        const chatIdx = argv.indexOf('chat')
        t.ok(yoloIdx >= 0, '--yolo is present in argv')
        t.ok(chatIdx >= 0, 'chat is present in argv')
        t.ok(
            yoloIdx < chatIdx,
            '--yolo precedes chat in argv'
        )

        // AC: --yolo is the very first argument
        t.equal(yoloIdx, 0,
            '--yolo is the first argument')

        // AC: no additional approval flags added
        const approvalFlags = argv.filter(
            a => a === '--yolo' || a === '-y' ||
                a === '--auto-approve'
        )
        t.equal(approvalFlags.length, 1,
            'exactly one approval flag (--yolo)')

        // AC: ticket completed successfully
        const ticket = readFileSync(
            join(issuesDir, '01-task.md'), 'utf8'
        )
        t.ok(
            ticket.includes('**Status:** done'),
            'ticket marked done'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(recordDir, {
            recursive: true, force: true,
        })
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

// -- US-012: Wait for EOF and the complete Hermes turn --

test('CLI subprocess - US-012: waits for stdin EOF and ' +
    'complete hermes turn before gating and merge',
async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    const recordDir = tmp()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')

        const argvLog = join(recordDir, 'argv.log')
        const readyFile = join(recordDir, 'ready')
        const waitFile = join(recordDir, 'go')
        const outputMarker =
            `HERMES-FINAL-${randomUUID()}`
        const logsDir = join(
            projectDir, '.scratch', FEAT, 'logs'
        )

        // Start the CLI with hermes in coordinated-wait
        // mode. The promise resolves when the CLI exits.
        const cliDone = spawnCli([
            FAKE_HERMES,
            '--spec', FEAT,
            '--concurrency', '1',
            '--timeout', '30',
            '--retries', '0',
            '--no-review',
            '--test-cmd', 'ls hermes-change-*.txt',
        ], {
            cwd: projectDir,
            env: fakeHermesEnv({
                FAKE_HERMES_ARGV_LOG: argvLog,
                FAKE_HERMES_READY_FILE: readyFile,
                FAKE_HERMES_WAIT_FILE: waitFile,
                FAKE_HERMES_OUTPUT: outputMarker + '\n',
            }),
        })

        // AC: record stdin EOF before allowing work.
        // Poll for the ready file with a bounded deadline.
        const readyDeadline = Date.now() + 20_000
        while (!existsSync(readyFile)) {
            if (Date.now() > readyDeadline) {
                t.fail('ready file never appeared ' +
                    '(stdin EOF not recorded)')
                return
            }
            await new Promise(r => setTimeout(r, 50))
        }
        t.ok(true,
            'ready file created - stdin EOF received')

        // AC: while blocked, the CLI has not finished
        // the ticket (status is still ready-for-agent).
        const ticketWhileBlocked = readFileSync(
            join(issuesDir, '01-task.md'), 'utf8'
        )
        t.ok(
            !ticketWhileBlocked.includes(
                '**Status:** done'
            ),
            'ticket not done while hermes is blocked'
        )

        // AC: release the fake; it commits then emits
        // the output marker.
        writeFileSync(waitFile, '')

        // Await CLI completion with the existing 30s
        // timeout from spawnCli.
        const { code, stderr, stdout } = await cliDone

        // AC: gate execution and merge follow completed
        // agent work.
        t.equal(code, 0,
            `exit 0 (stderr: ${stderr.slice(0, 200)})`)

        // AC: ticket marked done after agent completed.
        const ticketAfter = readFileSync(
            join(issuesDir, '01-task.md'), 'utf8'
        )
        t.ok(
            ticketAfter.includes('**Status:** done'),
            'ticket marked done after hermes finished'
        )

        // AC: hermes change merged into base.
        const files = readdirSync(projectDir)
            .filter(f => f.startsWith('hermes-change-'))
        t.equal(files.length, 1,
            'hermes change merged into base')

        // AC: test gate ran after agent work.
        const testLogs = existsSync(logsDir) ?
            readdirSync(logsDir)
                .filter(f => f.endsWith('.test.log')) :
            []
        t.equal(testLogs.length, 1,
            'test log written (gate ran after agent)')

        // AC: final output marker retained before CLI
        // completion. The marker flows through the
        // agent's stdout into the attempt log and
        // the display.
        const attemptLogs = existsSync(logsDir) ?
            readdirSync(logsDir)
                .filter(f => f.endsWith('.log') &&
                    !f.endsWith('.test.log')) :
            []
        const attemptContent = attemptLogs.length > 0 ?
            readFileSync(
                join(logsDir, attemptLogs[0]), 'utf8'
            ) :
            ''
        const outputRetained =
            stdout.includes(outputMarker) ||
            stderr.includes(outputMarker) ||
            attemptContent.includes(outputMarker)
        t.ok(outputRetained,
            'final output marker retained')

        // AC: exactly one agent turn ran.
        t.ok(existsSync(argvLog), 'argv log exists')
        const turns = readFileSync(argvLog, 'utf8')
            .trim().split('\n').filter(Boolean)
        t.equal(turns.length, 1,
            'exactly one hermes agent turn')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(recordDir, {
            recursive: true, force: true,
        })
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

// -- US-013: Keep nonzero Hermes exits as unfinished attempts --

test('CLI subprocess - US-013: nonzero hermes exit ' +
    'leaves ticket unfinished',
async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    const recordDir = mkdtempSync(
        join(tmpdir(), 'redeye-us013-')
    )
    const logsDir = join(
        projectDir, '.scratch', FEAT, 'logs'
    )
    const learningsPath = join(
        projectDir, '.scratch', FEAT, 'learnings.md'
    )
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')

        const argvLog = join(recordDir, 'argv.log')
        const stderrMarker =
            'US013-DIAG-' + randomUUID()
        const stdoutMarker =
            'US013-OUT-' + randomUUID()

        const { code } = await spawnCli([
            FAKE_HERMES,
            '--spec', FEAT,
            '--concurrency', '1',
            '--timeout', '30',
            '--retries', '1',
            '--retry-delay', '0',
            '--no-review',
            '--test-cmd', 'ls hermes-change-*.txt',
        ], {
            cwd: projectDir,
            env: fakeHermesEnv({
                FAKE_HERMES_ARGV_LOG: argvLog,
                FAKE_HERMES_EXIT: '1',
                FAKE_HERMES_OUTPUT: stdoutMarker,
                FAKE_HERMES_STDERR: stderrMarker,
            }),
        })

        // AC: CLI exits nonzero
        t.ok(
            code !== 0,
            `CLI exits nonzero (got ${code})`
        )

        // AC: ticket is NOT marked done
        const ticket = readFileSync(
            join(issuesDir, '01-task.md'), 'utf8'
        )
        t.ok(
            !ticket.includes('**Status:** done'),
            'ticket not marked done'
        )

        // AC: no controlled ticket change merged
        const changeFiles = readdirSync(projectDir)
            .filter(f => f.startsWith('hermes-change-'))
        t.equal(changeFiles.length, 0,
            'no hermes change file merged')

        // AC: retries bounded -- with --retries 1
        // there should be exactly 2 attempts (1 + 1 retry)
        t.ok(existsSync(argvLog), 'argv log exists')
        const turns = readFileSync(argvLog, 'utf8')
            .trim().split('\n').filter(Boolean)
        t.equal(turns.length, 2,
            'exactly 2 hermes turns (1 initial + 1 retry)')

        // AC: diagnostics survive in the attempt log
        // (learnings.md). The entry should record the
        // exit code and have outcome 'exit'.
        t.ok(existsSync(learningsPath),
            'learnings.md exists')
        const entries = readEntries(learningsPath)
        const exitEntries = entries.filter(
            e => e.outcome === 'exit'
        )
        t.ok(exitEntries.length >= 1,
            'at least one exit-outcome entry in learnings')
        const lastExit =
            exitEntries[exitEntries.length - 1]
        t.ok(
            lastExit.body.includes('exit: 1'),
            'learnings records exit code 1'
        )

        // AC: diagnostics (stdout/stderr markers) survive
        // in the attempt log files on disk
        const attemptLogs = existsSync(logsDir) ?
            readdirSync(logsDir).filter(
                f => f.endsWith('.log') &&
                    !f.endsWith('.test.log')
            ) :
            []
        t.ok(attemptLogs.length >= 1,
            'attempt log files exist')
        const allLogContent = attemptLogs.map(
            f => readFileSync(
                join(logsDir, f), 'utf8'
            )
        ).join('\n')
        const hasStdout =
            allLogContent.includes(stdoutMarker)
        const hasStderr =
            allLogContent.includes(stderrMarker)
        t.ok(hasStdout || hasStderr,
            'diagnostic markers in attempt logs')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(recordDir, {
            recursive: true, force: true,
        })
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

// -- US-014: Reject exit-0 Hermes attempts with no commits --

test('CLI subprocess - US-014: hermes exits 0 with no ' +
    'commits leaves ticket unfinished',
async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    const recordDir = mkdtempSync(
        join(tmpdir(), 'redeye-us014-')
    )
    const learningsPath = join(
        projectDir, '.scratch', FEAT, 'learnings.md'
    )
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')

        const argvLog = join(recordDir, 'argv.log')

        const { code } = await spawnCli([
            FAKE_HERMES,
            '--spec', FEAT,
            '--concurrency', '1',
            '--timeout', '30',
            '--retries', '1',
            '--retry-delay', '0',
            '--no-review',
            '--test-cmd', 'ls hermes-change-*.txt',
        ], {
            cwd: projectDir,
            env: fakeHermesEnv({
                FAKE_HERMES_ARGV_LOG: argvLog,
                FAKE_HERMES_NO_WORK: '1',
            }),
        })

        // AC: CLI exits nonzero
        t.ok(
            code !== 0,
            `CLI exits nonzero (got ${code})`
        )

        // AC: ticket is NOT marked done
        const ticket = readFileSync(
            join(issuesDir, '01-task.md'), 'utf8'
        )
        t.ok(
            !ticket.includes('**Status:** done'),
            'ticket not marked done'
        )

        // AC: no controlled ticket change merged
        const changeFiles = readdirSync(projectDir)
            .filter(f => f.startsWith('hermes-change-'))
        t.equal(changeFiles.length, 0,
            'no hermes change file merged')

        // AC: retries bounded -- with --retries 1,
        // exactly 2 attempts (1 initial + 1 retry)
        t.ok(existsSync(argvLog), 'argv log exists')
        const turns = readFileSync(argvLog, 'utf8')
            .trim().split('\n').filter(Boolean)
        t.equal(turns.length, 2,
            'exactly 2 hermes turns ' +
            '(1 initial + 1 retry)')

        // AC: the existing no-commits outcome is recorded
        t.ok(existsSync(learningsPath),
            'learnings.md exists')
        const entries = readEntries(learningsPath)
        const noCommitEntries = entries.filter(
            e => e.outcome === 'no-commits'
        )
        t.ok(noCommitEntries.length >= 1,
            'at least one no-commits entry in learnings')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(recordDir, {
            recursive: true, force: true,
        })
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

// -- US-015: Retain Hermes final output and attempt diagnostics --

test('CLI subprocess - US-015: successful hermes exit ' +
    'retains stdout and stderr in attempt log',
async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    const recordDir = mkdtempSync(
        join(tmpdir(), 'redeye-us015a-')
    )
    const logsDir = join(
        projectDir, '.scratch', FEAT, 'logs'
    )
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')

        const argvLog = join(recordDir, 'argv.log')
        const stdoutMarker =
            'US015-STDOUT-OK-' + randomUUID()
        const stderrMarker =
            'US015-STDERR-OK-' + randomUUID()

        const stdoutOutput = 'x\n'.repeat(32768) + stdoutMarker
        const stderrOutput = 'y\n'.repeat(32768) + stderrMarker

        const { code, stdout, stderr } = await spawnCli([
            FAKE_HERMES,
            '--spec', FEAT,
            '--concurrency', '1',
            '--timeout', '30',
            '--retries', '0',
            '--no-review',
            '--test-cmd', 'ls hermes-change-*.txt',
        ], {
            cwd: projectDir,
            env: fakeHermesEnv({
                FAKE_HERMES_ARGV_LOG: argvLog,
                FAKE_HERMES_OUTPUT: stdoutOutput,
                FAKE_HERMES_STDERR: stderrOutput,
            }),
        })

        // AC: successful exit
        t.equal(code, 0,
            `exit 0 (stderr: ${stderr.slice(0, 200)})`)

        // AC: ticket marked done
        const ticket = readFileSync(
            join(issuesDir, '01-task.md'), 'utf8'
        )
        t.ok(
            ticket.includes('**Status:** done'),
            'ticket marked done'
        )

        t.ok(stdout.includes(stdoutMarker),
            'final stdout line reaches the display')
        t.ok(stdout.includes(stderrMarker),
            'final stderr line reaches the display')
        t.equal(stderr, '', 'agent output uses the display')

        // AC: attempt log retains both markers
        const attemptLogs = existsSync(logsDir) ?
            readdirSync(logsDir).filter(
                f => f.endsWith('.log') &&
                    !f.endsWith('.test.log')
            ) :
            []
        t.equal(attemptLogs.length, 1,
            'attempt log files exist')
        const allLogContent = attemptLogs.map(
            f => readFileSync(
                join(logsDir, f), 'utf8'
            )
        ).join('\n')
        // stdout and stderr chunks may interleave in the shared log.
        t.equal(allLogContent.split('x').length - 1, 32768,
            'all stdout filler bytes retained after exit')
        t.equal(allLogContent.split('y').length - 1, 32768,
            'all stderr filler bytes retained after exit')
        t.ok(
            allLogContent.includes(stdoutMarker),
            'stdout marker retained in attempt log'
        )
        t.ok(
            allLogContent.includes(stderrMarker),
            'stderr marker retained in attempt log'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(recordDir, {
            recursive: true, force: true,
        })
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

test('CLI subprocess - US-015: nonzero hermes exit ' +
    'retains stdout and stderr in attempt log',
async t => {
    const { projectDir, issuesDir, templateDir } =
        cliGitRepo()
    const recordDir = mkdtempSync(
        join(tmpdir(), 'redeye-us015b-')
    )
    const logsDir = join(
        projectDir, '.scratch', FEAT, 'logs'
    )
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')

        const argvLog = join(recordDir, 'argv.log')
        const stdoutMarker =
            'US015-STDOUT-FAIL-' + randomUUID()
        const stderrMarker =
            'US015-STDERR-FAIL-' + randomUUID()

        const stdoutOutput = 'x\n'.repeat(32768) + stdoutMarker
        const stderrOutput = 'y\n'.repeat(32768) + stderrMarker

        const { code, stdout, stderr } = await spawnCli([
            FAKE_HERMES,
            '--spec', FEAT,
            '--concurrency', '1',
            '--timeout', '30',
            '--retries', '0',
            '--retry-delay', '0',
            '--no-review',
            '--test-cmd', 'ls hermes-change-*.txt',
        ], {
            cwd: projectDir,
            env: fakeHermesEnv({
                FAKE_HERMES_ARGV_LOG: argvLog,
                FAKE_HERMES_EXIT: '1',
                FAKE_HERMES_OUTPUT: stdoutOutput,
                FAKE_HERMES_STDERR: stderrOutput,
            }),
        })

        // AC: nonzero exit, ticket unfinished
        t.ok(code !== 0,
            `CLI exits nonzero (got ${code})`)
        const ticket = readFileSync(
            join(issuesDir, '01-task.md'), 'utf8'
        )
        t.ok(
            !ticket.includes('**Status:** done'),
            'ticket not marked done'
        )

        t.ok(stdout.includes(stdoutMarker),
            'final stdout line reaches the display')
        t.ok(stdout.includes(stderrMarker),
            'final stderr line reaches the display')
        t.equal(stderr, '', 'agent output uses the display')

        // AC: attempt log retains both markers
        const attemptLogs = existsSync(logsDir) ?
            readdirSync(logsDir).filter(
                f => f.endsWith('.log') &&
                    !f.endsWith('.test.log')
            ) :
            []
        t.equal(attemptLogs.length, 1,
            'attempt log files exist')
        const allLogContent = attemptLogs.map(
            f => readFileSync(
                join(logsDir, f), 'utf8'
            )
        ).join('\n')
        // stdout and stderr chunks may interleave in the shared log.
        t.equal(allLogContent.split('x').length - 1, 32768,
            'all stdout filler bytes retained after exit')
        t.equal(allLogContent.split('y').length - 1, 32768,
            'all stderr filler bytes retained after exit')
        t.ok(
            allLogContent.includes(stdoutMarker),
            'stdout marker retained in attempt log'
        )
        t.ok(
            allLogContent.includes(stderrMarker),
            'stderr marker retained in attempt log'
        )
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(recordDir, {
            recursive: true, force: true,
        })
        rmSync(templateDir, {
            recursive: true, force: true,
        })
    }
})

// -- US-016: Hermes cancellation and timeout handling --

async function waitForHermesFile (path:string):Promise<void> {
    const deadline = Date.now() + 20_000
    while (!existsSync(path)) {
        if (Date.now() >= deadline) {
            throw new Error(`Hermes readiness missing: ${path}`)
        }
        await new Promise(resolve => setTimeout(resolve, 50))
    }
}

for (const [signal, exitCode] of [
    ['SIGINT', 130], ['SIGTERM', 143],
] as const) {
    test(`CLI subprocess - US-016: ${signal} kills Hermes ` +
        'and its descendant', async t => {
        const { projectDir, issuesDir, templateDir } = cliGitRepo()
        const recordDir = tmp()
        let child:ChildProcess|undefined
        let agentPid:number|undefined
        let descendantPid:number|undefined
        let done:ReturnType<typeof spawnCli>|undefined
        try {
            writeFileSync(join(issuesDir, '01-task.md'),
                makeTicketBody({ status: 'ready-for-agent' }))
            commitAll(projectDir, 'add tickets')
            const ready = join(recordDir, 'ready')
            const pidFile = join(recordDir, 'child.pid')
            done = spawnCli([
                FAKE_HERMES, '--spec', FEAT,
                '--timeout', '60', '--concurrency', '1',
                '--retries', '0', '--no-review',
                '--test-cmd', 'true',
            ], {
                cwd: projectDir,
                onSpawn: proc => { child = proc },
                env: fakeHermesEnv({
                    FAKE_HERMES_READY_FILE: ready,
                    FAKE_HERMES_WAIT_FILE: join(recordDir, 'never'),
                    FAKE_HERMES_CHILD_PID_FILE: pidFile,
                }),
            })
            await waitForHermesFile(ready)
            t.ok(existsSync(pidFile), 'descendant started before signal')
            descendantPid = Number(readFileSync(pidFile, 'utf8'))
            agentPid = Number(readFileSync(ready, 'utf8'))
            process.kill(agentPid, 0)
            process.kill(descendantPid, 0)
            child?.kill(signal)
            const result = await done
            t.equal(result.code, exitCode, 'CLI reports cancellation')
            t.equal(await processGone(agentPid), true, 'Hermes is gone')
            t.equal(await processGone(descendantPid), true,
                'Hermes descendant is gone')
            t.ok(!readFileSync(join(issuesDir, '01-task.md'), 'utf8')
                .includes('**Status:** done'), 'ticket stays unfinished')
        } finally {
            // Exercise the CLI handler first, including on assertion errors.
            child?.kill('SIGTERM')
            if (done) await done
            killProcessGroup(agentPid)
            if (descendantPid) {
                try { process.kill(descendantPid, 'SIGKILL') } catch {}
            }
            removeWorktreesAndRepo(projectDir)
            rmSync(recordDir, { recursive: true, force: true })
            rmSync(templateDir, { recursive: true, force: true })
        }
    })
}

test('CLI subprocess - US-017: unsupported Hermes options warn ' +
    'and leave the launch contract unchanged', async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    const recordDir = tmp()
    try {
        writeFileSync(join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' }))
        commitAll(projectDir, 'add tickets')
        const argvLog = join(recordDir, 'argv.log')
        const stdinLog = join(recordDir, 'stdin.log')
        const { code, stdout, stderr } = await spawnCli([
            FAKE_HERMES, '--spec', FEAT,
            '--concurrency', '1', '--timeout', '30',
            '--retries', '0', '--no-review',
            '--effort', 'high', '--max-turns', '17',
            '--prefer-subagent', 'haiku',
            '--test-cmd', 'ls hermes-change-*.txt',
        ], {
            cwd: projectDir,
            env: fakeHermesEnv({
                FAKE_HERMES_ARGV_LOG: argvLog,
                FAKE_HERMES_STDIN_LOG: stdinLog,
            }),
        })
        t.equal(code, 0, `exit 0 (stderr: ${stderr})`)
        const output = stdout + stderr
        for (const warning of [
            "Warning: effort 'high' not supported by hermes, skipping",
            'Warning: --max-turns not supported by hermes, skipping',
            '--prefer-subagent not supported by hermes, skipping',
        ]) {
            t.ok(output.includes(warning), warning)
        }
        const turns = readFileSync(argvLog, 'utf8').trim().split('\n')
        t.equal(turns.length, 1, 'one controlled ticket turn')
        t.deepEqual(JSON.parse(turns[0]), HERMES_REQUIRED_PREFIX,
            'no unsupported flags or values reach Hermes argv')
        const prompt = readFileSync(stdinLog, 'utf8')
        t.ok(!SUBAGENT_RULE.some(line => prompt.includes(line)),
            'unsupported subagent preference adds no prompt rules')
        t.ok(readFileSync(join(issuesDir, '01-task.md'), 'utf8')
            .includes('**Status:** done'), 'ticket marked done')
        t.equal(readdirSync(projectDir)
            .filter(f => f.startsWith('hermes-change-')).length,
        1, 'controlled change passed the gate and merged')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(recordDir, { recursive: true, force: true })
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - US-016: timed-out Hermes work passes ' +
    'the gate without retrying', async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    const recordDir = tmp()
    let child:ChildProcess|undefined
    let done:ReturnType<typeof spawnCli>|undefined
    let agentPid:number|undefined
    let descendantPid:number|undefined
    try {
        writeFileSync(join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' }))
        commitAll(projectDir, 'add tickets')
        const ready = join(recordDir, 'ready')
        const argvLog = join(recordDir, 'argv.log')
        const pidFile = join(recordDir, 'child.pid')
        const logsDir = join(projectDir, '.scratch', FEAT, 'logs')
        const gate = 'git log --format=%s && ' +
            'cat hermes-uncommitted.txt && ls hermes-change-*.txt'
        done = spawnCli([
            FAKE_HERMES, '--spec', FEAT, '--concurrency', '1',
            '--timeout', '15', '--retries', '1', '--retry-delay', '0',
            '--no-review', '--test-cmd', gate,
        ], {
            cwd: projectDir,
            timeoutMs: 60_000,
            onSpawn: proc => { child = proc },
            env: fakeHermesEnv({
                FAKE_HERMES_READY_FILE: ready,
                FAKE_HERMES_WAIT_FILE: join(recordDir, 'never'),
                FAKE_HERMES_ARGV_LOG: argvLog,
                FAKE_HERMES_CHILD_PID_FILE: pidFile,
                FAKE_HERMES_WORK_BEFORE_WAIT: '1',
            }),
        })
        await waitForHermesFile(ready)
        t.ok(existsSync(pidFile), 'descendant started before timeout')
        descendantPid = Number(readFileSync(pidFile, 'utf8'))
        agentPid = Number(readFileSync(ready, 'utf8'))
        t.equal(logFiles(logsDir).filter(f => f.endsWith('.test.log'))
            .length, 0, 'gate waits for the running Hermes turn')
        const result = await done
        t.equal(result.code, 0, `timeout work succeeds: ${result.stderr}`)
        t.equal(await processGone(agentPid), true, 'Hermes is gone')
        t.equal(await processGone(descendantPid), true,
            'timeout kills the descendant too')
        t.ok(readFileSync(join(issuesDir, '01-task.md'), 'utf8')
            .includes('**Status:** done'), 'ticket is done')
        t.equal(readFileSync(argvLog, 'utf8').trim().split('\n').length,
            1, 'timeout is not retried despite an available retry')
        const testLogs = logFiles(logsDir)
            .filter(f => f.endsWith('.test.log'))
        t.equal(testLogs.length, 1, 'test gate ran once')
        const gateLog = readFileSync(join(logsDir, testLogs[0]), 'utf8')
        t.ok(gateLog.includes('hermes agent change'),
            'gate sees the original agent commit')
        t.ok(gateLog.includes(
            'redeye: auto-commit 01-task.md remaining changes'),
        'gate sees the auto-commit of dirty work')
        t.ok(gateLog.includes('Hermes unfinished work'),
            'gate checks the dirty work content')
        t.equal(readFileSync(join(projectDir,
            'hermes-uncommitted.txt'), 'utf8'),
        'Hermes unfinished work\n', 'dirty work merged into base')
        t.equal(readdirSync(projectDir)
            .filter(f => f.startsWith('hermes-change-')).length,
        1, 'original committed work merged into base')
        const agentLogs = logFiles(logsDir)
            .filter(f => !f.endsWith('.test.log'))
            .map(f => readFileSync(join(logsDir, f), 'utf8')).join('\n')
        t.ok(agentLogs.includes('agent timed out after 15s'),
            'attempt log records timeout classification')
    } finally {
        child?.kill('SIGTERM')
        if (done) await done
        killProcessGroup(agentPid)
        if (descendantPid) {
            try { process.kill(descendantPid, 'SIGKILL') } catch {}
        }
        removeWorktreesAndRepo(projectDir)
        rmSync(recordDir, { recursive: true, force: true })
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - US-018: freshly packed installed CLI ' +
    'rebuilds stale dist and completes a Hermes ticket', async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    const artifactDir = tmp()
    const root = process.cwd()
    const source = join(artifactDir, 'source')
    const consumer = join(artifactDir, 'consumer')
    const home = join(artifactDir, 'home')
    try {
        for (const dir of [source, consumer, home]) {
            mkdirSync(dir, { recursive: true })
        }
        // An isolated copy keeps prepack's build from deleting dist/test
        // while other suite shards are running.
        for (const name of [
            'package.json', 'tsconfig.json', 'tsconfig.build.json', 'src',
        ]) {
            cpSync(join(root, name), join(source, name), {
                recursive: true,
            })
        }
        symlinkSync(join(root, 'node_modules'),
            join(source, 'node_modules'), 'dir')
        mkdirSync(join(source, 'dist'))
        writeFileSync(join(source, 'dist', 'index.js'),
            'process.stderr.write("STALE_ARTIFACT\\n");' +
            'process.exit(77)\n')

        // Allowlist the environment: no user npmrc, cache, credentials,
        // provider settings, or Git identity/config leaks into the run.
        const env:NodeJS.ProcessEnv = {
            PATH: process.env.PATH,
            HOME: home,
            TMPDIR: artifactDir,
            XDG_CONFIG_HOME: home,
            GIT_CONFIG_GLOBAL: join(home, 'gitconfig'),
            GIT_CONFIG_NOSYSTEM: '1',
            npm_config_userconfig: join(home, 'npmrc'),
            npm_config_globalconfig: join(home, 'global-npmrc'),
            npm_config_cache: join(home, 'cache'),
            npm_config_offline: 'true',
            npm_config_audit: 'false',
            npm_config_fund: 'false',
        }
        execFileSync('npm', [
            'pack', '--pack-destination', artifactDir,
        ], { cwd: source, env, encoding: 'utf8', timeout: 120_000 })
        const tarballs = readdirSync(artifactDir)
            .filter(name => name.endsWith('.tgz'))
        t.equal(tarballs.length, 1, 'one fresh tarball created')
        const filename = tarballs[0]

        // Seed only installed runtime dependencies from our lockfile.
        // npm still installs the real tarball and creates its bin link;
        // an empty private cache and --offline prohibit registry access.
        const lock = JSON.parse(readFileSync(
            join(root, 'package-lock.json'), 'utf8'
        )) as { packages:Record<string, { dev?:boolean }> }
        for (const [path, info] of Object.entries(lock.packages)) {
            if (!path || info.dev) continue
            cpSync(join(root, path), join(consumer, path), {
                recursive: true,
            })
        }
        writeFileSync(join(consumer, 'package.json'),
            JSON.stringify({ private: true }))
        execFileSync('npm', [
            'install', '--offline', '--ignore-scripts', '--no-save',
            '--package-lock=false', '--no-audit', '--no-fund',
            join(artifactDir, filename),
        ], { cwd: consumer, env, encoding: 'utf8', timeout: 60_000 })
        const cliPath = join(consumer, 'node_modules', '.bin', 'redeye')
        t.ok(realpathSync(cliPath).startsWith(realpathSync(consumer)),
            'executes the installed consumer bin')
        const installed = join(consumer, 'node_modules',
            '@substrate-system', 'redeye', 'dist')
        t.ok(existsSync(join(installed, 'skills', 'tdd', 'SKILL.md')),
            'packed skills are installed')
        t.ok(existsSync(join(installed, 'docs-templates')),
            'packed document templates are installed')
        t.ok(!readFileSync(cliPath, 'utf8').includes('STALE_ARTIFACT'),
            'packing rebuilt the deliberately stale CLI')

        const marker = 'US018 packed prompt: quotes \'" and Unicode λ'
        writeFileSync(join(projectDir, '.scratch', FEAT, 'spec.md'),
            marker + '\n')
        writeFileSync(join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' }))
        commitAll(projectDir, 'add packed CLI ticket')
        const argvLog = join(artifactDir, 'argv.log')
        const stdinLog = join(artifactDir, 'stdin.log')
        const { code, stdout, stderr } = await spawnCli([
            FAKE_HERMES, '--spec', FEAT, '--concurrency', '1',
            '--timeout', '60', '--retries', '0', '--no-review',
            '--test-cmd', 'git log -1 --format=%s && ' +
                'cat hermes-change-*.txt',
        ], {
            cliPath,
            cwd: projectDir,
            timeoutMs: 90_000,
            env: {
                ...env,
                FAKE_HERMES_ARGV_LOG: argvLog,
                FAKE_HERMES_STDIN_LOG: stdinLog,
                FAKE_HERMES_OUTPUT: 'US018 final stdout\n',
                FAKE_HERMES_STDERR: 'US018 final stderr\n',
            },
        })
        t.equal(code, 0, `installed CLI exits 0: ${stderr}`)
        if (code !== 0) return
        t.deepEqual(readFileSync(argvLog, 'utf8').trim().split('\n')
            .map(line => JSON.parse(line)), [HERMES_REQUIRED_PREFIX],
        'one installed turn uses the exact launch contract')
        const prompt = readFileSync(stdinLog, 'utf8')
        t.ok(prompt.includes(marker + '\n'),
            'complete spec reaches stdin unchanged')
        t.equal(prompt.split(marker).length - 1, 1,
            'complete spec appears once')
        t.ok(prompt.includes('---- TICKET ----') &&
            prompt.includes('---- AGENT INSTRUCTIONS ----'),
        'installed CLI sends ticket and agent instructions')
        t.ok(readFileSync(join(issuesDir, '01-task.md'), 'utf8')
            .includes('**Status:** done'), 'ticket is done')
        const files = readdirSync(projectDir)
            .filter(name => name.startsWith('hermes-change-'))
        t.equal(files.length, 1, 'one controlled change merged')
        const content = readFileSync(join(projectDir, files[0]), 'utf8')
        const logsDir = join(projectDir, '.scratch', FEAT, 'logs')
        const names = readdirSync(logsDir)
        const gates = names.filter(name => name.endsWith('.test.log'))
        t.equal(gates.length, 1, 'real test gate ran once')
        const gate = readFileSync(join(logsDir, gates[0]), 'utf8')
        t.ok(gate.includes('hermes agent change') &&
            gate.includes(content), 'gate verified the committed change')
        t.ok(gitOut(projectDir, ['log', '--oneline'])
            .includes('hermes agent change'), 'agent commit merged')
        const attempts = names.filter(name =>
            name.endsWith('.log') && !name.endsWith('.test.log'))
        t.equal(attempts.length, 1, 'one attempt log retained')
        const log = readFileSync(join(logsDir, attempts[0]), 'utf8')
        for (const final of ['US018 final stdout', 'US018 final stderr']) {
            t.ok(log.includes(final), `${final} retained in attempt log`)
            t.ok(stdout.includes(final), `${final} reaches display`)
        }
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(templateDir, { recursive: true, force: true })
        rmSync(artifactDir, { recursive: true, force: true })
    }
})

// --- Running with the implement and review roles ---

// fakeClaudeEnv without the fake pi keys either, plus `extra`
function rolesEnv (
    extra:Record<string, string> = {}
):NodeJS.ProcessEnv {
    const env = fakeClaudeEnv()
    for (const key of FAKE_PI_KEYS) delete env[key]
    return { ...env, ...extra }
}

function readArgvLog (file:string):string[][] {
    return readFileSync(file, 'utf8')
        .split('\n')
        .filter(line => line !== '')
        .map(line => JSON.parse(line) as string[])
}

function readPiModelRecords (dir:string):{ model:string|null }[] {
    return readdirSync(dir).map(name => {
        return JSON.parse(
            readFileSync(join(dir, name), 'utf8')
        ) as { model:string|null }
    })
}

// The value after `flag` in an argv list, or undefined
function flagValue (argv:string[], flag:string):string|undefined {
    const i = argv.indexOf(flag)
    return i === -1 ? undefined : argv[i + 1]
}

test('CLI subprocess - bare redeye runs tickets with the ' +
    'implement role; role flags win, CLI flags fill in',
async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    const logDir = tmp()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(projectDir, '.redeye.json'),
            JSON.stringify({
                adversarial: {
                    implement: `${FAKE_CLAUDE} -m role-model`,
                    review: FAKE_PI,
                },
            })
        )
        commitAll(projectDir, 'add tickets and config')

        const argvLog = join(logDir, 'argv.log')
        const recordDir = join(logDir, 'pi')
        mkdirSync(recordDir)
        const { code, stdout, stderr } = await spawnCli([
            '--spec', FEAT,
            '-m', 'cli-model',
            '--effort', 'high',
            '--timeout', '10',
            '--test-cmd', 'true',
            '--retries', '0',
            '--no-review',
        ], {
            cwd: projectDir,
            env: rolesEnv({
                FAKE_CLAUDE_DELEGATE: MOCK_PASS,
                FAKE_CLAUDE_ARGV_LOG: argvLog,
                FAKE_PI_RECORD_DIR: recordDir,
                FAKE_PI_RESPONSES: 'clean',
                FAKE_PI_COUNTER: join(logDir, 'counter'),
            }),
            closeStdin: true,
        })

        t.equal(code, 0, 'exits 0: ' + stdout + stderr)
        const runs = readArgvLog(argvLog)
        t.equal(runs.length, 1, 'the implement provider ran once')
        t.equal(flagValue(runs[0], '--model'), 'role-model',
            'the role string model wins over -m')
        t.equal(flagValue(runs[0], '--effort'), 'high',
            'the CLI effort fills in what the role leaves out')
        const reviews = readPiModelRecords(recordDir)
        t.equal(reviews.length, 1, 'the review role ran once')
        t.equal(reviews[0].model, 'cli-model',
            'the CLI model fills in the review role')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(logDir, { recursive: true, force: true })
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - a CLI provider overrides implement in ' +
    'a run and says so', async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    const logDir = tmp()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(projectDir, '.redeye.json'),
            JSON.stringify({
                adversarial: {
                    implement: 'redeye-no-such-impl -m role-model',
                    review: FAKE_PI,
                },
            })
        )
        commitAll(projectDir, 'add tickets and config')

        const argvLog = join(logDir, 'argv.log')
        const { code, stdout, stderr } = await spawnCli([
            FAKE_CLAUDE,
            '--spec', FEAT,
            '--timeout', '10',
            '--test-cmd', 'true',
            '--retries', '0',
            '--no-review',
        ], {
            cwd: projectDir,
            env: rolesEnv({
                FAKE_CLAUDE_DELEGATE: MOCK_PASS,
                FAKE_CLAUDE_ARGV_LOG: argvLog,
                FAKE_PI_RESPONSES: 'clean',
                FAKE_PI_COUNTER: join(logDir, 'counter'),
            }),
            closeStdin: true,
        })

        t.equal(code, 0, 'exits 0: ' + stdout + stderr)
        t.ok(stdout.includes('overrides implement'),
            'logs that the CLI provider overrides implement')
        const runs = readArgvLog(argvLog)
        t.equal(runs.length, 1, 'the CLI provider ran the ticket')
        t.equal(flagValue(runs[0], '--model'), undefined,
            'the implement role model does not carry over')

        const integration = integrationBranches(projectDir)
        const logText = gitOut(projectDir, [
            'show',
            `${integration}:${ticketReviewPath(FEAT, '01-task.md')}`,
        ])
        const rounds = parseTicketReviewLog(logText)
            .filter(e => e.type === 'round') as TicketRoundEntry[]
        t.equal(rounds.length, 1, 'the log has one round')
        t.equal(rounds[0]?.implement, FAKE_CLAUDE,
            'the log records the implement role that ran')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(logDir, { recursive: true, force: true })
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - same provider and model warns in a run ' +
    'and the run goes ahead', async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    const logDir = tmp()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        // Only the review role names a model; -m fills in the
        // implement role, so both resolve to the same model.
        writeFileSync(
            join(projectDir, '.redeye.json'),
            JSON.stringify({
                adversarial: {
                    implement: FAKE_CLAUDE,
                    review: `${FAKE_CLAUDE} -m opus`,
                },
            })
        )
        commitAll(projectDir, 'add tickets and config')

        const { stdout, stderr } = await spawnCli([
            '--spec', FEAT,
            '-m', 'opus',
            '--timeout', '10',
            '--test-cmd', 'true',
            '--retries', '0',
            '--no-review',
        ], {
            cwd: projectDir,
            env: rolesEnv({ FAKE_CLAUDE_DELEGATE: MOCK_PASS }),
            closeStdin: true,
        })

        const all = stdout + stderr
        t.equal(all.split('same model').length - 1, 1,
            'warns once about the same model')
        t.notEqual(integrationBranches(projectDir), '',
            'the run went ahead and created its branch')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(logDir, { recursive: true, force: true })
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - an open review finding leaves the ticket ' +
    'unresolved, unmerged and blocking its dependent; exit 1',
async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    const logDir = tmp()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(issuesDir, '02-after.md'),
            makeTicketBody({ status: 'ready-for-agent', blockers: [1] })
        )
        // maxRounds 1: a single review decides the outcome
        writeFileSync(
            join(projectDir, '.redeye.json'),
            JSON.stringify({
                adversarial: {
                    implement: FAKE_CLAUDE,
                    review: FAKE_PI,
                    maxRounds: 1,
                    minRounds: 1,
                },
            })
        )
        commitAll(projectDir, 'add tickets and config')

        const argvLog = join(logDir, 'argv.log')
        const { code, stdout, stderr } = await spawnCli([
            '--spec', FEAT,
            '--timeout', '10',
            '--test-cmd', 'true',
            '--retries', '1',
            '--no-review',
        ], {
            cwd: projectDir,
            env: rolesEnv({
                FAKE_CLAUDE_DELEGATE: MOCK_PASS,
                FAKE_CLAUDE_ARGV_LOG: argvLog,
                FAKE_PI_RESPONSES: 'finding',
                FAKE_PI_COUNTER: join(logDir, 'counter'),
            }),
            closeStdin: true,
        })
        const all = stdout + stderr

        t.equal(code, 1, 'exits 1: ' + all)
        t.equal(readArgvLog(argvLog).length, 1,
            'only ticket 01 ran, once: not retried, 02 never ran')

        const integration = integrationBranches(projectDir)
        const status = (name:string) => {
            const body = gitOut(projectDir, [
                'show', `${integration}:.scratch/${FEAT}/issues/${name}`,
            ])
            return /\*\*Status:\*\*\s*(\S+)/.exec(body)?.[1]
        }
        t.equal(status('01-task.md'), 'ready-for-human',
            'the unresolved ticket is ready-for-human')
        t.equal(status('02-after.md'), 'ready-for-agent',
            'the dependent is untouched')
        t.ok(all.includes('02-after.md'),
            'the dependent is reported')

        const changed = gitOut(projectDir, [
            'log', integration, '--name-only', '--format=',
        ])
        t.ok(!changed.includes('mock-agent-change-'),
            'the ticket change is not merged')
        const branches = gitOut(projectDir, [
            'branch', '--list', '--format=%(refname:short)',
        ]).split('\n')
        t.ok(branches.some(b => b.includes('01-task') &&
            b !== integration), 'the ticket branch is kept')
        const worktrees = gitOut(projectDir, [
            'worktree', 'list', '--porcelain',
        ]).split('\n').filter(l => l.startsWith('worktree '))
        t.equal(worktrees.length, 1, 'the ticket worktree is removed')

        const progress = gitOut(projectDir, [
            'show', `${integration}:.scratch/${FEAT}/progress.md`,
        ])
        const progressFile = join(logDir, 'progress.md')
        writeFileSync(progressFile, progress)
        const entry = readProgress(progressFile)?.tickets.find(
            p => p.filename === '01-task.md'
        )
        t.equal(entry?.done, false, 'progress.md records 01 as not done')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(logDir, { recursive: true, force: true })
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - a dispute the reviewer keeps open until ' +
    'maxRounds leaves the ticket unresolved and unmerged; exit 1',
async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    const logDir = tmp()
    const recordDir = tmp()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(projectDir, '.redeye.json'),
            JSON.stringify({
                adversarial: {
                    implement: FAKE_CLAUDE,
                    review: FAKE_PI,
                    maxRounds: 2,
                    minRounds: 1,
                },
            })
        )
        commitAll(projectDir, 'add ticket and config')

        const { code, stdout, stderr } = await spawnCli([
            '--spec', FEAT,
            '--timeout', '10',
            '--test-cmd', 'true',
            '--retries', '1',
            '--retry-delay', '0',
            '--no-review',
        ], {
            cwd: projectDir,
            env: rolesEnv({
                FAKE_CLAUDE_DELEGATE: MOCK_REVIEW_AGENT,
                MOCK_RECORD_DIR: recordDir,
                MOCK_TICKET: 'pass',
                MOCK_FIX_RESPONSES: 'dispute',
                MOCK_FIX_COUNTER: join(logDir, 'fix-counter'),
                FAKE_PI_RESPONSES: 'finding,verdict-open',
                FAKE_PI_COUNTER: join(logDir, 'counter'),
            }),
            closeStdin: true,
        })
        const all = stdout + stderr
        t.equal(code, 1, 'exits 1: ' + all)

        const roles = readdirSync(recordDir).map(name => {
            return (JSON.parse(
                readFileSync(join(recordDir, name), 'utf8')
            ) as { role:string }).role
        })
        t.equal(roles.filter(r => r === 'ticket').length, 1,
            'implemented once, not retried')
        t.equal(roles.filter(r => r === 'fixer').length, 1,
            'the fixer runs after round 1 only')

        const integration = integrationBranches(projectDir)
        const body = gitOut(projectDir, [
            'show', `${integration}:.scratch/${FEAT}/issues/01-task.md`,
        ])
        t.equal(/\*\*Status:\*\*\s*(\S+)/.exec(body)?.[1],
            'ready-for-human', 'the ticket is ready-for-human')

        const changed = gitOut(projectDir, [
            'log', integration, '--name-only', '--format=',
        ])
        t.ok(!changed.includes('mock-change-'),
            'the ticket change is not merged')
        const branches = gitOut(projectDir, [
            'branch', '--list', '--format=%(refname:short)',
        ]).split('\n')
        t.ok(branches.some(b => b.includes('01-task') &&
            b !== integration), 'the ticket branch is kept')

        const entries = parseTicketReviewLog(gitOut(projectDir, [
            'show',
            `${integration}:${ticketReviewPath(FEAT, '01-task.md')}`,
        ]))
        const rounds = entries.filter(
            e => e.type === 'round'
        ) as TicketRoundEntry[]
        t.equal(rounds.length, 2, 'the log has both rounds')
        t.equal(rounds[0]?.findings[0]?.fixerResponse, 'disputed',
            'round 1 records the dispute')
        t.equal(rounds[1]?.findings[0]?.verdict, 'still-open',
            'round 2 keeps the finding open')
        const last = entries[entries.length - 1]
        t.ok(last?.type === 'terminal' &&
            last.outcome === 'unresolved', 'the loop ends unresolved')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(logDir, { recursive: true, force: true })
        rmSync(recordDir, { recursive: true, force: true })
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - a run interrupted after a recorded round ' +
    'resumes at the next round without implementing again',
async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    const logDir = tmp()
    const recordDir = tmp()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(projectDir, '.redeye.json'),
            JSON.stringify({
                adversarial: {
                    implement: FAKE_CLAUDE,
                    review: FAKE_PI,
                    maxRounds: 3,
                    minRounds: 1,
                },
            })
        )
        commitAll(projectDir, 'add ticket and config')

        const args = [
            '--spec', FEAT,
            '--timeout', '20',
            '--test-cmd', 'true',
            '--retries', '0',
            '--retry-delay', '0',
            '--no-review',
        ]
        // round 1 finds, the fixer fixes, round 2 hangs until the
        // run is interrupted; the resumed round 2 confirms the fix
        const env = rolesEnv({
            FAKE_CLAUDE_DELEGATE: MOCK_REVIEW_AGENT,
            MOCK_RECORD_DIR: recordDir,
            MOCK_TICKET: 'pass',
            MOCK_FIX_RESPONSES: 'fix-all',
            MOCK_FIX_COUNTER: join(logDir, 'fix-counter'),
            FAKE_PI_RESPONSES: 'finding,hang,verdict-fixed',
            FAKE_PI_COUNTER: join(logDir, 'counter'),
        })

        const logPath = join(
            projectDir, ticketReviewPath(FEAT, '01-task.md')
        )
        const piCounter = join(logDir, 'counter')
        const child = spawn(process.execPath, [CLI, ...args], {
            cwd: projectDir, env,
        })
        child.stdin.end()
        let firstOut = ''
        child.stdout.on('data', c => { firstOut += String(c) })
        child.stderr.on('data', c => { firstOut += String(c) })
        const exited = new Promise<number>(resolve => {
            child.on('exit', code => resolve(code ?? -1))
        })
        // the second reviewer has started once the counter reads 2
        const deadline = Date.now() + 20_000
        const hanging = ():boolean => existsSync(piCounter) &&
            readFileSync(piCounter, 'utf8').trim() === '2'
        while (!hanging() && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 100))
        }
        t.ok(hanging(), 'the round 2 reviewer started: ' + firstOut)
        child.kill('SIGINT')
        t.equal(await exited, 130, 'the first run is interrupted')
        const before = parseTicketReviewLog(readFileSync(logPath, 'utf8'))
        t.equal(before.filter(e => e.type === 'round').length, 1,
            'round 1 was recorded before the interrupt')

        t.equal(gitOut(projectDir, ['status', '--porcelain']), '',
            'the interrupted run leaves a clean tree')
        const { code, stdout, stderr } = await spawnCli(args, {
            cwd: projectDir, env, closeStdin: true,
        })
        const all = stdout + stderr
        t.equal(code, 0, 'the resumed run exits 0: ' + all)

        const roles = readdirSync(recordDir).map(name => {
            return (JSON.parse(
                readFileSync(join(recordDir, name), 'utf8')
            ) as { role:string }).role
        })
        t.equal(roles.filter(r => r === 'ticket').length, 1,
            'implemented once across both runs')

        const integration = integrationBranches(projectDir)
        const body = gitOut(projectDir, [
            'show', `${integration}:.scratch/${FEAT}/issues/01-task.md`,
        ])
        t.equal(/\*\*Status:\*\*\s*(\S+)/.exec(body)?.[1],
            'done', 'the ticket is done')
        const changed = gitOut(projectDir, [
            'log', integration, '--name-only', '--format=',
        ])
        t.ok(changed.includes('mock-change-'),
            'the ticket change is merged')

        const entries = parseTicketReviewLog(gitOut(projectDir, [
            'show',
            `${integration}:${ticketReviewPath(FEAT, '01-task.md')}`,
        ]))
        const rounds = entries.filter(
            e => e.type === 'round'
        ) as TicketRoundEntry[]
        t.deepEqual(rounds.map(r => r.round), [1, 2],
            'the log has round 1, then the resumed round 2')
        const last = entries[entries.length - 1]
        t.ok(last?.type === 'terminal' && last.outcome === 'pass',
            'the loop ends in a pass')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(logDir, { recursive: true, force: true })
        rmSync(recordDir, { recursive: true, force: true })
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - extra args after `--` reach every spawn, ' +
    'including the end-of-run review pass', async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    const logDir = tmp()
    const recordDir = join(logDir, 'records')
    mkdirSync(recordDir)
    try {
        writeFileSync(
            join(issuesDir, '01-pass.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        commitAll(projectDir, 'add tickets')

        const argvLog = join(logDir, 'argv.log')
        const { code, stdout, stderr } = await spawnCli([
            FAKE_CLAUDE,
            '--spec', FEAT,
            '--timeout', '30',
            '--retry-delay', '0',
            '--test-cmd', 'true',
            '--', '--some-flag',
        ], {
            cwd: projectDir,
            env: fakeClaudeEnv({
                FAKE_CLAUDE_DELEGATE: MOCK_REVIEW_AGENT,
                FAKE_CLAUDE_ARGV_LOG: argvLog,
                MOCK_RECORD_DIR: recordDir,
                MOCK_REVIEW: 'findings',
                MOCK_FIX: 'pass',
                MOCK_TICKET: 'pass',
            }),
            closeStdin: true,
        })

        t.equal(code, 0, 'exits 0: ' + stdout + stderr)
        const roles = readdirSync(recordDir).map(name => {
            return (JSON.parse(
                readFileSync(join(recordDir, name), 'utf8')
            ) as { role:string }).role
        })
        t.ok(roles.includes('ticket'), 'the ticket ran')
        t.ok(roles.includes('reviewer'), 'the review pass reviewed')
        t.ok(roles.includes('fixer'), 'the review pass fixed')
        const runs = readArgvLog(argvLog)
        t.equal(runs.length, roles.length,
            'one argv entry per spawn')
        t.ok(runs.every(argv => argv.includes('--some-flag')),
            'every spawn got the extra arg')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(logDir, { recursive: true, force: true })
        rmSync(templateDir, { recursive: true, force: true })
    }
})

test('CLI subprocess - the review role string\'s extra args reach ' +
    'review spawns only, and CLI extra args never do', async t => {
    const { projectDir, issuesDir, templateDir } = cliGitRepo()
    const logDir = tmp()
    try {
        writeFileSync(
            join(issuesDir, '01-task.md'),
            makeTicketBody({ status: 'ready-for-agent' })
        )
        writeFileSync(
            join(projectDir, '.redeye.json'),
            JSON.stringify({
                adversarial: {
                    implement: FAKE_CLAUDE,
                    review: `${FAKE_PI} -- --review-only`,
                    maxRounds: 1,
                    minRounds: 1,
                },
            })
        )
        commitAll(projectDir, 'add tickets and config')

        const claudeLog = join(logDir, 'claude-argv.log')
        const piLog = join(logDir, 'pi-argv.log')
        const { code, stdout, stderr } = await spawnCli([
            '--spec', FEAT,
            '--timeout', '30',
            '--test-cmd', 'true',
            '--retries', '0',
            '--', '--cli-extra',
        ], {
            cwd: projectDir,
            env: rolesEnv({
                FAKE_CLAUDE_DELEGATE: MOCK_PASS,
                FAKE_CLAUDE_ARGV_LOG: claudeLog,
                FAKE_PI_ARGV_LOG: piLog,
                FAKE_PI_RESPONSES: 'clean',
                FAKE_PI_COUNTER: join(logDir, 'counter'),
            }),
            closeStdin: true,
        })

        t.equal(code, 0, 'exits 0: ' + stdout + stderr)
        const implementRuns = readArgvLog(claudeLog)
        const reviewRuns = readArgvLog(piLog)
        t.ok(implementRuns.length > 0, 'the implement role ran')
        t.ok(reviewRuns.length > 0, 'the review role ran')
        t.ok(reviewRuns.every(argv => argv.includes('--review-only')),
            'every review spawn got the review role\'s extra arg')
        t.ok(reviewRuns.every(argv => !argv.includes('--cli-extra')),
            'no review spawn got the CLI extra arg')
        t.ok(reviewRuns.every(argv => {
            return argv[argv.length - 1]?.startsWith('@')
        }), 'the prompt file stays the last review arg')
        t.ok(implementRuns.every(argv => argv.includes('--cli-extra')),
            'every implement spawn got the CLI extra arg')
        t.ok(implementRuns.every(argv => {
            return !argv.includes('--review-only')
        }), 'no implement spawn got the review role\'s extra arg')
    } finally {
        removeWorktreesAndRepo(projectDir)
        rmSync(logDir, { recursive: true, force: true })
        rmSync(templateDir, { recursive: true, force: true })
    }
})
