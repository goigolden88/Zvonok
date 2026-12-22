/**
 * Воркер Cloudflare: запрос приложения → объект семьи → будильник → пуш.
 * Логика — в `http.ts`, `bell.ts`, `schedule.ts`; здесь — привязка к Cloudflare.
 * Номера телефонов и адреса доставки в журнал не пишутся (Р-08).
 */

import { DurableObject } from 'cloudflare:workers'
import type { PlanBody, RemoveBody, TestBody } from '../client/protocol.ts'
import * as bell from './bell.ts'
import { handle } from './http.ts'

export type Env = {
  BELL: DurableObjectNamespace<Bell>
  /** С каких сайтов слушать, через запятую. */
  ORIGINS: string
  VAPID_SUBJECT: string
  /** Только для пробы на своём компьютере: подставная служба пушей. */
  PUSH_BASE?: string
}

function log(entry: Record<string, unknown>): void {
  console.log(JSON.stringify(entry))
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Объект один на всю семью (Р-02).
    const stub = env.BELL.get(env.BELL.idFromName('family'))
    return handle(request, {
      origins: env.ORIGINS,
      now: Date.now(),
      log,
      service: {
        key: async () => stub.key(),
        plan: async (body) => stub.plan(body),
        remove: async (body) => stub.remove(body),
        test: async (body) => stub.test(body),
      },
    })
  },
} satisfies ExportedHandler<Env>

export class Bell extends DurableObject<Env> {
  async key(): Promise<string> {
    return (await bell.vapidKeys(this.ctx.storage)).publicKey
  }

  async plan(body: PlanBody) {
    return bell.savePlan(this.ctx.storage, body, Date.now())
  }

  async remove(body: RemoveBody): Promise<void> {
    await bell.removeApp(this.ctx.storage, body, Date.now())
  }

  async test(body: TestBody) {
    return bell.addTest(this.ctx.storage, body, Date.now())
  }

  async alarm(): Promise<void> {
    const base = this.env.PUSH_BASE
    await bell.runAlarm(this.ctx.storage, {
      fetch: (input, init) => fetch(base ? base + new URL(String(input)).pathname : input, init),
      now: Date.now,
      subject: this.env.VAPID_SUBJECT,
      log,
    })
  }
}
