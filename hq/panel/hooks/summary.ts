import type { Quota, Task } from '../types'

export const CLOSED = new Set(['done', 'failed', 'cancelled'])

const text = (v: unknown) => (typeof v === 'string' ? v : null)

// tl list --json, checked: a bad shape throws, so the caller keeps the last good board.
export function parseBoard(stdout: string): Task[] {
  const raw: unknown = JSON.parse(stdout)
  if (!Array.isArray(raw)) throw new Error('tl list: not a list')
  return raw.map(r => {
    if (!r || typeof r.id !== 'string' || typeof r.status !== 'string') throw new Error('tl list: bad task')
    return { id: r.id, parent: text(r.parent), title: text(r.title) ?? '', status: r.status,
             worker: text(r.worker), kind: text(r.kind), verdict: text(r.verdict) }
  })
}

// Active tasks as a tree: an active child of a closed (or missing) parent is shown at the top level.
// Each task is drawn once; tasks only reachable through a parent cycle are added at the top level.
export function tree(tasks: Task[]): { task: Task; depth: number }[] {
  const open = tasks.filter(t => !CLOSED.has(t.status))
  const ids = new Set(open.map(t => t.id))
  const seen = new Set<Task>()
  const out: { task: Task; depth: number }[] = []
  const add = (t: Task, depth: number) => {
    seen.add(t)
    out.push({ task: t, depth })
    for (const child of open) if (child.parent === t.id && child !== t && !seen.has(child)) add(child, depth + 1)
  }
  for (const t of open) if (!seen.has(t) && (t.parent === null || !ids.has(t.parent))) add(t, 0)
  for (const t of open) if (!seen.has(t)) add(t, 0)
  return out
}

// Owner decides proposed work and acceptance tasks under review with no verdict yet;
// escalated tasks wait on the CEO.
export function waiting(tasks: Task[]): { onOwner: Task[]; onCeo: Task[] } {
  return {
    onOwner: tasks.filter(t => t.status === 'proposed' || (t.kind === 'acceptance' && t.status === 'review' && !t.verdict)),
    onCeo: tasks.filter(t => t.status === 'escalated'),
  }
}

// shortcut: window fields inside a record are not validated (tl quota builds them), upgrade if another writer appears.
export function parseQuota(stdout: string): Quota[] {
  const raw: unknown = JSON.parse(stdout)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('tl quota: not an object')
  const entries = Object.entries(raw as Record<string, any>)
  if (entries.length === 0) throw new Error('tl quota: no providers')
  for (const [name, q] of entries) {
    if (!q || typeof q.status !== 'string' || !Array.isArray(q.windows)) throw new Error(`tl quota: bad record for ${name}`)
  }
  return entries.map(([name, q]) => ({
    name,
    status: q.status,
    line: q.windows
      .filter((w: any) => w?.name === '5h' || w?.name === 'weekly')
      .map((w: any) => `${w.name === 'weekly' ? 'wk' : w.name} ${typeof w.used_percent === 'number' ? Math.round(w.used_percent) + '%' : '?'}`)
      .join('  '),
  }))
}
