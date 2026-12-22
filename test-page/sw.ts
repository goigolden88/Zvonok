/** Service worker тестовой страницы: звонок → уведомление и строка журнала. */

import { listen } from '../client/worker.ts'
import { ARRIVALS, KEEP, lateness, type Arrival } from './journal.ts'
import { channel, store, zvonok } from './zvonok.ts'

type Extendable = Event & { waitUntil(promise: Promise<unknown>): void }
type Scope = {
  registration: ServiceWorkerRegistration
  skipWaiting(): Promise<void>
  clients: {
    claim(): Promise<void>
    matchAll(options: object): Promise<readonly { visibilityState: string; url: string; focus(): Promise<unknown> }[]>
    openWindow(url: string): Promise<unknown>
  }
  addEventListener(type: string, listener: (event: Extendable & { notification: Notification }) => void): void
}
const scope = globalThis as unknown as Scope

/** Окна своего scope: на адресе живут и другие приложения. */
async function windows() {
  const all = await scope.clients.matchAll({ type: 'window', includeUncontrolled: true })
  return all.filter(({ url }) => url.startsWith(scope.registration.scope))
}

scope.addEventListener('install', () => void scope.skipWaiting())
scope.addEventListener('activate', (event) => event.waitUntil(scope.clients.claim()))
scope.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil(windows().then(([open]) => (open ? open.focus() : scope.clients.openWindow(scope.registration.scope))))
})

const clock = (at: number) => new Date(at).toLocaleTimeString('ru')
const look = { icon: 'icon-192.png', lang: 'ru' }

listen(zvonok, {
  notice: (_, { at }) => ({
    title: `Звонок на ${clock(at)}`,
    options: { ...look, body: `Пришёл ${clock(Date.now())}, опоздание ${lateness(Date.now() - at)}` },
  }),
  idle: { title: 'Звонок без повода', options: { ...look, body: 'Сервер разбудил, а назначенного на телефоне нет.' } },
  async onRing({ at, alarms, shown }) {
    if (shown === 'again') return
    const visible = (await windows()).some(({ visibilityState }) => visibilityState === 'visible')
    const came: Arrival[] = alarms.length > 0 ? alarms.map(({ id }) => ({ id, at, visible })) : [{ id: null, at, visible }]
    await store.set(ARRIVALS, [...((await store.get<Arrival[]>(ARRIVALS)) ?? []), ...came].slice(-KEEP))
    channel().postMessage('ring')
  },
})
