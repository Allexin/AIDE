import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { killAllProcessTreesSync, runProcess } from './processRunner'

const FAKE_CLI = join(__dirname, 'testing', 'fakeCli.cjs')

function fake(steps: unknown[], extra: { stdin?: string; timeoutMs?: number; onLine?: (line: string) => void } = {}): ReturnType<typeof runProcess> {
  return runProcess({
    command: process.execPath,
    args: [FAKE_CLI],
    cwd: __dirname,
    env: { ...process.env, FAKE_CLI_SCRIPT: JSON.stringify(steps) },
    stdin: extra.stdin,
    timeoutMs: extra.timeoutMs,
    onStdoutLine: extra.onLine,
    label: 'test'
  })
}

function parseLinuxProcState(stat: string): string | null {
  const closeParen = stat.lastIndexOf(')')
  if (closeParen < 0) return null
  return stat.slice(closeParen + 1).trimStart()[0] ?? null
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  // On Linux, `kill(pid, 0)` still succeeds for zombie (`Z`) / dead (`X`) processes until reaped.
  if (process.platform === 'linux') {
    try {
      const state = parseLinuxProcState(readFileSync(`/proc/${pid}/stat`, 'utf8'))
      if (state === 'Z' || state === 'X' || state === 'x') return false
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ESRCH') return false
      throw err
    }
  }
  return true
}

async function waitForExit(pid: number, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (isAlive(pid) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20))
  }
  return !isAlive(pid)
}

describe('runProcess', () => {
  it('frames stdout into lines and passes stdin', async () => {
    const lines: string[] = []
    const handle = fake([{ out: 'first' }, { echoStdin: true }, { out: 'last' }], { stdin: 'hello\nworld', onLine: (l) => lines.push(l) })
    const result = await handle.done
    expect(result.exitCode).toBe(0)
    expect(lines).toEqual(['first', JSON.stringify('hello\nworld'), 'last'])
  })

  it('reports non-zero exit and stderr tail', async () => {
    const result = await fake([{ err: 'boom' }, { exit: 3 }]).done
    expect(result.exitCode).toBe(3)
    expect(result.stderrTail).toContain('boom')
    expect(result.timedOut).toBe(false)
  })

  it('kills on timeout', async () => {
    const started = Date.now()
    const result = await fake([{ sleep: 30_000 }], { timeoutMs: 500 }).done
    expect(result.timedOut).toBe(true)
    expect(Date.now() - started).toBeLessThan(10_000)
  })

  it('cancel kills the whole process tree', async () => {
    let grandchild = 0
    const handle = fake([{ spawnChild: true }, { sleep: 30_000 }], {
      onLine: (line) => { grandchild = (JSON.parse(line) as { grandchild: number }).grandchild }
    })
    for (let i = 0; i < 100 && !grandchild; i++) await new Promise((r) => setTimeout(r, 50))
    expect(grandchild).toBeGreaterThan(0)
    expect(isAlive(grandchild)).toBe(true)
    await handle.cancel()
    const result = await handle.done
    expect(result.cancelled).toBe(true)
    expect(await waitForExit(grandchild)).toBe(true)
  })

  it('killAllProcessTreesSync kills live trees immediately', async () => {
    let grandchild = 0
    const handle = fake([{ spawnChild: true }, { sleep: 30_000 }], {
      onLine: (line) => { grandchild = (JSON.parse(line) as { grandchild: number }).grandchild }
    })
    for (let i = 0; i < 100 && !grandchild; i++) await new Promise((r) => setTimeout(r, 50))
    expect(grandchild).toBeGreaterThan(0)
    expect(isAlive(grandchild)).toBe(true)
    expect(handle.pid).toBeGreaterThan(0)
    const started = Date.now()
    const killSpy = process.platform !== 'win32' ? vi.spyOn(process, 'kill') : null
    try {
      expect(killAllProcessTreesSync()).toBe(1)
      if (killSpy) {
        expect(killSpy).toHaveBeenCalledWith(-handle.pid!, 'SIGKILL')
      } else {
        expect(isAlive(grandchild)).toBe(false)
      }
    } finally {
      killSpy?.mockRestore()
    }
    const result = await handle.done
    if (process.platform !== 'win32') expect(result.signal).toBe('SIGKILL')
    expect(await waitForExit(grandchild)).toBe(true)
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('streams newline-free stdout chunks via onStdout without waiting for a newline', async () => {
    const chunks: string[] = []
    const handle = runProcess({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("chunk1"); setTimeout(() => process.stdout.write("chunk2"), 40)'],
      cwd: __dirname,
      onStdout: (chunk) => chunks.push(chunk),
      label: 'test-chunk'
    })
    const result = await handle.done
    expect(result.exitCode).toBe(0)
    expect(chunks.join('')).toBe('chunk1chunk2')
  })

  it('reports a spawn error for a missing executable', async () => {
    const result = await runProcess({ command: 'definitely-not-a-real-binary-xyz', args: [], cwd: __dirname, label: 'test' }).done
    expect(result.spawnError).toBeTruthy()
  })
})

describe('parseLinuxProcState', () => {
  it('reads process state even when comm contains spaces and parentheses', () => {
    expect(parseLinuxProcState('1234 (node) S 1 1234 1234 0 -1')).toBe('S')
    expect(parseLinuxProcState('1234 (node) Z 1 1234 1234 0 -1')).toBe('Z')
    expect(parseLinuxProcState('1234 (my (weird) proc) X 1 1234 1234')).toBe('X')
    expect(parseLinuxProcState('malformed')).toBeNull()
  })
})
