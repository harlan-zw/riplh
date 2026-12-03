import { cloudflarePool, cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './wrangler.toml' },
          }),
        ],
        test: {
          name: 'workers',
          pool: cloudflarePool(),
          include: ['test/worker.test.ts'],
        },
      },
    ],
  },
})
