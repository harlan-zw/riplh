import { unlinkSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineBuildConfig } from 'obuild/config'

export default defineBuildConfig({
  entries: [{
    type: 'bundle',
    input: [
      './src/cache.ts',
      './src/node-runner.ts',
      './src/node-pipeline.ts',
      './src/edge-runner.ts',
      './src/edge-pipeline.ts',
      './src/wasm-runner.ts',
      './src/wasm-pipeline.ts',
      './src/index.ts',
      './src/edge.ts',
      './src/wasm.ts',
      './src/browser.ts',
      './src/browser-node.ts',
    ],
    rolldown: { external: [/\.\.\/(?:napi|wasm|wasm-bundler)\//] },
  }],
  hooks: {
    end(ctx) {
      const cwd = ctx?.cwd || process.cwd()
      // wasm-pack emits a catch-all .gitignore in its out dirs; strip it so npm pack includes wasm/.
      for (const stray of ['wasm/.gitignore', 'wasm-bundler/.gitignore']) {
        try {
          unlinkSync(resolve(cwd, stray))
        }
        catch {}
      }
    },
  },
})
