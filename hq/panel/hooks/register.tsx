import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Board, Quota, Task } from '../types'
import { parseBoard, parseQuota, tree, waiting } from './summary'

const PANE = 'toptepe-hq'
const board = atom({ plugin: 'toptepe-hq', key: 'board' } as const, { tasks: [], error: null, at: '' } as Board, { shape: 'board-1' })
const quota = atom({ plugin: 'toptepe-hq', key: 'quota' } as const, [] as Quota[], { shape: 'quota-1' })

const STATUS_COLOR: Record<string, string> = {
  running: 'claude', review: 'suggestion', fix: 'warning', escalated: 'error', proposed: 'permission', approved: 'subtle',
}
const QUOTA_COLOR: Record<string, string> = { ok: 'success', warning: 'warning', limited: 'error', stale: 'subtle', unknown: 'subtle' }

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    // Only the interactive HQ session polls; `claude -p` children (tl quota runs one) never do.
    if (!e.isInteractive) return next(e)
    await $.command.register({ name: 'hq', description: 'Open the Toptepe Labs HQ pane (board, approvals, quotas)' })
    // One refresh of each kind at a time, so a slow answer can never overwrite a newer one.
    const busy = { board: false, quota: false }
    const refreshBoard = async () => {
      if (busy.board) return
      busy.board = true
      try {
        // `tl` is on PATH (~/.local/bin/tl) and finds the board from its own location, so any cwd works.
        const ran = await $.process.run(['tl', 'list', '--json'], { timeoutMs: 15000 })
        const at = new Date().toTimeString().slice(0, 8)
        let fresh: Board | null = null
        let error = ran.stderr.trim().split('\n').pop() || 'tl list failed'
        if (ran.exitCode === 0 && !ran.isStdoutTruncated) {
          try { fresh = { tasks: parseBoard(ran.stdout), error: null, at } } catch (err) { error = String(err) }
        }
        await update($, board, old => fresh ?? { ...old, error, at })
      } catch (err) {
        await update($, board, old => ({ ...old, error: String(err) }))
      } finally {
        busy.board = false
      }
    }
    const refreshQuota = async () => {
      if (busy.quota) return
      busy.quota = true
      try {
        const ran = await $.process.run(['tl', 'quota', '--json'], { timeoutMs: 120000 })
        if (ran.exitCode === 0 && !ran.isStdoutTruncated) {
          const parsed = parseQuota(ran.stdout)
          await update($, quota, () => parsed)
        }
      } catch {
        // keep the last quota snapshot
      } finally {
        busy.quota = false
      }
    }
    void refreshBoard()
    void refreshQuota()
    $.clock.every(3000, refreshBoard)
    $.clock.every(300000, refreshQuota)
    void $.ui.open({ id: PANE, title: 'Toptepe HQ' })
    return next(e)
  })

  on('command.run', { command: 'hq' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Toptepe HQ' })
    return { text: 'Toptepe HQ pane opened.' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const { tasks, error, at } = await read($, board)
    const q = await read($, quota)
    const rows = tree(tasks)
    const { onOwner, onCeo } = waiting(tasks)
    const done = tasks.filter(t => t.status === 'done').length
    const line = (t: Task, depth = 0) => (
      <Text>
        {'  '.repeat(depth)}<Text color={STATUS_COLOR[t.status] ?? 'text'}>{t.status.padEnd(9)}</Text>
        <Text bold>{t.id}</Text> <Text dimColor>{(t.worker ?? '-').padEnd(10)}</Text> {t.title.slice(0, 60)}
      </Text>
    )
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text bold color="claude">TOPTEPE LABS · HQ</Text>
          <Text dimColor>{error ? `board error: ${error}` : `board ${at} · ${rows.length} open · ${done} done`}</Text>
        </Box>
        <Box flexDirection="column">
          <Text bold>Waiting on Owner ({onOwner.length})</Text>
          {onOwner.length === 0 ? <Text dimColor>  nothing</Text> : onOwner.map(t => line(t, 1))}
          {onCeo.length > 0 && <Text bold color="error">Escalated to CEO ({onCeo.length})</Text>}
          {onCeo.map(t => line(t, 1))}
        </Box>
        <Box flexDirection="column">
          <Text bold>Open work</Text>
          {rows.length === 0 ? <Text dimColor>  board is clear</Text> : rows.map(r => line(r.task, r.depth + 1))}
        </Box>
        <Box flexDirection="column">
          <Text bold>Quotas</Text>
          {q.length === 0 ? <Text dimColor>  reading…</Text> : q.map(p => (
            <Text>  {p.name.padEnd(11)}<Text color={QUOTA_COLOR[p.status] ?? 'text'}>{p.status.padEnd(8)}</Text>{p.line}</Text>
          ))}
        </Box>
      </Box>
    )
  })
}
