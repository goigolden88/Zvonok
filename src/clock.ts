/** Местное время телефона: день, минуты от полуночи, тихие часы. */

import type { Quiet } from '../client/protocol.ts'

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

const DAY_MINUTES = 1440

/** «ЧЧ:ММ» → минуты от полуночи; не время — null. */
export function toMinutes(time: string): number | null {
  const found = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time)
  return found ? Number(found[1]) * 60 + Number(found[2]) : null
}

// Собрать форматтер дорого, а процессора у вызова — 10 мс: по одному на пояс.
const formats = new Map<string, Intl.DateTimeFormat>()

function format(timeZone: string): Intl.DateTimeFormat {
  let found = formats.get(timeZone)
  if (!found) {
    found = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
    // Поясов у семьи один-два; чужие не должны копиться в памяти.
    if (formats.size >= 20) formats.clear()
    formats.set(timeZone, found)
  }
  return found
}

export function isTimeZone(timeZone: string): boolean {
  try {
    format(timeZone)
    return true
  } catch {
    return false
  }
}

/** Местный день «ГГГГ-ММ-ДД» и минуты от полуночи. */
export function local(at: number, timeZone: string): { day: string; minutes: number } {
  const parts: Record<string, string> = {}
  for (const { type, value } of format(timeZone).formatToParts(at)) parts[type] = value
  return { day: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) }
}

/** Момент попал в тихие часы — их конец; не попал — он сам. */
export function afterQuiet(at: number, quiet: Quiet | null, timeZone: string): number {
  const from = quiet && toMinutes(quiet.from)
  const to = quiet && toMinutes(quiet.to)
  if (from === null || to === null || from === to) return at
  const { minutes } = local(at, timeZone)
  const inside = from < to ? minutes >= from && minutes < to : minutes >= from || minutes < to
  if (!inside) return at
  const end = Math.floor(at / MINUTE) * MINUTE + ((to - minutes + DAY_MINUTES) % DAY_MINUTES) * MINUTE
  // Между «сейчас» и концом перевели часы — поправка на сдвиг. Концом может
  // оказаться час, которого в этот день нет: назад во времени не уходить.
  const shift = ((local(end, timeZone).minutes - to + DAY_MINUTES * 1.5) % DAY_MINUTES) - DAY_MINUTES / 2
  const exact = end - shift * MINUTE
  return exact > at ? exact : end
}
