import { describe, expect, it } from 'vitest'
import { LIMITS } from '../client/protocol.ts'
import { addTest, removeApp, savePlan, vapidKeys } from './bell.ts'
import { allowedOrigin, handle, type Service } from './http.ts'
import { alarm, PHONE, plan, world } from './testing.ts'

const SITE = 'https://goigolden88.github.io'
const ORIGINS = `${SITE},http://localhost`
const NOW = Date.parse('2026-12-23T10:00:00Z')

function server() {
  const w = world(NOW)
  const service: Service = {
    key: async () => (await vapidKeys(w.storage)).publicKey,
    plan: (body) => savePlan(w.storage, body, NOW),
    remove: (body) => removeApp(w.storage, body, NOW),
    test: (body) => addTest(w.storage, body, NOW),
  }
  const call = async (method: string, path: string, body?: unknown, origin: string | null = SITE) => {
    const response = await handle(
      new Request(`https://zvonok.example${path}`, {
        method,
        headers: origin ? { Origin: origin } : {},
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      }),
      { origins: ORIGINS, now: NOW, service, log: (entry) => w.logs.push(entry) },
    )
    const text = await response.text()
    return { status: response.status, headers: response.headers, body: text.startsWith('{') ? (JSON.parse(text) as Record<string, unknown>) : text }
  }
  return { w, service, call }
}

describe('CORS', () => {
  it('свои сайты — да, localhost — с любым портом; чужие и без Origin — нет', () => {
    for (const origin of [SITE, 'http://localhost', 'http://localhost:5173']) expect(allowedOrigin(origin, ORIGINS), origin).toBe(true)
    for (const origin of [null, 'null', 'https://example.com', `${SITE}.example.com`, 'http://localhost.example', 'https://localhost:1']) {
      expect(allowedOrigin(origin, ORIGINS), String(origin)).toBe(false)
    }
  })

  it('предзапрос — с разрешениями; чужому — 403 без них', async () => {
    const { call } = server()
    const ok = await call('OPTIONS', '/v1/plan')
    expect(ok.status).toBe(204)
    expect(ok.headers.get('Access-Control-Allow-Origin')).toBe(SITE)
    expect(ok.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type')
    const alien = await call('POST', '/v1/plan', plan('a', []), 'https://example.com')
    expect(alien).toMatchObject({ status: 403, body: { error: 'origin' } })
    expect(alien.headers.get('Access-Control-Allow-Origin')).toBeNull()
  })
})

describe('договор', () => {
  it('ключ, план, тест, снятие', async () => {
    const { call } = server()
    const key = await call('GET', '/v1/key')
    expect(key.body).toEqual({ key: expect.stringMatching(/^[\w-]{87}$/) })
    expect(await call('POST', '/v1/plan', plan('a', [alarm('day', NOW + 1000)]))).toMatchObject({
      status: 200,
      body: { accepted: 1, ...(key.body as object) },
    })
    const test = { phone: PHONE, app: 'a', id: 't', kind: 'regular', inSeconds: 5 }
    expect(await call('POST', '/v1/test', test)).toMatchObject({ status: 200, body: { at: NOW + 5000 } })
    expect(await call('POST', '/v1/remove', { phone: PHONE, app: 'a' })).toMatchObject({ status: 200, body: {} })
    expect(await call('POST', '/v1/test', test)).toMatchObject({ status: 404, body: { error: 'no-app' } })
  })

  it('корень отвечает всем, прочие пути — 404', async () => {
    const { call } = server()
    expect(await call('GET', '/', undefined, null)).toMatchObject({ status: 200, body: 'Звонок работает' })
    for (const [method, path] of [['GET', '/v1/plan'], ['POST', '/v1/event'], ['DELETE', '/v1/plan']] as const) {
      expect((await call(method, path)).status).toBe(404)
    }
  })

  it('кривое тело — 400, большое — 413', async () => {
    const { call } = server()
    expect(await call('POST', '/v1/plan', '{нет')).toMatchObject({ status: 400, body: { error: 'bad-request' } })
    expect(await call('POST', '/v1/plan')).toMatchObject({ status: 400 })
    expect(await call('POST', '/v1/plan', { ...plan('a', []), app: 'Не то' })).toMatchObject({ status: 400 })
    expect(await call('POST', '/v1/plan', 'x'.repeat(LIMITS.body + 1))).toMatchObject({ status: 413, body: { error: 'too-large' } })
  })

  it('самый большой законный план в предел тела влезает', () => {
    const alarms = Array.from({ length: LIMITS.alarms }, (_, n) => ({ ...alarm(`${n}`.padEnd(64, 'x'), NOW), topic: 'т'.repeat(40) }))
    const body = plan('a'.repeat(32), alarms, { subscription: { endpoint: 'x'.repeat(2048) } })
    expect(new TextEncoder().encode(JSON.stringify(body)).length).toBeLessThan(LIMITS.body)
  })

  it('сбой внутри — 500 с CORS, в журнале — только имя ошибки', async () => {
    const { call, service, w } = server()
    service.plan = async () => {
      throw new Error(`упало на ${PHONE}`)
    }
    const reply = await call('POST', '/v1/plan', plan('a', []))
    expect(reply).toMatchObject({ status: 500, body: { error: 'server' } })
    expect(reply.headers.get('Access-Control-Allow-Origin')).toBe(SITE)
    expect(w.logs).toEqual([{ event: 'error', path: '/v1/plan', error: 'Error' }])
  })
})
