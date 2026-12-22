/** Журнал пробы: что назначено, что пришло, на сколько опоздало. */

import type { Kind } from '../client/index.ts'

/** Каким экран обещан к звонку: сама страница узнать этого не может. */
export type Screen = 'locked' | 'on'

/** Назначенный звонок — пишет страница. */
export type Call = { id: string; at: number; kind: Kind; screen: Screen }
/** Приход — пишет service worker; `id` пуст — пуш без повода; `visible` — страница была перед глазами. */
export type Arrival = { id: string | null; at: number; visible: boolean }

export type Row = { planned: string; came: string; late: string; kind: string; screen: string }

/** Ключи в памяти клиента: у страницы и у service worker — по своему, чтобы не затирать друг друга. */
export const CALLS = 'zvonok-probe:calls'
export const ARRIVALS = 'zvonok-probe:arrivals'
export const KEEP = 60

const time = (at: number) => new Date(at).toLocaleString('ru', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })

export function lateness(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 0) return `раньше на ${-seconds} с`
  if (seconds < 60) return `${seconds} с`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} мин ${seconds % 60} с`
  return `${Math.floor(minutes / 60)} ч ${minutes % 60} мин`
}

/** Свежие сверху. */
export function rows(calls: readonly Call[], arrivals: readonly Arrival[], now: number): Row[] {
  const known = new Set(calls.map(({ id }) => id))
  const planned = calls.map((call) => {
    // Повторный приход того же — опоздание считается по первому.
    const arrival = arrivals.find(({ id }) => id === call.id)
    return {
      order: call.at,
      planned: time(call.at),
      came: arrival ? time(arrival.at) : call.at > now ? 'ждём' : 'ещё нет',
      late: arrival ? lateness(arrival.at - call.at) : call.at > now ? '—' : `уже ${lateness(now - call.at)}`,
      kind: call.kind === 'important' ? 'важный' : 'обычный',
      screen: `${call.screen === 'locked' ? 'заблокирован' : 'включён'}${arrival?.visible ? ', страница открыта' : ''}`,
    }
  })
  const extra = arrivals
    .filter(({ id }) => id === null || !known.has(id))
    .map(({ at, visible }) => ({
      order: at,
      planned: 'не назначен',
      came: time(at),
      late: '—',
      kind: '—',
      screen: visible ? 'страница открыта' : '—',
    }))
  return [...planned, ...extra].sort((a, b) => b.order - a.order).map(({ order: _, ...row }) => row)
}

export function asText(list: readonly Row[], about: readonly string[]): string {
  const lines = list.map((row) => `${row.planned} | ${row.came} | ${row.late} | ${row.kind} | ${row.screen}`)
  return ['Проба «Звонка»', ...about, '', 'назначено | пришло | опоздание | вид | экран', ...lines].join('\n')
}
