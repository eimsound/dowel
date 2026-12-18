import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Vitest 会自动追加自身默认条件（['node', 'development|production']，并刻意排除 bundler 专用的 'module'），
  // 因此这里只需前置 '@dowel/source'；若手动注入 'module'，Vitest 会经 --conditions=module 透传给 Node worker，
  // 导致 Node 原生 ESM 加载器误选缺少 .js 后缀的 bundler 入口（如 @opentelemetry/api/build/esm/index.js）。
  resolve: {
    conditions: ['@dowel/source'],
  },
  ssr: {
    resolve: {
      conditions: ['@dowel/source'],
    },
  },
  test: {
    // 需要 PG 的测试共用一个实例（Testcontainers 或 DOWEL_TEST_PG），见 test/pg-container.ts
    globalSetup: ['test/global-setup.ts'],
    include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts', 'bench/*.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
