import type { CachedHttpResponse } from './types.js'

const encoder = new TextEncoder()

export function utf8Length(text: string): number {
  return typeof Buffer === 'undefined' ? encoder.encode(text).byteLength : Buffer.byteLength(text)
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined')
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk)
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  return btoa(binary)
}

// Only Chrome replay and serializing caches need a second representation of the body.
export function cachedResponse(response: Omit<CachedHttpResponse, 'bodyBase64'>, encoded?: string): CachedHttpResponse {
  const text = response.bodyText
  return {
    ...response,
    get bodyBase64() {
      return encoded ??= bytesToBase64(encoder.encode(text))
    },
    set bodyBase64(value: string) {
      encoded = value
    },
  }
}
