import { expect, test } from 'claude-code/testing'

import { parseQuota, tree } from './summary'

const t = (id: string, parent: string | null) =>
  ({ id, parent, title: id, status: 'running', worker: 'codex', kind: 'code-change', verdict: null })

test('a parent cycle or a self-parent still shows every open task once', async () => {
  const rows = tree([t('A', 'B'), t('B', 'A'), t('C', 'C'), t('C', 'C'), t('D', null), t('E', 'D')])
  expect(rows.map(r => `${r.task.id}${r.depth}`)).toEqual(['D0', 'E1', 'A0', 'B1', 'C0', 'C1'])
})

test('a malformed quota record is refused, so the last good quota stays', async () => {
  for (const bad of ['{}', '{"codex": 5}', '{"codex": {"status": "ok"}}', '[]']) {
    expect(() => parseQuota(bad)).toThrow()
  }
  expect(parseQuota('{"codex": {"status": "limited", "windows": [{"name": "weekly", "used_percent": 96}]}}'))
    .toEqual([{ name: 'codex', status: 'limited', line: 'wk 96%' }])
})
