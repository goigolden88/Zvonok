/** Общее для страницы и service worker — так же клиент собирается в приложениях. */

import { createZvonok, openStore } from '../client/index.ts'

/** Адрес сервера вписывает сборка (`scripts/page.mjs`); пусто — сервер ещё не выложен. */
declare const __SERVER__: string

export const SERVER = __SERVER__
export const store = openStore()
export const zvonok = createZvonok({ server: SERVER, app: 'zvonok-probe', store })
/** Service worker сообщает странице, что журнал пополнился. */
export const channel = () => new BroadcastChannel('zvonok-probe')
