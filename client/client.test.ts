import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { addTest, removeApp, savePlan, vapidKeys } from '../src/bell.ts'
import { handle } from '../src/http.ts'
import { world, type World } from '../src/testing.ts'
import { createZvonok, openStore, SYNC_TAG, TEST_TOPIC, type Alarm, type RingRules, type Zvonok } from './index.ts'
import { listen, type WorkerScope } from './worker.ts'

/**
 * Клиент против настоящей логики сервера: сеть и служба пушей — подделки,
 * телефон — тоже, а договор с обеих сторон — тот, что в коде.
 */

const NOW = Date.parse('2026-12-23T10:00:00Z')
const MIN = 60_000

/** Подписка браузера: адрес новый на каждое `subscribe`. */
class FakePhone {
  permission: NotificationPermission = 'default'
  /** Что ответит человек. */
  answer: NotificationPermission = 'granted'
  subscription: { endpoint: string; options: { applicationServerKey: ArrayBuffer | null }; unsubscribe(): Promise<boolean> } | null = null
  subscribed = 0
  shown: { title: string; options: Record<string, unknown> }[] = []
  syncs: string[] = []
  /** Бывает, что браузер не показывает, с каким ключом подписка. */
  hidesKey = false

  constructor(private name: string) {}

  registration = {
    pushManager: {
      getSubscription: async () => this.subscription,
      subscribe: async ({ applicationServerKey }: { applicationServerKey: Uint8Array<ArrayBuffer> }) => {
        this.subscribed += 1
        this.subscription = {
          endpoint: `https://fcm.googleapis.com/fcm/send/${this.name}-${this.subscribed}`,
          options: { applicationServerKey: this.hidesKey ? null : applicationServerKey.slice().buffer },
          unsubscribe: async () => {
            this.subscription = null
            return true
          },
        }
        return this.subscription
      },
    },
    sync: { register: async (tag: string) => void this.syncs.push(tag) },
    showNotification: async (title: string, options: Record<string, unknown>) => void this.shown.push({ title, options }),
  } as unknown as ServiceWorkerRegistration
}

let w: World
let online: boolean
let requests: string[]
let phone: FakePhone

function client(app = 'dnevniki', device = phone): Zvonok {
  return createZvonok({
    server: 'https://zvonok.example',
    app,
    registration: async () => device.registration,
    now: () => w.clock.now,
    fetch: async (input, init) => {
      if (!online) throw new TypeError('нет сети')
      requests.push(String(input).replace('https://zvonok.example/v1/', ''))
      const headers = { ...(init?.headers as Record<string, string>), Origin: 'https://site.example' }
      return handle(new Request(String(input), { ...init, headers }), {
        origins: 'https://site.example',
        now: w.clock.now,
        log: () => undefined,
        service: {
          key: async () => (await vapidKeys(w.storage)).publicKey,
          plan: (body) => savePlan(w.storage, body, w.clock.now),
          remove: (body) => removeApp(w.storage, body, w.clock.now),
          test: (body) => addTest(w.storage, body, w.clock.now),
        },
      })
    },
  })
}

const day: Alarm = { id: 'day-23', topic: 'day', kind: 'regular', at: NOW + 60 * MIN }
const rules: RingRules = { notice: (topic) => ({ title: `тема ${topic}` }), idle: { title: 'запасная' } }

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory())
  w = world(NOW)
  online = true
  requests = []
  phone = new FakePhone('a')
  vi.stubGlobal('Notification', {
    get permission() {
      return phone.permission
    },
    requestPermission: async () => {
      phone.permission = phone.answer
      return phone.permission
    },
  })
})
afterEach(() => vi.unstubAllGlobals())

describe('память', () => {
  it('номер телефона: кто первый, того и номер — и у двух приложений разом', async () => {
    const [one, two] = await Promise.all([openStore().init('phone', 'первый'), openStore().init('phone', 'второй')])
    expect(one).toBe(two)
    const store = openStore()
    await store.set('x', { a: 1 })
    expect(await store.get('x')).toEqual({ a: 1 })
    expect(await store.get('нет')).toBeUndefined()
  })
})

describe('включение', () => {
  it('разрешил — подписка и план на сервере; звонок доходит до темы', async () => {
    const zvonok = client()
    expect(await zvonok.setPlan({ alarms: [day], quiet: null })).toBe('off')
    expect(await zvonok.status()).toBe('off')
    expect(await zvonok.enable()).toBe('sent')
    expect(await zvonok.status()).toBe('on')
    expect(requests).toEqual(['key', 'plan'])

    await w.until(day.at)
    expect(w.push.sent.map(({ url, at }) => [url, at])).toEqual([[phone.subscription?.endpoint, day.at]])
    expect(await zvonok.ring(phone.registration, rules)).toMatchObject({ shown: 'notice', alarms: [day] })
    expect(phone.shown).toEqual([{ title: 'тема day', options: { tag: 'zvonok-dnevniki-day', renotify: true } }])
  })

  it('отказал — «denied», серверу ничего', async () => {
    phone.answer = 'denied'
    expect(await client().enable()).toBe('denied')
    expect(requests).toEqual([])
  })

  it('браузер не умеет — «unsupported»', async () => {
    const zvonok = createZvonok({ server: '', app: 'a', registration: async () => undefined })
    expect(await zvonok.enable()).toBe('unsupported')
  })
})

describe('отдача плана', () => {
  it('одинаковый — не повторяется сутки, изменённый — сразу', async () => {
    const zvonok = client()
    await zvonok.enable()
    requests = []
    expect(await zvonok.setPlan({ alarms: [day], quiet: null })).toBe('sent')
    expect(await zvonok.setPlan({ alarms: [day], quiet: null })).toBe('same')
    expect(await zvonok.sync()).toBe('same')
    expect(await zvonok.setPlan({ alarms: [day], quiet: { from: '22:00', to: '09:00' } })).toBe('sent')
    expect(requests).toEqual(['plan', 'plan'])
    await zvonok.setPlan({ alarms: [], quiet: null })
    w.clock.now += 25 * 60 * MIN
    expect(await zvonok.sync()).toBe('sent')
  })

  it('много перемен подряд — уходит по порядку, последним — последний', async () => {
    const zvonok = client()
    await zvonok.enable()
    await Promise.all([1, 2, 3].map((n) => zvonok.setPlan({ alarms: [{ ...day, id: `d${n}` }], quiet: null })))
    await w.until(NOW + 120 * MIN)
    expect(w.push.sent).toHaveLength(1)
    expect((await zvonok.ring(phone.registration, rules)).alarms.map(({ id }) => id)).toEqual(['d3'])
  })

  it('без сети — отложен, браузер попросят разбудить, при сети уходит', async () => {
    const zvonok = client()
    await zvonok.enable()
    online = false
    expect(await zvonok.setPlan({ alarms: [day], quiet: null })).toBe('later')
    expect(phone.syncs).toEqual([SYNC_TAG])
    online = true
    expect(await zvonok.sync()).toBe('sent')
    await w.until(day.at)
    expect(w.push.sent).toHaveLength(1)
  })

  it('план не по договору — «rejected», а не вечный повтор', async () => {
    const zvonok = client()
    await zvonok.enable()
    expect(await zvonok.setPlan({ alarms: [{ ...day, topic: 'не тема' }], quiet: null })).toBe('rejected')
    expect(phone.syncs).toEqual([])
  })
})

describe('подписка', () => {
  it('браузер её сменил — новый адрес уходит серверу', async () => {
    const zvonok = client()
    await zvonok.enable()
    await zvonok.setPlan({ alarms: [day], quiet: null })
    phone.subscription = null
    expect(await zvonok.sync()).toBe('sent')
    await w.until(day.at)
    expect(w.push.sent.map(({ url }) => url)).toEqual(['https://fcm.googleapis.com/fcm/send/a-2'])
  })

  it('сервер сменил ключ — подписка новая, с новым ключом', async () => {
    const zvonok = client()
    await zvonok.enable()
    w.storage.data.clear()
    expect(await zvonok.setPlan({ alarms: [day], quiet: null })).toBe('sent')
    expect(phone.subscribed).toBe(2)
    const { publicKey } = await vapidKeys(w.storage)
    const own = new Uint8Array(phone.subscription?.options.applicationServerKey ?? new ArrayBuffer(0))
    expect(btoa(String.fromCharCode(...own)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')).toBe(publicKey)
  })

  it('…и когда браузер ключа подписки не показывает', async () => {
    phone.hidesKey = true
    const zvonok = client()
    await zvonok.enable()
    w.storage.data.clear()
    expect(await zvonok.sync()).toBe('same')
    expect(await zvonok.setPlan({ alarms: [day], quiet: null })).toBe('sent')
    expect(phone.subscribed).toBe(2)
  })

  it('выключил — сервер забыл; без сети — забудет при следующей сверке', async () => {
    const zvonok = client()
    await zvonok.enable()
    await zvonok.setPlan({ alarms: [day], quiet: null })
    online = false
    await zvonok.disable()
    expect(await zvonok.status()).toBe('off')
    expect(phone.subscription).toBeNull()
    expect(await w.storage.get('index')).not.toEqual({})
    online = true
    expect(await zvonok.sync()).toBe('off')
    expect(await w.storage.get('index')).toEqual({})
  })

  it('два приложения — один номер телефона, подписки разные, звонки разведены', async () => {
    const other = new FakePhone('b')
    const [one, two] = [client('dnevniki'), client('zloty', other)]
    for (const zvonok of [one, two]) {
      await zvonok.enable()
      await zvonok.setPlan({ alarms: [day], quiet: null })
    }
    expect(Object.keys((await w.storage.get<object>('index')) ?? {})).toHaveLength(1)
    await w.until(day.at + 60 * MIN)
    expect(w.push.sent.map(({ url, at }) => [url.at(-3), at - day.at])).toEqual([
      ['a', 0],
      ['b', 15 * MIN],
    ])
  })
})

describe('звонок', () => {
  it('повода нет, тема упала или база не открылась — запасная строка, но уведомление есть', async () => {
    const zvonok = client()
    await zvonok.setPlan({ alarms: [{ ...day, at: NOW }], quiet: null })
    const broken: RingRules = {
      idle: rules.idle,
      notice: () => {
        throw new Error('база приложения')
      },
    }
    expect((await zvonok.ring(phone.registration, { ...rules, notice: () => null })).shown).toBe('idle')
    w.clock.now += 1
    expect((await zvonok.ring(phone.registration, broken)).shown).toBe('idle')
    vi.stubGlobal('indexedDB', { open: () => { throw new Error('нет базы') } })
    expect((await client().ring(phone.registration, rules)).shown).toBe('idle')
    expect(phone.shown.map(({ title }) => title)).toEqual(['запасная', 'запасная', 'запасная'])
  })

  it('пуш пришёл дважды — второй раз без звука, поверх первого', async () => {
    const zvonok = client()
    await zvonok.setPlan({ alarms: [{ ...day, at: NOW }], quiet: null })
    await zvonok.ring(phone.registration, rules)
    expect((await zvonok.ring(phone.registration, rules)).shown).toBe('again')
    expect(phone.shown[1]).toEqual({ title: 'тема day', options: { tag: 'zvonok-dnevniki-day', renotify: false, silent: true } })
  })
})

describe('тестовый звонок', () => {
  it('приходит темой `test` в срок', async () => {
    const zvonok = client()
    await zvonok.enable()
    const alarm = await zvonok.test(60, 'regular')
    expect(alarm).toMatchObject({ topic: TEST_TOPIC, at: NOW + MIN, kind: 'regular' })
    await w.until(NOW + MIN)
    expect(w.push.sent.map(({ at }) => at)).toEqual([NOW + MIN])
    expect((await zvonok.ring(phone.registration, rules)).alarms).toEqual([alarm])
  })

  it('сервер телефон забыл — клиент напоминает план и повторяет', async () => {
    const zvonok = client()
    await zvonok.enable()
    w.storage.data.delete('index')
    for (const key of [...w.storage.data.keys()]) if (key.startsWith('phone:')) w.storage.data.delete(key)
    expect(await zvonok.test(60)).not.toBeNull()
  })

  it('выключено или нет сети — null, и следа не остаётся', async () => {
    const zvonok = client()
    expect(await zvonok.test(60)).toBeNull()
    await zvonok.enable()
    online = false
    expect(await zvonok.test(60)).toBeNull()
    expect(await openStore().get('dnevniki:tests')).toEqual([])
  })
})

describe('service worker', () => {
  it('push — показ, pushsubscriptionchange и sync — сверка с сервером', async () => {
    const zvonok = client()
    await zvonok.enable()
    const listeners = new Map<string, (event: never) => void>()
    const scope = {
      registration: phone.registration,
      addEventListener: (type: string, listener: (event: never) => void) => void listeners.set(type, listener),
    } as unknown as WorkerScope
    listen(zvonok, rules, scope)
    const fire = async (type: string, extra: object = {}) => {
      let done: Promise<unknown> = Promise.resolve()
      listeners.get(type)?.({ ...extra, waitUntil: (promise: Promise<unknown>) => (done = promise) } as never)
      await done
    }
    await fire('push')
    expect(phone.shown.map(({ title }) => title)).toEqual(['запасная'])
    requests = []
    phone.subscription = null
    await fire('pushsubscriptionchange')
    expect(requests).toEqual(['plan'])
    phone.subscription = null
    await fire('sync', { tag: 'чужой' })
    expect(requests).toHaveLength(1)
    await fire('sync', { tag: SYNC_TAG })
    expect(requests).toHaveLength(2)
  })
})
