/**
 * Будильник семьи: хранилище объекта и доставка. Без Cloudflare — хранилище,
 * часы и сеть приходят аргументами, тесты — на подделках (`testing.ts`).
 *
 * Объект один на всю семью (Р-02). Ключи хранилища:
 * - `vapid` — пара ключей подписи;
 * - `index` — номер телефона → ближайший звонок и когда телефон был на связи;
 * - `phone:<номер>` — телефон: пояс, приложения с будильниками, отправленное.
 */

import type { Alarm, ErrorCode, PlanBody, RemoveBody, TestBody } from '../client/protocol.ts'
import { TEST_TOPIC } from '../client/protocol.ts'
import { DAY, HOUR, MINUTE } from './clock.ts'
import { sendPush, type Outcome } from './push.ts'
import { nextWake, schedule, type AppState, type Item, type PhoneState } from './schedule.ts'
import { createKeys, createSigner, type VapidKeys } from './vapid.ts'

/** То, что берётся от `ctx.storage` объекта. */
export type BellStorage = {
  get<T>(key: string): Promise<T | undefined>
  put<T>(key: string, value: T): Promise<void>
  delete(key: string): Promise<boolean>
  setAlarm(time: number): Promise<void>
  deleteAlarm(): Promise<void>
}

export type Deps = {
  fetch: typeof fetch
  now: () => number
  /** Поле `sub` подписи. */
  subject: string
  log: (entry: Record<string, unknown>) => void
}

/** Телефонов всего: семья — единицы, потолок — от чужих. */
export const MAX_PHONES = 100
export const MAX_APPS = 12
export const MAX_TESTS = 5
/** Телефон не на связи дольше — забыть: его план (60 дней) давно отзвонил. */
export const FORGET = 90 * DAY
/** Пушей за один вызов: у Cloudflare — 50 внешних запросов, остальное — запас. */
export const PUSHES_PER_RUN = 40
/** Отступ после первой, второй… неудачи; кончился список — будильник снят. */
export const BACKOFF = [MINUTE, 5 * MINUTE, 15 * MINUTE, HOUR, 3 * HOUR]

type Index = Record<string, { wake: number | null; seen: number }>

export type Failure = { error: ErrorCode }

const phoneKey = (phone: string) => `phone:${phone}`

// ─── Ключ подписи ──────────────────────────────────────────────────────────

/** Ключ создаётся при первом обращении; двое разом — победит один. */
export async function vapidKeys(storage: BellStorage): Promise<VapidKeys> {
  const stored = await storage.get<VapidKeys>('vapid')
  if (stored) return stored
  const created = await createKeys()
  // Пока ключ создавался, его мог записать соседний запрос.
  const other = await storage.get<VapidKeys>('vapid')
  if (other) return other
  await storage.put('vapid', created)
  return created
}

// ─── Запросы приложений ────────────────────────────────────────────────────

/** Новый план вместо прежнего. */
export async function savePlan(
  storage: BellStorage,
  body: PlanBody,
  now: number,
): Promise<{ accepted: number; key: string } | Failure> {
  const { publicKey } = await vapidKeys(storage)
  const index = await readIndex(storage)
  if (!Object.hasOwn(index, body.phone) && Object.keys(index).length >= MAX_PHONES) {
    if (!(await forgetSilent(storage, index, now))) return { error: 'full' }
  }
  const state: PhoneState = (await storage.get<PhoneState>(phoneKey(body.phone))) ?? { timeZone: '', apps: [], history: [] }
  let app = state.apps.find(({ name }) => name === body.app)
  if (!app) {
    if (state.apps.length >= MAX_APPS) return { error: 'full' }
    app = { name: body.app, endpoint: '', quiet: null, items: [] }
    state.apps.push(app)
  }
  const items = merge(app.items, body.alarms, now)
  state.timeZone = body.timeZone
  app.endpoint = body.subscription.endpoint
  app.quiet = body.quiet
  app.items = items
  await savePhone(storage, index, body.phone, state, now, now)
  return { accepted: items.filter((item) => !item.test).length, key: publicKey }
}

/**
 * Прошедший будильник принимается, только если он уже ждал в прежнем плане:
 * отложен тихими часами, разводом или сбоем. Прочие прошедшие либо отзвонили,
 * либо опоздали к плану — звонить по ним нельзя (Р-06).
 */
function merge(before: readonly Item[], alarms: readonly Alarm[], now: number): Item[] {
  const items = before.filter((item) => item.test)
  for (const alarm of alarms) {
    const same = before.find((item) => !item.test && item.id === alarm.id && item.at === alarm.at)
    if (same) items.push({ ...same, ...alarm })
    else if (alarm.at > now) items.push(alarm)
  }
  return items
}

export async function removeApp(storage: BellStorage, body: RemoveBody, now: number): Promise<void> {
  const state = await storage.get<PhoneState>(phoneKey(body.phone))
  if (!state) return
  state.apps = state.apps.filter(({ name }) => name !== body.app)
  await savePhone(storage, await readIndex(storage), body.phone, state, now, now)
}

export async function addTest(storage: BellStorage, body: TestBody, now: number): Promise<{ at: number } | Failure> {
  const state = await storage.get<PhoneState>(phoneKey(body.phone))
  const app = state?.apps.find(({ name }) => name === body.app)
  if (!state || !app) return { error: 'no-app' }
  const same = app.items.find((item) => item.test && item.id === body.id)
  if (same) return { at: same.at }
  if (app.items.filter((item) => item.test).length >= MAX_TESTS) return { error: 'too-many-tests' }
  const at = now + body.inSeconds * 1000
  app.items.push({ id: body.id, topic: TEST_TOPIC, kind: body.kind, at, test: true })
  await savePhone(storage, await readIndex(storage), body.phone, state, now, now)
  return { at }
}

// ─── Звонок ────────────────────────────────────────────────────────────────

/**
 * Обработчик будильника объекта. Cloudflare выполняет его «хотя бы раз»:
 * оборвался — позовёт снова. Поэтому будильник сначала помечается `claimed`,
 * потом уходит пуш: найденная на старте пометка — след обрыва, и такой
 * считается отправленным — лучше пропустить, чем позвонить дважды (Р-06).
 */
export async function runAlarm(storage: BellStorage, deps: Deps): Promise<void> {
  const sign = createSigner(await vapidKeys(storage), deps.subject, deps.now())
  const index = await readIndex(storage)
  const due = Object.entries(index)
    .filter(([, { wake }]) => wake !== null && wake <= deps.now())
    .sort(([, a], [, b]) => (a.wake ?? 0) - (b.wake ?? 0))
  let left = PUSHES_PER_RUN
  for (const [phone] of due) {
    if (left <= 0) break
    left -= await ringPhone(storage, phone, left, sign, deps)
  }
  // Не поместились или ждут своего часа — будильник на ближайший.
  await arm(storage, await readIndex(storage))
}

/** Звонит телефону всё, чему пора; вернёт число пушей. */
async function ringPhone(
  storage: BellStorage,
  phone: string,
  limit: number,
  sign: (endpoint: string) => Promise<string>,
  deps: Deps,
): Promise<number> {
  const now = deps.now()
  const state = await storage.get<PhoneState>(phoneKey(phone))
  if (!state) {
    const index = await readIndex(storage)
    delete index[phone]
    await storage.put('index', index)
    return 0
  }
  for (const app of state.apps) app.items = app.items.filter((item) => !item.claimed)

  const groups = new Set<AppState>()
  for (const slot of schedule(state, now)) {
    const app = state.apps.find(({ name }) => name === slot.app)
    if (!app) continue
    if (slot.at <= now && slot.drop) {
      app.items = app.items.filter((item) => item !== slot.item)
      deps.log({ event: 'drop', app: app.name, kind: slot.item.kind })
    } else if (slot.at <= now) {
      if (groups.size < limit) groups.add(app)
    } else if (slot.carried && slot.ready <= now) {
      slot.item.notBefore = slot.at
    }
  }

  const calls = [...groups].map((app) => {
    // На любой пуш приложение покажет все наступившие темы (Р-09) — значит, и
    // отложенные отзвонят этим же: отдельный пуш по ним пришёл бы без повода.
    const items = app.items.filter((item) => item.at <= now)
    for (const item of items) item.claimed = true
    if (items.some((item) => !item.test)) state.history.push({ app: app.name, at: now })
    return { app: app.name, endpoint: app.endpoint, items: items.map((item) => ({ ...item })) }
  })
  await savePhone(storage, await readIndex(storage), phone, state, now)

  for (const { app, endpoint, items } of calls) {
    const kind = items.some((item) => item.kind === 'important') ? 'important' : 'regular'
    const at = Math.min(...items.map((item) => item.at))
    const outcome = await sendPush(deps.fetch, endpoint, { kind, authorization: await sign(endpoint), at })
    await settle(storage, phone, { app, endpoint, items, rungAt: now }, outcome, deps.now())
    deps.log({
      event: 'push',
      app,
      kind,
      test: items.every((item) => item.test === true),
      result: outcome.result,
      status: outcome.status,
      late: Math.round((now - at) / 1000),
      tries: items[0]?.tries ?? 0,
    })
  }
  return calls.length
}

/**
 * Итог пуша. Пока он шёл, приложение могло прислать новый план или новую
 * подписку — поэтому состояние читается заново, а не берётся прежнее.
 */
async function settle(
  storage: BellStorage,
  phone: string,
  call: { app: string; endpoint: string; items: Item[]; rungAt: number },
  outcome: Outcome,
  now: number,
): Promise<void> {
  const state = await storage.get<PhoneState>(phoneKey(phone))
  const app = state?.apps.find(({ name }) => name === call.app)
  if (!state || !app) return
  const mine = (item: Item) =>
    item.claimed === true && call.items.some(({ id, at, test }) => id === item.id && at === item.at && test === item.test)

  if (outcome.result === 'gone' && app.endpoint === call.endpoint) {
    state.apps = state.apps.filter((other) => other !== app)
  } else if (outcome.result === 'sent' || outcome.result === 'refused') {
    app.items = app.items.filter((item) => !mine(item))
  } else {
    // Подписка умерла, но приложение уже прислало новую, — это тоже «позже».
    const retryAfter = outcome.result === 'later' ? (outcome.retryAfter ?? 0) : 0
    app.items = app.items.flatMap((item) => {
      if (!mine(item)) return [item]
      const tries = (item.tries ?? 0) + 1
      const pause = BACKOFF[tries - 1]
      if (pause === undefined) return []
      const { claimed: _, ...rest } = item
      return [{ ...rest, tries, notBefore: now + Math.max(pause, retryAfter) }]
    })
  }
  if (outcome.result !== 'sent') {
    // Не дошло — места в сутках не занимает.
    state.history = state.history.filter(({ app: name, at }) => !(name === call.app && at === call.rungAt))
  }
  await savePhone(storage, await readIndex(storage), phone, state, now)
}

// ─── Хранилище ─────────────────────────────────────────────────────────────

async function readIndex(storage: BellStorage): Promise<Index> {
  return (await storage.get<Index>('index')) ?? {}
}

/** Записывает телефон, его ближайший звонок и будильник объекта. `seen` — телефон сам вышел на связь. */
async function savePhone(
  storage: BellStorage,
  index: Index,
  phone: string,
  state: PhoneState,
  now: number,
  seen?: number,
): Promise<void> {
  if (state.apps.length === 0) {
    delete index[phone]
    await Promise.all([storage.delete(phoneKey(phone)), storage.put('index', index), arm(storage, index)])
    return
  }
  state.history = state.history.filter(({ at }) => at > now - 2 * DAY)
  index[phone] = { wake: nextWake(schedule(state, now)), seen: seen ?? index[phone]?.seen ?? now }
  // Разом, без ожидания между записями: Cloudflare запишет всё или ничего.
  await Promise.all([storage.put(phoneKey(phone), state), storage.put('index', index), arm(storage, index)])
}

async function arm(storage: BellStorage, index: Index): Promise<void> {
  const wakes = Object.values(index).flatMap(({ wake }) => (wake === null ? [] : [wake]))
  if (wakes.length > 0) await storage.setAlarm(Math.min(...wakes))
  else await storage.deleteAlarm()
}

/** Освобождает место от телефонов, давно не выходивших на связь. */
async function forgetSilent(storage: BellStorage, index: Index, now: number): Promise<boolean> {
  const old = Object.keys(index).filter((phone) => (index[phone]?.seen ?? 0) < now - FORGET)
  for (const phone of old) {
    delete index[phone]
    await storage.delete(phoneKey(phone))
  }
  return old.length > 0
}
