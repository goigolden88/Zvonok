import { describe, expect, it } from 'vitest'
import { asText, lateness, rows } from './journal.ts'

const NOW = Date.parse('2026-12-23T10:00:00Z')

describe('журнал пробы', () => {
  it('опоздание — словами', () => {
    expect([400, 12_000, 200_000, 3_900_000, -3000].map(lateness)).toEqual(['0 с', '12 с', '3 мин 20 с', '1 ч 5 мин', 'раньше на 3 с'])
  })

  it('пришедший, ждущий, пропавший и пуш без повода; свежие сверху', () => {
    const list = rows(
      [
        { id: 'came', at: NOW - 60_000, kind: 'important', screen: 'locked' },
        { id: 'lost', at: NOW - 120_000, kind: 'regular', screen: 'on' },
        { id: 'wait', at: NOW + 60_000, kind: 'important', screen: 'locked' },
      ],
      [
        { id: 'came', at: NOW - 50_000, visible: false },
        { id: 'came', at: NOW - 10_000, visible: false },
        { id: null, at: NOW - 300_000, visible: true },
      ],
      NOW,
    )
    expect(list.map(({ late }) => late)).toEqual(['—', '10 с', 'уже 2 мин 0 с', '—'])
    expect(list.map(({ came }) => came).slice(0, 1)).toEqual(['ждём'])
    expect(list[3]).toMatchObject({ planned: 'не назначен', screen: 'страница открыта' })
    expect(asText(list, ['сервер: x']).split('\n')).toHaveLength(8)
  })
})
