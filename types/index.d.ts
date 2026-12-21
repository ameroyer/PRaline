// The shapes `praline data <view>` prints (see praline/panel.py), and what the
// panes keep in $.state. Keep the two in step.

export type Load<T> = { status: 'idle' | 'loading' | 'ready' | 'error'; error?: string; data?: T }

export type PrRow = {
  number: number
  title: string
  author: string
  url: string
  draft: boolean
  state: 'new' | 'updated' | 'seen'
  updated_at: string
  created_at: string
  stacked_on: number | null
  blurb: string
  praline: { verdict: string; reviewed_at: string; behind: boolean } | null
  review_draft: ReviewDraft | null
}

// A drafted, unposted review (praline/draft.py `summary`).
export type ReviewDraft = {
  verdict: string
  level: string
  model: string
  created_at: string
  stale: boolean
  items: DraftItem[]
}

export type DraftItem = {
  index: number
  kind: 'overall' | 'reply' | 'bug' | 'warning' | 'nit'
  file: string | null
  line: number | null
  start_line: number | null
  reply_to_id: number | null
  resolves_thread: boolean
  has_suggestion: boolean
  body: string
}

// A review the panel itself is running or posting, per PR.
// `requested`: handed to the chat at `since` (ms), waiting for its draft.
export type Job = { status: 'drafting' | 'posting' | 'requested' | 'error'; error?: string; since?: number }

export type SortOrder = 'updated' | 'newest' | 'oldest' | 'review'

// Batch selection: `active` while picking PRs; `run` while the batch reviews.
export type BatchRun = {
  mode: 'independent' | 'session'
  total: number
  done: number
  current?: number
  startedAt: number
}

export type Batch = { active: boolean; selected: number[]; run?: BatchRun }

export type PrsData = { repo: string; checkout: string | null; prs: PrRow[] }

export type CommentRow = {
  id: number
  kind: 'general' | 'line'
  author: string
  praline: boolean
  body: string
  url: string
  created_at: string
  where: string
  reply_to: number | null
}

export type CommentsData = { repo: string; pr: number; comments: CommentRow[] }

export type KbEntry = {
  id: string
  title: string
  body: string
  sources: number[]
  updated: string
  path: string
}

export type KbModule = {
  id: string
  label: string
  kind: 'entry' | 'module' | 'external'
  summary: string
  depends_on: string[]
}

export type KbData = {
  repo: string
  source: string
  directory: string
  html: string
  updated_at: string | null
  total: number
  sections: { key: string; label: string; entries: KbEntry[] }[]
  modules: KbModule[]
}

declare module 'claude-code' {
  interface PluginState {
    praline: {
      prs: Shaped<Load<PrsData>>
      comments: Shaped<Record<string, Load<CommentsData>>>
      expanded: Shaped<number[]>
      kb: Shaped<Load<KbData>>
      kbSection: Shaped<string>
      kbQuery: Shaped<string>
      kbOpen: Shaped<string[]>
      prsTarget: Shaped<string>
      focus: Shaped<number>
      kbTarget: Shaped<string>
      independent: Shaped<boolean>
      models: Shaped<Record<string, string>>
      jobs: Shaped<Record<string, Job>>
      picks: Shaped<Record<string, number[]>>
      asking: Shaped<number>
      batch: Shaped<Batch>
      sortBy: Shaped<SortOrder>
      showDrafts: Shaped<boolean>
    }
  }
}
