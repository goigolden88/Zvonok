import { describe, expect, it } from 'vitest'
import {
  addTest,
  BACKOFF,
  FORGET,
  MAX_APPS,
  MAX_PHONES,
  MAX_TESTS,
  PUSHES_PER_RUN,
  removeApp,
  runAlarm,
  savePlan,
  vapidKeys,
} from './bell.ts'
import { DAY, HOUR, MINUTE } from './clock.ts'
import type { PhoneState } from './schedule.ts'
import { alarm, ENDPOINT, FakeStorage, msk, PHONE, plan, world, type World } from './testing.ts'

const START = msk('2026-12-23 08:00')
const NOON = msk('2026-12-23 12:00')

const save = (w: World, body: ReturnType<typeof plan>) => savePlan(w.storage, body, w.clock.now)
const items = async (w: World, app = 'a') =>
  (await w.storage.get<PhoneState>(`phone:${PHONE}`))?.apps.find(({ name }) => name === app)?.items ?? []
const phoneOf = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

describe('ключ подписи', () => {
  it('создаётся один раз, даже когда спросили разом', async () => {
    const storage = new FakeStorage()
    const [one, two] = await Promise.all([vapidKeys(storage), vapidKeys(storage)])
    expect(one).toEqual(two)
    expect(await vapidKeys(storage)).toEqual(one)
  })

  it('уходит в ответ на план — клиент сверяет с ним подписку', async () => {
    const w = world(START)
    expect(await save(w, plan('a', []))).toEqual({ accepted: 0, key: (await vapidKeys(w.storage)).publicKey })
  })
})

describe('звонок', () => {
  it('в срок, пустой, со сроком жизни и срочностью по виду', async () => {
    const w = world(START)
    await save(w, plan('a', [alarm('day', NOON), alarm('series', NOON + HOUR, 'important')]))
    await w.until(NOON + 2 * HOUR)
    expect(w.push.sent.map(({ at }) => at)).toEqual([NOON, NOON + HOUR])
    const [day, series] = w.push.sent
    expect(day?.url).toBe(`${ENDPOINT}-a`)
    expect(day?.body).toBeUndefined()
    expect(day?.redirect).toBe('manual')
    expect(day?.headers).toMatchObject({ TTL: '14400', Urgency: 'normal' })
    expect(series?.headers).toMatchObject({ TTL: '86400', Urgency: 'high' })
    expect(day?.headers.Authorization).toMatch(/^vapid t=.+, k=.+$/)
    expect(await items(w)).toEqual([])
    expect(w.storage.alarmAt).toBeNull()
  })

  it('одна пара «id, момент» — один раз: тот же план после звонка не звонит снова', async () => {
    const w = world(START)
    const body = plan('a', [alarm('day', NOON)])
    await save(w, body)
    await w.until(NOON + MINUTE)
    expect(await save(w, body)).toMatchObject({ accepted: 0 })
    await w.until(NOON + DAY)
    expect(w.push.sent).toHaveLength(1)
  })

  it('план, пришедший позже своего срока, не звонит вдогонку', async () => {
    const w = world(NOON)
    await save(w, plan('a', [alarm('day', NOON - MINUTE)]))
    await w.until(NOON + DAY)
    expect(w.push.sent).toEqual([])
  })

  it('пуш приложения снимает все его наступившие: клиент покажет их разом', async () => {
    const w = world(START)
    // `b` держит полдень, `a` сдвигается на 12:15 — к этому времени наступил и второй.
    await save(w, plan('b', [alarm('i', NOON, 'important')]))
    await save(w, plan('a', [alarm('x', NOON), alarm('y', NOON + 10 * MINUTE)]))
    await w.until(NOON + HOUR)
    expect(w.push.sent.map(({ at, url }) => [at, url.at(-1)])).toEqual([
      [NOON, 'b'],
      [NOON + 15 * MINUTE, 'a'],
    ])
  })
})

describe('замена плана', () => {
  it('целиком: убранного будильника нет, у соседнего приложения — на месте', async () => {
    const w = world(START)
    await save(w, plan('a', [alarm('old', NOON), alarm('keep', NOON + HOUR)]))
    await save(w, plan('b', [alarm('b', NOON + 3 * HOUR)]))
    await save(w, plan('a', [alarm('keep', NOON + HOUR), alarm('new', NOON + 2 * HOUR)]))
    await w.until(NOON + DAY)
    expect(w.push.sent.map(({ at }) => at)).toEqual([NOON + HOUR, NOON + 2 * HOUR, NOON + 3 * HOUR])
  })

  it('отложенный тихими часами переживает замену, если остался в плане, и исчезает, если нет', async () => {
    const quiet = { from: '22:00', to: '09:00' }
    const night = msk('2026-12-23 22:30')
    const morning = msk('2026-12-24 09:00')
    for (const [alarms, expected] of [
      [[alarm('day', night)], [morning]],
      [[], []],
    ] as const) {
      const w = world(START)
      await save(w, plan('a', [alarm('day', night)], { quiet }))
      await w.until(night + 30 * MINUTE)
      await save(w, plan('a', [...alarms], { quiet }))
      await w.until(morning + HOUR)
      expect(w.push.sent.map(({ at }) => at)).toEqual(expected)
    }
  })

  it('новая подписка — звонок уже на неё', async () => {
    const w = world(START)
    await save(w, plan('a', [alarm('day', NOON)]))
    await save(w, plan('a', [alarm('day', NOON)], { subscription: { endpoint: `${ENDPOINT}-new` } }))
    await w.until(NOON)
    expect(w.push.sent.map(({ url }) => url)).toEqual([`${ENDPOINT}-new`])
  })
})

describe('снятие приложения', () => {
  it('план забыт; последнее — забыт и телефон', async () => {
    const w = world(START)
    await save(w, plan('a', [alarm('a', NOON)]))
    await save(w, plan('b', [alarm('b', NOON)]))
    await removeApp(w.storage, { phone: PHONE, app: 'a' }, w.clock.now)
    await w.until(NOON)
    expect(w.push.sent.map(({ url }) => url)).toEqual([`${ENDPOINT}-b`])
    await removeApp(w.storage, { phone: PHONE, app: 'b' }, w.clock.now)
    expect(await w.storage.get(`phone:${PHONE}`)).toBeUndefined()
    expect(await w.storage.get('index')).toEqual({})
    await removeApp(w.storage, { phone: PHONE, app: 'b' }, w.clock.now)
  })
})

describe('ответы службы пушей', () => {
  it('404 и 410 — подписка удалена вместе с планом, соседняя цела', async () => {
    for (const status of [404, 410]) {
      const w = world(START)
      await save(w, plan('a', [alarm('a', NOON), alarm('later', NOON + DAY)]))
      await save(w, plan('b', [alarm('b', NOON + HOUR)]))
      w.push.answers = [status, 201]
      await w.until(NOON + 2 * DAY)
      expect(w.push.sent.map(({ url }) => url.at(-1))).toEqual(['a', 'b'])
    }
  })

  it('429, 5xx и сеть — повтор с отступом, тем же Topic; дошло — больше не звонит', async () => {
    const w = world(START)
    await save(w, plan('a', [alarm('day', NOON)]))
    w.push.answers = [503, 0, 429, 201]
    await w.until(NOON + DAY)
    expect(w.push.sent.map(({ at }) => (at - NOON) / MINUTE)).toEqual([0, 1, 6, 21])
    expect(new Set(w.push.sent.map(({ headers }) => headers.Topic)).size).toBe(1)
    expect(w.push.sent[0]?.headers.Topic).toMatch(/^[\w-]{1,32}$/)
  })

  it('Retry-After длиннее отступа — ждать его', async () => {
    const w = world(START)
    await save(w, plan('a', [alarm('day', NOON)]))
    w.push.answers = [{ status: 429, retryAfter: '600' }, 201]
    await w.until(NOON + DAY)
    expect(w.push.sent.map(({ at }) => at - NOON)).toEqual([0, 10 * MINUTE])
  })

  it('не выходит — после последнего отступа снять', async () => {
    const w = world(START)
    await save(w, plan('a', [alarm('day', NOON)]))
    w.push.answers = [500]
    await w.until(NOON + 5 * DAY)
    expect(w.push.sent).toHaveLength(BACKOFF.length + 1)
    expect(await items(w)).toEqual([])
  })

  it('прочий отказ (403) — без повтора, подписка остаётся', async () => {
    const w = world(START)
    await save(w, plan('a', [alarm('x', NOON), alarm('y', NOON + HOUR)]))
    w.push.answers = [403, 201]
    await w.until(NOON + DAY)
    expect(w.push.sent).toHaveLength(2)
  })

  it('недошедший места в сутках не занимает', async () => {
    const w = world(START)
    w.push.answers = [403, 201]
    await save(w, plan('a', [9, 10, 11, 12, 13, 14, 15].map((hour) => alarm(`h${hour}`, msk(`2026-12-23 ${String(hour).padStart(2, '0')}:00`)))))
    await w.until(msk('2026-12-24 08:00'))
    expect(w.push.sent).toHaveLength(6)
  })
})

describe('«хотя бы раз» — без дублей', () => {
  it('вызов оборвался после отправки — повторный не звонит второй раз', async () => {
    const w = world(START)
    await save(w, plan('a', [alarm('day', NOON), alarm('next', NOON + HOUR)]))
    w.clock.now = NOON
    // Пуш ушёл, а записать итог объект не успел: дальше хранилище «умерло».
    const put = w.storage.put.bind(w.storage)
    w.push.during = async () => {
      w.storage.put = async () => {
        throw new Error('объект перезапущен')
      }
    }
    await expect(runAlarm(w.storage, w.deps)).rejects.toThrow()
    w.storage.put = put
    await runAlarm(w.storage, w.deps)
    expect(w.push.sent).toHaveLength(1)
    await w.until(NOON + 2 * HOUR)
    expect(w.push.sent.map(({ at }) => at)).toEqual([NOON, NOON + HOUR])
    expect(await items(w)).toEqual([])
  })

  it('повторный вызов без дела ничего не шлёт', async () => {
    const w = world(START)
    await save(w, plan('a', [alarm('day', NOON)]))
    await w.until(NOON)
    await runAlarm(w.storage, w.deps)
    expect(w.push.sent).toHaveLength(1)
  })

  it('пока пуш шёл, пришёл тот же план — второго звонка нет', async () => {
    const w = world(START)
    const body = plan('a', [alarm('day', NOON), alarm('new', NOON + HOUR)])
    await save(w, plan('a', [alarm('day', NOON)]))
    w.push.during = async () => void (await save(w, body))
    await w.until(NOON + 30 * MINUTE)
    expect(w.push.sent).toHaveLength(1)
    await w.until(NOON + DAY)
    expect(w.push.sent).toHaveLength(2)
  })

  it('пока шёл пуш на мёртвую подписку, пришла новая — повтор на новую', async () => {
    const w = world(START)
    await save(w, plan('a', [alarm('day', NOON)]))
    w.push.answers = [410, 201]
    w.push.during = async () => void (await save(w, plan('a', [alarm('day', NOON)], { subscription: { endpoint: `${ENDPOINT}-new` } })))
    await w.until(NOON + HOUR)
    expect(w.push.sent.map(({ url }) => url)).toEqual([`${ENDPOINT}-a`, `${ENDPOINT}-new`])
  })
})

describe('потолок в живом ходе', () => {
  it('шестой важный звонит завтра в свой час, а не в полночь', async () => {
    const w = world(START)
    const hours = ['10', '11', '12', '13', '14', '15']
    await save(w, plan('a', hours.map((hour) => alarm(`i${hour}`, msk(`2026-12-23 ${hour}:00`), 'important'))))
    // После полуночи расписание пересчитывается — новый план соседа.
    await w.until(msk('2026-12-24 00:05'))
    await save(w, plan('b', []))
    await w.until(msk('2026-12-25 23:00'))
    expect(w.push.sent).toHaveLength(6)
    expect(w.push.sent.at(-1)?.at).toBe(msk('2026-12-24 15:00'))
  })
})

describe('тестовый звонок', () => {
  const test = (id: string, inSeconds = 60) => ({ phone: PHONE, app: 'a', id, kind: 'important' as const, inSeconds })

  it('в срок, переживает замену плана', async () => {
    const w = world(START)
    await save(w, plan('a', []))
    expect(await addTest(w.storage, test('t'), START)).toEqual({ at: START + MINUTE })
    await save(w, plan('a', []))
    await w.until(START + HOUR)
    expect(w.push.sent.map(({ at }) => at)).toEqual([START + MINUTE])
  })

  it('повтор запроса с тем же id второго звонка не заводит', async () => {
    const w = world(START)
    await save(w, plan('a', []))
    await addTest(w.storage, test('t'), START)
    expect(await addTest(w.storage, test('t'), START + 1000)).toEqual({ at: START + MINUTE })
    expect(await items(w)).toHaveLength(1)
  })

  it('без плана — «не подключено»; ждущих — не больше пяти', async () => {
    const w = world(START)
    expect(await addTest(w.storage, test('t'), START)).toEqual({ error: 'no-app' })
    await save(w, plan('a', []))
    for (let n = 0; n < MAX_TESTS; n += 1) await addTest(w.storage, test(`t${n}`), START)
    expect(await addTest(w.storage, test('lishniy'), START)).toEqual({ error: 'too-many-tests' })
  })
})

describe('пределы', () => {
  it('приложений на телефоне', async () => {
    const w = world(START)
    for (let n = 0; n < MAX_APPS; n += 1) await save(w, plan(`app${n}`, []))
    expect(await save(w, plan('lishnee', []))).toEqual({ error: 'full' })
    expect(await save(w, plan('app0', []))).toMatchObject({ accepted: 0 })
  })

  it('телефонов; место освобождают давно пропавшие', async () => {
    const w = world(START)
    for (let n = 0; n < MAX_PHONES; n += 1) await save(w, plan('a', [], { phone: phoneOf(n) }))
    const extra = plan('a', [], { phone: phoneOf(MAX_PHONES) })
    expect(await save(w, extra)).toEqual({ error: 'full' })
    w.clock.now += FORGET + 1
    expect(await save(w, extra)).toMatchObject({ accepted: 0 })
    expect(await w.storage.get(`phone:${phoneOf(0)}`)).toBeUndefined()
  })

  it('пушей за вызов — не больше 40, остальные — следующим', async () => {
    const w = world(START)
    for (let n = 0; n < 50; n += 1) await save(w, plan('a', [alarm('day', NOON)], { phone: phoneOf(n) }))
    w.clock.now = NOON
    await runAlarm(w.storage, w.deps)
    expect(w.push.sent).toHaveLength(PUSHES_PER_RUN)
    await w.until(NOON + MINUTE)
    expect(w.push.sent).toHaveLength(50)
  })
})

describe('журнал', () => {
  it('ни адреса доставки, ни номера телефона', async () => {
    const w = world(START)
    await save(w, plan('a', [alarm('x', NOON), alarm('y', NOON + HOUR)]))
    w.push.answers = [0, 503, 410]
    await w.until(NOON + DAY)
    expect(w.logs.length).toBeGreaterThan(0)
    const text = JSON.stringify(w.logs)
    expect(text).not.toContain(PHONE)
    expect(text).not.toContain('googleapis')
    expect(text).not.toContain('secret-address')
  })
})
