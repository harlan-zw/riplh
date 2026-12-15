import { unlinkSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineBuildConfig } from 'obuild/config'

const rolldown = {
  external: [/\.\.\/napi\//],
}

const rolldownWasm = {
  external: [/\.\.\/wasm\//, /\.\.\/wasm-bundler\//, /\.\.\/napi\//],
}

export default defineBuildConfig({
  entries: [
    { type: 'bundle', input: './src/cache.ts', rolldown },
    { type: 'bundle', input: './src/node-runner.ts', rolldown },
    { type: 'bundle', input: './src/node-pipeline.ts', rolldown },
    { type: 'bundle', input: './src/edge-runner.ts', rolldown: rolldownWasm },
    { type: 'bundle', input: './src/edge-pipeline.ts', rolldown: rolldownWasm },
    { type: 'bundle', input: './src/wasm-runner.ts', rolldown: rolldownWasm },
    { type: 'bundle', input: './src/wasm-pipeline.ts', rolldown: rolldownWasm },
    { type: 'bundle', input: './src/index.ts', rolldown },
    { type: 'bundle', input: './src/edge.ts', rolldown: rolldownWasm },
    { type: 'bundle', input: './src/wasm.ts', rolldown: rolldownWasm },
    { type: 'bundle', input: './src/browser.ts', rolldown },
    { type: 'bundle', input: './src/browser-node.ts', rolldown },
  ],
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
