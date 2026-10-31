/**
 * The startup intro on phones: the lockup must sit at the center of the
 * screen from the first frame it is painted, stay there while it draws
 * itself, and hand over to the header logo without jumping. Every animation
 * frame is sampled in the page (requestAnimationFrame), so a single frame in
 * the wrong place fails the test.
 */
import { expect, test, type Page } from '@playwright/test';
import { newDevice } from './helpers';

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
interface Sample {
  t: number;
  vw: number;
  vh: number;
  intro: Box | null;
  header: Box | null;
}

/** Records the intro lockup and the header logo on every frame, from the first one. */
function recordFrames() {
  const samples: Sample[] = [];
  (window as unknown as { __introFrames: Sample[] }).__introFrames = samples;
  const box = (selector: string): Box | null => {
    const element = document.querySelector(selector);
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    return { x: rect.x, y: rect.y, w: rect.width, h: rect.height };
  };
  const start = performance.now();
  const tick = () => {
    samples.push({
      t: performance.now() - start,
      vw: window.innerWidth,
      vh: window.innerHeight,
      intro: box('[data-testid="intro-lockup"]'),
      // Only the real logo (the placeholder under the intro is aria-hidden).
      header: box('header a > span:not([aria-hidden="true"])'),
    });
    if (performance.now() - start < 15_000) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

async function playIntro(page: Page, path = '/?intro'): Promise<Sample[]> {
  await page.goto(path);
  await expect(page.getByTestId('intro')).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.waitForTimeout(400); // let the header logo settle
  return page.evaluate(() => (window as unknown as { __introFrames: Sample[] }).__introFrames);
}

const center = (box: Box) => ({ x: box.x + box.w / 2, y: box.y + box.h / 2 });

/** Asserts the intro was centered on every frame and handed over without a jump. */
function expectCenteredIntro(samples: Sample[], label: string) {
  const intro = samples.filter((sample) => sample.intro && !sample.header);
  expect(intro.length, `${label}: intro frames recorded`).toBeGreaterThan(5);
  for (const sample of intro) {
    const c = center(sample.intro!);
    expect(Math.abs(c.x - sample.vw / 2), `${label}: x at ${sample.t.toFixed(0)} ms`).toBeLessThan(
      1,
    );
    expect(Math.abs(c.y - sample.vh / 2), `${label}: y at ${sample.t.toFixed(0)} ms`).toBeLessThan(
      1,
    );
  }
  // Hand-over: the header logo starts exactly where the intro lockup was.
  const handover = samples.findIndex((sample) => sample.header);
  expect(handover, `${label}: header logo appeared`).toBeGreaterThan(0);
  const before = samples[handover - 1]!.intro!;
  const after = samples[handover]!.header!;
  for (const key of ['x', 'y', 'w', 'h'] as const)
    expect(Math.abs(after[key] - before[key]), `${label}: hand-over ${key}`).toBeLessThan(2);
  // Then it only ever moves up towards the header (a jump back down would be a glitch; the
  // size of single steps depends on the frame rate, so it isn't checked).
  const flight = samples.slice(handover).map((sample) => center(sample.header!));
  for (let i = 1; i < flight.length; i++)
    expect(flight[i]!.y - flight[i - 1]!.y, `${label}: flight step ${i}`).toBeLessThan(2);
  // And ends in the header.
  expect(flight.at(-1)!.y, `${label}: logo in the header`).toBeLessThan(80);
}

const PHONES = [
  { name: 'small phone', width: 320, height: 568 },
  { name: 'phone', width: 360, height: 640 },
  { name: 'iPhone', width: 390, height: 664 },
  { name: 'tall phone', width: 390, height: 844 },
  { name: 'large phone', width: 430, height: 932 },
  { name: 'phone landscape', width: 844, height: 390 },
  { name: 'tablet', width: 768, height: 1024 },
];

test.describe('startup intro on phones', () => {
  for (const phone of PHONES) {
    test(`stays centered from the first frame: ${phone.name} ${phone.width}×${phone.height}`, async ({
      browser,
    }) => {
      const device = await newDevice(browser, {
        viewport: { width: phone.width, height: phone.height },
        isMobile: true,
        hasTouch: true,
        deviceScaleFactor: 3,
      });
      await device.context.addInitScript(recordFrames);
      expectCenteredIntro(await playIntro(device.page), phone.name);
      expect(device.problems).toEqual([]);
      await device.context.close();
    });
  }

  test('stays centered on a slow connection, after a refresh, and when opened again', async ({
    browser,
  }) => {
    const device = await newDevice(browser, {
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    await device.context.addInitScript(recordFrames);
    // Slow start: every script, style and font arrives late.
    await device.page.route('**/assets/**', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      await route.continue();
    });
    expectCenteredIntro(await playIntro(device.page), 'slow network');
    await device.page.unroute('**/assets/**');

    await device.page.reload();
    await expect(device.page.getByTestId('intro')).toHaveCount(0, { timeout: 15_000 });
    await device.page.waitForTimeout(400);
    expectCenteredIntro(
      await device.page.evaluate(
        () => (window as unknown as { __introFrames: Sample[] }).__introFrames,
      ),
      'refresh',
    );

    for (let round = 1; round <= 3; round++) {
      await device.page.goto('/send');
      await expect(device.page.getByRole('heading', { level: 1 })).toBeVisible();
      expectCenteredIntro(await playIntro(device.page), `opened again (${round})`);
    }
    expect(device.problems).toEqual([]);
    await device.context.close();
  });

  test('re-centers at once when the phone is turned', async ({ browser }) => {
    const device = await newDevice(browser, {
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    await device.context.addInitScript(recordFrames);
    await device.page.goto('/?intro');
    await expect(device.page.getByTestId('intro-lockup')).toBeVisible();
    await device.page.setViewportSize({ width: 844, height: 390 });
    await expect(device.page.getByTestId('intro')).toHaveCount(0, { timeout: 15_000 });
    await device.page.waitForTimeout(400);
    const samples = await device.page.evaluate(
      () => (window as unknown as { __introFrames: Sample[] }).__introFrames,
    );
    expect(samples.some((sample) => sample.intro && sample.vh === 844)).toBe(true);
    expect(samples.some((sample) => sample.intro && sample.vh === 390)).toBe(true);
    expectCenteredIntro(samples, 'portrait → landscape');
    expect(device.problems).toEqual([]);
    await device.context.close();
  });

  test('does not play on a direct link, and the page starts in place', async ({ browser }) => {
    const device = await newDevice(browser, {
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    await device.context.addInitScript(recordFrames);
    await device.page.goto('/send?intro');
    await expect(device.page.getByRole('heading', { level: 1 })).toBeVisible();
    await device.page.waitForTimeout(300);
    const samples = await device.page.evaluate(
      () => (window as unknown as { __introFrames: Sample[] }).__introFrames,
    );
    expect(samples.every((sample) => !sample.intro)).toBe(true);
    // The header logo never moves on a page without the intro.
    const headers = samples.filter((sample) => sample.header).map((sample) => sample.header!.y);
    expect(Math.max(...headers) - Math.min(...headers)).toBeLessThan(1);
    expect(device.problems).toEqual([]);
    await device.context.close();
  });
});
