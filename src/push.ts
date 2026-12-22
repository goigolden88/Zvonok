/** Один пустой пуш в службу пушей (RFC 8030) и разбор её ответа. */

import type { Kind } from '../client/protocol.ts'

/** Сколько служба пушей хранит пуш для телефона без сети, секунд. */
export const TTL: Record<Kind, number> = { regular: 4 * 3600, important: 24 * 3600 }
/** `high` будит спящий телефон; `normal` Android вправе придержать. */
export const URGENCY: Record<Kind, string> = { regular: 'normal', important: 'high' }

const TIMEOUT = 10_000

export type Outcome =
  | { result: 'sent'; status: number }
  /** Подписки больше нет (404, 410). */
  | { result: 'gone'; status: number }
  /** Не вышло, но выйдет позже: 429, 5xx, сеть (`status` 0). */
  | { result: 'later'; status: number; retryAfter?: number }
  /** Служба отвергла сам запрос — повтор не поможет. */
  | { result: 'refused'; status: number }

/** `at` — момент будильника: по нему повтор узнаёт прежний пуш. */
export async function sendPush(
  fetcher: typeof fetch,
  endpoint: string,
  options: { kind: Kind; authorization: string; at: number },
): Promise<Outcome> {
  let response: Response
  try {
    response = await fetcher(endpoint, {
      method: 'POST',
      headers: {
        Authorization: options.authorization,
        TTL: String(TTL[options.kind]),
        Urgency: URGENCY[options.kind],
        // Ответ оборвался — неизвестно, дошло ли. Повтор с тем же `Topic` заменит
        // ещё не доставленный пуш, а не ляжет вторым.
        Topic: `m${Math.floor(options.at / 60_000)}`,
      },
      // Чужое перенаправление не исполняется: адреса — только из списка служб.
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT),
    })
  } catch {
    return { result: 'later', status: 0 }
  }
  const { status } = response
  // Тело не нужно, а непрочитанное держит соединение.
  await response.body?.cancel().catch(() => undefined)
  if (response.ok) return { result: 'sent', status }
  if (status === 404 || status === 410) return { result: 'gone', status }
  if (status === 429 || status >= 500) {
    const seconds = Number(response.headers.get('Retry-After'))
    return seconds > 0 ? { result: 'later', status, retryAfter: seconds * 1000 } : { result: 'later', status }
  }
  return { result: 'refused', status }
}
