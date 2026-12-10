import { defineConfig } from 'vitest/config'
export default defineConfig({ test: {
  coverage: { provider: 'v8', include: ['src/**'], reporter: ['json-summary'], reportsDirectory: 'coverage' },
  projects: [
    { test: { name: 'node', environment: 'node', include: ['node-tests/**/*.test.js'], setupFiles: ['./setup-node.js'] } },
    { test: { name: 'dom', environment: 'happy-dom', include: ['dom-tests/**/*.test.js'], globals: true, setupFiles: ['./setup-dom.js'] } },
  ] } })
