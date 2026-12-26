/**
 * Delivery when the sender is gone: sending stores an encrypted copy, and
 * once the page says the files are ready, the sender can close the browser or
 * switch the phone off — the recipient still gets byte-identical files from
 * the same link. An upload that hasn't finished is never presented as ready;
 * it rides out a lost connection, and after the app was killed it continues
 * where it stopped. Expired copies can't be downloaded and their data is gone.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { storagePrefixFor } from '../src/server/shares/shareService';
import { fileHash, HTTP_SIGNALING_BASE, makeFile, newDevice, sha256, SHORT_BASE } from './helpers';

const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const CLIPBOARD = { permissions: ['clipboard-read', 'clipboard-write'] };
const SHORT_STORAGE = 'test-results/e2e-storage/short';

async function copiedLink(page: Page): Promise<string> {
  await page.getByTestId('copy-link').click();
  await expect(page.getByTestId('copy-link')).toHaveText(/Link copied/);
  return page.evaluate(() => navigator.clipboard.readText());
}

/** The stored copy behind a session link: `/s/<id>#<key>`. */
function storedCopyUrl(link: string): string {
  const url = new URL(link);
  const [id, key] = url.hash.slice(1).split('.');
  return `${url.origin}/s/${id}#${key}`;
}

async function network(context: BrowserContext, page: Page, conditions: object) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
    ...conditions,
  });
  return cdp;
}

/**
 * Downloads the single file of a stored copy page. Browsers save only right after a tap, so
 * a file that took longer to decrypt waits for one more ("Save file").
 */
async function downloadStored(page: Page, name: RegExp) {
  const download = page.waitForEvent('download', { timeout: 120_000 });
  await page.getByRole('button', { name: /^Download / }).click();
  const save = page.getByRole('button', { name });
  const first = await Promise.race([
    download.then(() => 'download' as const),
    save.waitFor({ timeout: 120_000 }).then(() => 'save' as const),
  ]);
  if (first === 'save') await save.click();
  const file = await download;
  return { name: file.suggestedFilename(), bytes: readFileSync((await file.path())!) };
}

test.describe('Delivery after the sender has gone', () => {
  test('scenario 1 — ready, sender gone completely, recipient on another device downloads', async ({
    browser,
  }) => {
    const phone = await newDevice(browser, { ...PHONE, ...CLIPBOARD });
    const file = makeFile('Фотографии од одморот.zip', 3_200_000);
    await phone.page.goto('/send');
    await phone.page.locator('input[type=file]').setInputFiles(file);
    // While it uploads, the page asks to stay; "you can turn off your phone" comes only after.
    await expect(phone.page.getByTestId('copy-status')).toBeVisible();
    await expect(phone.page.getByText('File ready')).toBeVisible({ timeout: 30_000 });
    await expect(
      phone.page.getByText(/You can close preprati\. or turn off your phone/),
    ).toBeVisible();
    // Copied once ready: what the copy message says depends on the state at the tap.
    const link = await copiedLink(phone.page);
    await expect(
      phone.page.getByText(/Anyone with this link can download the files until/),
    ).toBeVisible();
    await phone.context.close(); // the sender is gone: no page, no signaling, nothing

    const laptop = await newDevice(browser);
    const keyRequests: string[] = [];
    const key = new URL(link).hash.slice(1).split('.')[1]!;
    laptop.page.on('request', (r) => {
      if (r.url().includes(key) || JSON.stringify(r.headers()).includes(key))
        keyRequests.push(r.url());
    });
    await laptop.page.goto(link);
    await expect(
      laptop.page.getByRole('heading', { name: '1 file ready to download' }),
    ).toBeVisible({
      timeout: 30_000,
    });
    const saved = await downloadStored(laptop.page, /^Save .*Фотографии/);
    expect(saved.name).toBe(path.basename(file)); // the original name, Cyrillic and spaces intact
    expect(saved.bytes.byteLength).toBe(3_200_000);
    expect(sha256(saved.bytes)).toBe(fileHash(file));
    // The key in the link's fragment never left the recipient's browser either.
    expect(keyRequests).toEqual([]);
    expect(laptop.problems).toEqual([]);
    await laptop.context.close();
  });

  test('scenario 2 — a larger file, the sender’s phone dies after "ready", the recipient opens the link later', async ({
    browser,
  }) => {
    test.setTimeout(150_000);
    // Like production: HTTP signaling, where a phone that just dies leaves its session on the
    // server until it's noticed missing (150 s) — the link must not wait for that.
    const phone = await newDevice(browser, {
      ...PHONE,
      ...CLIPBOARD,
      baseURL: HTTP_SIGNALING_BASE,
    });
    const file = makeFile('lecture.mp4', 40_000_000);
    await phone.page.goto('/send');
    await phone.page.locator('input[type=file]').setInputFiles(file);
    const link = await copiedLink(phone.page);
    await expect(phone.page.getByText('File ready')).toBeVisible({ timeout: 90_000 });
    // Power off: the page dies without saying goodbye (no unload, no beacon).
    const cdp = await phone.context.newCDPSession(phone.page);
    const crashed = phone.page.waitForEvent('crash');
    void cdp.send('Page.crash').catch(() => undefined); // a crashed page never answers
    await crashed;
    await new Promise((resolve) => setTimeout(resolve, 5_000)); // a while later…

    const laptop = await newDevice(browser, { baseURL: HTTP_SIGNALING_BASE });
    const started = Date.now();
    await laptop.page.goto(link);
    await expect(
      laptop.page.getByRole('heading', { name: '1 file ready to download' }),
    ).toBeVisible({
      timeout: 40_000,
    });
    // It took the stored copy once the dead session gave nothing, not after minutes.
    expect(Date.now() - started).toBeLessThan(30_000);
    const saved = await downloadStored(laptop.page, /^Save .*lecture/);
    expect(saved.bytes.byteLength).toBe(40_000_000);
    expect(sha256(saved.bytes)).toBe(fileHash(file));
    expect(laptop.problems).toEqual([]);
    await laptop.context.close();
    await phone.context.close();
  });

  test('scenario 3 — the connection drops mid-upload: never "ready" before it is, then it finishes by itself', async ({
    browser,
  }) => {
    test.setTimeout(150_000);
    const phone = await newDevice(browser, { ...PHONE, ...CLIPBOARD });
    const file = makeFile('scan.pdf', 8_000_000);
    let chunkUploads = 0;
    phone.page.on('requestfinished', async (request) => {
      if (request.method() === 'PUT' && /\/chunks\//.test(request.url())) {
        const response = await request.response();
        if (response?.ok()) chunkUploads++;
      }
    });
    await phone.page.goto('/send');
    const cdp = await network(phone.context, phone.page, { uploadThroughput: 1_000_000 });
    await phone.page.locator('input[type=file]').setInputFiles(file);
    const link = await copiedLink(phone.page);
    await expect.poll(() => chunkUploads, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);

    // Mobile data drops out.
    await cdp.send('Network.emulateNetworkConditions', {
      offline: true,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
    await expect(
      phone.page.getByText(/Waiting for the internet — it continues by itself/),
    ).toBeVisible({
      timeout: 30_000,
    });
    await expect(phone.page.getByText('File ready')).toHaveCount(0);
    await expect(phone.page.getByText(/turn off your phone/)).toHaveCount(0);

    // Someone opens the files meanwhile: they're told to wait, not given anything.
    const laptop = await newDevice(browser);
    await laptop.page.goto(storedCopyUrl(link));
    await expect(laptop.page.getByRole('heading', { name: 'Almost there' })).toBeVisible();
    await expect(laptop.page.getByText(/still sending these files/)).toBeVisible();

    // The connection is back: the upload carries on where it was (no fresh start).
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
    await expect(phone.page.getByText('File ready')).toBeVisible({ timeout: 60_000 });
    expect(chunkUploads).toBe(8); // 1 MiB chunks in the e2e setup: each stored exactly once

    // The waiting page opens the files on its own.
    await expect(
      laptop.page.getByRole('heading', { name: '1 file ready to download' }),
    ).toBeVisible({
      timeout: 30_000,
    });
    const saved = await downloadStored(laptop.page, /^Save .*scan/);
    expect(sha256(saved.bytes)).toBe(fileHash(file));
    expect(
      [...phone.problems, ...laptop.problems].filter(
        (p) => !/ERR_INTERNET_DISCONNECTED|Failed to load resource/.test(p),
      ),
    ).toEqual([]);
    await phone.context.close();
    await laptop.context.close();
  });

  test('scenario 3b — the app is killed mid-upload: it continues with the same link, sending only what was missing', async ({
    browser,
  }) => {
    test.setTimeout(150_000);
    const phone = await newDevice(browser, { ...PHONE, ...CLIPBOARD });
    const file = makeFile('thesis.pdf', 9_000_000);
    await phone.page.goto('/send');
    await network(phone.context, phone.page, { uploadThroughput: 1_000_000 });
    let stored = 0;
    phone.page.on('requestfinished', async (request) => {
      if (request.method() === 'PUT' && /\/chunks\//.test(request.url()))
        if ((await request.response())?.ok()) stored++;
    });
    await phone.page.locator('input[type=file]').setInputFiles(file);
    const link = await copiedLink(phone.page);
    await expect.poll(() => stored, { timeout: 30_000 }).toBeGreaterThanOrEqual(3);
    await phone.page.close(); // the app is swiped away mid-upload

    // Opened again later (same browser): it says sending didn't finish.
    const again = await phone.context.newPage();
    let resent = 0;
    again.on('requestfinished', (request) => {
      if (request.method() === 'PUT' && /\/chunks\//.test(request.url())) resent++;
    });
    await again.goto('/send');
    await expect(again.getByText('Sending didn’t finish')).toBeVisible();
    await expect(
      again.getByText(/Choose .*thesis\.pdf again to continue where it stopped/),
    ).toBeVisible();
    await again.locator('input[type=file]').setInputFiles(file);
    await expect(again.getByText('File ready')).toBeVisible({ timeout: 60_000 });
    // Only the missing chunks went up again (9 in all with 1 MiB chunks).
    expect(resent).toBeLessThanOrEqual(9 - 3);
    expect(resent).toBeGreaterThan(0);

    // The link sent before the app was killed works.
    await phone.context.close();
    const laptop = await newDevice(browser);
    await laptop.page.goto(link);
    await expect(
      laptop.page.getByRole('heading', { name: '1 file ready to download' }),
    ).toBeVisible({
      timeout: 30_000,
    });
    const saved = await downloadStored(laptop.page, /^Save .*thesis/);
    expect(sha256(saved.bytes)).toBe(fileHash(file));
    expect(laptop.problems).toEqual([]);
    await laptop.context.close();
  });

  test('scenario 5 — once expired, the files can’t be downloaded and their data is removed', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    // This server keeps copies for 8 s and cleans up every second.
    const phone = await newDevice(browser, { ...PHONE, ...CLIPBOARD, baseURL: SHORT_BASE });
    const file = makeFile('ticket.pdf', 600_000);
    await phone.page.goto('/send');
    await phone.page.locator('input[type=file]').setInputFiles(file);
    const link = await copiedLink(phone.page);
    await expect(phone.page.getByText('File ready')).toBeVisible({ timeout: 30_000 });
    const id = new URL(link).hash.slice(1).split('.')[0]!;
    const dataDir = path.join(SHORT_STORAGE, storagePrefixFor(id), 'data');
    const files = () => {
      try {
        return readdirSync(dataDir, { recursive: true }).filter((f) => String(f).endsWith('.bin'));
      } catch {
        return [];
      }
    };
    expect(files().length).toBeGreaterThan(0); // stored, encrypted
    await phone.context.close();

    await new Promise((resolve) => setTimeout(resolve, 10_000));
    const laptop = await newDevice(browser, { baseURL: SHORT_BASE });
    await laptop.page.goto(link);
    await expect(
      laptop.page.getByText('This share has expired and its files were removed.'),
    ).toBeVisible({ timeout: 30_000 });
    await expect(laptop.page.getByRole('button', { name: /^Download / })).toHaveCount(0);
    // The encrypted data is gone from storage (only the small "expired" record remains).
    await expect.poll(() => files().length, { timeout: 15_000 }).toBe(0);
    expect(laptop.problems).toEqual([]);
    await laptop.context.close();
  });

  test('the sender can delete the stored files: the link then works only while the page is open', async ({
    browser,
  }) => {
    const phone = await newDevice(browser, { ...PHONE, ...CLIPBOARD });
    const file = makeFile('draft.docx', 200_000);
    await phone.page.goto('/send');
    await phone.page.locator('input[type=file]').setInputFiles(file);
    const link = await copiedLink(phone.page);
    await expect(phone.page.getByText('File ready')).toBeVisible({ timeout: 30_000 });
    await phone.page.getByRole('button', { name: 'Delete from preprati. now' }).click();
    await expect(phone.page.getByText('File ready')).toHaveCount(0);
    // The page's link is a live one again, and says so.
    await expect(phone.page.getByText(/Keep this page open/)).toBeVisible();
    expect(new URL(await copiedLink(phone.page)).hash).toBe('');
    await expect(phone.page.getByText(/were deleted from preprati\./)).toBeVisible();
    await phone.context.close();

    const laptop = await newDevice(browser);
    await laptop.page.goto(storedCopyUrl(link));
    await expect(laptop.page.getByText('The sender deleted this share.')).toBeVisible();
    expect(laptop.problems).toEqual([]);
    await laptop.context.close();
  });
});
