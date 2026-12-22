/**
 * Клиент «Звонка»: страница и service worker пользуются одним объектом —
 * `createZvonok` собирается в общем файле приложения и ввозится в оба места,
 * как `createReminders` ядра FamilyCore. Зависимостей нет.
 *
 * Страница: `enable`, `disable`, `status`, `setPlan`, `sync`, `test`.
 * Service worker: `listen(zvonok, правила)` из `worker.ts`.
 */

import { markRung, pickDue, trimPlan, type Rung } from './due.ts'
import {
  TEST_TOPIC,
  type Alarm,
  type ErrorReply,
  type KeyReply,
  type Kind,
  type PlanBody,
  type PlanReply,
  type Quiet,
  type RemoveBody,
  type TestBody,
} from './protocol.ts'
import { openStore, type Store } from './store.ts'

export { TEST_TOPIC, type Alarm, type Kind, type Quiet } from './protocol.ts'
export { openStore, type Store } from './store.ts'

/** Имя фоновой досылки (Background Sync): план ушёл не сразу — браузер разбудит, когда будет сеть. */
export const SYNC_TAG = 'zvonok'

/** Одинаковый план повторяется не чаще: сервер мог забыть телефон, и так он вспомнит. */
const REPEAT = 24 * 3_600_000

export type Options = {
  /** Адрес сервера: `https://zvonok.….workers.dev`. */
  server: string
  /** Имя приложения — своё у каждого на адресе: `dnevniki`. После выпуска не менять. */
  app: string
  store?: Store
  registration?: () => Promise<ServiceWorkerRegistration | undefined>
  fetch?: typeof fetch
  now?: () => number
}

/** План приложения: чего хочет прямо сейчас, по своим данным. */
export type Plan = {
  /** И прошедшие за двое суток, если повод ещё в силе: сервер сам знает, звонил ли он по ним. */
  alarms: Alarm[]
  quiet: Quiet | null
}

export type Status = 'unsupported' | 'denied' | 'off' | 'on'

/**
 * `sent` — сервер принял; `same` — принял раньше, повторять незачем; `later` —
 * не вышло, повторится само; `rejected` — план не по договору, ошибка приложения.
 */
export type SyncResult = 'sent' | 'same' | 'later' | 'rejected' | Exclude<Status, 'on'>

export type Notice = { title: string; options?: NotificationOptions }

export type RingRules = {
  /**
   * Что показать по теме — по нынешним данным приложения. Null — повода уже нет.
   * Тема `TEST_TOPIC` — тестовый звонок: свой текст или null.
   */
  notice: (topic: string, alarm: Alarm) => Promise<Notice | null> | Notice | null
  /** Когда показать нечего: Chrome требует уведомления на каждый пуш. Полезная строка, не извинение. */
  idle: Notice
  /** Для журнала приложения. */
  onRing?: (ring: Ring) => Promise<void> | void
}

export type Ring = { at: number; alarms: Alarm[]; shown: 'notice' | 'again' | 'idle' }

/** То из регистрации, чего нет в типах DOM. */
type WithSync = { sync?: { register(tag: string): Promise<void> } }

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code)
  }
}

export function createZvonok(options: Options) {
  const store = options.store ?? openStore()
  const findRegistration = options.registration ?? currentRegistration
  const send = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init))
  const now = options.now ?? Date.now
  const key = (name: string) => `${options.app}:${name}`

  // ─── Сервер ──────────────────────────────────────────────────────────────

  async function call<T>(path: string, body?: PlanBody | RemoveBody | TestBody): Promise<T> {
    const response = await send(`${options.server}${path}`, {
      ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      credentials: 'omit',
    })
    if (response.ok) return (await response.json()) as T
    const reply = (await response.json().catch(() => null)) as ErrorReply | null
    throw new HttpError(response.status, reply?.error ?? 'server')
  }

  /** Общий на все приложения адреса (Р-10): по нему сервер разводит их пуши. */
  const phone = () => store.init('phone', crypto.randomUUID() as string)

  // ─── Подписка ────────────────────────────────────────────────────────────

  async function status(): Promise<Status> {
    const registration = await findRegistration()
    if (!registration?.pushManager || typeof Notification === 'undefined') return 'unsupported'
    if (Notification.permission === 'denied') return 'denied'
    return Notification.permission === 'granted' && (await store.get<boolean>(key('on'))) ? 'on' : 'off'
  }

  /** Подписка с нынешним ключом сервера; ключ сменился — новая. */
  async function subscribe(registration: ServiceWorkerRegistration): Promise<PushSubscription> {
    let serverKey = await store.get<string>(key('key'))
    if (!serverKey) {
      serverKey = (await call<KeyReply>('/v1/key')).key
      await store.set(key('key'), serverKey)
    }
    const current = await registration.pushManager.getSubscription()
    if (current && sameKey(current, serverKey)) return current
    await current?.unsubscribe()
    return registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromBase64Url(serverKey) })
  }

  /** Включить: разрешение спрашивается только по нажатию человека — отсюда кнопка. */
  async function enable(): Promise<SyncResult> {
    if ((await status()) === 'unsupported') return 'unsupported'
    const permission = await Notification.requestPermission()
    if (permission === 'denied') return 'denied'
    if (permission !== 'granted') return 'off'
    await store.set(key('on'), true)
    return sync()
  }

  async function disable(): Promise<void> {
    await store.set(key('on'), false)
    await store.set(key('sent'), null)
    // Нет сети — сервер узнает при следующем `sync`; пуши прекращаются сразу.
    await store.set(key('removing'), true)
    const subscription = await (await findRegistration())?.pushManager?.getSubscription()
    await subscription?.unsubscribe()
    await sync()
  }

  // ─── План ────────────────────────────────────────────────────────────────

  /**
   * Новый план вместо прежнего — после каждой перемены данных и настроек.
   * Хранится всегда: по нему service worker узнаёт сработавшую тему.
   */
  async function setPlan(plan: Plan): Promise<SyncResult> {
    await store.set(key('plan'), { alarms: trimPlan(plan.alarms, now()), quiet: plan.quiet } satisfies Plan)
    return sync()
  }

  // Вызовы — по очереди: план меняется чаще, чем отвечает сервер.
  let tail: Promise<unknown> = Promise.resolve()

  /** Сверка с сервером: при открытии приложения, при возврате сети, при смене подписки. */
  function sync(): Promise<SyncResult> {
    const result = tail.then(syncNow)
    tail = result.catch(() => undefined)
    return result
  }

  async function syncNow(): Promise<SyncResult> {
    const registration = await findRegistration()
    try {
      if (await store.get<boolean>(key('removing'))) {
        await call('/v1/remove', { phone: await phone(), app: options.app })
        await store.set(key('removing'), false)
      }
      const state = await status()
      if (state !== 'on' || !registration) return state === 'on' ? 'unsupported' : state
      return await sendPlan(registration)
    } catch (error) {
      if (error instanceof HttpError && error.status < 500 && error.status !== 429) return 'rejected'
      // Нет сети, сервер лежит или браузер не дал подписку — повторить позже.
      await (registration as WithSync | undefined)?.sync?.register(SYNC_TAG).catch(() => undefined)
      return 'later'
    }
  }

  async function sendPlan(registration: ServiceWorkerRegistration): Promise<SyncResult> {
    // Второй заход — если сервер сменил ключ: подписка со старым мертва.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const subscription = await subscribe(registration)
      const plan = (await store.get<Plan>(key('plan'))) ?? { alarms: [], quiet: null }
      const body: PlanBody = {
        phone: await phone(),
        app: options.app,
        subscription: { endpoint: subscription.endpoint },
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        quiet: plan.quiet,
        alarms: trimPlan(plan.alarms, now()),
      }
      const text = JSON.stringify(body)
      const sent = await store.get<{ text: string; at: number } | null>(key('sent'))
      if (sent?.text === text && now() - sent.at < REPEAT) return 'same'
      const reply = await call<PlanReply>('/v1/plan', body)
      if (reply.key === (await store.get<string>(key('key')))) {
        await store.set(key('sent'), { text, at: now() })
        return 'sent'
      }
      await store.set(key('key'), reply.key)
      await subscription.unsubscribe()
    }
    return 'later'
  }

  /** Тестовый звонок через N секунд; вернёт будильник, а не вышло — null. */
  async function test(inSeconds: number, kind: Kind = 'important'): Promise<Alarm | null> {
    if ((await status()) !== 'on') return null
    const alarm: Alarm = { id: `test-${crypto.randomUUID()}`, topic: TEST_TOPIC, kind, at: now() + inSeconds * 1000 }
    const tests = (await store.get<Alarm[]>(key('tests'))) ?? []
    await store.set(key('tests'), [...tests.slice(-19), alarm])
    const body: TestBody = { phone: await phone(), app: options.app, id: alarm.id, kind, inSeconds }
    try {
      try {
        await call('/v1/test', body)
      } catch (error) {
        if (!(error instanceof HttpError && error.code === 'no-app')) throw error
        // Сервер телефон забыл (подписка умирала) — напомнить и повторить.
        await store.set(key('sent'), null)
        await sync()
        await call('/v1/test', body)
      }
      return alarm
    } catch {
      await store.set(key('tests'), tests)
      return null
    }
  }

  // ─── Звонок ──────────────────────────────────────────────────────────────

  /** Пришёл пуш: показать темы, которым настал срок. Хоть одно уведомление — всегда. */
  async function ring(registration: ServiceWorkerRegistration, rules: RingRules): Promise<Ring> {
    const at = now()
    let alarms: Alarm[] = []
    let shown: Ring['shown'] = 'idle'
    try {
      const plan = (await store.get<Plan>(key('plan')))?.alarms ?? []
      const all = [...plan, ...((await store.get<Alarm[]>(key('tests'))) ?? [])]
      const rung = (await store.get<Rung>(key('rung'))) ?? {}
      const due = pickDue(all, rung, at)
      alarms = due.alarms
      await store.set(key('rung'), markRung(rung, all, alarms, at))
      for (const alarm of alarms) {
        // Сбой одной темы не отменяет остальные.
        const notice = await Promise.resolve(alarm)
          .then((item) => rules.notice(item.topic, item))
          .catch(() => null)
        if (!notice) continue
        await show(registration, notice, alarm.topic, due.again)
        shown = due.again ? 'again' : 'notice'
      }
    } catch {
      // База не открылась — ниже покажется запасная строка.
    }
    if (shown === 'idle') await show(registration, rules.idle, 'idle', false)
    const result: Ring = { at, alarms, shown }
    await rules.onRing?.(result)
    return result
  }

  function show(registration: ServiceWorkerRegistration, notice: Notice, topic: string, again: boolean): Promise<void> {
    // Одна тема — одно место в шторке. `renotify` в типах DOM нет.
    const base = { tag: `zvonok-${options.app}-${topic}`, renotify: true, ...notice.options }
    const extra = again ? { silent: true, renotify: false } : {}
    return registration.showNotification(notice.title, { ...base, ...extra } as NotificationOptions)
  }

  return { status, enable, disable, setPlan, sync, test, ring }
}

export type Zvonok = ReturnType<typeof createZvonok>

/** Регистрация своего scope: у каждого приложения адреса — своя. */
async function currentRegistration(): Promise<ServiceWorkerRegistration | undefined> {
  const own = (globalThis as { registration?: ServiceWorkerRegistration }).registration
  if (own) return own
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return undefined
  // `ready` без регистрации не наступит никогда; подписка же требует работающего воркера.
  return (await navigator.serviceWorker.getRegistration()) ? navigator.serviceWorker.ready : undefined
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0))
}

function sameKey(subscription: PushSubscription, serverKey: string): boolean {
  const own = subscription.options.applicationServerKey
  // Браузер ключа не показал — верить подписке: расхождение выдаст ответ сервера.
  if (!own) return true
  const expected = fromBase64Url(serverKey)
  const bytes = new Uint8Array(own)
  return bytes.length === expected.length && bytes.every((byte, index) => byte === expected[index])
}
