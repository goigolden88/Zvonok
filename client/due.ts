/**
 * Какая тема сработала. Пуш пустой и о себе ничего не говорит, поэтому клиент
 * держит копию плана на телефоне и берёт из неё то, чему настал срок (Р-09).
 */

import { LIFE, LIMITS, type Alarm } from './protocol.ts'

/** Что уже показано: `id@at` → когда. */
export type Rung = Record<string, number>

/** Дольше показывать незачем: срок сервера и сутки, что пуш ждал телефона без сети. */
const KEEP = LIFE.important + 24 * 3_600_000
/** Часы телефона могут отставать от сервера. */
const EARLY = 2 * 60_000
/** Служба пушей доставила второй раз — показать то же, а не пустое. */
const AGAIN = 10 * 60_000

export const rungKey = ({ id, at }: Alarm): string => `${id}@${at}`

export type Due = {
  alarms: Alarm[]
  /** Повтор уже показанного — без звука, поверх прежнего. */
  again: boolean
}

export function pickDue(alarms: readonly Alarm[], rung: Rung, now: number): Due {
  const fresh = alarms.filter((alarm) => alarm.at > now - KEEP && !(rungKey(alarm) in rung))
  const due = fresh.filter(({ at }) => at <= now)
  if (due.length > 0) return { alarms: latest(due), again: false }
  const early = fresh.filter(({ at }) => at <= now + EARLY)
  if (early.length > 0) return { alarms: latest(early), again: false }
  const again = alarms.filter((alarm) => (rung[rungKey(alarm)] ?? 0) > now - AGAIN)
  return { alarms: latest(again), again: true }
}

/** По теме — один будильник, последний: вчерашний и сегодняшний говорят об одном. */
function latest(alarms: readonly Alarm[]): Alarm[] {
  const topics = new Map<string, Alarm>()
  for (const alarm of [...alarms].sort((a, b) => a.at - b.at)) topics.set(alarm.topic, alarm)
  return [...topics.values()]
}

/** Отмечает всё наступившее, а не только показанное: заменённое темой тоже отзвонило. */
export function markRung(rung: Rung, alarms: readonly Alarm[], shown: readonly Alarm[], now: number): Rung {
  const next: Rung = {}
  for (const [key, at] of Object.entries(rung)) if (at > now - KEEP) next[key] = at
  for (const alarm of [...alarms.filter(({ at }) => at <= now), ...shown]) next[rungKey(alarm)] ??= now
  return next
}

/**
 * План в пределах договора: лишнее и слишком далёкое отбрасывается, важные —
 * первыми. Прошедшие за срок жизни остаются — их мог отложить сервер.
 */
export function trimPlan(alarms: readonly Alarm[], now: number): Alarm[] {
  return alarms
    .filter(({ at, kind }) => at > now - LIFE[kind] && at <= now + LIMITS.horizon)
    .sort((a, b) => (a.kind === b.kind ? a.at - b.at : a.kind === 'important' ? -1 : 1))
    .slice(0, LIMITS.alarms)
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))
}
