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

describe('перед тихими часами — плотнее (Р-14)', () => {
  const evening = (time: string) => msk(`2026-12-23 ${time}`)
  const morning = msk('2026-12-24 09:00')
  const quiet = { from: '22:00', to: '09:00' }
  const early = { from: '21:45', to: '09:00' }
  const half = evening('21:30')
  const same = (...names: string[]) => Object.fromEntries(names.map((name) => [name, [alarm(name, half)]]))

  /** Проиграть до конца, как `bell.ts`: звонок с опозданием, пересчёт после каждого. */
  function play(state: PhoneState, lag: number): Record<string, number> {
    const rung: Record<string, number> = {}
    let now = NOW
    for (let step = 0; step < 50; step += 1) {
      const wake = nextWake(schedule(state, now))
      if (wake === null) return rung
      now = Math.max(now, wake) + lag
      for (const slot of schedule(state, now).filter(({ at }) => at <= now)) {
        const app = state.apps.find(({ name }) => name === slot.app)
        if (!app) continue
        app.items = app.items.filter((item) => item !== slot.item)
        if (slot.drop) continue
        state.history.push({ app: app.name, at: now })
        rung[slot.item.id] = now
      }
    }
    throw new Error('расписание не кончается')
  }

  it('четыре на 21:30 — все до 22:00', () => {
    expect(times(phone(same('a', 'b', 'c', 'd'), { quiet }))).toEqual({
      a: half,
      b: evening('21:45'),
      c: evening('21:35'),
      d: evening('21:40'),
    })
  })

  it('пять при тихих часах с 21:45 — кому не хватило места, тот утром', () => {
    expect(times(phone(same('a', 'b', 'c', 'd', 'e'), { quiet: early }))).toEqual({
      a: half,
      b: evening('21:35'),
      c: evening('21:40'),
      d: morning,
      e: morning + 15 * MINUTE,
    })
  })

  it('тихих часов нет — развод прежний', () => {
    expect(times(phone(same('a', 'b', 'c', 'd')))).toEqual({
      a: half,
      b: evening('21:45'),
      c: evening('22:00'),
      d: evening('22:15'),
    })
  })

  it('уже отправленное тоже в счёт, а раньше своего момента никто не звонит', () => {
    const history = [{ app: 'x', at: evening('21:28') }]
    expect(times(phone(same('a', 'b'), { quiet: early, history }), evening('21:29'))).toEqual({
      a: evening('21:43'),
      b: evening('21:33'),
    })
  })

  it('две темы одного приложения — один пуш и на плотном месте', () => {
    const state = phone({ a: [alarm('a', half)], b: [alarm('x', half), alarm('y', half + MINUTE)] }, { quiet: early })
    expect(times(state)).toEqual({ a: half, x: evening('21:35'), y: evening('21:35') })
  })

  it('свой момент в тихих часах — на их конец, как прежде', () => {
    const state = phone({ a: [alarm('a', evening('21:55'))], b: [alarm('b', evening('22:05'))] }, { quiet })
    expect(times(state)).toEqual({ a: evening('21:55'), b: morning })
  })

  it('важный плотнее не ставится', () => {
    const state = phone({ a: [alarm('a', half, 'important')], b: [alarm('b', half, 'important')] }, { quiet: early })
    expect(times(state)).toEqual({ a: half, b: morning })
  })

  it('потолок действует: шестой за сутки снимается, а не уходит на утро', () => {
    const history = [10, 12, 14].map((hour) => ({ app: 'x', at: evening(`${hour}:00`) }))
    const state = phone(same('a', 'b', 'c'), { quiet, history })
    expect(times(state, evening('20:00'))).toEqual({ a: half, b: evening('21:45'), c: '−' })
  })

  it.each([0, 500, 5000])('пересчёт после каждого звонка никого не двигает на утро, опоздание %i мс', (lag) => {
    const apps = { ...same('a', 'b', 'c', 'd'), e: [alarm('e', evening('21:55'))] }
    const rung = Object.values(play(phone(apps, { quiet }), lag)).sort((a, b) => a - b)
    expect(rung).toHaveLength(5)
    expect(rung.at(-1)).toBeLessThan(evening('22:00'))
    for (const [n, at] of rung.entries()) if (n > 0) expect(at - (rung[n - 1] ?? 0)).toBeGreaterThanOrEqual(5 * MINUTE)
  })

  it.each([0, 500, 5000])('важный перед тихими часами плотными не сдвигается, опоздание %i мс', (lag) => {
    const apps = { ...same('a', 'b', 'c', 'd'), i: [alarm('i', evening('21:55'), 'important')] }
    const rung = play(phone(apps, { quiet }), lag)
    expect(Math.abs((rung.i ?? 0) - evening('21:55'))).toBeLessThan(MINUTE)
    expect(rung.b).toBeLessThan(evening('21:41'))
    expect(rung.c).toBeLessThan(evening('21:41'))
  })

  it('место перед важным не теряется из-за опоздания звонка', () => {
    const apps = { a: [alarm('a', half)], i: [alarm('i', evening('21:45'), 'important')] }
    const rung = play(phone(apps, { quiet: { from: '21:50', to: '09:00' } }), 500)
    expect(rung.a).toBe(half + 500)
    expect(rung.i).toBeLessThan(evening('21:46'))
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

  it.each([
    ['по утрам', (n: number) => NOW + n * DAY + HOUR],
    ['все перед тихими часами', (n: number) => msk('2026-12-23 21:30') + n * MINUTE],
  ])('полный телефон — 12 приложений по 20, %s — считается быстро', (_, at) => {
    const apps: Record<string, Item[]> = {}
    for (let n = 0; n < 12; n += 1) {
      apps[`app${n}`] = Array.from({ length: 20 }, (_, day) => alarm(`${n}-${day}`, at(day), day % 3 ? 'regular' : 'important'))
    }
    const state = phone(apps, { quiet: { from: '22:00', to: '09:00' } })
    schedule(state, NOW)
    const start = performance.now()
    for (let run = 0; run < 20; run += 1) schedule(state, NOW)
    // Порог с запасом на медленную машину CI; у Cloudflare на вызов — 10 мс.
    expect((performance.now() - start) / 20).toBeLessThan(10)
  })
})
