import { describe, expect, it } from 'vitest'
import type { Quiet } from '../client/protocol.ts'
import { DAY, HOUR, MINUTE } from './clock.ts'
import { nextWake, schedule, type Item, type PhoneState } from './schedule.ts'
import { alarm, msk } from './testing.ts'

const NOW = msk('2026-12-23 08:00')

function phone(apps: Record<string, Item[]>, extra: { quiet?: Quiet; history?: PhoneState['history'] } = {}): PhoneState {
  return {
    timeZone: 'Europe/Moscow',
    apps: Object.entries(apps).map(([name, items]) => ({ name, endpoint: '', quiet: extra.quiet ?? null, items })),
    history: extra.history ?? [],
  }
}

/** id → момент; снятые — «−». */
function times(state: PhoneState, now = NOW): Record<string, string | number> {
  return Object.fromEntries(schedule(state, now).map(({ item, at, drop }) => [item.id, drop ? '−' : at]))
}

describe('развод разных приложений', () => {
  const noon = msk('2026-12-23 12:00')

  it('одновременные — по 15 минут друг от друга', () => {
    const state = phone({ a: [alarm('a', noon)], b: [alarm('b', noon)], c: [alarm('c', noon + MINUTE)] })
    expect(times(state)).toEqual({ a: noon, b: noon + 15 * MINUTE, c: noon + 30 * MINUTE })
  })

  it('важный стоит в своё время, регулярный уступает — и раньше по времени тоже', () => {
    const state = phone({ a: [alarm('a', noon)], b: [alarm('b', noon + 5 * MINUTE, 'important')] })
    expect(times(state)).toEqual({ b: noon + 5 * MINUTE, a: noon + 20 * MINUTE })
  })

  it('одно приложение себе не мешает, а в один момент — один пуш', () => {
    const state = phone({ a: [alarm('x', noon), alarm('y', noon), alarm('z', noon + MINUTE)] })
    expect(times(state)).toEqual({ x: noon, y: noon, z: noon + MINUTE })
  })

  it('уже отправленное тоже в счёт', () => {
    const state = phone({ b: [alarm('b', noon)] }, { history: [{ app: 'a', at: noon - 10 * MINUTE }] })
    expect(times(state, noon - 5 * MINUTE)).toEqual({ b: noon + 5 * MINUTE })
  })
})

describe('потолок — 5 в сутки', () => {
  const at = (hour: number, day = 23) => msk(`2026-12-${day} ${String(hour).padStart(2, '0')}:00`)
  const five = [10, 11, 12, 13, 14].map((hour) => alarm(`r${hour}`, at(hour)))

  it('шестой регулярный снимается', () => {
    expect(times(phone({ a: [...five, alarm('r15', at(15))] }))).toMatchObject({ r14: at(14), r15: '−' })
  })

  it('важный вечером вытесняет последний регулярный, хотя тот раньше', () => {
    expect(times(phone({ a: [...five, alarm('i20', at(20), 'important')] }))).toMatchObject({ i20: at(20), r13: at(13), r14: '−' })
  })

  it('шестой важный — на завтра в то же время', () => {
    const many = [10, 11, 12, 13, 14, 15].map((hour) => alarm(`i${hour}`, at(hour), 'important'))
    expect(times(phone({ a: many }))).toMatchObject({ i14: at(14), i15: at(15, 24) })
  })

  it('сутки — местные: после полуночи счёт новый', () => {
    const history = five.map((item) => ({ app: 'a', at: item.at }))
    const state = phone({ a: [alarm('late', msk('2026-12-23 23:59')), alarm('next', msk('2026-12-24 00:00'))] }, { history })
    expect(times(state, at(15))).toEqual({ late: '−', next: msk('2026-12-24 00:00') })
  })
})

describe('сроки', () => {
  it('тихие часы — на конец, и развод после них действует', () => {
    const night = msk('2026-12-23 23:30')
    const state = phone({ a: [alarm('a', night)], b: [alarm('b', night)] }, { quiet: { from: '22:00', to: '09:00' } })
    const morning = msk('2026-12-24 09:00')
    expect(times(state)).toEqual({ a: morning, b: morning + 15 * MINUTE })
  })

  it('вышел срок жизни — снять: регулярный через сутки, важный через двое', () => {
    const old = NOW - 25 * HOUR
    expect(times(phone({ a: [alarm('r', old), alarm('i', old, 'important')] }))).toEqual({ r: '−', i: NOW })
  })

  it('тестовый — точно в срок, мимо тихих часов, развода и потолка', () => {
    const history = [1, 2, 3, 4, 5].map((n) => ({ app: 'b', at: NOW - n * MINUTE }))
    const state = phone({ a: [{ ...alarm('t', NOW + MINUTE), test: true }] }, { quiet: { from: '00:00', to: '23:59' }, history })
    expect(times(state)).toEqual({ t: NOW + MINUTE })
  })

  it('отправляемый прямо сейчас в расписание не попадает', () => {
    expect(times(phone({ a: [{ ...alarm('x', NOW), claimed: true }] }))).toEqual({})
  })

  it('далёкий — просто будильник на его момент', () => {
    expect(nextWake(schedule(phone({ a: [alarm('far', NOW + 40 * DAY)] }), NOW))).toBe(NOW + 40 * DAY)
    expect(nextWake([])).toBeNull()
  })

  it('полный телефон — 12 приложений по 20 — считается быстро', () => {
    const apps: Record<string, Item[]> = {}
    for (let n = 0; n < 12; n += 1) {
      apps[`app${n}`] = Array.from({ length: 20 }, (_, day) => alarm(`${n}-${day}`, NOW + day * DAY + HOUR, day % 3 ? 'regular' : 'important'))
    }
    const state = phone(apps, { quiet: { from: '22:00', to: '09:00' } })
    schedule(state, NOW)
    const start = performance.now()
    for (let run = 0; run < 20; run += 1) schedule(state, NOW)
    // Порог с запасом на медленную машину CI; у Cloudflare на вызов — 10 мс.
    expect((performance.now() - start) / 20).toBeLessThan(10)
  })
})
