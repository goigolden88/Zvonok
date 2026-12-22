/** Тестовая страница: включить пуши, назначить звонок, увидеть опоздание. */

import type { Kind, Status, SyncResult } from '../client/index.ts'
import { ARRIVALS, asText, CALLS, KEEP, rows, type Arrival, type Call, type Row, type Screen } from './journal.ts'
import { channel, SERVER, store, zvonok } from './zvonok.ts'

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id)
  if (!found) throw new Error(`нет элемента ${id}`)
  return found as T
}

const toggle = element<HTMLButtonElement>('toggle')
const calls = [...document.querySelectorAll<HTMLButtonElement>('[data-minutes]')]

const STATUS: Record<Status, string> = {
  unsupported: 'Этот браузер пуши не умеет. Нужен Chrome на Android.',
  denied: 'Уведомления запрещены. Разрешите их в настройках сайта: замок слева от адреса → Уведомления.',
  off: 'Пуши выключены.',
  on: 'Пуши включены.',
}
const RESULT: Partial<Record<SyncResult, string>> = {
  later: 'Не вышло: нет сети, сервер молчит или браузер не дал подписку. Попробую ещё раз сам.',
  rejected: 'Сервер отказал — это ошибка страницы.',
}

function say(text: string): void {
  element('message').textContent = text
}

let list: Row[] = []

async function draw(): Promise<void> {
  const status = SERVER ? await zvonok.status() : 'off'
  element('status').textContent = SERVER ? STATUS[status] : 'Сервер ещё не выложен — звонить некому.'
  toggle.textContent = status === 'on' ? 'Выключить пуши' : 'Включить пуши'
  toggle.disabled = !SERVER || status === 'unsupported' || status === 'denied'
  for (const button of calls) button.disabled = status !== 'on'

  const [planned, came] = await Promise.all([store.get<Call[]>(CALLS), store.get<Arrival[]>(ARRIVALS)])
  list = rows(planned ?? [], came ?? [], Date.now())
  element('empty').hidden = list.length > 0
  element('copy').hidden = list.length === 0
  element('journal').replaceChildren(
    ...list.map((row) => {
      const item = document.createElement('li')
      const late = document.createElement('strong')
      late.textContent = row.late === '—' ? row.came : row.late
      const about = document.createElement('span')
      about.textContent = `назначено ${row.planned} · пришло ${row.came} · ${row.kind} · экран: ${row.screen}`
      item.append(late, about)
      return item
    }),
  )
}

/** Нажатие: пока идёт запрос, кнопка занята. */
function onClick(button: HTMLButtonElement, work: () => Promise<void>): void {
  button.addEventListener('click', () => {
    button.disabled = true
    void work()
      .catch(() => say('Не вышло. Обновите страницу и попробуйте снова.'))
      .then(() => {
        button.disabled = false
        return draw()
      })
  })
}

onClick(toggle, async () => {
  if ((await zvonok.status()) === 'on') {
    await zvonok.disable()
    say('')
  } else {
    say(RESULT[await zvonok.enable()] ?? '')
  }
})

for (const button of calls) {
  onClick(button, async () => {
    const minutes = Number(button.dataset.minutes)
    const kind = element<HTMLSelectElement>('kind').value as Kind
    const screen = element<HTMLSelectElement>('screen').value as Screen
    const alarm = await zvonok.test(minutes * 60, kind)
    if (!alarm) return say('Не назначено: нет сети, сервер не ответил или ждут уже пять звонков.')
    const before = (await store.get<Call[]>(CALLS)) ?? []
    await store.set(CALLS, [...before, { id: alarm.id, at: alarm.at, kind, screen }].slice(-KEEP))
    say(`Назначено на ${new Date(alarm.at).toLocaleTimeString('ru')}.${screen === 'locked' ? ' Заблокируйте экран.' : ''}`)
  })
}

onClick(element<HTMLButtonElement>('copy'), async () => {
  const installed = matchMedia('(display-mode: standalone)').matches ? 'установлена' : 'вкладка'
  await navigator.clipboard.writeText(asText(list, [`браузер: ${navigator.userAgent}`, `страница: ${installed}`]))
  say('Журнал скопирован.')
})

async function start(): Promise<void> {
  await draw()
  if ('serviceWorker' in navigator) {
    await navigator.serviceWorker.register('sw.js')
    await navigator.serviceWorker.ready
    if (SERVER) say(RESULT[await zvonok.sync()] ?? '')
  }
  await draw()
}

channel().addEventListener('message', () => void draw())
window.addEventListener('online', () => void zvonok.sync().then(draw))
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void draw()
})
void start()
