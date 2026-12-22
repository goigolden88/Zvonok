// Подделки для тестов: хранилище объекта, часы, служба пушей. Значения — копией
// через JSON, как у настоящего хранилища: в памяти между вызовами ничего не держится.
import type { Alarm, PlanBody } from '../client/protocol.ts'
import { runAlarm, type BellStorage, type Deps } from './bell.ts'

export class FakeStorage implements BellStorage {
  data = new Map<string, string>()
  alarmAt: number | null = null

  async get<T>(key: string): Promise<T | undefined> {
    const raw = this.data.get(key)
    return raw === undefined ? undefined : (JSON.parse(raw) as T)
  }
  async put<T>(key: string, value: T): Promise<void> {
    this.data.set(key, JSON.stringify(value))
  }
  async delete(key: string): Promise<boolean> {
    return this.data.delete(key)
  }
  async setAlarm(time: number): Promise<void> {
    this.alarmAt = time
  }
  async deleteAlarm(): Promise<void> {
    this.alarmAt = null
  }
}

export type Sent = { at: number; url: string; headers: Record<string, string>; body: unknown; redirect?: string }

/** Служба пушей: отвечает кодами по очереди, последний повторяется; 0 — сети нет. */
export class FakePush {
  sent: Sent[] = []
  answers: (number | { status: number; retryAfter: string })[] = [201]
  /** Зовётся, пока «пуш идёт»: например, приложение шлёт новый план. */
  during: (() => Promise<void>) | null = null

  constructor(private now: () => number) {}

  fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    this.sent.push({
      at: this.now(),
      url: String(input),
      headers: { ...(init?.headers as Record<string, string>) },
      body: init?.body,
      ...(init?.redirect ? { redirect: init.redirect } : {}),
    })
    const during = this.during
    this.during = null
    await during?.()
    const answer = (this.answers.length > 1 ? this.answers.shift() : this.answers[0]) ?? 201
    if (answer === 0) throw new TypeError('сеть недоступна')
    return typeof answer === 'number'
      ? new Response(null, { status: answer })
      : new Response(null, { status: answer.status, headers: { 'Retry-After': answer.retryAfter } })
  }
}

export type World = {
  storage: FakeStorage
  push: FakePush
  deps: Deps
  logs: Record<string, unknown>[]
  /** Нынешний момент; менять можно и руками. */
  clock: { now: number }
  /** Идёт время: будильник срабатывает, как у Cloudflare, — сработал и снят. */
  until(time: number): Promise<void>
}

export function world(start: number): World {
  const clock = { now: start }
  const storage = new FakeStorage()
  const push = new FakePush(() => clock.now)
  const logs: Record<string, unknown>[] = []
  const deps: Deps = {
    fetch: push.fetch as typeof fetch,
    now: () => clock.now,
    subject: 'https://site.example/',
    log: (entry) => logs.push(entry),
  }
  async function until(time: number): Promise<void> {
    for (let runs = 0; storage.alarmAt !== null && storage.alarmAt <= time; runs += 1) {
      if (runs > 500) throw new Error('будильник ходит по кругу')
      clock.now = Math.max(clock.now, storage.alarmAt)
      storage.alarmAt = null
      await runAlarm(storage, deps)
    }
    clock.now = time
  }
  return { storage, push, deps, logs, clock, until }
}

export const PHONE = '00000000-0000-4000-8000-000000000001'
export const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/secret-address'

/** Выдуманный план; `at` будильников — моменты. */
export function plan(app: string, alarms: Alarm[], extra: Partial<PlanBody> = {}): PlanBody {
  return {
    phone: PHONE,
    app,
    subscription: { endpoint: `${ENDPOINT}-${app}` },
    timeZone: 'Europe/Moscow',
    quiet: null,
    alarms,
    ...extra,
  }
}

export function alarm(id: string, at: number, kind: Alarm['kind'] = 'regular'): Alarm {
  return { id, topic: id, kind, at }
}

/** Момент по московскому времени (UTC+3, часы не переводят). */
export function msk(text: string): number {
  return Date.parse(`${text.replace(' ', 'T')}:00+03:00`)
}
