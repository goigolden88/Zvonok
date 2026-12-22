/**
 * Договор клиента и сервера «Звонка» — один файл на обе стороны
 * (`docs/02-Архитектура.md`, «Договор HTTP»). Лежит у клиента: клиент уезжает
 * в приложения и не должен тянуть за собой сервер.
 */

/** Вид пуша: регулярный (раз в день) или важный момент. */
export type Kind = 'regular' | 'important'

/** Один будильник приложения. Что за тема, сервер не знает. */
export type Alarm = {
  /** Свой в пределах приложения; тот же id с другим `at` — другой звонок. */
  id: string
  topic: string
  kind: Kind
  /** Момент, мс от 1970 года. */
  at: number
}

/** Тихие часы «ЧЧ:ММ» по местному времени: с `from` до `to`, можно через полночь. */
export type Quiet = { from: string; to: string }

/** `POST /v1/plan` — весь план одного приложения на одном телефоне, вместо прежнего. */
export type PlanBody = {
  /** Общий номер телефона (UUID). Кто его знает, тот и правит план, — это ключ. */
  phone: string
  app: string
  /** Только адрес: пуш пустой, ключи шифрования серверу не нужны. */
  subscription: { endpoint: string }
  timeZone: string
  quiet: Quiet | null
  alarms: Alarm[]
}
/** `key` — нынешний открытый ключ: разошёлся с ключом подписки — подписаться заново. */
export type PlanReply = { accepted: number; key: string }

/** `POST /v1/remove` — снять приложение. */
export type RemoveBody = { phone: string; app: string }

/** `POST /v1/test` — звонок через N секунд, мимо тихих часов, развода и потолка. */
export type TestBody = { phone: string; app: string; id: string; kind: Kind; inSeconds: number }
export type TestReply = { at: number }

/** `GET /v1/key` — открытый ключ VAPID (base64url). */
export type KeyReply = { key: string }

export type ErrorCode =
  | 'bad-request'
  | 'origin'
  | 'not-found'
  | 'no-app'
  | 'too-large'
  | 'too-many-tests'
  | 'full'
  | 'server'
export type ErrorReply = { error: ErrorCode; message: string }

/** Тема тестового звонка. */
export const TEST_TOPIC = 'test'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

export const LIMITS = {
  /** Будильников в плане приложения. */
  alarms: 20,
  /** Насколько вперёд. */
  horizon: 60 * DAY,
  /** Тестовый звонок — не дальше суток. */
  testSeconds: 86_400,
  /** Тело запроса, байт. */
  body: 16 * 1024,
} as const

/** Сколько после своего момента будильник ещё имеет смысл: дольше сервер не звонит. */
export const LIFE: Record<Kind, number> = { regular: DAY, important: 2 * DAY }
