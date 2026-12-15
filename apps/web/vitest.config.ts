import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

export default defineConfig({
  resolve: {
    alias: {
      "~": fileURLToPath(new URL("./src", import.meta.url)),
      "@pierre/words/core": fileURLToPath(new URL("../../packages/client/node_modules/@pierre/words/dist/core.js", import.meta.url)),
      "@pierre/words/wasm": fileURLToPath(new URL("../../packages/client/node_modules/@pierre/words/dist/words.wasm.mjs", import.meta.url)),
    },
  },
  test: {
    include: ["src/**/*.test.ts"],
  },
})
