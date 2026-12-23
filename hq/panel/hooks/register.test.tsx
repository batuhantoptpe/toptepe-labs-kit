import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'toptepe-hq', component: 'Pane', requestId: 'toptepe-hq',
  props: { title: 'Toptepe HQ', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

const t = (id: string, status: string, extra = {}) =>
  ({ id, parent: null, title: `task ${id}`, status, worker: 'codex', kind: 'code-change', verdict: null, ...extra })
const BOARD = [
  t('T001', 'done'),
  t('T013', 'review', { kind: 'acceptance', worker: 'claude' }),
  t('T014', 'review', { parent: 'T013' }),
  t('T015', 'proposed', { worker: null, kind: null }),
  t('T016', 'escalated', { parent: 'T001' }),
  t('T017', 'review', { kind: 'acceptance', verdict: 'pass' }),
]
const QUOTA = { codex: { status: 'warning', windows: [{ name: '5h', used_percent: 10.4 }, { name: 'weekly', used_percent: 90.6 }] } }
const ok = (stdout: string) => ({ value: { exitCode: 0, stderr: '', stdout, isStdoutTruncated: false, isStderrTruncated: false } })

test('the pane shows the open tree, what waits on Owner and quotas', async ($, on) => {
  const runs: string[][] = []
  on('command.register', () => ({ value: { command: 'hq' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('clock.every', () => ({ deny: 'no timers in this test' }))
  on('process.run', (_, e) => { runs.push([...e.argv]); return ok(JSON.stringify(e.argv.includes('quota') ? QUOTA : BOARD)) })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /5 open · 1 done/ })).toBeTruthy()
  // T013 (acceptance, no verdict) and T015 (proposed) wait on Owner; T017 already has a verdict.
  expect(await ui.find({ type: 'Text', text: /Waiting on Owner \(2\)/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /Escalated to CEO \(1\)/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^    review   T014/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /T015 -/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /wk 91%/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /T001/ })).toBeFalsy()
  expect(runs.length).toBe(2)
  await ui.unmount()
})

test('bad tl output keeps the last good board and shows the error', async ($, on) => {
  let calls = 0
  on('command.register', () => ({ value: { command: 'hq' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  let periods = 0
  // 3 s periods run until a second board read happens (periods while the first read is in flight are
  // skipped by the in-flight guard), then the interval ends.
  on('clock.every', (_, e) => (e.ms === 3000 && calls < 2 && periods++ < 100 ? { value: undefined } : { deny: 'stop' }))
  on('process.run', (_, e) => {
    if (e.argv.includes('quota')) return ok('{"codex": 5')
    calls += 1
    return ok(calls === 1 ? JSON.stringify(BOARD) : '[{"id": 1}]')
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(calls).toBe(2)
  expect(await ui.find({ type: 'Text', text: /board error: Error: tl list: bad task/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /T014/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /reading…/ })).toBeTruthy()
  await ui.unmount()
})

test('a headless session never polls or opens the pane', async ($, on) => {
  const seen: string[] = []
  on('process.run', () => { seen.push('run'); return ok('[]') })
  on('clock.every', () => { seen.push('every'); return { value: undefined } })
  on('ui.open', () => { seen.push('open'); return { value: { isPlaced: true } } })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: false })
  expect(seen).toEqual([])
})
