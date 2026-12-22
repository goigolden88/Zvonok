import { describe, expect, it } from 'vitest'
import { afterQuiet, isTimeZone, local, toMinutes } from './clock.ts'
import { msk } from './testing.ts'

describe('время', () => {
  it('«ЧЧ:ММ» — в минуты, прочее — null', () => {
    expect(toMinutes('09:30')).toBe(570)
    expect(toMinutes('00:00')).toBe(0)
    for (const bad of ['24:00', '9:30', '12:60', '']) expect(toMinutes(bad)).toBeNull()
  })

  it('местный день — по поясу телефона, а не по UTC', () => {
    expect(local(msk('2026-12-23 00:30'), 'Europe/Moscow')).toEqual({ day: '2026-12-23', minutes: 30 })
    expect(local(msk('2026-12-23 00:30'), 'UTC').day).toBe('2026-12-22')
  })

  it('пояс: настоящий — да, выдуманный — нет', () => {
    expect(isTimeZone('Asia/Yekaterinburg')).toBe(true)
    expect(isTimeZone('Mars/Base')).toBe(false)
  })
})

describe('тихие часы', () => {
  const night = { from: '22:00', to: '09:00' }
  const moscow = (time: string, quiet = night) => afterQuiet(msk(time), quiet, 'Europe/Moscow')

  it('внутри — на конец, через полночь тоже', () => {
    expect(moscow('2026-12-23 23:30')).toBe(msk('2026-12-24 09:00'))
    expect(moscow('2026-12-24 03:15')).toBe(msk('2026-12-24 09:00'))
    expect(moscow('2026-12-23 22:00')).toBe(msk('2026-12-24 09:00'))
  })

  it('снаружи, на самом конце и без тихих часов — как есть', () => {
    expect(moscow('2026-12-24 09:00')).toBe(msk('2026-12-24 09:00'))
    expect(moscow('2026-12-23 21:59')).toBe(msk('2026-12-23 21:59'))
    expect(afterQuiet(msk('2026-12-23 23:30'), null, 'Europe/Moscow')).toBe(msk('2026-12-23 23:30'))
  })

  it('дневные тихие часы', () => {
    expect(moscow('2026-12-23 13:20', { from: '13:00', to: '14:00' })).toBe(msk('2026-12-23 14:00'))
  })

  it('ночью перевели часы — конец всё равно в 09:00 местного', () => {
    // Берлин: 29.03.2026 02:00 → 03:00, 25.10.2026 03:00 → 02:00.
    for (const start of ['2026-03-28T22:30:00Z', '2026-10-24T22:30:00Z']) {
      expect(local(afterQuiet(Date.parse(start), night, 'Europe/Berlin'), 'Europe/Berlin').minutes).toBe(540)
    }
  })

  it('конец на часе, которого в этот день нет, — не назад во времени', () => {
    const at = Date.parse('2026-03-29T00:50:00Z') // 01:50, дальше сразу 03:00
    expect(afterQuiet(at, { from: '22:00', to: '02:00' }, 'Europe/Berlin')).toBeGreaterThan(at)
  })
})
