/** Проверка тел запросов: на вход — что угодно, на выход — договор или ошибка. */

import { LIMITS, type Alarm, type Kind, type PlanBody, type Quiet, type RemoveBody, type TestBody } from '../client/protocol.ts'
import { isTimeZone, toMinutes } from './clock.ts'

/** Тело не по договору; текст уходит в ответ — чужих значений в нём нет. */
export class BadRequest extends Error {}

const PHONE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const APP = /^[a-z][a-z0-9-]{0,31}$/
const TOPIC = /^[\w.:-]{1,40}$/
const ID = /^[\w.:-]{1,64}$/

/** Службы пушей: точное имя или, с точкой впереди, любое имя под ним. */
const PUSH_HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', '.push.apple.com', '.notify.windows.com']

function need(ok: boolean, message: string): asserts ok {
  if (!ok) throw new BadRequest(message)
}

function object(value: unknown, name: string): Record<string, unknown> {
  need(typeof value === 'object' && value !== null && !Array.isArray(value), `${name}: нужен объект`)
  return value as Record<string, unknown>
}

function match(value: unknown, pattern: RegExp, name: string): string {
  need(typeof value === 'string' && pattern.test(value), `${name}: неверный вид`)
  return value
}

function kindOf(value: unknown): Kind {
  need(value === 'regular' || value === 'important', 'kind: regular или important')
  return value
}

/** Адрес доставки: только https и только известные службы, иначе сервер можно натравить на чужой сайт. */
export function checkEndpoint(value: unknown): string {
  need(typeof value === 'string' && value.length <= 2048, 'endpoint: нужен адрес до 2048 знаков')
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new BadRequest('endpoint: не адрес')
  }
  const known = PUSH_HOSTS.some((host) => (host.startsWith('.') ? url.hostname.endsWith(host) : url.hostname === host))
  need(
    url.protocol === 'https:' && url.port === '' && url.username === '' && url.password === '' && known,
    'endpoint: не служба пушей',
  )
  return url.href
}

function checkQuiet(value: unknown): Quiet | null {
  if (value === null || value === undefined) return null
  const { from, to } = object(value, 'quiet')
  need(typeof from === 'string' && typeof to === 'string', 'quiet: нужны from и to')
  need(toMinutes(from) !== null && toMinutes(to) !== null, 'quiet: время — «ЧЧ:ММ»')
  // Равные концы — тихих часов нет, как и у окна со звуком в ядре.
  return from === to ? null : { from, to }
}

function checkAlarm(value: unknown, now: number): Alarm {
  const raw = object(value, 'alarms')
  const at = raw.at
  need(typeof at === 'number' && Number.isSafeInteger(at) && at > 0, 'at: нужны миллисекунды')
  // Час сверху — на расхождение часов телефона и сервера.
  need(at <= now + LIMITS.horizon + 3_600_000, 'at: дальше 60 дней')
  return { id: match(raw.id, ID, 'id'), topic: match(raw.topic, TOPIC, 'topic'), kind: kindOf(raw.kind), at }
}

export function checkPlan(body: unknown, now: number): PlanBody {
  const raw = object(body, 'тело')
  need(Array.isArray(raw.alarms) && raw.alarms.length <= LIMITS.alarms, `alarms: список до ${LIMITS.alarms}`)
  const alarms = raw.alarms.map((alarm) => checkAlarm(alarm, now))
  need(new Set(alarms.map(({ id }) => id)).size === alarms.length, 'alarms: id повторяется')
  need(typeof raw.timeZone === 'string' && isTimeZone(raw.timeZone), 'timeZone: неизвестный пояс')
  return {
    phone: match(raw.phone, PHONE, 'phone'),
    app: match(raw.app, APP, 'app'),
    subscription: { endpoint: checkEndpoint(object(raw.subscription, 'subscription').endpoint) },
    timeZone: raw.timeZone,
    quiet: checkQuiet(raw.quiet),
    alarms,
  }
}

export function checkRemove(body: unknown): RemoveBody {
  const raw = object(body, 'тело')
  return { phone: match(raw.phone, PHONE, 'phone'), app: match(raw.app, APP, 'app') }
}

export function checkTest(body: unknown): TestBody {
  const raw = object(body, 'тело')
  const seconds = raw.inSeconds
  need(
    typeof seconds === 'number' && Number.isInteger(seconds) && seconds >= 1 && seconds <= LIMITS.testSeconds,
    `inSeconds: от 1 до ${LIMITS.testSeconds}`,
  )
  return { ...checkRemove(raw), id: match(raw.id, ID, 'id'), kind: kindOf(raw.kind), inSeconds: seconds }
}
