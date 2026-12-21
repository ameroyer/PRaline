import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type {
  Batch,
  CommentsData,
  Job,
  KbData,
  KbEntry,
  Load,
  PrRow,
  PrsData,
  ReviewDraft,
  SortOrder,
} from '../types'
import { LOGO_SIZE, logoRgba, logoSvg, type Mood } from './logo'

// Two panes over `praline data <view>`: the open PRs of a repo, and its shared
// knowledge base. Each pane shows the session's repo unless its command was
// given a target: a checkout path, or `owner/repo` for any repo on GitHub. The panes hold no logic of their own: PRaline
// prints JSON, the panes draw it. Reviews and knowledge updates are handed to
// the model through a prompt, so they run with the skills, the MCP server and
// the approval step, never from a button directly.

const PRS_PANE = 'praline-prs'
const KB_PANE = 'praline-knowledge'
const ALL = 'all'
const MAP = 'map'

// Bump a tag when the stored shape changes: the old value is then read as the
// initial one instead of being misread.
const prs = atom({ plugin: 'praline', key: 'prs' } as const, { status: 'idle' } as Load<PrsData>, {
  shape: 'prs-1',
})
const comments = atom(
  { plugin: 'praline', key: 'comments' } as const,
  {} as Record<string, Load<CommentsData>>,
  { shape: 'comments-1' },
)
const expanded = atom({ plugin: 'praline', key: 'expanded' } as const, [] as number[], {
  shape: 'expanded-1',
})
const kb = atom({ plugin: 'praline', key: 'kb' } as const, { status: 'idle' } as Load<KbData>, {
  shape: 'kb-1',
})
const kbSection = atom({ plugin: 'praline', key: 'kbSection' } as const, ALL, { shape: 's-1' })
const kbQuery = atom({ plugin: 'praline', key: 'kbQuery' } as const, '', { shape: 'q-1' })
const kbOpen = atom({ plugin: 'praline', key: 'kbOpen' } as const, [] as string[], {
  shape: 'open-1',
})

// What each pane was opened on: '' for the session's own repo, else the
// argument its command was given.
const prsTarget = atom({ plugin: 'praline', key: 'prsTarget' } as const, '', { shape: 't-1' })
const kbTarget = atom({ plugin: 'praline', key: 'kbTarget' } as const, '', { shape: 't-1' })
// The PR the pane was opened on (`/praline-prs owner/repo#12`), 0 for none: it
// is listed first and expanded, since a pane cannot be scrolled to a card.
const focus = atom({ plugin: 'praline', key: 'focus' } as const, 0, { shape: 'f-1' })

// How "Review with PRaline" runs: false hands it to this Claude session, true
// runs PRaline's own isolated review and brings the draft back into the pane.
const independent = atom({ plugin: 'praline', key: 'independent' } as const, false, {
  shape: 'i-1',
})
const models = atom({ plugin: 'praline', key: 'models' } as const, {} as Record<string, string>, {
  shape: 'm-1',
})
const jobs = atom({ plugin: 'praline', key: 'jobs' } as const, {} as Record<string, Job>, {
  shape: 'j-1',
})
// Which draft comments are ticked for posting, per PR. Absent means all.
const picks = atom({ plugin: 'praline', key: 'picks' } as const, {} as Record<string, number[]>, {
  shape: 'p-1',
})
// The PR whose Review button is asking "now or add to batch?", 0 for none.
const asking = atom({ plugin: 'praline', key: 'asking' } as const, 0, { shape: 'a-1' })
const batch = atom(
  { plugin: 'praline', key: 'batch' } as const,
  { active: false, selected: [] } as Batch,
  { shape: 'b-1' },
)

// How the PR list is ordered, and whether draft PRs are listed at all.
const sortBy = atom({ plugin: 'praline', key: 'sortBy' } as const, 'updated' as SortOrder, {
  shape: 'sort-1',
})
const showDrafts = atom({ plugin: 'praline', key: 'showDrafts' } as const, false, {
  shape: 'd-1',
})

const SORTS: { value: SortOrder; label: string }[] = [
  { value: 'updated', label: 'Recently updated' },
  { value: 'newest', label: 'Newest first' },
  { value: 'oldest', label: 'Oldest first' },
  { value: 'review', label: 'Review order (stacks bottom-up)' },
]

const MODELS = ['sonnet', 'opus', 'haiku'] as const
const DEFAULT_MODEL = 'sonnet'
const POLL_MS = 4_000
// A review handed to the chat that has saved no draft by then is forgotten,
// so a request that went nowhere does not block the button for good.
const REQUEST_TIMEOUT_MS = 30 * 60_000

type Engine = EngineInterface

const TARGET_HINT = '[path | owner/repo]'
const PRS_HINT = '[path | owner/repo][#PR]'

// `cli/cli#12`, `~/src/other#12` or `#12` alone: the target, and the PR to open on.
export function splitFocus(args: string): { target: string; pr: number } {
  const found = /^(.*?)#(\d+)$/.exec(args.trim())
  return found ? { target: found[1]!.trim(), pr: Number(found[2]) } : { target: args.trim(), pr: 0 }
}
// A path must start with /, ~ or . so that `owner/repo` is never read as one.
const SLUG = /^[\w.-]+\/[\w.-]+$/

function targetArgs(target: string, cwd: string): string[] {
  const t = target.trim()
  if (!t) return ['--dir', cwd]
  if (SLUG.test(t) && !/^[.~/]/.test(t)) return ['--dir', cwd, '--repo', t]
  return ['--dir', /^[~/]/.test(t) ? t : `${cwd}/${t}`]
}

// --- Talking to PRaline ------------------------------------------------------

// Runs one of PRaline's JSON subcommands (`data`, `draft`, `post`, `discard`).
// A draft is a full model review and can outlast `process.run`'s ten-minute
// cap, so `long` streams it through `process.spawn`, which has none.
async function praline<T>($: Engine, target: string, args: string[], long = false): Promise<T> {
  const { CLAUDE_PLUGIN_ROOT: root } = await $.process.hookEnv()
  if (!root) throw new Error('the plugin root is unknown, so PRaline cannot be started')
  const argv = [
    'uv', 'run', '--quiet', '--project', root, 'praline',
    ...targetArgs(target, await $.session.cwd()),
    ...args,
  ]
  let stdout = ''
  let stderr = ''
  let code: number | null
  if (long) {
    const child = $.process.spawn({ argv })
    let piece = await child.next()
    while (!piece.done) {
      if (piece.value.stream === 'stdout') stdout += piece.value.text
      else stderr += piece.value.text
      piece = await child.next()
    }
    code = piece.value.code
  } else {
    const ran = await $.process.run(argv, { timeoutMs: 120_000 })
    ;({ stdout, stderr } = ran)
    code = ran.exitCode
  }
  let parsed: (T & { error?: string }) | undefined
  try {
    parsed = JSON.parse(stdout)
  } catch {
    parsed = undefined
  }
  if (!parsed || parsed.error || code !== 0) {
    throw new Error(parsed?.error ?? (stderr.trim().split('\n').pop() || 'praline failed'))
  }
  return parsed
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function loadPrs($: Engine): Promise<void> {
  await update($, prs, v => ({ ...v, status: 'loading' as const, error: undefined }))
  try {
    const data = await praline<PrsData>($, await read($, prsTarget), ['data', 'prs'])
    await update($, prs, () => ({ status: 'ready' as const, data }))
    // A refresh starts from a clean view: comments are fetched again on demand.
    await update($, comments, () => ({}))
    await update($, expanded, () => [])
    // What this refresh already reflects, so the file watcher does not refresh
    // again for the same post or draft.
    lastStamp = data.checkout ? (await filesStamp($, data.checkout)).stamp : undefined
    // The PR the pane was opened on shows its thread straight away.
    const wanted = await read($, focus)
    if (wanted && data.prs.some(pr => pr.number === wanted)) await toggleComments($, wanted)
  } catch (err) {
    await update($, prs, v => ({ ...v, status: 'error' as const, error: message(err) }))
  }
}

async function toggleComments($: Engine, pr: number): Promise<void> {
  const open = await read($, expanded)
  if (open.includes(pr)) {
    await update($, expanded, list => list.filter(n => n !== pr))
    return
  }
  await update($, expanded, list => [...list, pr])
  if ((await read($, comments))[pr]?.status === 'ready') return
  await update($, comments, all => ({ ...all, [pr]: { status: 'loading' } }))
  try {
    const data = await praline<CommentsData>($, await read($, prsTarget), [
      'data',
      'comments',
      String(pr),
    ])
    await update($, comments, all => ({ ...all, [pr]: { status: 'ready', data } }))
  } catch (err) {
    await update($, comments, all => ({ ...all, [pr]: { status: 'error' as const, error: message(err) } }))
  }
}

async function loadKb($: Engine): Promise<void> {
  await update($, kb, v => ({ ...v, status: 'loading' as const, error: undefined }))
  try {
    const data = await praline<KbData>($, await read($, kbTarget), ['data', 'knowledge'])
    await update($, kb, () => ({ status: 'ready' as const, data }))
  } catch (err) {
    await update($, kb, v => ({ ...v, status: 'error' as const, error: message(err) }))
  }
}

// --- Reviewing from the pane -------------------------------------------------

async function setJob($: Engine, pr: number, job: Job | undefined): Promise<void> {
  await update($, jobs, all => {
    const { [pr]: _, ...rest } = all
    return job ? { ...rest, [pr]: job } : rest
  })
}

function modelOf(chosen: Record<string, string>, pr: number): string {
  return chosen[pr] ?? DEFAULT_MODEL
}

// PRaline's own review, isolated like the CLI's: no tools, no settings, no MCP
// servers. It saves a draft, which the refresh then shows in the PR's card.
async function draftIndependently($: Engine, pr: number): Promise<void> {
  const model = modelOf(await read($, models), pr)
  await setJob($, pr, { status: 'drafting' })
  try {
    await praline<ReviewDraft>($, await read($, prsTarget), ['draft', String(pr), '--model', model], true)
    await setJob($, pr, undefined)
    await update($, picks, all => {
      const { [pr]: _, ...rest } = all
      return rest
    })
  } catch (err) {
    await setJob($, pr, { status: 'error', error: message(err) })
  }
  await loadPrs($)
}

// This text is submitted as the user's own message to a session with full
// tools, so it holds only facts PRaline controls. A PR title is written by
// whoever opened the PR and would arrive here as an instruction from the user.
function sessionPrompt(data: PrsData, prs: PrRow[], chosen: Record<string, string>): string {
  const list = prs.map(pr => `#${pr.number} (model ${modelOf(chosen, pr.number)})`)
  const where = data.checkout
    ? `Use ${data.checkout} as repo_dir.`
    : 'I have no local checkout of it open: ask me for the path of a local clone first.'
  const what =
    prs.length === 1
      ? `Review PR ${list[0]} of ${data.repo} with PRaline`
      : `Review these PRs of ${data.repo} with PRaline, one at a time: ${list.join(', ')}`
  return (
    `${what}. Use the praline:review skill and pass each PR's model to review_pr_draft; ` +
    `show me each draft and post only what I approve. ${where}`
  )
}

async function reviewNow($: Engine, pr: PrRow): Promise<void> {
  await update($, asking, () => 0)
  if (await read($, independent)) return draftIndependently($, pr.number)
  const data = (await read($, prs)).data!
  await setJob($, pr.number, { status: 'requested', since: Date.now() })
  await $.prompt.submit({ text: sessionPrompt(data, [pr], await read($, models)) })
}

function busy(job: Job | undefined): boolean {
  return !!job && job.status !== 'error'
}

// The Review button: in batch mode it toggles the PR in or out of the batch;
// otherwise it asks whether to review now or start a batch.
async function pressReview($: Engine, pr: number): Promise<void> {
  if (busy((await read($, jobs))[pr])) return
  if ((await read($, batch)).active) {
    await update($, batch, b => ({
      ...b,
      selected: b.selected.includes(pr) ? b.selected.filter(n => n !== pr) : [...b.selected, pr],
    }))
    return
  }
  await update($, asking, current => (current === pr ? 0 : pr))
}

async function startBatchWith($: Engine, pr: number): Promise<void> {
  await update($, asking, () => 0)
  await update($, batch, () => ({ active: true, selected: [pr] }))
}

async function runBatch($: Engine): Promise<void> {
  const data = (await read($, prs)).data
  const { selected } = await read($, batch)
  if (!data || selected.length === 0) return
  // Review order, not click order: oldest first and a stack bottom-up.
  const chosen = data.prs.filter(pr => selected.includes(pr.number))
  const started = Date.now()

  if (!(await read($, independent))) {
    await update($, batch, () => ({
      active: false,
      selected: chosen.map(pr => pr.number),
      run: { mode: 'session' as const, total: chosen.length, done: 0, startedAt: started },
    }))
    for (const pr of chosen) await setJob($, pr.number, { status: 'requested', since: started })
    await $.prompt.submit({ text: sessionPrompt(data, chosen, await read($, models)) })
    return
  }

  // One at a time: each review is a full model call, and running them side by
  // side would only spend the budget faster without finishing sooner overall.
  for (const [i, pr] of chosen.entries()) {
    await update($, batch, () => ({
      active: false,
      selected: chosen.map(p => p.number),
      run: { mode: 'independent' as const, total: chosen.length, done: i, current: pr.number, startedAt: started },
    }))
    await draftIndependently($, pr.number)
  }
  await update($, batch, () => ({ active: false, selected: [] }))
}

async function postDraft($: Engine, pr: number, indices: number[]): Promise<void> {
  await setJob($, pr, { status: 'posting' })
  try {
    await praline($, await read($, prsTarget), ['post', String(pr), '--indices', indices.join(',')])
    await setJob($, pr, undefined)
  } catch (err) {
    await setJob($, pr, { status: 'error', error: message(err) })
  }
  await loadPrs($)
}

async function discardDraft($: Engine, pr: number): Promise<void> {
  try {
    await praline($, await read($, prsTarget), ['discard', String(pr)])
  } catch (err) {
    await setJob($, pr, { status: 'error', error: message(err) })
  }
  await loadPrs($)
}

// --- Noticing posts and drafts made elsewhere --------------------------------

// What the review log and the drafts looked like at the last look: their
// modification times, joined. A post from anywhere (the CLI, the MCP server,
// this pane) rewrites the review log, and a draft from anywhere writes a file
// under .praline/drafts/, so a change here is the cue to refresh. Kept in the
// module, not $.state: it is a cache, and a reload only costs one quiet look.
let lastStamp: string | undefined

async function filesStamp(
  $: Engine,
  checkout: string,
): Promise<{ stamp: string; drafts: (readonly [number, number])[] }> {
  let drafts: (readonly [number, number])[] = []
  try {
    drafts = (await $.fs.list(`${checkout}/.praline/drafts`))
      .filter(f => f.kind === 'file' && f.name.endsWith('.json'))
      .map(f => [Number(f.name.slice(0, -5)), f.mtimeMs] as const)
  } catch {
    drafts = []
  }
  let log = 0
  try {
    log = (await $.fs.stat(`${checkout}/.praline/review_log.json`)).mtimeMs
  } catch {
    log = 0
  }
  return { stamp: [log, ...drafts.flat()].join(','), drafts }
}

async function watchFiles($: Engine): Promise<void> {
  const view = await read($, prs)
  const checkout = view.data?.checkout
  if (!checkout || view.status === 'loading') return
  const { stamp, drafts } = await filesStamp($, checkout)

  // A batch handed to this session is done PR by PR as each draft lands.
  const current = await read($, batch)
  if (current.run?.mode === 'session') {
    const done = current.selected.filter(pr =>
      drafts.some(([n, t]) => n === pr && t >= current.run!.startedAt),
    ).length
    await update($, batch, b =>
      done >= b.selected.length
        ? { active: false, selected: [] }
        : { ...b, run: b.run && { ...b.run, done } },
    )
  }

  // A review handed to the chat is done once its draft lands (every review
  // there saves one before anything is posted), or forgotten after a while.
  await update($, jobs, all => {
    const next = { ...all }
    for (const [pr, job] of Object.entries(all)) {
      if (job.status !== 'requested') continue
      const since = job.since ?? 0
      const drafted = drafts.some(([n, t]) => n === Number(pr) && t >= since)
      if (drafted || Date.now() - since > REQUEST_TIMEOUT_MS) delete next[pr]
    }
    return next
  })

  if (lastStamp !== undefined && stamp !== lastStamp) await loadPrs($)
  lastStamp = stamp
}

// --- Small formatting helpers ------------------------------------------------

function ago(iso: string | null | undefined): string {
  if (!iso) return ''
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000))
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

// ISO timestamps sort as strings. `review` keeps PRaline's own order.
function sortRows(rows: PrRow[], order: SortOrder): PrRow[] {
  const by = (key: 'updated_at' | 'created_at', dir: 1 | -1) =>
    [...rows].sort((a, b) => dir * (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0))
  if (order === 'updated') return by('updated_at', -1)
  if (order === 'newest') return by('created_at', -1)
  if (order === 'oldest') return by('created_at', 1)
  return rows
}

function matches(entry: KbEntry, query: string): boolean {
  const q = query.trim().toLowerCase()
  return !q || `${entry.title}\n${entry.body}`.toLowerCase().includes(q)
}

const STATE_CHIP: Record<PrRow['state'], string> = { new: 'new', updated: 'updated', seen: '' }
// A stack chip ("on #12") falls back to the selection colour.
const CHIP_COLOR: Record<string, string> = { draft: 'warning', new: 'claude', updated: 'claude' }

// Green for ready, amber for small fixes, red only for real trouble.
function verdictColor(verdict: string): string {
  if (verdict.includes('Ready')) return 'success'
  if (verdict.includes('minor')) return 'warning'
  if (verdict.includes('progress')) return 'error'
  return 'subtle'
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'praline-prs',
      description: 'Show the open pull requests of this repo, or of a path or owner/repo; add #N to open on one PR',
      argumentHint: PRS_HINT,
    })
    await $.command.register({
      name: 'praline-knowledge',
      description: "Show a repo's PRaline knowledge base (this one, or a checkout path)",
      argumentHint: TARGET_HINT,
    })
    // A local stat or two every few seconds; GitHub is only asked again when
    // a post or a draft actually changed something.
    $.clock.every(POLL_MS, () => void watchFiles($))
    return next(e)
  })

  on('command.run', { command: 'praline-prs' }, async ($, e) => {
    const { target, pr } = splitFocus(e.args)
    await update($, prsTarget, () => target)
    await update($, focus, () => pr)
    await $.ui.open({ id: PRS_PANE, title: 'Praline' })
    void loadPrs($)
    return { text: 'Opened the pull request panel.' }
  })

  on('command.run', { command: 'praline-knowledge' }, async ($, e) => {
    await update($, kbTarget, () => e.args.trim())
    await $.ui.open({ id: KB_PANE, title: 'Knowledge' })
    void loadKb($)
    return { text: 'Opened the knowledge panel.' }
  })

  // --- The pull request pane -------------------------------------------------

  on('ui.render', { component: 'Pane', requestId: PRS_PANE }, async ($, e) => {
    const { Box, Text, Button, Link, Select, Progress } = $.ui.resolve(e)
    const view = await read($, prs)
    const open = await read($, expanded)
    const threads = await read($, comments)
    const isIndependent = await read($, independent)
    const chosenModels = await read($, models)
    const running = await read($, jobs)
    const ticked = await read($, picks)
    const askingPr = await read($, asking)
    const current = await read($, batch)
    const order = await read($, sortBy)
    const withDrafts = await read($, showDrafts)
    const wanted = await read($, focus)
    const rows = view.data?.prs ?? []
    const isMissing = !!wanted && view.status === 'ready' && !rows.some(r => r.number === wanted)
    const checkout = view.data?.checkout
    const draftCount = rows.filter(r => r.draft).length
    // The PR the pane was opened on comes first, whatever the order, and shows even if drafts are hidden.
    const sorted = sortRows(withDrafts ? rows : rows.filter(r => !r.draft || r.number === wanted), order)
    const listed = wanted ? [...sorted.filter(r => r.number === wanted), ...sorted.filter(r => r.number !== wanted)] : sorted

    if (e.props.placement === 'widget') {
      const fresh = rows.filter(r => r.state !== 'seen').length
      const drafts = rows.filter(r => r.review_draft).length
      return (
        <Text>
          🍫 {rows.length} open PR{rows.length === 1 ? '' : 's'}
          {fresh ? <Text color="claude"> · {fresh} new or updated</Text> : null}
          {drafts ? <Text color="warning"> · {drafts} draft{drafts === 1 ? '' : 's'} to approve</Text> : null}
          {current.run ? <Text color="suggestion"> · batch {current.run.done}/{current.run.total}</Text> : null}
        </Text>
      )
    }

    // The mascot and its one-line mood: awake when something needs you, asleep
    // when all is quiet. An SVG on the desktop, an image in the terminal (drawn
    // as its alt text where the terminal cannot show pictures).
    const fresh = rows.filter(r => r.state !== 'seen' && (withDrafts || !r.draft)).length
    const waiting = rows.filter(r => r.review_draft).length
    const working = current.run || Object.values(running).some(busy)
    const mood: Mood = view.status === 'ready' && !fresh && !waiting && !working ? 'asleep' : 'awake'
    const moodLine =
      view.status === 'loading'
        ? 'Unwrapping the PRs…'
        : view.status === 'error'
          ? 'Oh no, a sticky wrapper.'
          : working
            ? 'Busy tasting a review…'
            : waiting
              ? `${waiting} draft${waiting === 1 ? '' : 's'} waiting for your approval`
              : fresh
                ? `${fresh} fresh praline${fresh === 1 ? '' : 's'} to taste`
                : view.status === 'ready'
                  ? 'All quiet in the cocoa jar.'
                  : 'Press Refresh to peek inside.'
    const mascot =
      e.surface === 'desktop'
        ? (() => {
            const { Svg } = $.ui.resolve(e)
            return <Svg source={logoSvg(mood)} alt="PRaline" width={44} height={44} />
          })()
        : e.surface === 'terminal'
          ? (() => {
              const { Image } = $.ui.resolve(e)
              return (
                <Image
                  source={{ rgba: logoRgba(mood), width: LOGO_SIZE, height: LOGO_SIZE }}
                  columns={6}
                  rows={3}
                  alt="🍫"
                />
              )
            })()
          : null

    const header = (
      <Box flexDirection="row" justifyContent="space-between" alignItems="center">
        <Box flexDirection="row" gap={1} alignItems="center">
        {mascot}
        <Box flexDirection="column">
          <Text weight="semibold" size="heading">
            Open pull requests
          </Text>
          <Text color="claude" size="footnote">
            {moodLine}
          </Text>
          <Text dimColor size="footnote">
            {view.data ? view.data.repo : 'this repository'}
            {view.data && !checkout ? ' · no local checkout, so no verdicts, drafts or new marks' : ''}
            {view.status === 'loading' ? ' · refreshing…' : ''}
          </Text>
        </Box>
        </Box>
        <Button key="refresh" label="Refresh" hotkey="r" onPress={() => loadPrs($)} />
      </Box>
    )

    // How reviews run, and the batch: one bar above the list.
    const toolbar = (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="row" flexWrap="wrap" gap={1} alignItems="center">
          <Button
            key="mode"
            plain
            onPress={() => update($, independent, v => !v)}
          >
            {isIndependent ? '☑' : '☐'} Independent review{' '}
            <Text dimColor>{isIndependent ? '(drafts come back here)' : '(in this chat)'}</Text>
          </Button>
          <Button key="drafts" plain onPress={() => update($, showDrafts, v => !v)}>
            {withDrafts ? '☑' : '☐'} Show draft PRs <Text dimColor>({String(draftCount)})</Text>
          </Button>
          <Select
            key="sort"
            label="Sort"
            options={SORTS}
            value={order}
            onSelect={value => void update($, sortBy, () => value as SortOrder)}
          />
          {current.active && current.selected.length > 0 && !current.run && (
            <Button key="batch-run" variant="primary" onPress={() => runBatch($)}>
              Batch review <Text dimColor>{String(current.selected.length)}</Text>
            </Button>
          )}
          {current.active && !current.run && (
            <Button
              key="batch-clear"
              label="Leave batch mode"
              onPress={() => update($, batch, () => ({ active: false, selected: [] }))}
            />
          )}
        </Box>
        {current.active && !current.run && (
          <Text size="footnote" color="suggestion">
            Batch mode: each Review button adds or removes its PR. {current.selected.length} selected.
          </Text>
        )}
        {current.run && (
          <Progress
            label={
              current.run.mode === 'independent'
                ? `Batch review: #${current.run.current ?? ''} in progress`
                : 'Batch review in this chat'
            }
            value={current.run.done}
            max={current.run.total}
            valueText={`${current.run.done} of ${current.run.total} drafted`}
            color="claude"
          />
        )}
      </Box>
    )

    return (
      <Box flexDirection="column" gap={1}>
        {header}
        {toolbar}

        {view.status === 'error' && (
          <Box flexDirection="column">
            <Text color="error">Could not list PRs: {view.error}</Text>
            <Text dimColor size="footnote">Press r to try again.</Text>
          </Box>
        )}
        {view.status === 'loading' && !view.data && <Text dimColor>Gathering pull requests…</Text>}
        {isMissing && <Text color="warning">PR #{wanted} is not open in this repo. These are the open ones.</Text>}
        {view.status === 'ready' && rows.length === 0 && (
          <Text color="success">✓ No open pull requests. Chocolate break?</Text>
        )}
        {view.status === 'ready' && rows.length > 0 && listed.length === 0 && (
          <Text dimColor>Just drafts sleeping here. Tick Show draft PRs to see them.</Text>
        )}

        {listed.map(pr => {
          const isOpen = open.includes(pr.number)
          const thread = threads[pr.number]
          const job = running[pr.number]
          const inBatch = current.selected.includes(pr.number) && (current.active || !!current.run)
          const chips = [
            pr.draft ? 'draft' : '',
            STATE_CHIP[pr.state],
            pr.stacked_on ? `on #${pr.stacked_on}` : '',
          ].filter(Boolean)
          const reviewLabel = current.active
            ? inBatch
              ? '✓ In batch'
              : 'Add to batch'
            : pr.praline || pr.review_draft
              ? 'Re-review with PRaline'
              : 'Review with PRaline'
          return (
            <Box
              key={`pr-${pr.number}`}
              flexDirection="column"
              borderStyle={inBatch ? 'double' : 'round'}
              borderColor={inBatch ? 'suggestion' : pr.state === 'seen' && !pr.review_draft ? 'subtle' : 'claude'}
              paddingX={1}
              gap={0}
            >
              <Link href={pr.url} label={`#${pr.number}  ${pr.title}`} />
              <Text size="footnote">
                <Text dimColor>
                  {pr.author} · updated {ago(pr.updated_at)}
                </Text>
                {chips.map(chip => (
                  <Text key={chip} color={CHIP_COLOR[chip] ?? 'suggestion'}>
                    {`  (${chip})`}
                  </Text>
                ))}
              </Text>
              {pr.blurb ? <Text maxLines={2}>{pr.blurb}</Text> : null}
              <Text size="footnote">
                🍫{' '}
                {pr.praline ? (
                  <Text>
                    <Text weight="semibold" color={verdictColor(pr.praline.verdict)}>
                      {pr.praline.verdict}
                    </Text>
                    <Text dimColor> · {ago(pr.praline.reviewed_at)}</Text>
                    {pr.praline.behind ? <Text color="warning"> · new commits since</Text> : null}
                  </Text>
                ) : (
                  <Text dimColor>Waiting for a first taste</Text>
                )}
              </Text>

              <Box flexDirection="row" flexWrap="wrap" gap={1} marginTop={1} alignItems="center">
                {busy(job) ? (
                  <Text color="suggestion">
                    {job!.status === 'requested'
                      ? `⏳ Review requested in this chat ${ago(new Date(job!.since ?? Date.now()).toISOString())}`
                      : job!.status === 'posting'
                        ? '⏳ Posting'
                        : '⏳ Reviewing'}
                  </Text>
                ) : (
                  <Button
                    key={`review-${pr.number}`}
                    label={reviewLabel}
                    variant={inBatch ? 'secondary' : 'primary'}
                    onPress={() => pressReview($, pr.number)}
                  />
                )}
                {job?.status === 'requested' && (
                  <Button key={`forget-${pr.number}`} label="Forget" onPress={() => setJob($, pr.number, undefined)} />
                )}
                <Select
                  key={`model-${pr.number}`}
                  label="Model"
                  options={MODELS.map(m => ({ value: m, label: m }))}
                  value={modelOf(chosenModels, pr.number)}
                  onSelect={value => void update($, models, all => ({ ...all, [pr.number]: value }))}
                />
                <Button
                  key={`comments-${pr.number}`}
                  label={isOpen ? 'Hide comments' : 'Comments'}
                  onPress={() => toggleComments($, pr.number)}
                />
              </Box>

              {askingPr === pr.number && !current.active && (
                <Box flexDirection="row" flexWrap="wrap" gap={1} marginTop={1} alignItems="center">
                  <Text size="footnote">Review #{pr.number} now, or start a batch with it?</Text>
                  <Button key={`now-${pr.number}`} label="Review now" variant="primary" onPress={() => reviewNow($, pr)} />
                  <Button key={`batch-${pr.number}`} label="Add to batch" onPress={() => startBatchWith($, pr.number)} />
                  <Button key={`cancel-${pr.number}`} label="Cancel" onPress={() => update($, asking, () => 0)} />
                </Box>
              )}

              {job?.status === 'drafting' && (
                <Progress label={`PRaline is reviewing #${pr.number} with ${modelOf(chosenModels, pr.number)}`} />
              )}
              {job?.status === 'posting' && <Progress label="Posting to GitHub" />}
              {job?.status === 'error' && <Text color="error">{job.error}</Text>}

              {pr.review_draft &&
                job?.status !== 'drafting' &&
                draftView(pr.number, pr.review_draft, ticked[pr.number])}

              {isOpen && (
                <Box flexDirection="column" gap={1} marginTop={1}>
                  {thread?.status === 'loading' && <Text dimColor>Loading comments…</Text>}
                  {thread?.status === 'error' && <Text color="error">{thread.error}</Text>}
                  {thread?.status === 'ready' && thread.data!.comments.length === 0 && (
                    <Text dimColor>No comments yet.</Text>
                  )}
                  {thread?.status === 'ready' &&
                    thread.data!.comments.map(c => (
                      <Box
                        key={`c-${c.id}`}
                        flexDirection="column"
                        borderStyle="single"
                        borderColor={c.praline ? 'claude' : 'subtle'}
                        paddingX={1}
                        marginLeft={c.reply_to ? 2 : 0}
                      >
                        <Text size="footnote">
                          {c.praline ? (
                            <Text color="claude" bold>
                              🍫 PRaline
                            </Text>
                          ) : (
                            <Text bold>@{c.author}</Text>
                          )}
                          <Text dimColor>
                            {c.praline ? ` via @${c.author}` : ''}
                            {c.where ? ` · ${c.where}` : ' · conversation'} · {ago(c.created_at)}
                          </Text>
                        </Text>
                        <Text maxLines={6}>{c.body}</Text>
                        <Link href={c.url} label="Open on GitHub" />
                      </Box>
                    ))}
                </Box>
              )}
            </Box>
          )
        })}
      </Box>
    )

    // A draft waiting for approval: every comment with a tick box, then post
    // exactly the ticked ones. This is the approval step, as in the CLI.
    function draftView(pr: number, draft: ReviewDraft, picked: number[] | undefined) {
      const chosen = picked ?? draft.items.map(item => item.index)
      const toggle = (index: number) =>
        update($, picks, all => {
          const now = all[pr] ?? draft.items.map(item => item.index)
          return { ...all, [pr]: now.includes(index) ? now.filter(i => i !== index) : [...now, index] }
        })
      return (
        <Box key={`draft-${pr}`} flexDirection="column" borderStyle="single" borderColor="warning" paddingX={1} marginTop={1}>
          <Text size="footnote">
            <Text color="warning" bold>
              Draft
            </Text>
            <Text>
              {' '}
              {draft.verdict}
            </Text>
            <Text dimColor>
              {' '}
              · {draft.model} · depth {draft.level} · {ago(draft.created_at)}
            </Text>
          </Text>
          {draft.stale && (
            <Text color="warning" size="footnote">
              The PR has new commits since this draft. Review it again before posting.
            </Text>
          )}
          {draft.items.map(item => {
            const where = item.reply_to_id
              ? `reply to #${item.reply_to_id}`
              : item.file
                ? `${item.file}${item.line ? `:${item.line}` : ''}`
                : 'general'
            return (
              <Box key={`item-${pr}-${item.index}`} flexDirection="column" marginTop={1}>
                <Button key={`pick-${pr}-${item.index}`} plain onPress={() => toggle(item.index)}>
                  {chosen.includes(item.index) ? '☑ ' : '☐ '}
                  {item.kind}
                  <Text dimColor>
                    {' '}
                    {where}
                    {item.has_suggestion ? ' · one-click fix' : ''}
                    {item.resolves_thread ? ' · resolves thread' : ''}
                  </Text>
                </Button>
                <Box paddingLeft={2}>
                  <Text maxLines={8} dimColor={!chosen.includes(item.index)}>
                    {item.body}
                  </Text>
                </Box>
              </Box>
            )
          })}
          <Box flexDirection="row" gap={1} marginTop={1}>
            {!draft.stale && chosen.length > 0 && (
              <Button
                key={`post-${pr}`}
                variant="primary"
                label={`Post ${chosen.length} to GitHub`}
                onPress={() => postDraft($, pr, [...chosen].sort((a, b) => a - b))}
              />
            )}
            <Button key={`discard-${pr}`} label="Discard draft" onPress={() => discardDraft($, pr)} />
          </Box>
        </Box>
      )
    }
  })

  // --- The knowledge pane ----------------------------------------------------

  on('ui.render', { component: 'Pane', requestId: KB_PANE }, async ($, e) => {
    const { Box, Text, Button, Input, Markdown } = $.ui.resolve(e)
    const view = await read($, kb)
    const section = await read($, kbSection)
    const query = await read($, kbQuery)
    const openIds = await read($, kbOpen)
    const data = view.data

    if (e.props.placement === 'widget') {
      return <Text>🧠 {data ? `${data.total} lessons for ${data.repo}` : 'Knowledge base'}</Text>
    }

    const header = (
      <Box flexDirection="row" justifyContent="space-between" alignItems="center">
        <Box flexDirection="column">
          <Text weight="semibold" size="heading">
            Knowledge base
          </Text>
          <Text dimColor size="footnote">
            {data
              ? `${data.repo} · ${data.total} entries · updated ${ago(data.updated_at) || 'never'}`
              : 'this repository'}
            {view.status === 'loading' ? ' · refreshing…' : ''}
          </Text>
        </Box>
        <Box flexDirection="row" gap={1}>
          <Button key="kb-refresh" label="Refresh" hotkey="r" onPress={() => loadKb($)} />
          <Button
            key="kb-update"
            label="Update"
            onPress={() =>
              $.prompt.submit({
                text:
                  'Update the PRaline knowledge base with the praline:knowledge skill' +
                  (data ? `, using ${data.directory.replace(/\/\.praline-kb$/, '')} as repo_dir` : '') +
                  ', then tell me what changed.',
              })
            }
          />
        </Box>
      </Box>
    )

    if (!data) {
      return (
        <Box flexDirection="column" gap={1}>
          {header}
          {view.status === 'error' && <Text color="error">{view.error}</Text>}
          {view.status === 'idle' && <Text dimColor>Press Refresh to load it.</Text>}
        </Box>
      )
    }
    if (data.total === 0) {
      return (
        <Box flexDirection="column" gap={1}>
          {header}
          <Text>No knowledge base here yet.</Text>
          <Text dimColor>
            Press Update to build one. It reads the whole codebase once, which takes a few
            minutes, and writes small files under .praline-kb/ for you to commit.
          </Text>
        </Box>
      )
    }

    const chips: { key: string; label: string; count: number }[] = [
      { key: ALL, label: 'All', count: data.total },
      ...data.sections.map(s => ({ key: s.key, label: s.label, count: s.entries.length })),
      ...(data.modules.length ? [{ key: MAP, label: 'Module map', count: data.modules.length }] : []),
    ]
    const shown = data.sections
      .filter(s => section === ALL || s.key === section)
      .map(s => ({ ...s, entries: s.entries.filter(entry => matches(entry, query)) }))
      .filter(s => s.entries.length > 0)

    const toggle = (id: string) =>
      update($, kbOpen, ids => (ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id]))

    return (
      <Box flexDirection="column" gap={1}>
        {header}
        <Text dimColor size="caption">
          Shared through {data.source === 'working tree' ? '.praline-kb/ in this checkout' : data.source}.
          Commit it so every teammate's reviews use it.
        </Text>
        <Input
          key="kb-query"
          placeholder="Filter entries"
          value={query}
          onInput={value => void update($, kbQuery, () => value)}
          onSubmit={value => void update($, kbQuery, () => value)}
        />
        <Box flexDirection="row" flexWrap="wrap" gap={1}>
          {chips.map(c => (
            <Button
              key={`chip-${c.key}`}
              variant={section === c.key ? 'primary' : 'secondary'}
              onPress={() => update($, kbSection, () => c.key)}
            >
              {c.label} <Text dimColor>{String(c.count)}</Text>
            </Button>
          ))}
        </Box>

        {section !== MAP && shown.length === 0 && <Text dimColor>Nothing matches that filter.</Text>}

        {section !== MAP &&
          shown.map(s => (
            <Box key={`sec-${s.key}`} flexDirection="column">
              <Text color="claude" weight="semibold">
                {s.label}
              </Text>
              {s.entries.map(entry => {
                const isOpen = openIds.includes(entry.id) || query.trim().length > 0
                return (
                  <Box key={`e-${entry.id}`} flexDirection="column" paddingLeft={1}>
                    <Button key={`t-${entry.id}`} plain onPress={() => toggle(entry.id)}>
                      {isOpen ? '▾ ' : '▸ '}
                      {entry.title}
                      {entry.sources.length ? (
                        <Text dimColor> {entry.sources.map(n => `#${n}`).join(' ')}</Text>
                      ) : (
                        ''
                      )}
                    </Button>
                    {isOpen && (
                      <Box flexDirection="column" paddingLeft={2} marginBottom={1}>
                        <Markdown key={`b-${entry.id}`} text={entry.body} />
                        <Text dimColor size="caption">
                          {entry.path}
                          {entry.updated ? ` · updated ${entry.updated}` : ''}
                        </Text>
                      </Box>
                    )}
                  </Box>
                )
              })}
            </Box>
          ))}

        {(section === MAP || (section === ALL && !query.trim())) && data.modules.length > 0 && (
          <Box flexDirection="column">
            <Text color="claude" weight="semibold">
              Module map
            </Text>
            {data.modules.map(m => (
              <Box key={`m-${m.id}`} flexDirection="column" paddingLeft={1} marginBottom={1}>
                <Text>
                  <Text bold mono>
                    {m.label}
                  </Text>
                  <Text dimColor> {m.kind === 'module' ? '' : m.kind}</Text>
                </Text>
                <Text dimColor>{m.summary}</Text>
                {m.depends_on.length > 0 && (
                  <Text size="footnote" color="suggestion">
                    → {m.depends_on.join(', ')}
                  </Text>
                )}
              </Box>
            ))}
          </Box>
        )}
      </Box>
    )
  })
}
