import { expect, test } from '@playwright/test';
import { openApp, waitForFeature } from './helpers';

const COMMAND = { step: 'exportStep', iges: 'exportIges', stl: 'exportStl' } as const;
const EXTENSION = { step: 'step', iges: 'igs', stl: 'stl' } as const;

for (const format of ['step', 'iges', 'stl'] as const) for (const stage of ['rebuild', 'export'] as const) test(`${format} export waiting for ${stage} is cancelled when another part opens`, async ({ page }) => {
  const errors = await openApp(page);
  await page.getByRole('button', { name: /Mounting Bracket/ }).click();
  await waitForFeature(page, 'Fillet1');
  await page.evaluate(async ({ command, stage }) => {
    type W = { __parametric: import('../../src/app/app').App; started: boolean; releaseExport: () => void; pendingExport: Promise<void>; downloads: string[] };
    const w = window as unknown as W, app = w.__parametric;
    await app.whenBuilt();
    const gate = new Promise<void>((r) => { w.releaseExport = r; });
    w.downloads = [];
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { if (this.download) w.downloads.push(this.download); click.call(this); };
    if (stage === 'rebuild') {
      const built = app.whenBuilt.bind(app);
      let first = true;
      app.whenBuilt = async () => { await built(); if (first) { first = false; w.started = true; await gate; } };
    } else {
      const exportFile = app.kernel.exportFile.bind(app.kernel);
      app.kernel.exportFile = async (...args) => { const data = await exportFile(...args); w.started = true; await gate; return data; };
    }
    w.pendingExport = Promise.resolve(app.commands.get(command)!.run());
  }, { command: COMMAND[format], stage });
  await page.waitForFunction(() => (window as unknown as { started: boolean }).started);
  const downloads = await page.evaluate(async () => {
    type W = { __parametric: import('../../src/app/app').App; releaseExport: () => void; pendingExport: Promise<void>; downloads: string[] };
    const w = window as unknown as W, app = w.__parametric;
    const next = structuredClone(app.store.doc);
    next.name = 'Replacement';
    const f = next.features.find((f) => f.id === 'f1');
    if (f?.type === 'extrude') f.depth = 80;
    app.loadDocument(next, null);
    await app.whenBuilt();
    w.releaseExport();
    await w.pendingExport;
    return w.downloads;
  });
  expect(downloads).toEqual([]);
  const downloaded = page.waitForEvent('download');
  await page.evaluate((command) => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.commands.run(command), COMMAND[format]);
  expect((await downloaded).suggestedFilename()).toBe(`Replacement.${EXTENSION[format]}`);
  expect(errors).toEqual([]);
});

for (const format of ['step', 'iges', 'stl'] as const) test(`${format} export while editing a sketch has the whole part, not the rolled-back one`, async ({ page }) => {
  const errors = await openApp(page);
  await page.getByRole('button', { name: /Mounting Bracket/ }).click();
  await waitForFeature(page, 'Fillet1');
  const exported = () => page.evaluate(async (command) => {
    const app = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
    const click = HTMLAnchorElement.prototype.click;
    let url = '';
    HTMLAnchorElement.prototype.click = function () { url = this.href; };
    try {
      await app.commands.get(command)!.run();
    } finally {
      HTMLAnchorElement.prototype.click = click;
    }
    return url ? (await (await fetch(url)).arrayBuffer()).byteLength : 0;
  }, COMMAND[format]);
  const whole = await exported();
  expect(whole).toBeGreaterThan(0);
  // Sketch2 places the holes: editing it rolls the model back to before them.
  await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.editSketch('s2'));
  await expect(page.locator('.loading-kernel')).toHaveCount(0);
  expect(await exported()).toBe(whole);
  expect(errors).toEqual([]);
});

test('export while editing a feature says to finish it instead of exporting the rolled-back part', async ({ page }) => {
  const errors = await openApp(page);
  await page.getByRole('button', { name: /Mounting Bracket/ }).click();
  await waitForFeature(page, 'Fillet1');
  await page.evaluate(() => {
    const app = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
    app.selection.set([{ kind: 'feature', id: 'f2' }]);
    app.commands.run('editFeature');
  });
  await expect(page.locator('.pm')).toBeVisible();
  const downloads: string[] = [];
  page.on('download', (d) => downloads.push(d.suggestedFilename()));
  await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.commands.get('exportStl')!.run());
  await expect(page.getByRole('region', { name: 'Notifications' })).toContainText('before exporting');
  expect(downloads).toEqual([]);
  expect(errors).toEqual([]);
});

test('an export of a rolled-back part says the features below the rollback bar are left out', async ({ page }) => {
  const errors = await openApp(page);
  await page.getByRole('button', { name: /Mounting Bracket/ }).click();
  await waitForFeature(page, 'Fillet1');
  const downloads: string[] = [];
  page.on('download', (d) => downloads.push(d.suggestedFilename()));
  const toasts = page.getByRole('region', { name: 'Notifications' });
  await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.commands.get('exportStl')!.run());
  await expect.poll(() => downloads.length).toBe(1);
  await expect(page.getByText(/is rolled back/)).toHaveCount(0);
  const count = await page.evaluate(() => {
    const app = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
    app.store.change('Roll back', (d) => { d.rollback = 2; });
    return app.store.doc.features.length - 2;
  });
  await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.commands.get('exportStep')!.run());
  await expect.poll(() => downloads.length).toBe(2);
  await expect(toasts).toContainText(`the ${count} features below the rollback bar are not in the exported file`);
  expect(errors).toEqual([]);
});
