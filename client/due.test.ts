import { describe, expect, it } from 'vitest'
import { markRung, pickDue, trimPlan } from './due.ts'
import { LIMITS, type Alarm, type Kind } from './protocol.ts'

const NOW = Date.parse('2026-12-23T10:00:00Z')
const MIN = 60_000
const DAY = 24 * 60 * MIN
const at = (id: string, shift: number, topic = id, kind: Kind = 'regular'): Alarm => ({ id, topic, kind, at: NOW + shift })
const ids = (alarms: readonly Alarm[]) => alarms.map(({ id }) => id)

describe('какая тема сработала', () => {
  it('наступившее и ещё не показанное; будущее — нет', () => {
    const plan = [at('a', -MIN), at('b', -5 * MIN), at('c', 10 * MIN)]
    const rung = markRung({}, plan, [], NOW - 3 * MIN) // тогда наступил только `b`
    expect(pickDue(plan, rung, NOW)).toEqual({ alarms: [plan[0]], again: false })
  })

  it('по теме — один, последний', () => {
    const plan = [at('d22', -DAY, 'day'), at('d23', -MIN, 'day'), at('s', -MIN)]
    expect(ids(pickDue(plan, {}, NOW).alarms)).toEqual(['d23', 's'])
    // Вчерашний отмечен вместе с сегодняшним и завтра не всплывёт.
    expect(Object.keys(markRung({}, plan, [], NOW))).toHaveLength(3)
  })

  it('часы телефона отстают на минуту — берётся вот-вот наступающий', () => {
    expect(ids(pickDue([at('a', MIN), at('b', 30 * MIN)], {}, NOW).alarms)).toEqual(['a'])
    expect(pickDue([at('b', 30 * MIN)], {}, NOW)).toEqual({ alarms: [], again: true })
  })

  it('пуш пришёл второй раз — то же самое, но помечено повтором', () => {
    const plan = [at('a', -MIN)]
    const rung = markRung({}, plan, plan, NOW)
    expect(pickDue(plan, rung, NOW + 5 * MIN)).toEqual({ alarms: plan, again: true })
    expect(pickDue(plan, rung, NOW + 11 * MIN).alarms).toEqual([])
  })

  it('забытое давно — не показывать, отметки не копятся', () => {
    expect(pickDue([at('a', -4 * DAY)], {}, NOW).alarms).toEqual([])
    expect(markRung({ 'старый@1': NOW - 4 * DAY }, [], [], NOW)).toEqual({})
  })
})

describe('план в пределах договора', () => {
  it('важные первыми, остальное — ближайшие; порядок — по времени', () => {
    const regular = Array.from({ length: 30 }, (_, n) => at(`r${n}`, n * DAY + MIN))
    const trimmed = trimPlan([...regular, at('far', 50 * DAY, 'x', 'important'), at('beyond', 61 * DAY, 'x', 'important')], NOW)
    expect(trimmed).toHaveLength(LIMITS.alarms)
    expect(ids(trimmed)).toContain('far')
    expect(ids(trimmed)).not.toContain('beyond')
    expect(trimmed.at(-2)?.id).toBe('r18')
  })

  it('прошедшие остаются, пока сервер ещё может звонить по ним', () => {
    const plan = [at('r', -2 * MIN), at('rOld', -25 * 60 * MIN), at('i', -25 * 60 * MIN, 'i', 'important')]
    expect(ids(trimPlan(plan, NOW))).toEqual(['i', 'r'])
  })
})
