import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import test from 'node:test'

const fixture = `
const readline = require('node:readline')
const { spawn } = require('node:child_process')
const { appendFileSync } = require('node:fs')
const phase = process.env.FIXTURE_EXIT_PHASE
let modelSet = false
function crash() {
  process.stderr.write('x'.repeat(32_768) + '\\n')
  process.stderr.write('\\x1b[31mFATAL ERROR: Allocation failed - JavaScript heap out of memory\\x1b[0m\\n' + 'x'.repeat(5000) + '\\nlast diagnostic\\n', () => process.exit(1))
}
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, type } = JSON.parse(line)
  appendFileSync(process.env.FIXTURE_RPC_LOG, type + '\\n')
  if (type === 'set_model') {
    if (phase === 'model setup') return crash()
    modelSet = true
  }
  if (phase === 'session load' && type === 'get_messages') return crash()
  if (phase === 'model usage' && modelSet && type === 'get_session_stats') return crash()
  if (phase === 'usage' && type === 'get_session_stats') {
    // Keep the pipe open past the usage timeout, but let this descendant exit on its own.
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1600)'], { stdio: ['ignore', 'ignore', 2] }).unref()
    setTimeout(crash, 900)
    return
  }
  const model = { provider: 'fixture', id: 'test' }
  const data = {
    get_state: { model, thinkingLevel: 'off' },
    get_available_models: { models: [model] },
    get_available_thinking_levels: { levels: ['off'] },
    get_commands: { commands: [] },
  }[type]
  const reply = JSON.stringify({ type: 'response', id, command: type, success: true, data }) + '\\n'
  process.stdout.write(reply, () => {
    if (type !== 'prompt') return
    if (phase === 'usage') throw new Error('Pi received a prompt after the usage request')
    crash()
  })
})
`

for (const phase of ['prompt', 'usage', 'model setup', 'model usage', 'session load'])
  test(`ACP reports a safe diagnosis exactly once when Pi dies during ${phase}`, { timeout: 5_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-acp-exit-'))
    const rpcLog = join(root, 'rpc.log')
    const storedSessionId = 'stored-session'
    if (phase === 'session load') {
      const sessions = join(root, 'sessions')
      mkdirSync(sessions)
      writeFileSync(
        join(sessions, 'stored.jsonl'),
        JSON.stringify({ type: 'session', version: 3, id: storedSessionId, cwd: root }) + '\n'
      )
    }
    const windows = process.platform === 'win32'
    const launcher = join(root, windows ? 'pi.cmd' : 'pi')
    const script = join(root, 'fixture.cjs')
    writeFileSync(script, fixture)
    writeFileSync(
      launcher,
      windows
        ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
      { mode: 0o755 }
    )
    const child = spawn(process.execPath, ['--import', 'tsx', resolve('src/index.ts')], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PI_ACP_PI_COMMAND: launcher,
        PI_CODING_AGENT_DIR: root,
        HOME: root,
        USERPROFILE: root,
        FIXTURE_RPC_LOG: rpcLog,
        FIXTURE_EXIT_PHASE: phase
      },
      stdio: 'pipe'
    })
    const closed = once(child, 'close')
    const output: string[] = []
    const errors: Buffer[] = []
    child.stderr.on('data', chunk => errors.push(chunk))
    const lines = createInterface({ input: child.stdout })
    lines.on('line', line => output.push(line))
    const input = lines[Symbol.asyncIterator]()
    const send = (id: number, method: string, params: object) => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    }
    const receive = async (ids: number[]) => {
      const remaining = new Set(ids)
      const responses = []
      while (remaining.size > 0) {
        const line = await input.next()
        assert.equal(line.done, false)
        const message = JSON.parse(line.value!)
        if (remaining.delete(message.id)) responses.push(message)
      }
      return responses
    }
    try {
      send(1, 'initialize', { protocolVersion: 1 })
      await receive([1])
      const expected = phase === 'prompt' || phase === 'usage' ? [3, 4] : [3]
      if (phase === 'session load') {
        send(3, 'session/load', { sessionId: storedSessionId, cwd: root, mcpServers: [] })
      } else {
        send(2, 'session/new', { cwd: root, mcpServers: [] })
        const [session] = await receive([2])
        assert.ok(session.result?.sessionId, JSON.stringify(session.error))
        const { sessionId } = session.result
        if (phase === 'model setup' || phase === 'model usage') {
          // Finish the startup usage query before setting the model.
          while (true) {
            const line = await input.next()
            assert.equal(line.done, false)
            const message = JSON.parse(line.value!)
            if (message.params?.update?.sessionUpdate === 'available_commands_update') break
          }
          send(3, 'session/set_config_option', { sessionId, configId: 'model', value: 'fixture/test' })
        } else {
          const prompt = { sessionId, prompt: [{ type: 'text', text: 'review' }] }
          send(3, 'session/prompt', prompt)
          send(4, 'session/prompt', prompt)
        }
      }
      for (const turn of await receive(expected)) {
        assert.equal(turn.error?.code, -32603)
        assert.match(
          turn.error.data.details,
          /pi process exited \(code=1, signal=null\).*JavaScript heap out of memory/
        )
        assert.equal(turn.error.message, 'Internal error')
        assert.equal(typeof turn.error.data.stderrTail, 'string', 'expected private ACP stderr tail')
        assert.ok(Buffer.byteLength(turn.error.data.stderrTail) <= 4096)
        assert.ok(turn.error.data.stderrTail.split('\n').length <= 50)
        assert.match(turn.error.data.stderrTail, /last diagnostic$/)
        assert.doesNotMatch(turn.error.data.stderrTail, /\x1b/)
      }
      child.stdin.end()
      await closed
      for (const id of expected) assert.equal(output.filter(line => JSON.parse(line).id === id).length, 1)
      assert.doesNotMatch(Buffer.concat(errors).toString(), /last diagnostic|x{50}/)
      const commands = readFileSync(rpcLog, 'utf8').trim().split('\n')
      if (phase === 'model usage') {
        assert.equal(commands.filter(type => type === 'set_model').length, 1)
        assert.deepEqual(
          commands.slice(commands.indexOf('set_model')).filter(type => type === 'get_session_stats'),
          ['get_session_stats']
        )
      } else if (phase === 'session load') {
        assert.equal(commands.filter(type => type === 'get_messages').length, 1)
      }
      if (phase === 'model usage' || phase === 'session load') assert.ok(!commands.includes('prompt'))
    } finally {
      child.kill()
      await closed
      rmSync(root, { recursive: true, force: true })
    }
  })
