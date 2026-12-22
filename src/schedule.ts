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

  const day = (at: number) => local(at, phone.timeZone).day
  const rings = phone.history.map(({ app, at }) => ({ app, at, day: day(at) }))
  // Места раздаются важным первыми; среди равных — по времени.
  near.sort((a, b) => rank(a.item) - rank(b.item) || a.ready - b.ready || (a.app.name < b.app.name ? -1 : 1))

  for (const { app, item, ready } of near) {
    const slot: Slot = { app: app.name, item, ready, at: ready }
    slots.push(slot)
    for (;;) {
      slot.at = afterQuiet(slot.at, app.quiet, phone.timeZone)
      if (slot.at - item.at > LIFE[item.kind]) {
        slot.drop = true
        break
      }
      // Тот же момент у того же приложения — один пуш на все его темы.
      if (rings.some((ring) => ring.app === app.name && ring.at === slot.at)) break
      const close = rings.filter((ring) => ring.app !== app.name && Math.abs(ring.at - slot.at) < GAP)
      if (close.length > 0) {
        slot.at = Math.max(...close.map((ring) => ring.at)) + GAP
        continue
      }
      const today = day(slot.at)
      if (rings.filter((ring) => ring.day === today).length >= DAY_CAP) {
        if (item.kind === 'regular') {
          slot.drop = true
          break
        }
        slot.at += DAY
        slot.carried = true
        continue
      }
      rings.push({ app: app.name, at: slot.at, day: today })
      break
    }
  }
  return slots
}

/** Когда к расписанию вернуться; null — незачем. */
export function nextWake(slots: readonly Slot[]): number | null {
  return slots.length > 0 ? Math.min(...slots.map(({ at, ready, carried }) => (carried ? ready : at))) : null
}

function rank(item: Item): number {
  return item.kind === 'important' ? 0 : 1
}
