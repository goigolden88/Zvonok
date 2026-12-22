/**
 * Подпись VAPID (RFC 8292): ES256 через WebCrypto, без пакетов.
 *
 * Пуш пустой — шифровать нечего, нужна только подпись: служба пушей сверяет её
 * с открытым ключом, с которым телефон подписывался.
 */

export type VapidKeys = { publicKey: string; privateKey: JsonWebKey }

const CURVE = { name: 'ECDSA', namedCurve: 'P-256' } as const

export function toBase64Url(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}

export async function createKeys(): Promise<VapidKeys> {
  const pair = (await crypto.subtle.generateKey(CURVE, true, ['sign', 'verify'])) as CryptoKeyPair
  return {
    publicKey: toBase64Url((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer),
    privateKey: (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey,
  }
}

/** Служба пушей принимает подпись со сроком не больше суток. */
const TOKEN_LIFE = 12 * 3600

/**
 * Заголовок `Authorization` для адреса доставки. Подпись зависит только от
 * службы — на один вызов будильника она одна на все телефоны этой службы.
 */
export function createSigner(keys: VapidKeys, subject: string, now: number): (endpoint: string) => Promise<string> {
  const ready = new Map<string, Promise<string>>()
  const encode = (value: unknown) => toBase64Url(new TextEncoder().encode(JSON.stringify(value)))

  async function sign(audience: string): Promise<string> {
    const key = await crypto.subtle.importKey('jwk', keys.privateKey, CURVE, false, ['sign'])
    const claims = { aud: audience, exp: Math.floor(now / 1000) + TOKEN_LIFE, sub: subject }
    const text = `${encode({ typ: 'JWT', alg: 'ES256' })}.${encode(claims)}`
    const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(text))
    return `vapid t=${text}.${toBase64Url(signature)}, k=${keys.publicKey}`
  }

  return (endpoint) => {
    const audience = new URL(endpoint).origin
    const found = ready.get(audience) ?? sign(audience)
    ready.set(audience, found)
    return found
  }
}
