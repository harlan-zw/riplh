/// <reference types="@cloudflare/vitest-plugin/types" />
import type { D1DatabaseLike } from '../src/types.js'
import { applyD1Migrations } from 'cloudflare:test'
import { env } from 'cloudflare:workers'

export function applyMigrations(db: D1DatabaseLike) {
  return applyD1Migrations(
    db as Parameters<typeof applyD1Migrations>[0],
    env.TEST_MIGRATIONS as Parameters<typeof applyD1Migrations>[1],
  )
}
