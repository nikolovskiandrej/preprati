import { rmSync } from 'node:fs';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

/**
 * Transfer benchmarks (not part of `npm run test:e2e`): real Chrome against
 * the production build, served like the Vercel profile — HTTP-polling
 * signaling, 4 MiB chunks, 100 MB share limits — with local storage.
 *
 *   npm run build && BENCH_LABEL=after npm run bench
 *
 * Results go to test-results/bench/<label>.json. Server-backed transfers run
 * under emulated mobile throughput (see e2e/bench/transfer.bench.ts); direct
 * WebRTC transfers run over loopback, which Chrome's throttling can't shape.
 */
export const BENCH_PORT = 4330;
export const BENCH_STORAGE = path.resolve('test-results/bench-storage');

rmSync(BENCH_STORAGE, { recursive: true, force: true });

export default defineConfig({
  testDir: 'e2e/bench',
  testMatch: '*.bench.ts',
  outputDir: 'test-results/bench-output',
  timeout: 15 * 60_000,
  expect: { timeout: 120_000 },
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${BENCH_PORT}`,
    acceptDownloads: true,
  },
  projects: [{ name: 'chrome', use: { ...devices['Desktop Chrome'], channel: 'chrome' } }],
  webServer: {
    command: 'node dist/server/index.js',
    url: `http://127.0.0.1:${BENCH_PORT}/api/health`,
    reuseExistingServer: false,
    env: {
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(BENCH_PORT),
      SERVE_STATIC: 'true',
      STORAGE_DRIVER: 'local',
      STORAGE_DIR: BENCH_STORAGE,
      LOG_LEVEL: 'warn',
      STUN_URLS: '',
      SIGNALING_TRANSPORT: 'http',
      KV_DRIVER: 'memory',
      SHARE_CHUNK_SIZE: '4MiB',
      SHARE_MAX_FILE_SIZE: '100MB',
      SHARE_MAX_PACKAGE_SIZE: '100MB',
      SHARE_STORAGE_QUOTA: '2GB',
      RATE_LIMIT_API: '100000',
      RATE_LIMIT_SHARE_CREATE: '1000',
      RATE_LIMIT_WS_CONNECT: '1000',
      RATE_LIMIT_JOIN_FAILURES: '1000',
      SESSION_MAX_PER_IP: '1000',
      WS_MAX_CONNECTIONS_PER_IP: '1000',
    },
  },
});
