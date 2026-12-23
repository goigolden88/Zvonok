/**
 * Расписание одного телефона: когда звонить каждому будильнику (Р-05).
 *
 * Чистая функция от состояния и «сейчас»: считается заново при каждой перемене
 * плана и при каждом звонке, готовое расписание нигде не хранится. Поэтому
 * убранный будильник освобождает место другим сам.
 */

import { LIFE, type Alarm, type Quiet } from '../client/protocol.ts'
import { afterQuiet, DAY, local, MINUTE } from './clock.ts'

/** Пуши разных приложений одного телефона — не ближе. */
export const GAP = 15 * MINUTE
/** Перед тихими часами, когда по `GAP` места уже нет, — не ближе этого (Р-14). */
export const TIGHT = 5 * MINUTE
/**
 * Звонок опаздывает на доли секунды, и при пересчёте промежуток до следующего
 * пуша чуть короче задуманного. Без запаса будильник терял бы своё место ровно
 * в тот миг, когда пора звонить.
 */
const LAG = MINUTE / 2
/** Пушей на телефон за местный день; тестовые не в счёт. */
export const DAY_CAP = 5
/** Дальше этого будильники друг другу не мешают — место не считается. */
const NEAR = 2 * DAY

/** Будильник на сервере: договор и ход доставки. */
export type Item = Alarm & {
  test?: true
  /** Не раньше: отступ после сбоя или перенос из-за потолка. */
  notBefore?: number
  /** Сколько раз не вышло. */
  tries?: number
  /** Пуш отправляется прямо сейчас (Р-06). */
  claimed?: true
}

export type AppState = { name: string; endpoint: string; quiet: Quiet | null; items: Item[] }

export type PhoneState = {
  timeZone: string
  apps: AppState[]
  /** Отправленное за двое суток — для развода и потолка. */
  history: { app: string; at: number }[]
}

export type Slot = {
  app: string
  item: Item
  /** С какого момента пора: свой срок, отступ или «сейчас». */
  ready: number
  at: number
  /** В этот момент не звонить, а снять: потолок или вышел срок. */
  drop?: true
  /**
   * Потолок перенёс на другой день. Когда срок наступит, перенос надо записать
   * в `notBefore`: пересчёт после полуночи увидел бы свободные сутки и позвонил ночью.
   */
  carried?: true
}

/** Занятое место: отправленный пуш или уже расставленный. */
type Ring = {
  app: string
  at: number
  day: string
  important?: boolean
  /** Втиснут плотнее `GAP` — и от него самого регулярным достаточно `TIGHT`. */
  tight: boolean
}

export function schedule(phone: PhoneState, now: number): Slot[] {
  const slots: Slot[] = []
  const near: { app: AppState; item: Item; ready: number }[] = []
  for (const app of phone.apps) {
    for (const item of app.items) {
      if (item.claimed) continue
      const ready = Math.max(item.at, item.notBefore ?? 0, now)
      if (item.test || ready > now + NEAR) slots.push({ app: app.name, item, ready, at: ready })
      else near.push({ app, item, ready })
    }
  }

  // Местное время считать дорого, а моменты повторяются: каждый — по разу.
  const day = once((at) => local(at, phone.timeZone).day)
  const calm = new Map(phone.apps.map((app) => [app, once((at) => afterQuiet(at, app.quiet, phone.timeZone))]))
  const rings: Ring[] = []
  // По порядку: втиснут ли пуш, видно по тем, что были до него.
  for (const { app, at } of [...phone.history].sort((a, b) => a.at - b.at)) {
    rings.push({ app, at, day: day(at), tight: isTight(rings, app, at) })
  }
  // Места раздаются важным первыми; среди равных — по времени.
  near.sort((a, b) => rank(a.item) - rank(b.item) || a.ready - b.ready || (a.app.name < b.app.name ? -1 : 1))

  for (const { app, item, ready } of near) {
    const slot: Slot = { app: app.name, item, ready, at: ready }
    slots.push(slot)
    const regular = item.kind === 'regular'
    const after = calm.get(app) ?? ((at: number) => at)
    const awake = (at: number) => after(at) === at
    const gap = (ring: Ring) => (regular && ring.tight ? TIGHT : GAP)
    let squeezed = false
    for (;;) {
      slot.at = after(slot.at)
      if (slot.at - item.at > LIFE[item.kind]) {
        slot.drop = true
        break
      }
      // Тот же момент у того же приложения — один пуш на все его темы.
      if (rings.some((ring) => ring.app === app.name && ring.at === slot.at)) break
      const close = squeezed
        ? []
        : rings.filter((ring) => ring.app !== app.name && Math.abs(ring.at - slot.at) < gap(ring))
      if (close.length > 0) {
        slot.at = Math.max(...close.map((ring) => ring.at + gap(ring)))
        // Развод увёл вечерний регулярный в тихие часы — поискать место плотнее (Р-14).
        if (regular && !awake(slot.at) && awake(item.at) && awake(ready)) {
          const place = squeeze(rings, app.name, ready, slot.at, awake)
          if (place !== null) {
            slot.at = place
            squeezed = true
          }
        }
        continue
      }
      const today = day(slot.at)
      if (rings.filter((ring) => ring.day === today).length >= DAY_CAP) {
        if (regular) {
          slot.drop = true
          break
        }
        slot.at += DAY
        slot.carried = true
        continue
      }
      rings.push({ app: app.name, at: slot.at, day: today, important: !regular, tight: isTight(rings, app.name, slot.at) })
      break
    }
  }
  return slots
}

/**
 * Самое раннее место от `ready` до тихих часов, не ближе `TIGHT` к чужим пушам;
 * нет — null. Перед важным — по-прежнему `GAP`: важный отступает от уже
 * отправленного, и втиснутый перед ним пуш сдвинул бы его, а то и увёл на утро.
 */
function squeeze(
  rings: readonly Ring[],
  app: string,
  ready: number,
  until: number,
  awake: (at: number) => boolean,
): number | null {
  const others = rings.filter((ring) => ring.app !== app && ring.at > ready - GAP && ring.at < until + GAP)
  const fits = (at: number) =>
    others.every((ring) =>
      ring.at <= at ? at - ring.at >= TIGHT : ring.at - at >= (ring.important ? GAP : TIGHT) - LAG,
    )
  const places = [ready, ...others.map((ring) => ring.at + TIGHT)].filter((at) => at >= ready && at < until)
  return places.sort((a, b) => a - b).find((at) => fits(at) && awake(at)) ?? null
}

/**
 * Втиснут ли пуш: незадолго до него — чужой, стоящий по обычному разводу.
 * Выводится из времени, а не хранится: иначе после звонка втиснутого пуша
 * остальные отступали бы от него на `GAP` и уезжали на утро.
 */
function isTight(rings: readonly Ring[], app: string, at: number): boolean {
  return rings.some((ring) => !ring.tight && ring.app !== app && ring.at <= at && at - ring.at < GAP - LAG)
}

/** Когда к расписанию вернуться; null — незачем. */
export function nextWake(slots: readonly Slot[]): number | null {
  return slots.length > 0 ? Math.min(...slots.map(({ at, ready, carried }) => (carried ? ready : at))) : null
}

/** Запоминает ответы на время одного расчёта. */
function once<T>(count: (at: number) => T): (at: number) => T {
  const known = new Map<number, T>()
  return (at) => {
    const found = known.get(at)
    if (found !== undefined) return found
    const made = count(at)
    known.set(at, made)
    return made
  }
}

function rank(item: Item): number {
  return item.kind === 'important' ? 0 : 1
}
