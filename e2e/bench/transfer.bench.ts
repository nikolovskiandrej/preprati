/**
 * Transfer benchmarks — see playwright.bench.config.ts. Each scenario moves a
 * file of random bytes between two Chrome contexts and verifies the saved
 * copy's SHA-256. Times are taken in the pages (first frame a text appears,
 * via MutationObserver), not by polling from the test runner.
 *
 * Scenarios:
 *   direct  — Quick Transfer over WebRTC (loopback; the path both devices online use)
 *   relay   — Quick Transfer when no direct path exists (every ICE check blocked),
 *             mobile throughput on both devices
 *   share   — the server-backed path: upload, sender closes its browser, recipient
 *             downloads later; mobile throughput (and once unthrottled)
 *   offline — Quick Transfer's link after the sender has gone (when the app has it)
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import {
  blockAllConnections,
  captureDownload,
  fileHash,
  makeFile,
  newDevice,
  sha256,
} from '../helpers';

const LABEL = process.env.BENCH_LABEL ?? 'run';
const OUT = `test-results/bench/${LABEL}.json`;
const ONLY = process.env.BENCH_ONLY?.split(',') ?? null;
const MB = 1_000_000;

/** Emulated mobile network (good 4G/5G): 40 ms latency, 20 Mbit/s up, 50 Mbit/s down. */
const MOBILE = { latency: 40, up: 20e6 / 8, down: 50e6 / 8 };

interface Result {
  scenario: string;
  sizeBytes: number;
  network: string;
  /** Milliseconds per stage, keyed by name. */
  stages: Record<string, number>;
  totalMs: number;
  throughputMBps: number;
  failedRequests: number;
  peakJsHeapMB: { sender: number; receiver: number };
  verified: boolean;
}

function record(result: Result) {
  mkdirSync('test-results/bench', { recursive: true });
  const all: Result[] = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : [];
  all.push(result);
  writeFileSync(OUT, JSON.stringify(all, null, 2));
  const stages = Object.entries(result.stages)
    .map(([k, v]) => `${k} ${(v / 1000).toFixed(2)} s`)
    .join(' · ');
  console.log(
    `[${LABEL}] ${result.scenario} ${result.sizeBytes / MB} MB (${result.network}): total ${(result.totalMs / 1000).toFixed(2)} s · ${result.throughputMBps.toFixed(2)} MB/s · ${stages} · failed requests ${result.failedRequests} · heap ${result.peakJsHeapMB.sender}/${result.peakJsHeapMB.receiver} MB`,
  );
}

const run = (name: string) => !ONLY || ONLY.includes(name);

/** Records when each watched text first appears (epoch ms, from the page's own clock). */
async function watchTexts(context: BrowserContext) {
  await context.addInitScript(() => {
    const w = window as unknown as {
      __marks: Record<string, number>;
      __watch: Array<[string, string]>;
    };
    w.__marks = {};
    w.__watch = [];
    const check = () => {
      if (!document.body) return;
      const text = document.body.innerText;
      for (const [name, source] of w.__watch)
        if (!(name in w.__marks) && new RegExp(source).test(text))
          w.__marks[name] = performance.timeOrigin + performance.now();
    };
    new MutationObserver(check).observe(document, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  });
}

async function watch(page: Page, marks: Record<string, RegExp>) {
  await page.evaluate(
    (entries) => {
      const w = window as unknown as { __watch: Array<[string, string]> };
      for (const entry of entries) w.__watch.push(entry);
    },
    Object.entries(marks).map(([k, v]) => [k, v.source] as [string, string]),
  );
}

async function mark(page: Page, name: string): Promise<number> {
  await page.waitForFunction(
    (key) => key in (window as unknown as { __marks: Record<string, number> }).__marks,
    name,
    { timeout: 600_000, polling: 50 },
  );
  return page.evaluate(
    (key) => (window as unknown as { __marks: Record<string, number> }).__marks[key]!,
    name,
  );
}

async function throttle(page: Page, network: typeof MOBILE | null) {
  if (!network) return;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: network.latency,
    uploadThroughput: network.up,
    downloadThroughput: network.down,
  });
}

/** Samples the page's JS heap (MB) until stopped; returns the peak. */
async function heapSampler(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  let peak = 0;
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      try {
        const { metrics } = await cdp.send('Performance.getMetrics');
        const heap = metrics.find((m) => m.name === 'JSHeapUsedSize')?.value ?? 0;
        peak = Math.max(peak, heap);
      } catch {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  })();
  return async () => {
    stopped = true;
    await loop;
    return Math.round(peak / 1e6);
  };
}

function countFailures(page: Page) {
  // Requests that had to be repeated: file data that failed on the way, or a server error.
  let failed = 0;
  const isData = (url: string) => /\/api\/shares\/[^/]+\/(chunks|manifest)/.test(url);
  page.on('requestfailed', (request) => {
    // Chrome reports streamed reads as ERR_ABORTED even when they completed.
    if (isData(request.url()) && request.failure()?.errorText !== 'net::ERR_ABORTED') failed++;
  });
  page.on('response', (response) => {
    if (response.status() >= 500 || response.status() === 429) failed++;
  });
  return () => failed;
}

async function device(browser: Browser, phone: boolean) {
  const created = await newDevice(browser, {
    permissions: ['clipboard-read', 'clipboard-write'],
    ...(phone ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {}),
  });
  await watchTexts(created.context);
  return created;
}

/** The session link of a sending page (what its QR code encodes). */
async function sessionLink(page: Page): Promise<string> {
  await expect(page.getByTestId('pairing-code')).toBeVisible();
  await page.getByTestId('copy-link').click();
  return page.evaluate(() => navigator.clipboard.readText());
}

/**
 * Taps "Download" on a share page and returns the saved file and when it was ready. A file
 * that took longer to prepare than the browser's tap window waits for one more tap ("Save
 * file"), so the time it became ready is when that button appeared.
 */
async function downloadShared(page: Page) {
  const download = page.waitForEvent('download', { timeout: 600_000 });
  await page
    .getByRole('button', { name: /^Download / })
    .first()
    .click();
  const save = page.getByRole('button', { name: /^Save / }).first();
  const first = await Promise.race([
    download.then(() => 'download' as const),
    save.waitFor({ timeout: 600_000 }).then(() => 'save' as const),
  ]);
  const preparedAt = Date.now();
  if (first === 'save') await save.click();
  const file = await download;
  return {
    saved: { name: file.suggestedFilename(), bytes: readFileSync((await file.path())!) },
    preparedAt,
  };
}

const SIZES = (process.env.BENCH_SIZES ?? '1,25,100').split(',').map((s) => Number(s) * MB);

test.describe('transfer benchmarks', () => {
  for (const size of SIZES) {
    test(`direct ${size / MB} MB`, async ({ browser }) => {
      test.skip(!run('direct'));
      const sender = await device(browser, false);
      const receiver = await device(browser, true);
      const file = makeFile('bench.bin', size);
      const failures = [countFailures(sender.page), countFailures(receiver.page)];

      await sender.page.goto('/send');
      const selectAt = Date.now();
      await sender.page.locator('input[type=file]').setInputFiles(file);
      const link = await sessionLink(sender.page);
      const linkAt = Date.now();

      await receiver.page.goto('/');
      const stopHeap = [await heapSampler(sender.page), await heapSampler(receiver.page)];
      const joinAt = Date.now();
      await receiver.page.goto(link);
      await watch(receiver.page, { offer: /Incoming files/, received: /1 file received from/ });
      const offerAt = await mark(receiver.page, 'offer');
      const acceptAt = Date.now();
      await receiver.page.getByRole('button', { name: 'Accept' }).click();
      const receivedAt = await mark(receiver.page, 'received');
      const saved = await captureDownload(receiver.page, () =>
        receiver.page.getByRole('button', { name: /^Save: / }).click(),
      );
      const verified = sha256(saved.bytes) === fileHash(file);
      const [senderHeap, receiverHeap] = [await stopHeap[0]!(), await stopHeap[1]!()];
      record({
        scenario: 'direct',
        sizeBytes: size,
        network: 'loopback',
        stages: {
          link: linkAt - selectAt,
          connect: offerAt - joinAt,
          transfer: receivedAt - acceptAt,
        },
        totalMs: receivedAt - joinAt,
        throughputMBps: size / MB / ((receivedAt - acceptAt) / 1000),
        failedRequests: failures[0]!() + failures[1]!(),
        peakJsHeapMB: { sender: senderHeap, receiver: receiverHeap },
        verified,
      });
      expect(verified).toBe(true);
      await sender.context.close();
      await receiver.context.close();
    });
  }

  for (const size of SIZES.filter((s) => s <= 25 * MB)) {
    test(`relay ${size / MB} MB`, async ({ browser }) => {
      test.skip(!run('relay'));
      test.setTimeout(10 * 60_000);
      const sender = await device(browser, false);
      const receiver = await device(browser, true);
      await blockAllConnections(sender.context);
      await blockAllConnections(receiver.context);
      const file = makeFile('bench.bin', size);
      const failures = [countFailures(sender.page), countFailures(receiver.page)];

      await sender.page.goto('/send');
      await throttle(sender.page, MOBILE);
      await sender.page.locator('input[type=file]').setInputFiles(file);
      const link = await sessionLink(sender.page);

      await receiver.page.goto('/');
      const stopHeap = [await heapSampler(sender.page), await heapSampler(receiver.page)];
      const joinAt = Date.now();
      await receiver.page.goto(link);
      await throttle(receiver.page, MOBILE);
      await watch(receiver.page, { offer: /Incoming files/, received: /1 file received from/ });
      const offerAt = await mark(receiver.page, 'offer');
      const acceptAt = Date.now();
      await receiver.page.getByRole('button', { name: 'Accept' }).click();
      const receivedAt = await mark(receiver.page, 'received');
      const saved = await captureDownload(receiver.page, () =>
        receiver.page.getByRole('button', { name: /^Save: / }).click(),
      );
      const verified = sha256(saved.bytes) === fileHash(file);
      const [senderHeap, receiverHeap] = [await stopHeap[0]!(), await stopHeap[1]!()];
      record({
        scenario: 'relay',
        sizeBytes: size,
        network: 'mobile',
        stages: { connect: offerAt - joinAt, transfer: receivedAt - acceptAt },
        totalMs: receivedAt - joinAt,
        throughputMBps: size / MB / ((receivedAt - joinAt) / 1000),
        failedRequests: failures[0]!() + failures[1]!(),
        peakJsHeapMB: { sender: senderHeap, receiver: receiverHeap },
        verified,
      });
      expect(verified).toBe(true);
      await sender.context.close();
      await receiver.context.close();
    });
  }

  for (const [size, network] of [
    ...SIZES.map((s) => [s, 'mobile'] as const),
    [25 * MB, 'loopback'] as const,
  ].filter(([s]) => SIZES.includes(s))) {
    test(`share ${size / MB} MB ${network}`, async ({ browser }) => {
      test.skip(!run('share'));
      const profile = network === 'mobile' ? MOBILE : null;
      const sender = await device(browser, true);
      const file = makeFile('bench.bin', size);
      const failures = [countFailures(sender.page)];

      await sender.page.goto('/share');
      await throttle(sender.page, profile);
      await watch(sender.page, { ready: /Your share link is ready/ });
      const stopSenderHeap = await heapSampler(sender.page);
      await sender.page.locator('input[type=file]').setInputFiles(file);
      await sender.page.getByRole('button', { name: 'Continue' }).click();
      const confirmAt = Date.now();
      await sender.page.getByRole('button', { name: 'Encrypt & create link' }).click();
      const readyAt = await mark(sender.page, 'ready');
      const link = await sender.page.getByTestId('share-link').inputValue();
      const senderHeap = await stopSenderHeap();
      await sender.context.close(); // the sender is gone from here on

      const receiver = await device(browser, false);
      failures.push(countFailures(receiver.page));
      await receiver.page.goto('/');
      await throttle(receiver.page, profile);
      const stopHeap = await heapSampler(receiver.page);
      const openAt = Date.now();
      await receiver.page.goto(link);
      await expect(receiver.page.getByRole('heading', { name: /ready to download/ })).toBeVisible();
      const listedAt = Date.now();
      const downloadAt = Date.now();
      const { saved, preparedAt: savedAt } = await downloadShared(receiver.page);
      const verified = sha256(saved.bytes) === fileHash(file);
      record({
        scenario: 'share',
        sizeBytes: size,
        network,
        stages: {
          upload: readyAt - confirmAt,
          open: listedAt - openAt,
          download: savedAt - downloadAt,
        },
        totalMs: readyAt - confirmAt + (savedAt - openAt),
        throughputMBps: size / MB / ((readyAt - confirmAt + (savedAt - downloadAt)) / 1000),
        failedRequests: failures.reduce((sum, f) => sum + f(), 0),
        peakJsHeapMB: { sender: senderHeap, receiver: await stopHeap() },
        verified,
      });
      expect(verified).toBe(true);
      await receiver.context.close();
    });
  }

  for (const size of SIZES) {
    test(`offline ${size / MB} MB mobile`, async ({ browser }) => {
      test.skip(!run('offline'));
      const sender = await device(browser, true);
      const file = makeFile('bench.bin', size);
      const failures = [countFailures(sender.page)];

      await sender.page.goto('/send');
      await throttle(sender.page, MOBILE);
      await watch(sender.page, { ready: /File ready/ });
      const stopSenderHeap = await heapSampler(sender.page);
      const selectAt = Date.now();
      await sender.page.locator('input[type=file]').setInputFiles(file);
      const link = await sessionLink(sender.page);
      const linkAt = Date.now();
      const readyAt = await mark(sender.page, 'ready');
      const senderHeap = await stopSenderHeap();
      await sender.context.close(); // the sender is gone

      const receiver = await device(browser, false);
      failures.push(countFailures(receiver.page));
      await receiver.page.goto('/');
      await throttle(receiver.page, MOBILE);
      const stopHeap = await heapSampler(receiver.page);
      const openAt = Date.now();
      await receiver.page.goto(link);
      await expect(receiver.page.getByRole('heading', { name: /ready to download/ })).toBeVisible();
      const listedAt = Date.now();
      const { saved, preparedAt: savedAt } = await downloadShared(receiver.page);
      const verified = sha256(saved.bytes) === fileHash(file);
      record({
        scenario: 'offline',
        sizeBytes: size,
        network: 'mobile',
        stages: {
          link: linkAt - selectAt,
          upload: readyAt - selectAt,
          open: listedAt - openAt,
          download: savedAt - listedAt,
        },
        totalMs: readyAt - selectAt + (savedAt - openAt),
        throughputMBps: size / MB / ((readyAt - selectAt + (savedAt - listedAt)) / 1000),
        failedRequests: failures.reduce((sum, f) => sum + f(), 0),
        peakJsHeapMB: { sender: senderHeap, receiver: await stopHeap() },
        verified,
      });
      expect(verified).toBe(true);
      await receiver.context.close();
    });
  }
});
