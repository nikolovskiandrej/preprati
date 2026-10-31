// NAT lab device for offline delivery: the sender (device A) sends a file from
// its network, waits until the page says it is ready, hands the link over and
// shuts its browser down; the recipient (device B, on another network) opens
// the link only then and downloads the stored copy. See lab.sh, scenario 10.
//
//   node offline.mjs <sender|recipient> <app url> <tag> [payload MB]
//
// Files are exchanged through <dir> (LAB_DIR, default /tmp: the lab's shared
// results directory inside the container): link-<tag>, sha-<tag>, gone-<tag>.
// (evaluate callbacks run in the page, where `navigator` is the browser's)
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const { chromium } = await import(`${process.env.PROJECT}/node_modules/playwright-core/index.mjs`);
const [role, base, tag, payloadMb = '8'] = process.argv.slice(2);
const dir = process.env.LAB_DIR ?? '/tmp';
const started = Date.now();
const result = { role, tag, outcome: 'unknown', events: [] };
const mark = (event) =>
  result.events.push(`${((Date.now() - started) / 1000).toFixed(1)}s ${event}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitForFile = async (file, ms) => {
  for (let waited = 0; waited < ms && !existsSync(file); waited += 200) await sleep(200);
  return existsSync(file);
};

const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN,
  headless: true,
  args: [
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--disable-crash-reporter',
    `--unsafely-treat-insecure-origin-as-secure=${base}`,
  ],
});
const context = await browser.newContext({
  acceptDownloads: true,
  permissions: ['clipboard-read', 'clipboard-write'],
});
const page = await context.newPage();

try {
  if (role === 'sender') {
    const payload = randomBytes(Number(payloadMb) * 1_000_000);
    const file = `${dir}/offline-${tag}.bin`;
    writeFileSync(file, payload);
    writeFileSync(`${dir}/sha-${tag}`, createHash('sha256').update(payload).digest('hex'));
    await page.goto(`${base}/send`);
    await page.locator('input[type=file]').setInputFiles(file);
    await page.getByTestId('copy-link').click({ timeout: 30_000 });
    const link = await page.evaluate(() => navigator.clipboard.readText());
    mark('link shown');
    await page.getByText('File ready').waitFor({ timeout: 120_000 });
    mark('page says: File ready');
    writeFileSync(`${dir}/link-${tag}`, link);
    await browser.close(); // gone: no page, no signaling
    writeFileSync(`${dir}/gone-${tag}`, '');
    mark('browser closed');
    result.outcome = 'sent';
  } else {
    if (!(await waitForFile(`${dir}/gone-${tag}`, 180_000))) throw new Error('no sender');
    const link = readFileSync(`${dir}/link-${tag}`, 'utf8');
    mark('sender gone; opening the link');
    await page.goto(link);
    await page.getByRole('heading', { name: /ready to download/ }).waitFor({ timeout: 60_000 });
    mark('files listed');
    const download = page.waitForEvent('download', { timeout: 120_000 });
    await page
      .getByRole('button', { name: /^Download / })
      .first()
      .click();
    const save = page.getByRole('button', { name: /^Save / }).first();
    const first = await Promise.race([
      download.then(() => 'download'),
      save.waitFor({ timeout: 120_000 }).then(() => 'save'),
    ]);
    if (first === 'save') await save.click();
    const saved = readFileSync(await (await download).path());
    const expected = readFileSync(`${dir}/sha-${tag}`, 'utf8');
    const actual = createHash('sha256').update(saved).digest('hex');
    mark(`downloaded ${saved.byteLength} bytes`);
    result.outcome = actual === expected ? 'received, identical' : 'received, DIFFERENT';
  }
} catch (error) {
  result.outcome = `error: ${String(error).split('\n')[0]}`;
} finally {
  result.events.push(`total ${((Date.now() - started) / 1000).toFixed(1)}s`);
  writeFileSync(`${dir}/offline-result-${tag}-${role}.json`, JSON.stringify(result, null, 2));
  await browser.close().catch(() => undefined);
}
