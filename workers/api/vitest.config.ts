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
          name: 'api-worker',
          pool: cloudflarePool(),
          include: ['test/**/*.test.ts'],
        },
      },
    ],
  },
})
