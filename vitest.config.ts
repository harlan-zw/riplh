import { defineConfig, defineProject } from 'vitest/config'

export default defineConfig({
  test: {
    projects: [
      defineProject({
        test: {
          name: 'node',
          environment: 'node',
          include: ['./packages/riplh/test/**/*.test.ts', './bench/**/*.test.ts'],
        },
      }),
    ],
  },
})
