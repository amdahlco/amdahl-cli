// End to end: the built `amdahl` command against a local stand-in server
// whose replies carry `notices` beside `data`, as the server does when a
// request sends a deprecated field (for example a `context` field a prompt
// run ignores). `{data, notices}` is the same response wrapper as `{data}`: the
// command reads `data`, and prints each notice's `fix` as one line on stderr,
// so `--json` output on stdout stays one clean JSON document.
//
// The CLI is bundled with the repo's tsup config into a temporary folder and
// run as a child process, the way a user runs it.

import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const root = join(__dirname, '..')
const KEY = `amdhl_${'c'.repeat(48)}`
const RUN = 'opt_cccccccccccccccccccccccccccccccc'
const FIX_STAGE = "Say it in a recipient's recipient_notes in place of context.stage."
const FIX_TOUCHES = 'Put what the earlier emails said in the prompt in place of context.prior_touches.'

function notice(field: string, fix: string) {
  return { kind: 'deprecated', operation: 'messages.optimize_prompt', field, sunset_date: null, fix, docs_url: 'https://docs.amdahl.ai/changes' }
}

let server: Server
let apiUrl = ''
let work = ''
let cli = ''

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), 'amdahl-notices-'))
  const out = join(work, 'dist')
  const built = spawnSync(process.execPath, [join(root, 'node_modules', 'tsup', 'dist', 'cli-default.js'), '--out-dir', out, '--silent'], { cwd: root, encoding: 'utf8' })
  if (built.status !== 0) throw new Error(`build failed: ${built.stderr}${built.stdout}`)
  cli = join(out, 'amdahl.js')

  server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk: Buffer) => (raw += chunk.toString('utf8')))
    req.on('end', () => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: { code: 'unauthorized', message: 'No key.' } })
      const path = (req.url ?? '').split('?')[0]
      const input = raw ? (JSON.parse(raw) as { message?: string; context?: Record<string, unknown> }) : {}

      if (path === '/api/platform/v1/messages/outbound_prompt' && req.method === 'POST') {
        return send(202, {
          data: {
            success: true,
            run_id: RUN,
            status: 'pending',
            mode: 'improve',
            recipients: { labels: ['Northwind'], sampled: true },
            replayed: false,
            poll: { uri: `optimize_prompt_run://${RUN}`, wait_ms_max: 30000 },
            ignored_params: ['context.stage', 'context.prior_touches'],
          },
          notices: [notice('context.stage', FIX_STAGE), notice('context.prior_touches', FIX_TOUCHES)],
        })
      }
      if (path === `/api/platform/v1/messages/outbound_prompt/${RUN}` && req.method === 'GET') {
        // The same notice again on a later reply prints once.
        return send(200, {
          data: { run_id: RUN, status: 'complete', mode: 'improve', outcome: 'kept', summary: 'Your prompt already does well.', emails: [] },
          notices: [notice('context.stage', FIX_STAGE)],
        })
      }
      if (path === '/api/platform/v1/messages/outbound' && req.method === 'POST') {
        if (input.message?.includes('refuse')) {
          return send(400, { data: { error: { code: 'invalid_input', message: 'The message is empty after its greeting.' } }, notices: [notice('keep_cta', 'Send the ask in context.ask in place of keep_cta.')] })
        }
        return send(200, {
          data: { ok: true, message: `better: ${input.message}`, summary: 'Tighter opener.', unchanged: false, run_id: 'r1' },
          notices: [{ ...notice('keep_cta', 'Send the ask in context.ask in place of keep_cta.'), operation: 'messages.optimize' }],
        })
      }
      send(404, { error: { code: 'not_found', message: `No route ${req.method} ${path}` } })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  writeFileSync(join(work, 'prompt.txt'), 'Write a first-touch email to a Head of Platform.\n')
  writeFileSync(join(work, 'ctx.json'), JSON.stringify({ rules: ['Be brief.'], stage: 'customer', prior_touches: [{ summary: 'Intro email.' }] }))
  writeFileSync(join(work, 'draft.txt'), 'Hi Dana, quick note about pricing.\n')
  writeFileSync(join(work, 'refuse.txt'), 'Hi Dana, refuse this one.\n')
}, 60000)

afterAll(() => {
  server?.close()
})

/** Run the built CLI with an API key against the stand-in server. */
function amdahl(...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: work,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: work,
        XDG_CONFIG_HOME: join(work, '.config'),
        AMDAHL_API_KEY: KEY,
        AMDAHL_API_URL: apiUrl,
        AMDAHL_FEEDBACK_PROMPT: '0',
        AMDAHL_FEEDBACK_LINK: '0',
        NO_COLOR: '1',
        CI: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')))
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')))
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

describe('a reply with notices beside data', () => {
  it('amdahl prompt --no-wait: records the run, prints each fix on stderr', async () => {
    const r = await amdahl('prompt', 'prompt.txt', '--context', 'ctx.json', '--no-wait')
    expect(r.stderr).not.toContain('sent no run id')
    expect(r.code).toBe(0)
    expect(r.stdout + r.stderr).toContain(RUN)
    expect(r.stderr).toContain(`Notice: ${FIX_STAGE}\n`)
    expect(r.stderr).toContain(`Notice: ${FIX_TOUCHES}\n`)
    expect(r.stdout).not.toContain('Notice:')
  })

  it('amdahl prompt --json: stdout is one JSON document with the run id; notices only on stderr', async () => {
    const r = await amdahl('prompt', 'prompt.txt', '--context', 'ctx.json', '--no-wait', '--json')
    expect(r.code).toBe(0)
    const result = JSON.parse(r.stdout) as { ok?: boolean; started?: { run_id?: string; notices?: unknown } }
    expect(result.ok).toBe(true)
    expect(result.started?.run_id).toBe(RUN)
    expect(result.started).not.toHaveProperty('notices')
    expect(r.stderr).toContain(`Notice: ${FIX_STAGE}\n`)
  })

  it('amdahl prompt (waits): a notice repeated on the poll prints once', async () => {
    const r = await amdahl('prompt', 'prompt.txt', '--context', 'ctx.json')
    expect(r.code).toBe(0)
    expect(r.stderr.split(`Notice: ${FIX_STAGE}\n`).length - 1).toBe(1)
  })

  it('amdahl outbound --json: reads the message out of data', async () => {
    const r = await amdahl('outbound', 'draft.txt', '--json')
    expect(r.code).toBe(0)
    const result = JSON.parse(r.stdout) as { ok?: boolean; result?: { message?: string } }
    expect(result.ok).toBe(true)
    expect(result.result?.message?.trim()).toBe('better: Hi Dana, quick note about pricing.')
    expect(r.stderr).toContain('Notice: Send the ask in context.ask in place of keep_cta.\n')
  })

  it('a refusal inside the response wrapper: says the server message, not the status line', async () => {
    const r = await amdahl('outbound', 'refuse.txt')
    expect(r.code).not.toBe(0)
    expect(r.stderr).toContain('The message is empty after its greeting.')
    expect(r.stderr).not.toContain('Request failed: 400')
  })
})
