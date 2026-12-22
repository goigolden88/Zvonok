/**
 * Service worker: пуш, смена подписки, досылка плана. Зовётся один раз, рядом
 * со `startWorker` ядра. Тап по уведомлению здесь не обрабатывается: он у
 * приложения уже есть (у ядра — по `data.url` уведомления).
 */

import { SYNC_TAG, type RingRules, type Zvonok } from './index.ts'

/** То, чем пользуемся: библиотека типов `webworker` спорит с `DOM`. */
type Extendable = Event & { waitUntil(promise: Promise<unknown>): void }
export type WorkerScope = {
  registration: ServiceWorkerRegistration
  addEventListener(type: string, listener: (event: Extendable & { tag?: string }) => void): void
}

export function listen(
  zvonok: Zvonok,
  rules: RingRules,
  scope: WorkerScope = globalThis as unknown as WorkerScope,
): void {
  scope.addEventListener('push', (event) => event.waitUntil(zvonok.ring(scope.registration, rules)))
  // Браузер сменил адрес доставки — подписаться заново и сказать серверу.
  scope.addEventListener('pushsubscriptionchange', (event) => event.waitUntil(zvonok.sync()))
  scope.addEventListener('sync', (event) => {
    if (event.tag === SYNC_TAG) event.waitUntil(zvonok.sync())
  })
}
