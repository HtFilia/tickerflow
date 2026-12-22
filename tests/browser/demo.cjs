// Drives the demo in Chromium against a running server (TICKERFLOW_DEMO_URL, port 18030 by default).
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const base = process.env.TICKERFLOW_DEMO_URL ?? 'http://127.0.0.1:18030';
const out = process.env.DEMO_CHECK_OUTPUT;

async function checkLayout(browser, width) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/demo`);
  const reach = (state) => page.waitForFunction((expected) => document.body.dataset.state === expected, state);
  const ready = () => reach('ready');
  const press = (name) => page.getByRole('button', { name, exact: true }).click();
  const shown = (id) => page.locator(id).innerText();
  const counts = async () => Promise.all(['#inputCount', '#quarantinedCount', '#acceptedCount', '#queryCount', '#barCount'].map(async (id) => Number(await shown(id))));
  await ready();

  // Opens on the first row set aside and on the bar that lost it.
  assert.deepEqual(await counts(), [8, 2, 6, 4, 3]);
  assert.equal(await shown('#reason-title'), 'Row 2 is set aside');
  assert((await shown('#selectedReason')).includes('same time and symbol'));
  assert.equal(await page.locator('#inputRows .quarantined').count(), 2);
  assert((await shown('#barDetails')).includes('Rows 2 and 3 also belong here'));
  await page.getByRole('button', { name: 'Row 4', exact: true }).focus();
  await page.keyboard.press('Enter');
  assert.equal(await shown('#reason-title'), 'Row 4 is stored');
  await press('run it again and compare');
  await page.locator('#repeatStatus').getByText('Same rows, same decisions, same bars.').waitFor();

  // Each planted error is marked where it is.
  const faults = (row) => page.locator(`#inputRows [data-row="${row}"] .fault`).allTextContents();
  await press('Impossible prices');
  await ready();
  assert.deepEqual(await faults(2), ['110', '105']);
  assert.deepEqual(await faults(3), ['NaN', 'Infinity']);
  assert.deepEqual(await faults(4), ['100', '99', '101', '100']);
  await page.locator('#inputRows [data-row="3"]').click();
  assert((await shown('#rowDetails')).includes('Infinity'));
  assert((await shown('#rowDetails')).includes('nothing'));
  await press('Wrong times and volumes');
  await ready();
  assert.deepEqual(await faults(3), ['2024-01-02T15:00:00Z']);
  assert.deepEqual(await faults(4), ['not-a-date']);
  assert.deepEqual(await faults(6), ['-5']);

  // A row a microsecond before the hour stays in the earlier bar.
  await press('Rows on the hour');
  await ready();
  assert.equal((await counts())[1], 0);
  await page.locator('#bars [data-bar="1"]').focus();
  await page.keyboard.press('Enter');
  assert.deepEqual(await page.locator('#contributors th').allTextContents(), ['2', '3', 'Bar']);
  const downloaded = page.waitForEvent('download');
  await press('Download the report (JSON)');
  const run = JSON.parse(fs.readFileSync(await (await downloaded).path(), 'utf8'));
  assert.deepEqual(run.bars[1].contributor_ids, [2, 3]);
  assert.equal(run.report.valid_rows, 6);

  await page.getByRole('radio', { name: 'MSFT' }).check();
  await page.getByRole('radio', { name: 'Day' }).check();
  await page.waitForFunction(() => document.querySelector('#barLabel').textContent === 'daily bar');
  assert.deepEqual((await counts()).slice(3), [1, 1]);
  await page.locator('#start').fill('2024-01-04T00:00');
  await reach('error');
  assert((await shown('#queryError')).includes('must come after'));
  assert(await page.locator('#downloadCsv').isDisabled());
  await page.locator('#start').fill('2024-01-02T00:00');
  await ready();
  assert.equal(await shown('#queryError'), '');

  assert(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)));
  assert.deepEqual(errors, []);
  if (out) await page.screenshot({ path: path.join(out, `tickerflow-${width}.png`), fullPage: true });
  await context.close();
  return { width, errors, result: 'passed' };
}

(async () => {
  if (out) fs.mkdirSync(out, { recursive: true });
  const browser = await chromium.launch();
  try {
    const results = await Promise.all([1440, 390, 320].map((width) => checkLayout(browser, width)));
    if (out) fs.writeFileSync(path.join(out, 'browser-results.json'), JSON.stringify(results, null, 2));
    console.log('TickerFlow: three layouts, marked errors, rows behind each bar, selection, replay and JSON export passed.');
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
