/** Договор HTTP: пути, CORS, предел тела, коды ошибок. Работу делает `Service`. */

import {
  LIMITS,
  type ErrorCode,
  type ErrorReply,
  type KeyReply,
  type PlanBody,
  type PlanReply,
  type RemoveBody,
  type TestBody,
  type TestReply,
} from '../client/protocol.ts'
import type { Failure } from './bell.ts'
import { BadRequest, checkPlan, checkRemove, checkTest } from './check.ts'

/** Что умеет объект; у Воркера это вызовы Durable Object. */
export type Service = {
  key(): Promise<string>
  plan(body: PlanBody): Promise<PlanReply | Failure>
  remove(body: RemoveBody): Promise<void>
  test(body: TestBody): Promise<TestReply | Failure>
}

const ERRORS: Record<ErrorCode, [status: number, message: string]> = {
  'bad-request': [400, 'Запрос не по договору'],
  origin: [403, 'Этот сайт сервер не слушает'],
  'not-found': [404, 'Такого пути нет'],
  'no-app': [404, 'Приложение не подключено — сначала пришлите план'],
  'too-large': [413, 'Тело запроса больше предела'],
  'too-many-tests': [409, 'Слишком много тестовых звонков ждут своего часа'],
  // 503, а не 4xx: место может освободиться, клиент попробует позже.
  full: [503, 'Мест больше нет'],
  server: [500, 'Сервер споткнулся'],
}

/** Свой ли сайт: точное совпадение; запись без порта у localhost — любой порт. */
export function allowedOrigin(origin: string | null, list: string): boolean {
  if (!origin) return false
  return list
    .split(',')
    .map((item) => item.trim())
    .some((item) => item === origin || (item === 'http://localhost' && /^http:\/\/localhost:\d+$/.test(origin)))
}

export async function handle(
  request: Request,
  options: { origins: string; now: number; service: Service; log: (entry: Record<string, unknown>) => void },
): Promise<Response> {
  const { pathname } = new URL(request.url)
  if (request.method === 'GET' && pathname === '/') return new Response('Звонок работает')

  const origin = request.headers.get('Origin')
  const headers = new Headers({ Vary: 'Origin', 'Cache-Control': 'no-store' })
  const fail = (error: ErrorCode, message = ERRORS[error][1]) =>
    Response.json({ error, message } satisfies ErrorReply, { status: ERRORS[error][0], headers })

  if (!origin || !allowedOrigin(origin, options.origins)) return fail('origin')
  headers.set('Access-Control-Allow-Origin', origin)
  if (request.method === 'OPTIONS') {
    headers.set('Access-Control-Allow-Methods', 'GET, POST')
    headers.set('Access-Control-Allow-Headers', 'Content-Type')
    headers.set('Access-Control-Max-Age', '86400')
    return new Response(null, { status: 204, headers })
  }

  const reply = (value: PlanReply | TestReply | KeyReply | Failure | Record<string, never>) =>
    'error' in value ? fail(value.error as ErrorCode) : Response.json(value, { headers })
  try {
    switch (`${request.method} ${pathname}`) {
      case 'GET /v1/key':
        return reply({ key: await options.service.key() })
      case 'POST /v1/plan':
        return reply(await options.service.plan(checkPlan(await readBody(request), options.now)))
      case 'POST /v1/remove':
        await options.service.remove(checkRemove(await readBody(request)))
        return reply({})
      case 'POST /v1/test':
        return reply(await options.service.test(checkTest(await readBody(request))))
      default:
        return fail('not-found')
    }
  } catch (error) {
    if (error instanceof TooLarge) return fail('too-large')
    if (error instanceof BadRequest) return fail('bad-request', error.message)
    // Только имя: в тексте ошибки может оказаться присланное.
    options.log({ event: 'error', path: pathname, error: error instanceof Error ? error.name : 'unknown' })
    return fail('server')
  }
}

class TooLarge extends Error {}

/** Тело читается кусками и обрывается на пределе: `Content-Length` может и не быть. */
async function readBody(request: Request): Promise<unknown> {
  if (Number(request.headers.get('Content-Length')) > LIMITS.body) throw new TooLarge()
  const decoder = new TextDecoder()
  let text = ''
  let size = 0
  const reader = (request.body as ReadableStream<Uint8Array> | null)?.getReader()
  while (reader) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > LIMITS.body) {
      await reader.cancel()
      throw new TooLarge()
    }
    text += decoder.decode(value, { stream: true })
  }
  try {
    return JSON.parse(text + decoder.decode())
  } catch {
    throw new BadRequest('тело: не JSON')
  }
}
