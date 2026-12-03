import antfu from '@antfu/eslint-config'

export default antfu({
  ignores: [
    '**/crates/node/**',
    '**/crates/target/**',
    '**/crates/edge/test-worker/wasm/**',
    '**/packages/riplh/napi/**',
    '**/packages/riplh/wasm/**',
    '**/packages/riplh/wasm-bundler/**',
  ],
  rules: {
    'no-use-before-define': 'off',
    'node/prefer-global/process': 'off',
    'node/prefer-global/buffer': 'off',
  },
}, {
  files: ['**/test/**/*.ts', '**/test/**/*.js'],
  rules: {
    'no-console': 'off',
  },
})
