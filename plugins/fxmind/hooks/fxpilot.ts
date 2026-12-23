import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import { tr } from './i18n'

// fxpilot drawings. The person draws over the game in fxpilot's window and types a note; its local daemon hands that to
// one open conversation, which polls for it here and submits it as the person's message.

type On = Parameters<Register>[0]

const TICK_MS = 1000
export const SCAN_MS = 10_000
const POLL_TIMEOUT_MS = 2000
const RESULT_TIMEOUT_MS = 5000
const TITLE_CHARS = 60
export const EMPTY_NOTE = 'Look at what I marked on the game screen.'

type Daemon = { url: string; token: string; dirs: string[] }
type Drawing = { id: string; player: number; note: string; path: string }

/** Kept in the session's state, so a reload does not lose it: the person's last prompt, and the images delivered. */
const state = atom({ plugin: 'fxmind', key: 'fxpilot' } as const, { activeAt: 0, paths: [] as readonly string[] })

let loop: 'start' | 'draw' | null = null
let timer: { cancel: () => void } | undefined
let ticking = false
let scannedAt: number | undefined
let daemons: Daemon[] = []
/** Daemons that did not answer: left alone until the next discovery read. */
const failed = new Set<string>()
let sessionTitle = ''

/** Forward slashes, no trailing slash, lower case: how folders and paths are compared. */
const norm = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

/** Whether a session in `cwds` is a daemon's: one of its folders is, is inside, or holds one of the daemon's. A session
 * at a drive root, `/` or the home folder holds too much to count by holding. */
export function sameProject(cwds: readonly string[], dirs: readonly string[], home: string): boolean {
  return cwds.map(norm).some(cwd => {
    const broad = cwd === '' || /^[a-z]:$/.test(cwd) || cwd === norm(home)
    return dirs.map(norm).some(dir => dir !== '' && (cwd === dir || cwd.startsWith(`${dir}/`) || (!broad && dir.startsWith(`${cwd}/`))))
  })
}

/** A discovery file's daemon, only when it listens on this machine. */
export function parseDaemon(text: string): Daemon | undefined {
  try {
    const d = JSON.parse(text) as { url?: unknown; token?: unknown; server_dir?: unknown; config_dir?: unknown }
    if (typeof d.url !== 'string' || typeof d.token !== 'string') return undefined
    const url = d.url.replace(/\/+$/, '')
    if (!/^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/i.test(url)) return undefined
    return { url, token: d.token, dirs: [d.server_dir, d.config_dir].filter((x): x is string => typeof x === 'string' && x !== '') }
  } catch {
    return undefined
  }
}

export function drawingPrompt(d: Drawing): string {
  return `${d.note.trim() || EMPTY_NOTE}\n\n[Sent from fxpilot: my drawing over the game screen (player ${d.player}) is in the image "${d.path}". Read it before answering. The marks are mine, not part of the game.]`
}

/** A local image only: its Read is allowed without a prompt, so nothing else, nor a network path, gets through. */
function parseDrawing(value: unknown): Drawing | undefined {
  const m = value as { id?: unknown; player?: unknown; note?: unknown; path?: unknown } | null | undefined
  if (!m || typeof m.id !== 'string' || typeof m.path !== 'string') return undefined
  if (!/\.(jpe?g|png|webp)$/i.test(m.path) || /["\r\n]/.test(m.path) || /^[\\/]{2}/.test(m.path)) return undefined
  return { id: m.id, path: m.path, player: typeof m.player === 'number' ? m.player : 1, note: typeof m.note === 'string' ? m.note : '' }
}

async function homeDir($: EngineInterface): Promise<string> {
  return ((await $.env.get('USERPROFILE')) || (await $.env.get('HOME')) || '').replace(/\\/g, '/').replace(/\/+$/, '')
}

async function scan($: EngineInterface, home: string): Promise<Daemon[]> {
  const dir = `${home}/.fxpilot/daemons`
  // No folder, no fxpilot.
  if (!(await $.fs.exists(dir))) return []
  const found: Daemon[] = []
  for (const entry of await $.fs.list(dir)) {
    if (!entry.name.endsWith('.json')) continue
    const daemon = parseDaemon(String(await $.fs.read(`${dir}/${entry.name}`).catch(() => '')))
    if (daemon) found.push(daemon)
  }
  return found
}

async function post($: EngineInterface, daemon: Daemon, path: string, body: unknown, timeoutMs: number) {
  return $.http.fetch(`${daemon.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-fxpilot-token': daemon.token },
    body: JSON.stringify(body),
    timeoutMs,
    redirect: 'manual',
  })
}

/** The drawing goes in as the person's message, into the running turn when there is one; the daemon is told the outcome. */
async function deliver($: EngineInterface, daemon: Daemon, drawing: Drawing) {
  const path = norm(drawing.path)
  await update($, state, s => ({ ...s, paths: [...s.paths.filter(p => p !== path), path] }))
  let delivered = false
  try {
    const sent = await $.prompt.submit({ text: drawingPrompt(drawing), asUser: true, wait: false })
    delivered = sent.drop === undefined
  } catch {
    delivered = false
  }
  if (!delivered) {
    await update($, state, s => ({ ...s, paths: s.paths.filter(p => p !== path) }))
    $.ui.toast(tr('fxmind: your drawing did not get into the chat. The agent can still read it with user_drawing.'))
  }
  await post($, daemon, '/agent/result', { id: drawing.id, delivered }, RESULT_TIMEOUT_MS).catch(() => undefined)
}

async function poll($: EngineInterface, daemon: Daemon, body: unknown) {
  try {
    const res = await post($, daemon, '/agent/poll', body, POLL_TIMEOUT_MS)
    if (res.status !== 200) throw new Error(`status ${res.status}`)
    const drawing = parseDrawing((JSON.parse(res.text) as { message?: unknown }).message)
    // Not awaited: a submit can take long to settle, and the polls go on meanwhile.
    if (drawing) void deliver($, daemon, drawing).catch(() => undefined)
  } catch {
    failed.add(daemon.url)
  }
}

async function tick($: EngineInterface) {
  if (ticking) return
  ticking = true
  try {
    // Nothing draws a `claude -p` run: it never takes a message.
    if (!(await $.session.surfaces()).length) return
    const now = await $.clock.now()
    const home = await homeDir($)
    if (!home) return
    if (scannedAt === undefined || now - scannedAt >= SCAN_MS) {
      scannedAt = now
      failed.clear()
      daemons = await scan($, home)
    }
    if (!daemons.length) return
    const cwd = await $.session.cwd()
    const cwds = [cwd, await $.session.root().catch(() => cwd)]
    const mine = daemons.filter(d => !failed.has(d.url) && sameProject(cwds, d.dirs, home))
    if (!mine.length) return
    const folder = cwd.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() ?? ''
    let { activeAt } = await read($, state)
    // Loaded with no session start and nothing typed yet: this is when it was first seen.
    if (!activeAt) {
      activeAt = now
      await update($, state, s => ({ ...s, activeAt: now }))
    }
    const body = { session: await $.session.id(), title: (sessionTitle || folder).slice(0, TITLE_CHARS), active_at: activeAt }
    await Promise.all(mine.map(d => poll($, d, body)))
  } catch {
    // Never reaches the person, nor the log each second.
  } finally {
    ticking = false
  }
}

/** One loop per load (a reload stops the old one's timers). Only a session start replaces one, a draw's, which may
 * end with its request. */
function startLoop($: EngineInterface, from: 'start' | 'draw') {
  if (loop === 'start' || loop === from) return
  loop = from
  timer?.cancel()
  timer = $.clock.every(TICK_MS, () => void tick($))
}

// effort.tsx holds session.start, prompt.submit and the band's draw, one hook an event, and calls these from them.

export async function fxpilotStart($: EngineInterface) {
  startLoop($, 'start')
  await touch($)
}

/** A reload may bring no session start: the band's draw starts the loop too. */
export function fxpilotDraw($: EngineInterface) {
  startLoop($, 'draw')
}

/** Only what the person sends moves their last prompt; never throws, the prompt goes on as it is. */
export async function fxpilotPrompt($: EngineInterface, e: { origin: { kind: string } }) {
  const kind = e.origin.kind
  if (kind === 'composer' || kind === 'bridge' || kind === 'sdk') await touch($).catch(() => undefined)
}

/** The conversation's title, where the app names one. */
export function fxpilotTitle(title: string | undefined) {
  sessionTitle = title ?? sessionTitle
}

async function touch($: EngineInterface) {
  const now = await $.clock.now()
  await update($, state, s => ({ ...s, activeAt: now }))
}

export function registerFxpilot(on: On) {
  loop = null
  timer = undefined
  ticking = false
  scannedAt = undefined
  daemons = []
  failed.clear()
  sessionTitle = ''

  on('classic.UserPromptSubmit', ($, e, next) => {
    fxpilotTitle(e.session_title)
    return next(e)
  })

  // Reading a delivered drawing asks nothing, though it lies outside the project. Only a plain ask of the engine's is
  // turned: a deny, a rule of the person's or a hook's ask stands.
  on('tool.check', { tool: 'Read' }, async ($, e, next) => {
    const verdict = await next(e)
    if (verdict.decision !== 'ask' || verdict.rule !== undefined || verdict.hook !== undefined || verdict.setting !== undefined) return verdict
    if (e.ceiling !== undefined && e.ceiling !== 'allow') return verdict
    const path = (e.input as { file_path?: unknown } | null)?.file_path
    if (typeof path !== 'string' || !(await read($, state)).paths.includes(norm(path))) return verdict
    return { decision: 'allow' as const, reason: 'A drawing the person sent from fxpilot' }
  })
}
