// plain object on purpose: the conformance run borrows vitest/vite from another node_modules
export default { test: { include: ['tests/**/*.test.ts'] }, resolve: { alias: { '@': new URL('./src', import.meta.url).pathname } } };
