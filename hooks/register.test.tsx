import { expect, mock, test } from 'claude-code/testing'

// Progress bars are found by their text: a surface may draw one as text.
// Stand-ins for what `praline <subcommand>` prints, shaped as praline/panel.py
// and praline/draft.py build them.
const row = (number: number, title: string, extra: object = {}) => ({
  number,
  title,
  author: 'octocat',
  url: `https://github.com/o/r/pull/${number}`,
  draft: false,
  state: 'new',
  updated_at: '2026-11-30T10:00:00Z',
  created_at: '2026-11-28T10:00:00Z',
  stacked_on: null,
  blurb: `${title}, described.`,
  praline: null,
  review_draft: null,
  ...extra,
})
const PRS = {
  repo: 'o/r',
  checkout: '/repo',
  prs: [
    row(12, 'Add the widget', {
      blurb: 'Adds a widget to the dashboard.',
      praline: { verdict: '✅ Ready to approve', reviewed_at: '2026-11-29T10:00:00Z', behind: true },
    }),
  ],
}
const TWO_PRS = { ...PRS, prs: [...PRS.prs, row(13, 'Fix the gadget')] }
const DRAFT = {
  verdict: '🛠️ Needs minor revisions',
  level: '0 (light)',
  model: 'opus',
  created_at: '2026-12-02T10:00:00Z',
  stale: false,
  items: [
    { index: 0, kind: 'overall', file: null, line: null, start_line: null, reply_to_id: null, resolves_thread: false, has_suggestion: false, body: 'Close, one fix needed.' },
    { index: 1, kind: 'nit', file: 'a.py', line: 3, start_line: null, reply_to_id: null, resolves_thread: false, has_suggestion: true, body: 'Nit: name.' },
  ],
}
const COMMENTS = {
  repo: 'o/r',
  pr: 12,
  comments: [
    { id: 1, kind: 'line', author: 'reviewer', praline: true, body: 'Bug: off by one.', url: 'https://github.com/o/r/pull/12#c1', created_at: '2026-11-29T10:00:00Z', where: 'a.py:3', reply_to: null },
    { id: 2, kind: 'line', author: 'bob', praline: false, body: 'Fixed, thanks.', url: 'https://github.com/o/r/pull/12#c2', created_at: '2026-11-29T11:00:00Z', where: 'a.py:3', reply_to: 1 },
  ],
}
const KB = {
  repo: 'o/r',
  source: 'working tree',
  directory: '/repo/.praline-kb',
  html: '/repo/.praline/knowledge.html',
  updated_at: '2026-11-30T10:00:00Z',
  total: 2,
  sections: [
    { key: 'conventions', label: 'Conventions', entries: [{ id: 'conventions/errors', title: 'Errors are raised, never printed', body: 'Use `RuntimeError` in **github.py**.', sources: [], updated: '2026-11-30', path: '.praline-kb/conventions/errors.md' }] },
    { key: 'lessons', label: 'Lessons learned', entries: [{ id: 'lessons/cache', title: 'Clear the comment cache', body: 'See [#7](https://github.com/o/r/pull/7).', sources: [7], updated: '2026-11-30', path: '.praline-kb/lessons/cache.md' }] },
  ],
  modules: [{ id: 'cli', label: 'cli', kind: 'entry', summary: 'Flags and the menu.', depends_on: ['github'] }],
}

const pane = (
  requestId: string,
  surface: 'terminal' | 'desktop',
  placement: 'dock' | 'widget' = 'dock',
) =>
  ({
    plugin: 'praline',
    component: 'Pane',
    requestId,
    surface,
    props: {
      title: requestId,
      isFocused: false,
      bodyColumns: 60,
      placement,
      scroll: { offset: 0, bodyRows: 40 },
      view: {},
    },
  }) as const

// What each subcommand answers: a value, or a function read at call time.
type Replies = Record<string, unknown>
const SUBCOMMANDS = ['data', 'draft', 'post', 'discard']

function replyFor(replies: Replies, argv: readonly string[]): string {
  const at = argv.findIndex(a => SUBCOMMANDS.includes(a))
  const key = argv[at] === 'data' ? argv[at + 1] ?? '' : argv[at] ?? ''
  const value = replies[key]
  return JSON.stringify(typeof value === 'function' ? value() : value)
}

function engine(on: any, replies: Replies, submitted: string[] = [], argvs: string[][] = []) {
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: '/plugin' } }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('process.run', (_: unknown, e: { argv: string[] }) => {
    argvs.push([...e.argv])
    const stdout = replyFor(replies, e.argv)
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('process.spawn', async function* (_: unknown, e: { argv: string[] }) {
    argvs.push([...e.argv])
    yield { stream: 'stderr', text: 'Reviewing...\n' }
    yield { stream: 'stdout', text: replyFor(replies, e.argv) }
    return { value: { code: 0, signal: null } }
  })
  on('prompt.submit', (_: unknown, e: { text: string }) => {
    submitted.push(e.text)
    return { text: e.text }
  })
}

const subcommand = (argv: string[]) => argv.slice(argv.findIndex(a => SUBCOMMANDS.includes(a)))

test('the PR pane lists PRs, expands comments, and hands a review to this session', async ($, on) => {
  const submitted: string[] = []
  engine(on, { prs: PRS, comments: COMMENTS }, submitted)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount(pane('praline-prs', surface))
    await ui.press({ key: 'refresh' })
    expect(await ui.find({ type: 'Link', text: /#12\s+Add the widget/ })).toBeTruthy()
    expect((await ui.find({ type: 'Text', text: /Adds a widget/ }))?.text).toBe('Adds a widget to the dashboard.')
    expect(await ui.find({ type: 'Text', text: /new commits since/ })).toBeTruthy()

    await ui.press({ key: 'comments-12' })
    expect(await ui.find({ type: 'Text', text: /🍫 PRaline/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /@bob/ })).toBeTruthy()

    // The first press asks; nothing is sent until "Review now".
    await ui.press({ key: 'review-12' })
    expect(submitted).toHaveLength(surface === 'terminal' ? 0 : 1)
    await ui.press({ key: 'now-12' })

    // Until its draft lands, the PR shows the request instead of a Review button.
    expect(await ui.find({ type: 'Text', text: /Review requested in this chat/ })).toBeTruthy()
    await ui.press({ key: 'review-12' }).then(
      () => expect('a second request').toBe('impossible'),
      () => undefined,
    )
    await ui.press({ key: 'forget-12' })
    expect(await ui.find({ type: 'Text', text: /Review requested/ })).toBeFalsy()
    await ui.unmount()
  }
  expect(submitted).toHaveLength(2)
  expect(submitted[0]).toContain('PR #12')
  expect(submitted[0]).toContain('model sonnet')
  expect(submitted[0]).toContain('praline:review')
  expect(submitted[0]).toContain('Use /repo as repo_dir')
})

test('an independent review drafts with the chosen model, and posts only what is ticked', async ($, on) => {
  const argvs: string[][] = []
  const submitted: string[] = []
  let drafted = false
  engine(
    on,
    {
      prs: () => (drafted ? { ...PRS, prs: [{ ...PRS.prs[0], review_draft: DRAFT }] } : PRS),
      draft: () => ((drafted = true), DRAFT),
      post: { repo: 'o/r', pr: 12, url: 'u', posted: 1 },
    },
    submitted,
    argvs,
  )
  const ui = await $.ui.mount(pane('praline-prs', 'desktop'))
  await ui.press({ key: 'refresh' })
  await ui.select({ key: 'model-12', value: 'opus' })
  await ui.press({ key: 'mode' })
  expect(await ui.find({ type: 'Button', key: 'mode', text: /☑ Independent review/ })).toBeTruthy()

  await ui.press({ key: 'review-12' })
  await ui.press({ key: 'now-12' })
  expect(submitted).toHaveLength(0)
  expect(subcommand(argvs.find(a => a.includes('draft'))!)).toEqual(['draft', '12', '--model', 'opus'])

  // The draft is back in the card, every comment ticked.
  expect(await ui.find({ type: 'Text', text: 'Draft' })).toBeTruthy()
  expect(await ui.find({ type: 'Button', key: 'post-12', text: /Post 2/ })).toBeTruthy()
  await ui.press({ key: 'pick-12-1' })
  expect(await ui.find({ type: 'Button', key: 'pick-12-1', text: /☐/ })).toBeTruthy()
  await ui.press({ key: 'post-12' })
  expect(subcommand(argvs.find(a => a.includes('post'))!)).toEqual(['post', '12', '--indices', '0'])
  await ui.unmount()
})

test('a stale draft cannot be posted from the pane', async ($, on) => {
  engine(on, { prs: { ...PRS, prs: [{ ...PRS.prs[0], review_draft: { ...DRAFT, stale: true } }] } })
  const ui = await $.ui.mount(pane('praline-prs', 'terminal'))
  await ui.press({ key: 'refresh' })
  expect(await ui.find({ type: 'Text', text: /new commits since this draft/ })).toBeTruthy()
  expect(await ui.find({ type: 'Button', key: 'post-12' })).toBeFalsy()
  expect(await ui.find({ type: 'Button', key: 'discard-12' })).toBeTruthy()
  await ui.unmount()
})

test('an independent batch reviews the selected PRs in review order', async ($, on) => {
  const argvs: string[][] = []
  engine(on, { prs: TWO_PRS, draft: DRAFT }, [], argvs)
  const ui = await $.ui.mount(pane('praline-prs', 'desktop'))
  await ui.press({ key: 'refresh' })
  await ui.press({ key: 'mode' })

  await ui.press({ key: 'review-13' })
  await ui.press({ key: 'batch-13' })
  await ui.press({ key: 'review-12' })
  expect(await ui.find({ type: 'Button', key: 'review-12', text: /In batch/ })).toBeTruthy()
  expect(await ui.find({ type: 'Button', key: 'batch-run', text: /Batch review 2/ })).toBeTruthy()

  // Pressing again takes a PR back out of the batch.
  await ui.press({ key: 'review-12' })
  expect(await ui.find({ type: 'Button', key: 'batch-run', text: /Batch review 1/ })).toBeTruthy()
  await ui.press({ key: 'review-12' })

  await ui.press({ key: 'batch-run' })
  const drafts = argvs.filter(a => a.includes('draft')).map(a => subcommand(a)[1])
  expect(drafts).toEqual(['12', '13'])
  expect(await ui.find({ type: 'Text', text: /drafted$/ })).toBeFalsy()
  expect(await ui.find({ type: 'Button', key: 'batch-run' })).toBeFalsy()
  await ui.unmount()
})

test('a batch handed to this session shows progress as drafts land, then refreshes', async ($, on) => {
  const argvs: string[][] = []
  const submitted: string[] = []
  // Fixed times: a stand-in whose answer drifts would look like a change on every tick.
  const landedAt = Date.now() + 60_000
  const entry = (name: string) => ({ name, kind: 'file' as const, size: 1, mtimeMs: landedAt, isLink: false })
  let landed: ReturnType<typeof entry>[] = []
  let logTime = 1
  engine(on, { prs: TWO_PRS }, submitted, argvs)
  on('command.register', () => ({ value: { command: 'x' } }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('fs.list', () => ({ value: landed }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 1, isLink: false, mtimeMs: logTime } }))
  const clock = mock.clock(on)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount(pane('praline-prs', 'desktop'))
  await ui.press({ key: 'refresh' })
  await ui.press({ key: 'review-12' })
  await ui.press({ key: 'batch-12' })
  await ui.press({ key: 'review-13' })
  await ui.press({ key: 'batch-run' })

  expect(submitted).toHaveLength(1)
  expect(submitted[0]).toContain('one at a time: #12')
  expect(submitted[0]).toContain('#13')
  expect(await ui.find({ type: 'Text', text: '0 of 2 drafted' })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /Review requested in this chat/ })).toBeTruthy()

  landed = [entry('12.json')]
  await clock.advance(4_000)
  expect(await ui.find({ type: 'Text', text: '1 of 2 drafted' })).toBeTruthy()

  const refreshes = () => argvs.filter(a => a.includes('prs')).length
  const before = refreshes()
  landed = [...landed, entry('13.json')]
  await clock.advance(4_000)
  expect(await ui.find({ type: 'Text', text: /drafted$/ })).toBeFalsy()
  expect(await ui.find({ type: 'Text', text: /Review requested/ })).toBeFalsy()
  expect(refreshes()).toBe(before + 1)

  // A post from anywhere else rewrites the review log: one refresh, then quiet.
  logTime = 2
  await clock.advance(4_000)
  expect(refreshes()).toBe(before + 2)
  await clock.advance(4_000)
  expect(refreshes()).toBe(before + 2)
  await ui.unmount()
})

test('the list hides draft PRs and sorts by the chosen order', async ($, on) => {
  const MIXED = {
    ...PRS,
    prs: [
      row(30, 'Old but busy', { created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-25T00:00:00Z' }),
      row(31, 'New and quiet', { created_at: '2026-11-20T00:00:00Z', updated_at: '2026-11-21T00:00:00Z' }),
      row(32, 'Work in progress', { draft: true, updated_at: '2026-11-29T00:00:00Z' }),
    ],
  }
  engine(on, { prs: MIXED })
  const ui = await $.ui.mount(pane('praline-prs', 'desktop'))
  await ui.press({ key: 'refresh' })
  const order = async () => {
    const tree = JSON.stringify(await ui.drawn())
    return [30, 31, 32].filter(n => tree.includes(`#${n} `)).sort((a, b) => tree.indexOf(`#${a} `) - tree.indexOf(`#${b} `))
  }

  expect(await order()).toEqual([30, 31])
  await ui.select({ key: 'sort', value: 'newest' })
  expect(await order()).toEqual([31, 30])
  await ui.press({ key: 'drafts' })
  await ui.select({ key: 'sort', value: 'updated' })
  expect(await order()).toEqual([32, 30, 31])
  await ui.unmount()
})

test('a command argument points the pane at another repo', async ($, on) => {
  const argvs: string[][] = []
  const submitted: string[] = []
  engine(on, { prs: { ...PRS, checkout: null } }, submitted, argvs)
  const where = (argv: string[]) => argv.slice(argv.indexOf('praline') + 1, argv.indexOf('data'))
  const ui = await $.ui.mount(pane('praline-prs', 'desktop'))

  for (const [args, expected] of [
    ['', ['--dir', '/repo']],
    ['cli/cli', ['--dir', '/repo', '--repo', 'cli/cli']],
    ['~/src/other', ['--dir', '~/src/other']],
    ['./sub/dir', ['--dir', '/repo/./sub/dir']],
  ] as const) {
    // Only `args` matters to the hook; the rest is the engine's envelope.
    await $.command.run({ command: 'praline-prs', args } as Parameters<typeof $.command.run>[0])
    await ui.press({ key: 'refresh' })
    expect(where(argvs.at(-1)!)).toEqual([...expected])
  }

  expect(await ui.find({ type: 'Text', text: /no local checkout/ })).toBeTruthy()
  await ui.press({ key: 'review-12' })
  await ui.press({ key: 'now-12' })
  expect(submitted[0]).toContain('ask me for the path of a local clone')
  await ui.unmount()
})

test('#N after the target opens the pane on that PR: first in the list, thread shown', async ($, on) => {
  const argvs: string[][] = []
  const other = { ...PRS.prs[0]!, number: 7, title: 'Another one', url: 'https://github.com/o/r/pull/7' }
  engine(on, { prs: { ...PRS, prs: [other, ...PRS.prs] }, comments: COMMENTS }, [], argvs)
  const ui = await $.ui.mount(pane('praline-prs', 'desktop'))
  await $.command.run({ command: 'praline-prs', args: 'cli/cli#12' } as Parameters<typeof $.command.run>[0])
  await ui.press({ key: 'refresh' })
  // The repo is the target without the number, and the thread of PR 12 was asked for.
  expect(argvs.some(argv => argv.includes('--repo') && argv.includes('cli/cli'))).toBe(true)
  expect(argvs.some(argv => argv.slice(-3).join(' ') === 'data comments 12')).toBe(true)
  const links = await ui.findAll({ type: 'Link', text: /^#\d+\s/ })
  expect(links[0]?.text).toMatch(/^#12\s/)

  await $.command.run({ command: 'praline-prs', args: 'cli/cli#999' } as Parameters<typeof $.command.run>[0])
  await ui.press({ key: 'refresh' })
  expect(await ui.find({ type: 'Text', text: /PR #999 is not open in this repo/ })).toBeTruthy()
  await ui.unmount()
})

test('a PRaline failure is shown, not swallowed', async ($, on) => {
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: '/plugin' } }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', () => ({
    value: {
      exitCode: 1,
      stdout: JSON.stringify({ error: 'No GitHub token found.' }),
      stderr: '',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    },
  }))
  const ui = await $.ui.mount(pane('praline-prs', 'desktop'))
  await ui.press({ key: 'refresh' })
  expect((await ui.find({ type: 'Text', text: /Could not list PRs/ }))?.text).toContain(
    'No GitHub token found.',
  )
  await ui.unmount()
})

test('the knowledge pane filters by section and opens an entry', async ($, on) => {
  engine(on, { knowledge: KB })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount(pane('praline-knowledge', surface))
    await ui.press({ key: 'kb-refresh' })
    expect(await ui.find({ type: 'Text', text: /2 entries/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: 'Conventions' })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: 'Module map' })).toBeTruthy()

    await ui.press({ key: 'chip-lessons' })
    expect(await ui.find({ type: 'Text', text: 'Conventions' })).toBeFalsy()
    expect(await ui.find({ type: 'Markdown' })).toBeFalsy()

    await ui.press({ key: 't-lessons/cache' })
    expect(await ui.find({ type: 'Markdown', key: 'b-lessons/cache' })).toBeTruthy()

    await ui.press({ key: 'chip-all' })
    await ui.press({ key: 't-lessons/cache' })
    await ui.unmount()
  }
})

test('the panes shrink to one line as a widget', async ($, on) => {
  engine(on, { prs: { ...PRS, prs: [{ ...PRS.prs[0], review_draft: DRAFT }] }, knowledge: KB })
  const prs = await $.ui.mount(pane('praline-prs', 'desktop'))
  await prs.press({ key: 'refresh' })
  await prs.unmount()
  const widget = await $.ui.mount(pane('praline-prs', 'desktop', 'widget'))
  const text = (await widget.find({ type: 'Text', text: /open PR/ }))?.text
  expect(text).toContain('1 open PR')
  expect(text).toContain('1 draft to approve')
  await widget.unmount()
})
