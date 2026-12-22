import { describe, expect, it } from 'vitest'
import { BadRequest, checkEndpoint, checkPlan, checkRemove, checkTest } from './check.ts'
import { DAY } from './clock.ts'
import { alarm, PHONE, plan } from './testing.ts'

const NOW = Date.parse('2026-12-23T10:00:00Z')

describe('адрес доставки', () => {
  it('известные службы — да', () => {
    for (const url of [
      'https://fcm.googleapis.com/fcm/send/abc',
      'https://updates.push.services.mozilla.com/wpush/v2/abc',
      'https://web.push.apple.com/abc',
      'https://wns2-db5p.notify.windows.com/w/?token=abc',
    ]) {
      expect(checkEndpoint(url)).toBe(url)
    }
  })

  it('чужое, похожее, без https, с портом и паролем — нет', () => {
    for (const url of [
      'https://example.com/fcm.googleapis.com',
      'https://fcm.googleapis.com.example.com/x',
      'https://evil-fcm.googleapis.com/x',
      'https://evilpush.apple.com/x',
      'https://push.apple.com/x',
      'https://notify.windows.com.example/x',
      'http://fcm.googleapis.com/x',
      'https://fcm.googleapis.com:8443/x',
      'https://user:pass@fcm.googleapis.com/x',
      `https://fcm.googleapis.com/${'x'.repeat(2048)}`,
      'не адрес',
      42,
    ]) {
      expect(() => checkEndpoint(url), String(url).slice(0, 60)).toThrow(BadRequest)
    }
  })
})

describe('план', () => {
  const good = plan('dnevniki', [alarm('day', NOW + DAY)], { quiet: { from: '22:00', to: '09:00' } })

  it('по договору — проходит; лишнее (ключи подписки) не берётся', () => {
    const extra = { ...good, subscription: { ...good.subscription, keys: { auth: 'x', p256dh: 'y' } }, more: 1 }
    expect(checkPlan(extra, NOW)).toEqual(good)
  })

  it('равные концы тихих часов — их нет', () => {
    expect(checkPlan({ ...good, quiet: { from: '10:00', to: '10:00' } }, NOW).quiet).toBeNull()
  })

  it('не по договору — ошибка', () => {
    const item = good.alarms[0]
    const bad: Record<string, unknown> = {
      'не объект': [],
      телефон: { ...good, phone: 'мой телефон' },
      приложение: { ...good, app: '../x' },
      пояс: { ...good, timeZone: 'Mars/Base' },
      'тихие часы': { ...good, quiet: { from: '25:00', to: '09:00' } },
      'нет подписки': { ...good, subscription: null },
      'будильников 21': { ...good, alarms: Array.from({ length: 21 }, (_, n) => alarm(`a${n}`, NOW + n)) },
      'одинаковые id': { ...good, alarms: [item, item] },
      вид: { ...good, alarms: [{ ...item, kind: 'urgent' }] },
      тема: { ...good, alarms: [{ ...item, topic: 'Заполни дневник' }] },
      момент: { ...good, alarms: [{ ...item, at: '2026-12-24' }] },
      'дальше 60 дней': { ...good, alarms: [{ ...item, at: NOW + 61 * DAY }] },
    }
    for (const [name, body] of Object.entries(bad)) expect(() => checkPlan(body, NOW), name).toThrow(BadRequest)
  })
})

describe('снятие и тест', () => {
  it('снятие — номер и приложение', () => {
    expect(checkRemove({ phone: PHONE, app: 'a', x: 1 })).toEqual({ phone: PHONE, app: 'a' })
    expect(() => checkRemove({ phone: PHONE })).toThrow(BadRequest)
  })

  it('тест — от секунды до суток', () => {
    const body = { phone: PHONE, app: 'a', id: 't1', kind: 'important', inSeconds: 60 }
    expect(checkTest(body)).toEqual(body)
    for (const inSeconds of [0, -1, 1.5, 86_401, '60']) expect(() => checkTest({ ...body, inSeconds })).toThrow(BadRequest)
  })
})
