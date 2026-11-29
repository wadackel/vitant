import { defineConfig } from 'vitest/config'

// The runs of the file that spin as it loads wait out what a test may take.
export default defineConfig({ test: { include: ['test/**/*.test.ts'], testTimeout: 500 } })
