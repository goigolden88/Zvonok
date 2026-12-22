import { describe, expect, it } from 'vitest'
import { createKeys, createSigner, toBase64Url } from './vapid.ts'

const bytes = (text: string) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0))
const json = (text: string) => JSON.parse(new TextDecoder().decode(bytes(text))) as Record<string, unknown>

describe('подпись VAPID', () => {
  it('открытый ключ — точка P-256 без сжатия, 65 байт base64url', async () => {
    const { publicKey } = await createKeys()
    expect(publicKey).toMatch(/^[\w-]{87}$/)
    expect(bytes(publicKey)[0]).toBe(4)
  })

  it('сходится с открытым ключом; поля — служба, срок, отправитель', async () => {
    const keys = await createKeys()
    const now = Date.parse('2026-12-23T10:00:00Z')
    const header = await createSigner(keys, 'https://site.example/', now)('https://fcm.googleapis.com/fcm/send/abc')
    const found = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header)
    expect(found).not.toBeNull()
    const [, head = '', claims = '', signature = '', key = ''] = found ?? []
    expect(key).toBe(keys.publicKey)
    expect(json(head)).toEqual({ typ: 'JWT', alg: 'ES256' })
    expect(json(claims)).toEqual({ aud: 'https://fcm.googleapis.com', exp: now / 1000 + 12 * 3600, sub: 'https://site.example/' })

    const verify = async (publicKey: string, text: string) =>
      crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        await crypto.subtle.importKey('raw', bytes(publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']),
        bytes(signature),
        new TextEncoder().encode(text),
      )
    expect(bytes(signature)).toHaveLength(64)
    expect(await verify(key, `${head}.${claims}`)).toBe(true)
    expect(await verify(key, `${head}.${claims}x`)).toBe(false)
    expect(await verify((await createKeys()).publicKey, `${head}.${claims}`)).toBe(false)
  })

  it('одной службе — одна подпись, другой — своя', async () => {
    const sign = createSigner(await createKeys(), 'https://site.example/', 0)
    const one = await sign('https://fcm.googleapis.com/fcm/send/1')
    expect(await sign('https://fcm.googleapis.com/fcm/send/2')).toBe(one)
    expect(await sign('https://web.push.apple.com/3')).not.toBe(one)
  })

  it('base64url — без «+», «/» и «=»', () => {
    expect(toBase64Url(new Uint8Array([251, 255, 254, 1]))).toBe('-__-AQ')
  })
})
