export type Task = {
  id: string; parent: string | null; title: string; status: string
  worker: string | null; kind: string | null; verdict: string | null
}
export type Quota = { name: string; status: string; line: string }
export type Board = { tasks: Task[]; error: string | null; at: string }

declare module 'claude-code' {
  interface PluginState {
    'toptepe-hq': { board: Shaped<Board>; quota: Shaped<Quota[]> }
  }
}
