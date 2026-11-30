import { type Page, expect, test } from '@playwright/test';
import { openApp } from './helpers';

type Mock = { __files: Map<string, { text: string; modified?: number }>; __writeDelay: number };
type AppHandle = { store: { dirty: boolean; change(label: string, fn: (d: { variables: { name: string; expr: string }[] }) => void): void }; commands: { run(id: string): boolean } };

// A signed-in Puter stand-in with an in-memory file system (never a real account).
async function mockPuter(page: Page) {
  await page.route(/js\.puter\.com/, (r) => r.fulfill({ body: '', contentType: 'text/javascript' }));
  await page.addInitScript(() => {
    const files = new Map<string, { text: string; modified?: number }>();
    const w = window as unknown as Mock & { puter: unknown };
    w.__files = files;
    w.__writeDelay = 0;
    // Each save gets a new modified time (Puter's are in seconds; a counter keeps them apart here).
    let clock = 1_700_000_000;
    const item = (path: string) => {
      const f = files.get(path);
      if (f && !f.modified) f.modified = ++clock;
      return { name: path.split('/').pop()!, path, is_dir: false, modified: f?.modified ?? clock, size: f?.text.length ?? 0 };
    };
    w.puter = {
      env: 'web',
      auth: { isSignedIn: () => true, signIn: async () => true, signOut: async () => {}, getUser: async () => ({ username: 'tester', uuid: 'u1' }) },
      fs: {
        async write(path: string, data: Blob | string, opts?: { overwrite?: boolean; dedupeName?: boolean }) {
          const text = typeof data === 'string' ? data : await data.text();
          if (w.__writeDelay) await new Promise((r) => setTimeout(r, w.__writeDelay));
          let p = path.startsWith('/') ? path : `/tester/AppData/parametric/${path}`;
          if (files.has(p) && opts?.overwrite === false) {
            if (!opts.dedupeName) throw { code: 'item_with_same_name_exists', message: 'An item with that name already exists.' };
            const m = /^(.*?)(\.[^./]*)?$/.exec(p)!;
            for (let n = 1; files.has(p); n++) p = `${m[1]} (${n})${m[2] ?? ''}`;
          }
          files.set(p, { text, modified: ++clock });
          return item(p);
        },
        async read(path: string) { const f = files.get(path); if (!f) throw { code: 'subject_does_not_exist', message: 'Not found' }; return new Blob([f.text]); },
        async readdir(path: string) { const pre = `/tester/AppData/parametric/${path}/`; return [...files.keys()].filter((k) => k.startsWith(pre)).map(item); },
        async delete(path: string) { if (path.includes('Locked')) throw { message: 'Permission denied' }; files.delete(path); },
        async move(path: string, to: string, opts?: { newName?: string; dedupeName?: boolean }) {
          if (path.includes('Locked')) throw { message: 'Permission denied' };
          const f = files.get(path);
          if (!f) throw { code: 'subject_does_not_exist', message: 'Not found' };
          let np = `${to.replace(/^~/, '/tester')}/${opts?.newName ?? path.split('/').pop()}`;
          for (let n = 1; files.has(np) && opts?.dedupeName; n++) np = np.replace(/( \(\d+\))?(\.[^./]*)?$/, ` (${n})$2`);
          files.delete(path);
          files.set(np, f);
          return item(np);
        },
        async rename(path: string, name: string) {
          const np = path.replace(/[^/]+$/, name);
          // As Puter's rename answers (its writes and moves say item_with_same_name_exists).
          if (np !== path && files.has(np)) throw { code: 'conflict', message: `An entry named \`${name}\` already exists` };
          files.set(np, files.get(path)!); files.delete(path); return item(np);
        },
        async stat(path: string) { if (!files.has(path)) throw { code: 'subject_does_not_exist', message: 'Not found' }; return item(path); },
        async mkdir() { return {}; },
        async listShared() { return { items: [] }; },
      },
      kv: { get: async () => undefined, set: async () => true, del: async () => true },
      ui: {
        // Puter's save dialog; the test decides what it answers.
        showSaveFilePicker(data: Blob, name: string) {
          const answer = (async () => {
            const path = await (w as unknown as { __savePick: (name: string) => Promise<string | undefined> }).__savePick(name);
            if (!path) return undefined;
            files.set(path, { text: await data.text(), modified: ++clock });
            return item(path);
          })();
          const cancelled = new Error('cancelled');
          const pick = answer.then((v) => v ?? Promise.reject(cancelled));
          return Object.assign(pick, { undefinedOnCancel: pick.catch((error) => {
            if (error === cancelled) return undefined;
            throw error;
          }) });
        },
      },
    };
  });
}

// File bytes for Playwright, which wants a Node Buffer (the project has no Node types).
const bytes = (s: string) => (globalThis as unknown as { Buffer: { from(s: string): never } }).Buffer.from(s);

const app = (page: Page) => page.waitForFunction(() => (window as unknown as { __parametric?: unknown }).__parametric);

test('edits made while a save is in progress stay unsaved', async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(async () => {
    const w = window as unknown as Mock & { __parametric: AppHandle };
    const a = w.__parametric;
    a.store.change('A', (d) => { d.variables.push({ name: 'A', expr: '10' }); });
    w.__writeDelay = 800;
    a.commands.run('save');
    await new Promise((r) => setTimeout(r, 100));
    a.store.change('B', (d) => { d.variables.push({ name: 'B', expr: '20' }); });
  });
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText('Saved to Parts/Part1.parametric')).toBeVisible();
  // The file has A only, so the part must still read as edited.
  expect(await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.store.dirty)).toBe(true);
  await expect(page).toHaveTitle(/^\* Part1/);
  expect(errors).toEqual([]);
});

test('cancelling the Save As location saves nothing', async ({ page }) => {
  await mockPuter(page);
  await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => {
    const w = window as unknown as { __savePick: () => Promise<undefined>; __parametric: AppHandle };
    w.__savePick = async () => undefined;
    w.__parametric.store.change('A', (d) => { d.variables.push({ name: 'A', expr: '10' }); });
    w.__parametric.commands.run('saveAs');
  });
  // Puter's save dialog asks for the name: Parametric does not ask first.
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => [...(window as unknown as Mock).__files.keys()])).toEqual([]);
  await expect(page).toHaveTitle('* Part1 - Parametric');

  // Choosing a place saves there under the new name.
  await page.evaluate(() => {
    const w = window as unknown as { __savePick: (name: string) => Promise<string>; __parametric: AppHandle; suggested: string };
    w.__savePick = async (name) => { w.suggested = name; return '/tester/Documents/Bracket.parametric'; };
    w.__parametric.commands.run('saveAs');
  });
  await expect(page).toHaveTitle('Bracket - Parametric');
  // The dialog started from the part's name.
  expect(await page.evaluate(() => (window as unknown as { suggested: string }).suggested)).toBe('Part1.parametric');
  await expect(page.getByRole('dialog', { name: 'Save As' })).toHaveCount(0);
  const files = await page.evaluate(() => [...(window as unknown as Mock).__files.entries()].map(([k, v]) => [k, JSON.parse(v.text).variables[0].name]));
  expect(files).toEqual([['/tester/Documents/Bracket.parametric', 'A']]);
  // And is the recent part to open again.
  const recent = await page.evaluate(() => JSON.parse(localStorage.getItem('parametric:recent') || '[]'));
  expect(recent[0]).toMatchObject({ name: 'Bracket', location: { type: 'cloud', path: '/tester/Documents/Bracket.parametric' } });
});

for (const existing of [false, true]) test(`cloud Save As finishes the ${existing ? 'existing' : 'new'} sketch so discarding cannot restore its old part name`, async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await page.getByRole('treeitem', { name: 'Front Plane' }).click();
  await page.getByRole('tab', { name: 'Sketch' }).click();
  await page.locator('[data-cmd="sketch"]').first().click();
  await page.evaluate((existing) => {
    const w = window as unknown as { __parametric: import('../../src/app/app').App; __savePick: (name: string) => Promise<string> };
    w.__savePick = async () => '/tester/Documents/Saved sketch.parametric';
    w.__parametric.sketchEditor!.edit('Add circle', (sk) => {
      sk.entities.push({ id: 'pc', t: 'point', x: 0, y: 0 }, { id: 'circle', t: 'circle', c: 'pc', r: 10 });
    });
    if (existing) {
      const id = w.__parametric.sketchEditor!.sketchId;
      w.__parametric.exitSketch(true);
      w.__parametric.editSketch(id);
      w.__parametric.sketchEditor!.edit('Resize circle', (sk) => {
        const c = sk.entities.find((e) => e.id === 'circle')!;
        if (c.t === 'circle') c.r = 20;
      });
    }
    w.__parametric.commands.run('saveAs');
  }, existing);
  await expect(page).toHaveTitle('Saved sketch - Parametric');
  // A stale session used to remain available, restoring the pre-save part.
  const discard = page.getByRole('button', { name: 'Discard sketch changes', exact: true });
  if (await discard.isVisible()) {
    await discard.click();
    await page.getByRole('dialog', { name: 'Discard changes?', exact: true }).getByRole('button', { name: 'Discard changes', exact: true }).click();
  }
  const state = await page.evaluate(() => {
    const w = window as unknown as Mock & { __parametric: import('../../src/app/app').App };
    const app = w.__parametric;
    return { name: app.store.doc.name, features: app.store.doc.features, inSketch: app.inSketch, dirty: app.store.dirty, saved: JSON.parse(w.__files.get('/tester/Documents/Saved sketch.parametric')!.text) };
  });
  expect(state.name).toBe('Saved sketch');
  expect(state.inSketch).toBe(false);
  expect(state.features).toEqual(state.saved.features);
  expect(state.features).toHaveLength(1);
  expect(state.dirty).toBe(false);
  expect(errors).toEqual([]);
});

test('cancelling cloud Save As preserves sketch geometry and allows saving it on retry', async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await page.getByRole('treeitem', { name: 'Front Plane' }).click();
  await page.getByRole('tab', { name: 'Sketch' }).click();
  await page.locator('[data-cmd="sketch"]').first().click();
  await page.evaluate(() => {
    const w = window as unknown as { __parametric: import('../../src/app/app').App; __savePick: () => Promise<undefined> };
    w.__savePick = async () => undefined;
    w.__parametric.sketchEditor!.edit('Add circle', (sk) => {
      sk.entities.push({ id: 'pc', t: 'point', x: 0, y: 0 }, { id: 'circle', t: 'circle', c: 'pc', r: 10 });
    });
    w.__parametric.commands.run('saveAs');
  });
  await page.waitForFunction(() => !(window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.inSketch);
  await page.waitForTimeout(300);
  const cancelled = await page.evaluate(() => {
    const w = window as unknown as Mock & { __parametric: import('../../src/app/app').App };
    const a = w.__parametric;
    return { name: a.store.doc.name, features: a.store.doc.features, dirty: a.store.dirty, location: a.location, files: w.__files.size };
  });
  expect(cancelled).toMatchObject({ name: 'Part1', dirty: true, location: null, files: 0 });
  expect(cancelled.features).toHaveLength(1);
  await page.evaluate(() => {
    const w = window as unknown as { __parametric: AppHandle; __savePick: (name: string) => Promise<string> };
    w.__savePick = async () => '/tester/Documents/Saved sketch.parametric';
    w.__parametric.commands.run('saveAs');
  });
  await expect(page).toHaveTitle('Saved sketch - Parametric');
  const saved = await page.evaluate(() => JSON.parse((window as unknown as Mock).__files.get('/tester/Documents/Saved sketch.parametric')!.text));
  expect(saved.features).toEqual(cancelled.features);
  expect(errors).toEqual([]);
});

test('a part saved under a name chosen in the Puter save dialog takes that name', async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => {
    const w = window as unknown as { __parametric: AppHandle; __savePick: (name: string) => Promise<string> };
    // The name is changed in Puter's dialog.
    w.__savePick = async () => '/tester/Documents/Gear v2.parametric';
    w.__parametric.commands.run('saveAs');
  });
  await expect(page).toHaveTitle('Gear v2 - Parametric');
  const recent = await page.evaluate(() => JSON.parse(localStorage.getItem('parametric:recent') || '[]'));
  expect(recent[0]).toMatchObject({ name: 'Gear v2', location: { type: 'cloud', path: '/tester/Documents/Gear v2.parametric' } });
  expect(errors).toEqual([]);
});

test('a file that is not a part is refused before asking to discard, and changes nothing', async ({ page }) => {
  await mockPuter(page);
  await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await expect(page).toHaveTitle('Part1 - Parametric');
  for (const [name, text] of [['empty.parametric', ''], ['notes.json', '{"hello": 1}'], ['cut.parametric', '{"format":"parametric-part","version":1,"feat'], ['fake.sldprt', 'not a SolidWorks part'.repeat(40)]]) {
    const chooser = page.waitForEvent('filechooser');
    await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('openDevice'));
    await (await chooser).setFiles({ name, mimeType: 'application/json', buffer: bytes(text) });
    await expect(page.getByRole('region', { name: 'Notifications' }).getByText(/Could not open the (part|SolidWorks file)/).first()).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page).toHaveTitle('Part1 - Parametric');
  }
  // With unsaved changes: still no question about them.
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.store.change('A', (d) => { d.variables.push({ name: 'A', expr: '1' }); }));
  for (const [name, message] of [['x.parametric', 'This file is not a valid part file.'], ['x.sldprt', 'This is not a SolidWorks part file.']]) {
    const chooser = page.waitForEvent('filechooser');
    await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('openDevice'));
    await (await chooser).setFiles({ name, mimeType: 'application/octet-stream', buffer: bytes('nope'.repeat(200)) });
    await expect(page.getByRole('region', { name: 'Notifications' }).getByText(message).first()).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  }
});

test('a recent part that no longer exists says so and leaves the recent list', async ({ page }) => {
  await mockPuter(page);
  await page.addInitScript(() => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('parametric:recent', JSON.stringify([
      { location: { type: 'cloud', path: '/tester/AppData/parametric/Parts/Gone.parametric' }, name: 'Gone', opened: 2 },
      { location: { type: 'local', id: 'part-missing' }, name: 'Vanished', opened: 1 },
    ]));
  });
  await openApp(page);
  const toasts = page.getByRole('region', { name: 'Notifications' });
  await page.getByRole('button', { name: /^Gone/ }).click();
  await expect(toasts.getByText('"Gone" no longer exists. It may have been moved or deleted.')).toBeVisible();
  // The start screen stays, without the missing part.
  await expect(page.getByRole('button', { name: /^Gone/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Vanished/ })).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: /^Vanished/ }).click();
  await expect(toasts.getByText('"Vanished" no longer exists. It may have been moved or deleted.')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('parametric:recent'))).toBe('[]');
});

test('unsaved work the user chose not to save is not offered for recovery later', async ({ page }) => {
  await mockPuter(page);
  await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.store.change('A', (d) => { d.variables.push({ name: 'A', expr: '1' }); }));
  // The recovery snapshot is written a few seconds after the last change.
  const recovery = () => page.evaluate(async (url) => (await import(url)).readRecovery(), '/src/platform/files.ts');
  await expect.poll(recovery, { timeout: 10_000 }).toContain('"name":"A"');
  const part = JSON.stringify({ format: 'parametric-part', version: 1, name: 'Other', units: 'MMGS', features: [] });
  const chooser = page.waitForEvent('filechooser');
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('openDevice'));
  await (await chooser).setFiles({ name: 'Other.parametric', mimeType: 'application/json', buffer: bytes(part) });
  await page.getByRole('dialog', { name: 'Save changes?' }).getByRole('button', { name: "Don't save" }).click();
  await expect(page).toHaveTitle(/Other - Parametric/);
  await expect.poll(recovery).toBeNull();
});

test('each tab keeps its own recovery copy, and only copies from closed tabs are offered', async ({ context }) => {
  type Doc = { name: string; variables: { name: string; expr: string }[] };
  const edit = (p: Page, name: string) => p.evaluate((n) => (window as unknown as { __parametric: { store: { change(l: string, fn: (d: Doc) => void): void } } }).__parametric.store.change('E', (d) => { d.name = n; d.variables.push({ name: 'X', expr: '1' }); }), name);
  const recovery = (p: Page) => p.evaluate(async (url) => (await import(url)).readRecovery(), '/src/platform/files.ts');
  const recover = (p: Page) => p.getByRole('dialog', { name: 'Recover unsaved work?' });
  const start = async () => {
    const p = await context.newPage();
    await mockPuter(p);
    await openApp(p);
    return p;
  };
  const a = await start();
  await a.getByRole('button', { name: /New part/ }).click();
  await edit(a, 'Alpha');
  await expect.poll(() => recovery(a), { timeout: 10_000 }).toContain('"name":"Alpha"');
  // Another tab opened meanwhile: Alpha is still open, so it is not offered.
  const b = await start();
  await expect(b.getByRole('button', { name: /New part/ })).toBeVisible();
  await expect(recover(b)).toHaveCount(0);
  await b.getByRole('button', { name: /New part/ }).click();
  await edit(b, 'Beta');
  await expect.poll(() => recovery(b), { timeout: 10_000 }).toContain('"name":"Beta"');
  expect(await recovery(a)).toContain('"name":"Alpha"');
  // Alpha's tab goes away: its work is offered; closing the question keeps it.
  await a.close();
  const c = await start();
  await expect(recover(c)).toContainText('"Alpha"');
  await c.keyboard.press('Escape');
  await c.reload();
  await expect(recover(c)).toContainText('"Alpha"');
  await recover(c).getByRole('button', { name: 'Discard' }).click();
  await expect(c.getByRole('button', { name: /New part/ })).toBeVisible();
  await c.reload();
  await expect(c.getByRole('button', { name: /New part/ })).toBeVisible();
  await expect(recover(c)).toHaveCount(0);
  expect(await recovery(b)).toContain('"name":"Beta"');
});

test('a cloud part renamed in another tab is saved under its new name, not again under the old one', async ({ context }) => {
  type W = Mock & { __parametric: import('../../src/app/app').App };
  const start = async () => {
    const p = await context.newPage();
    await mockPuter(p);
    await openApp(p);
    await app(p);
    return p;
  };
  const a = await start();
  await a.getByRole('button', { name: /New part/ }).click();
  await a.evaluate(() => { const p = (window as unknown as W).__parametric; p.store.change('X', (d) => { d.variables.push({ id: 'v1', name: 'X', expr: '1' }); }); p.commands.run('save'); });
  await expect(a).toHaveTitle('Part1 - Parametric');
  await expect.poll(() => a.evaluate(() => (window as unknown as W).__parametric.store.dirty)).toBe(false);
  const text = await a.evaluate(() => (window as unknown as W).__files.get('/tester/AppData/parametric/Parts/Part1.parametric')!.text);
  // The second tab opens the same file (each page has its own stand-in, so it gets a copy).
  const b = await start();
  await b.evaluate((t) => { (window as unknown as W).__files.set('/tester/AppData/parametric/Parts/Part1.parametric', { text: t }); }, text);
  await b.getByRole('button', { name: /Part1\.parametric/ }).click();
  await expect.poll(() => b.evaluate(() => (window as unknown as W).__parametric.location)).toEqual({ type: 'cloud', path: '/tester/AppData/parametric/Parts/Part1.parametric' });
  await a.evaluate(() => { void (window as unknown as W).__parametric.commands.get('rename')!.run(); });
  await a.getByRole('dialog', { name: 'Rename part' }).getByRole('textbox').fill('Renamed');
  await a.getByRole('button', { name: 'OK', exact: true }).click();
  // Nothing was changed in this tab: the part is still what its file holds.
  await expect(b).toHaveTitle('Renamed - Parametric');
  expect(await b.evaluate(() => (window as unknown as W).__parametric.store.dirty)).toBe(false);
  await b.evaluate(() => { (window as unknown as W).__files.delete('/tester/AppData/parametric/Parts/Part1.parametric'); (window as unknown as W).__parametric.commands.run('save'); });
  await expect.poll(() => b.evaluate(() => [...(window as unknown as W).__files.keys()])).toEqual(['/tester/AppData/parametric/Parts/Renamed.parametric']);
});

test('a cloud part renamed in Part Properties is saved under its new name, like Rename Part', async ({ page }) => {
  type W = Mock & { __parametric: import('../../src/app/app').App };
  await mockPuter(page);
  await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => { const p = (window as unknown as W).__parametric; p.store.change('X', (d) => { d.variables.push({ id: 'v1', name: 'X', expr: '1' }); }); p.commands.run('save'); });
  await expect.poll(() => page.evaluate(() => (window as unknown as W).__parametric.store.dirty)).toBe(false);
  await page.evaluate(() => { void (window as unknown as W).__parametric.commands.run('properties'); });
  const dialog = page.getByRole('dialog', { name: 'Part Properties' });
  await dialog.getByRole('textbox', { name: 'Part name' }).fill('Holder: v2');
  await dialog.getByRole('button', { name: 'OK', exact: true }).click();
  await expect(page).toHaveTitle(/Holder- v2 - Parametric/);
  await expect.poll(() => page.evaluate(() => (window as unknown as W).__parametric.location)).toEqual({ type: 'cloud', path: '/tester/AppData/parametric/Parts/Holder- v2.parametric' });
  await page.evaluate(() => (window as unknown as W).__parametric.commands.run('save'));
  await expect.poll(() => page.evaluate(() => [...(window as unknown as W).__files.keys()])).toEqual(['/tester/AppData/parametric/Parts/Holder- v2.parametric']);
});

test('a cloud part the assistant renames is saved under its new name, like Rename Part', async ({ page }) => {
  type W = Mock & { __parametric: import('../../src/app/app').App };
  await mockPuter(page);
  await page.addInitScript(() => {
    (window as unknown as { __assistantChat: unknown }).__assistantChat = async function* (messages: { role: string }[]) {
      if (messages.some((m) => m.role === 'assistant')) { yield { type: 'text', text: 'Renamed.' }; return; }
      yield { type: 'tool', id: 'c1', name: 'set_part', input: { name: 'Holder: v2' } };
    };
  });
  await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => { const p = (window as unknown as W).__parametric; p.store.change('X', (d) => { d.variables.push({ id: 'v1', name: 'X', expr: '1' }); }); p.commands.run('save'); });
  await expect.poll(() => page.evaluate(() => (window as unknown as W).__parametric.store.dirty)).toBe(false);
  const box = page.getByRole('textbox', { name: 'Message the assistant' });
  await box.fill('Call it Holder: v2');
  await box.press('Enter');
  await expect(page.getByText('Renamed.')).toBeVisible();
  await expect(page).toHaveTitle(/Holder- v2 - Parametric/);
  await expect.poll(() => page.evaluate(() => (window as unknown as W).__parametric.location)).toEqual({ type: 'cloud', path: '/tester/AppData/parametric/Parts/Holder- v2.parametric' });
  await page.evaluate(() => (window as unknown as W).__parametric.commands.run('save'));
  await expect.poll(() => page.evaluate(() => [...(window as unknown as W).__files.keys()])).toEqual(['/tester/AppData/parametric/Parts/Holder- v2.parametric']);
  // The rename is part of the message's one undo step.
  await expect(page.getByRole('button', { name: 'Undo changes' })).toBeVisible();
});

test('a pending recovery copy is written as soon as the tab is hidden', async ({ page }) => {
  await mockPuter(page);
  await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.store.change('A', (d) => { d.variables.push({ name: 'Hidden', expr: '1' }); }));
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  // Well before the usual few seconds after the last change.
  await expect.poll(() => page.evaluate(async (url) => (await import(url)).readRecovery(), '/src/platform/files.ts'), { timeout: 1500 }).toContain('"name":"Hidden"');
});

for (const how of ['closed', 'reloaded'] as const) test(`changes made just before the tab is ${how} are offered for recovery`, async ({ context }) => {
  const first = await context.newPage();
  await openApp(first);
  await first.getByRole('button', { name: /New part/ }).click();
  await app(first);
  // Closed or reloaded right away, before browser storage could be written.
  await first.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.store.change('A', (d) => { d.variables.push({ name: 'Last', expr: '1' }); }));
  let page = first;
  if (how === 'closed') {
    await first.close({ runBeforeUnload: false });
    page = await context.newPage();
    await openApp(page);
  } else {
    first.on('dialog', (d) => void d.accept());
    await first.reload();
  }
  const offer = page.getByRole('dialog', { name: 'Recover unsaved work?' });
  await offer.getByRole('button', { name: 'Restore' }).click();
  await expect(page).toHaveTitle('* Part1 - Parametric');
  expect(await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.store.doc.variables.map((v) => v.name))).toEqual(['Last']);
  // Restored, the closing tab's quick copy is gone too, and the copy is not offered again.
  const quickCopies = (p: typeof page) => p.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('parametric:recovery-unload:')));
  await expect.poll(() => quickCopies(page)).toEqual([]);
  await page.evaluate(() => { (window as unknown as { __parametric: AppHandle }).__parametric.store.dirty = false; });
  const next = await context.newPage();
  await openApp(next);
  await expect(next.getByRole('button', { name: /New part/ })).toBeVisible();
  await expect(next.getByRole('dialog', { name: 'Recover unsaved work?' })).toHaveCount(0);
});

test('the quick copy a closing tab keeps goes when it is discarded, or when its tab saves after all', async ({ context }) => {
  const quickCopies = (p: import('@playwright/test').Page) => p.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('parametric:recovery-unload:')));
  const first = await context.newPage();
  await mockPuter(first);
  await openApp(first);
  await first.getByRole('button', { name: /New part/ }).click();
  await app(first);
  await first.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.store.change('A', (d) => { d.variables.push({ name: 'Gone', expr: '1' }); }));
  // The tab is hidden and comes back (a page kept for Back, say), then saves.
  await first.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  expect(await quickCopies(first)).toHaveLength(1);
  await first.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('save'));
  await expect.poll(() => quickCopies(first)).toEqual([]);
  // Closed with changes, then discarded in the next tab.
  await first.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.store.change('B', (d) => { d.variables.push({ name: 'Again', expr: '1' }); }));
  await first.close({ runBeforeUnload: false });
  const next = await context.newPage();
  await mockPuter(next);
  await openApp(next);
  expect(await quickCopies(next)).toHaveLength(1);
  await next.getByRole('dialog', { name: 'Recover unsaved work?' }).getByRole('button', { name: 'Discard' }).click();
  await expect.poll(() => quickCopies(next)).toEqual([]);
});

test('unsaved work left by a closed tab is offered in one tab, not in every tab opened at the same time', async ({ context }) => {
  const first = await context.newPage();
  await openApp(first);
  await first.getByRole('button', { name: /New part/ }).click();
  await app(first);
  await first.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.store.change('A', (d) => { d.variables.push({ name: 'Left', expr: '1' }); }));
  await first.close({ runBeforeUnload: false });
  // A browser restoring its tabs opens several at once.
  const [a, b] = [await context.newPage(), await context.newPage()];
  await Promise.all([openApp(a), openApp(b)]);
  const offers = async () => (await a.getByRole('dialog', { name: 'Recover unsaved work?' }).count()) + (await b.getByRole('dialog', { name: 'Recover unsaved work?' }).count());
  await expect.poll(offers).toBe(1);
  // The other tab carries on to its start screen.
  const other = (await a.getByRole('dialog', { name: 'Recover unsaved work?' }).count()) ? b : a;
  await expect(other.getByRole('button', { name: /New part/ })).toBeVisible();
  expect(await offers()).toBe(1);
});

test('the start screen gives way to work started behind it, which an example then does not replace silently', async ({ page }) => {
  await mockPuter(page);
  await openApp(page);
  await app(page);
  const start = page.getByRole('dialog', { name: 'Parametric' });
  await expect(start).toBeVisible();
  // As the assistant or the ribbon would, with the start screen still showing.
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.store.change('A', (d) => { d.variables.push({ name: 'Work', expr: '1' }); }));
  await expect(start).toHaveCount(0);
  await expect(page).toHaveTitle('* Part1 - Parametric');
});

test('a view-only shared file that is not a part is refused before asking to discard', async ({ page }) => {
  await mockPuter(page);
  await page.addInitScript(() => {
    const w = window as unknown as Mock & { puter: { fs: { listShared(): Promise<unknown> } } };
    w.__files.set('/alice/Parts/Notes.parametric', { text: 'not a part' });
    w.puter.fs.listShared = async () => ({ items: [{ name: 'Notes.parametric', path: '/alice/Parts/Notes.parametric', owner: 'alice', mode: 'read' }] });
  });
  await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => {
    const a = (window as unknown as { __parametric: AppHandle }).__parametric;
    a.store.change('A', (d) => { d.variables.push({ name: 'A', expr: '1' }); });
    a.commands.run('open');
  });
  await page.getByRole('dialog', { name: 'Open' }).getByRole('button', { name: /^Notes/ }).click();
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText('This file is not a valid part file.')).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page).toHaveTitle('* Part1 - Parametric');
});

test('a save that fails offers to download a copy of the part', async ({ page }) => {
  await mockPuter(page);
  await page.addInitScript(() => {
    (window as unknown as { puter: { fs: { write(): Promise<never> } } }).puter.fs.write = async () => { throw new TypeError('Failed to fetch'); };
  });
  await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => {
    const a = (window as unknown as { __parametric: AppHandle }).__parametric;
    a.store.change('A', (d) => { d.variables.push({ name: 'Width', expr: '10' }); });
    a.commands.run('save');
  });
  const toasts = page.getByRole('region', { name: 'Notifications' });
  await expect(toasts.getByText('Puter could not be reached. Check your connection and try again.')).toBeVisible();
  const download = page.waitForEvent('download');
  await toasts.getByRole('button', { name: 'Download a copy' }).click();
  expect((await download).suggestedFilename()).toBe('Part1.parametric');
  await expect(page).toHaveTitle('* Part1 - Parametric');
});

test('after signing out, saving a cloud part asks to sign in instead of writing to the cloud', async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => {
    const a = (window as unknown as { __parametric: AppHandle }).__parametric;
    a.store.change('A', (d) => { d.variables.push({ name: 'Width', expr: '10' }); });
    a.commands.run('save');
  });
  await expect(page).toHaveTitle('Part1 - Parametric');
  await page.evaluate(() => {
    const w = window as unknown as Mock & { __parametric: AppHandle; puter: { auth: { isSignedIn(): boolean } } };
    w.puter.auth.isSignedIn = () => false;
    w.__files.clear();
    w.__parametric.store.change('B', (d) => { d.variables.push({ name: 'Height', expr: '20' }); });
    w.__parametric.commands.run('save');
  });
  const toasts = page.getByRole('region', { name: 'Notifications' });
  await expect(toasts.getByText(/Sign in to Puter to save this part to your cloud/)).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as Mock).__files.size)).toBe(0);
  await expect(page).toHaveTitle('* Part1 - Parametric');
  // The message suggests Save As to keep the part in this browser: it is offered.
  await toasts.getByRole('button', { name: 'Save As...' }).click();
  const ask = page.getByRole('dialog', { name: 'Save As' });
  await ask.getByRole('button', { name: 'OK', exact: true }).click();
  await expect(page).toHaveTitle('Part1 - Parametric');
  expect(await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.location?.type)).toBe('local');
  expect(await page.evaluate(() => (window as unknown as Mock).__files.size)).toBe(0);
  expect(errors).toEqual([]);
});

test('signing in with a part kept in this browser says Save As moves it to the cloud', async ({ page }) => {
  await mockPuter(page);
  await page.addInitScript(() => {
    const w = window as unknown as { puter: { auth: { isSignedIn(): boolean; signIn(): Promise<boolean> } }; signedIn: boolean };
    w.signedIn = false;
    w.puter.auth.isSignedIn = () => w.signedIn;
    w.puter.auth.signIn = async () => { w.signedIn = true; return true; };
  });
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('save'));
  await expect.poll(() => page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.location?.type)).toBe('local');
  await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.openTaskPane('files'));
  await expect(page.locator('.tp-body')).toContainText('Parts in this browser');
  await page.getByRole('button', { name: 'Account: not signed in' }).click();
  await page.getByRole('menuitem', { name: 'Sign in with Puter' }).click();
  const toasts = page.getByRole('region', { name: 'Notifications' });
  await expect(toasts).toContainText('"Part1" stays in this browser until you save it to the cloud with Save As.');
  // The Parts pane, open meanwhile, now lists the cloud parts too.
  await expect(page.locator('.tp-body')).toContainText('Your parts');
  await toasts.getByRole('button', { name: 'Save As...' }).click();
  await expect.poll(() => page.evaluate(() => [...(window as unknown as Mock).__files.keys()])).toEqual(['/tester/AppData/parametric/Parts/Part1.parametric']);
  expect(errors).toEqual([]);
});

test('a recent cloud part chosen while signed out offers to sign in, then opens', async ({ page }) => {
  await mockPuter(page);
  const path = '/tester/AppData/parametric/Parts/Bracket.parametric';
  await page.addInitScript((path) => {
    const w = window as unknown as Mock & { puter: { auth: { isSignedIn(): boolean; signIn(): Promise<boolean> } }; signedIn: boolean };
    w.signedIn = false;
    w.puter.auth.isSignedIn = () => w.signedIn;
    w.puter.auth.signIn = async () => { w.signedIn = true; return true; };
    w.__files.set(path, { text: JSON.stringify({ format: 'parametric-part', version: 1, name: 'Bracket', units: 'MMGS', features: [] }) });
    localStorage.setItem('parametric:recent', JSON.stringify([{ location: { type: 'cloud', path }, name: 'Bracket', opened: 1 }]));
  }, path);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /^Bracket/ }).click();
  const toasts = page.getByRole('region', { name: 'Notifications' });
  await expect(toasts).toContainText('Sign in to Puter to open parts saved in your cloud.');
  await toasts.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveTitle('Bracket - Parametric');
  expect(await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.location)).toEqual({ type: 'cloud', path });
  expect(errors).toEqual([]);
});

test('a cloud save that cannot reach Puter offers to keep the part in this browser', async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => {
    const w = window as unknown as { __parametric: AppHandle; puter: { fs: { write: () => Promise<unknown> } } };
    // Offline: puter.js rejects with the request that got no answer.
    w.puter.fs.write = async () => { throw { readyState: 4, status: 0, responseText: '' }; };
    w.__parametric.store.change('Work', (d) => { d.variables.push({ name: 'Offline', expr: '1' }); });
    w.__parametric.commands.run('save');
  });
  const toasts = page.getByRole('region', { name: 'Notifications' });
  await expect(toasts).toContainText('Puter could not be reached. Check your connection and try again.');
  await toasts.getByRole('button', { name: 'Save in this browser' }).click();
  await expect(page).toHaveTitle('Part1 - Parametric');
  await expect(toasts).toContainText('Saved in this browser.');
  expect(await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.location?.type)).toBe('local');
  const stored = await page.evaluate(async (url) => {
    const a = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
    return JSON.parse(await (await import(url)).loadText(a.location)).variables.map((v: { name: string }) => v.name);
  }, '/src/platform/files.ts');
  expect(stored).toEqual(['Offline']);
  expect(errors).toEqual([]);
});

test('the Parts pane says how many older parts it leaves out, and shows them all in Open', async ({ page }) => {
  await mockPuter(page);
  await page.addInitScript(() => {
    const files = (window as unknown as Mock).__files;
    for (let i = 1; i <= 53; i++) files.set(`/tester/AppData/parametric/Parts/P${i}.parametric`, { text: '{}', modified: 1_600_000_000 + i });
  });
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.openTaskPane('files'));
  const pane = page.locator('.tp-body');
  await expect(pane.getByRole('listitem')).toHaveCount(50);
  await pane.getByRole('button', { name: '3 more parts: show all in Open' }).click();
  await expect(page.getByRole('dialog', { name: 'Open' }).getByRole('listitem')).toHaveCount(53);
  expect(errors).toEqual([]);
});

test('Open says it is loading while a slow cloud listing is pending', async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => {
    const w = window as unknown as { puter: { fs: { readdir(path: string): Promise<unknown[]> } }; releaseList: () => void; __parametric: AppHandle };
    const gate = new Promise<void>((resolve) => { w.releaseList = resolve; });
    const readdir = w.puter.fs.readdir;
    w.puter.fs.readdir = async (path) => { await gate; return readdir(path); };
    w.__parametric.commands.run('open');
  });
  const loading = page.getByRole('region', { name: 'Notifications' }).getByText('Loading your parts...');
  await expect(loading).toBeVisible();
  await page.evaluate(() => (window as unknown as { releaseList: () => void }).releaseList());
  await expect(page.getByRole('dialog', { name: 'Open' })).toBeVisible();
  await expect(loading).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('closing the Puter desktop window asks about unsaved changes first', async ({ page }) => {
  await mockPuter(page);
  await page.addInitScript(() => {
    const w = window as unknown as { puter: { env: string; exit(): void; ui: { onWindowClose(fn: () => void): void } }; __close?: () => void; __exited: number };
    w.__exited = 0;
    w.puter.env = 'app';
    w.puter.exit = () => { w.__exited++; };
    w.puter.ui.onWindowClose = (fn) => { w.__close = fn; };
  });
  await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  type W = { __close: () => void; __exited: number; __parametric: AppHandle };
  const close = () => page.evaluate(() => { void (window as unknown as W).__close(); });
  const exited = () => page.evaluate(() => (window as unknown as W).__exited);
  await page.evaluate(() => (window as unknown as W).__parametric.store.change('A', (d) => { d.variables.push({ name: 'A', expr: '1' }); }));
  await close();
  const ask = page.getByRole('dialog', { name: 'Save changes?' });
  await ask.getByRole('button', { name: 'Cancel' }).click();
  expect(await exited()).toBe(0);
  await close();
  await ask.getByRole('button', { name: "Don't save" }).click();
  await expect.poll(exited).toBe(1);
});

test('the Puter desktop window is titled with the part and its unsaved changes', async ({ page }) => {
  await mockPuter(page);
  await page.addInitScript(() => {
    const w = window as unknown as { puter: { env: string; ui: { setWindowTitle(t: string): void } }; __titles: string[] };
    w.__titles = [];
    w.puter.env = 'app';
    w.puter.ui.setWindowTitle = (t) => { w.__titles.push(t); };
  });
  await openApp(page);
  await app(page);
  const titles = () => page.evaluate(() => (window as unknown as { __titles: string[] }).__titles);
  await expect.poll(async () => (await titles()).at(-1)).toBe('Part1 - Parametric');
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.store.change('A', (d) => { d.variables.push({ name: 'A', expr: '1' }); }));
  await expect.poll(async () => (await titles()).at(-1)).toBe('* Part1 - Parametric');
  // Told only when the title changes.
  const list = await titles();
  expect(list.filter((t, i) => t === list[i - 1])).toEqual([]);
});

test('parts are deleted from the Open dialog with a button, and stay listed when that fails', async ({ page }) => {
  await mockPuter(page);
  await page.addInitScript(() => {
    const files = (window as unknown as Mock).__files;
    for (const n of ['Bracket', 'Locked']) files.set(`/tester/AppData/parametric/Parts/${n}.parametric`, { text: JSON.stringify({ format: 'parametric-part', version: 1, name: n, units: 'MMGS', features: [] }) });
  });
  await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('open'));
  const dialog = page.getByRole('dialog', { name: 'Open' });
  await expect(dialog.getByRole('listitem')).toHaveCount(2);
  await dialog.getByRole('button', { name: 'Delete Bracket' }).click();
  await page.getByRole('dialog', { name: 'Delete part' }).getByRole('button', { name: 'Delete' }).click();
  await expect(dialog.getByRole('button', { name: /^Bracket/ })).toHaveCount(0);
  // As the question said, it went to the Puter Trash, where it can be restored from.
  expect(await page.evaluate(() => [...(window as unknown as Mock).__files.keys()])).toEqual(['/tester/AppData/parametric/Parts/Locked.parametric', '/tester/Trash/Bracket.parametric']);
  await dialog.getByRole('button', { name: 'Delete Locked' }).click();
  await page.getByRole('dialog', { name: 'Delete part' }).getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText('Permission denied')).toBeVisible();
  await expect(dialog.getByRole('button', { name: /^Locked/ })).toBeVisible();
});

test('parts of the same name all go to the Trash, a gone part counts as deleted, and none is deleted without a Trash', async ({ page }) => {
  await mockPuter(page);
  await page.addInitScript(() => {
    const files = (window as unknown as Mock).__files;
    const part = (n: string) => ({ text: JSON.stringify({ format: 'parametric-part', version: 1, name: n, units: 'MMGS', features: [] }) });
    files.set('/tester/AppData/parametric/Parts/Bracket.parametric', part('Bracket'));
    files.set('/tester/Trash/Bracket.parametric', part('Bracket'));
    files.set('/tester/AppData/parametric/Parts/Gone.parametric', part('Gone'));
    files.set('/tester/AppData/parametric/Parts/Kept.parametric', part('Kept'));
  });
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('open'));
  const dialog = page.getByRole('dialog', { name: 'Open' });
  const remove = async (name: string) => {
    await dialog.getByRole('button', { name: `Delete ${name}` }).click();
    await page.getByRole('dialog', { name: 'Delete part' }).getByRole('button', { name: 'Delete' }).click();
  };
  // One of that name is in the Trash already: Puter gives this one a free name.
  await remove('Bracket');
  await expect(dialog.getByRole('button', { name: /^Bracket/ })).toHaveCount(0);
  expect(await page.evaluate(() => [...(window as unknown as Mock).__files.keys()].filter((k) => k.startsWith('/tester/Trash/')).sort())).toEqual(['/tester/Trash/Bracket (1).parametric', '/tester/Trash/Bracket.parametric']);
  // Deleted elsewhere meanwhile: it leaves the list without an error.
  await page.evaluate(() => (window as unknown as Mock).__files.delete('/tester/AppData/parametric/Parts/Gone.parametric'));
  await remove('Gone');
  await expect(dialog.getByRole('button', { name: /^Gone/ })).toHaveCount(0);
  // Without a Trash the part is not deleted for good.
  await page.evaluate(() => {
    const w = window as unknown as Mock & { puter: { fs: { move: () => Promise<unknown> } } };
    w.puter.fs.move = async () => { throw { code: 'subject_does_not_exist', message: 'Not found' }; };
  });
  await remove('Kept');
  await expect(page.getByRole('region', { name: 'Notifications' })).toContainText('The part was not deleted: your Puter Trash could not be found.');
  await expect(dialog.getByRole('button', { name: /^Kept/ })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as Mock).__files.has('/tester/AppData/parametric/Parts/Kept.parametric'))).toBe(true);
  expect(errors).toEqual([]);
});

test('File New names the part after the parts already open, recent or kept here', async ({ page }) => {
  await mockPuter(page);
  await page.addInitScript(() => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('parametric:recent', JSON.stringify([{ location: { type: 'cloud', path: '/tester/AppData/parametric/Parts/Part2.parametric' }, name: 'Part2', opened: 1 }]));
    localStorage.setItem('parametric:local-parts', JSON.stringify([{ id: 'part-x', name: 'part3', modified: 1, size: 1 }]));
  });
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await expect(page).toHaveTitle('Part1 - Parametric');
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('new'));
  await expect(page).toHaveTitle('Part4 - Parametric');
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('new'));
  await expect(page).toHaveTitle('Part5 - Parametric');
  expect(errors).toEqual([]);
});

test('opening a part puts it first in the recent parts', async ({ page }) => {
  await mockPuter(page);
  await page.addInitScript(() => {
    const files = (window as unknown as Mock).__files;
    for (const n of ['Bracket', 'Gear']) files.set(`/tester/AppData/parametric/Parts/${n}.parametric`, { text: JSON.stringify({ format: 'parametric-part', version: 1, name: n, units: 'MMGS', features: [] }) });
  });
  await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  const recent = () => page.evaluate(() => (JSON.parse(localStorage.getItem('parametric:recent') || '[]') as { name: string }[]).map((r) => r.name));
  for (const name of ['Gear', 'Bracket']) {
    await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('open'));
    await page.getByRole('dialog', { name: 'Open' }).getByRole('button', { name: new RegExp(`^${name}`) }).click();
    await expect(page).toHaveTitle(`${name} - Parametric`);
  }
  expect(await recent()).toEqual(['Bracket', 'Gear']);
});

test('an STL exported right after a change has the changed geometry', async ({ page }) => {
  await openApp(page);
  await page.getByRole('button', { name: /Mounting Bracket/ }).click();
  await expect(page.getByRole('treeitem', { name: 'Fillet1' })).toBeVisible();
  await page.evaluate(() => (window as unknown as { __parametric: { whenBuilt(): Promise<void> } }).__parametric.whenBuilt());
  const download = page.waitForEvent('download');
  // Capture the exported file, then make the extrude 80 deep and export at once.
  const height = page.evaluate(() => new Promise<number>((resolve) => {
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (b: Blob | MediaSource) => {
      void (b as Blob).arrayBuffer().then((buf) => {
        const v = new DataView(buf);
        let lo = Infinity, hi = -Infinity;
        for (let i = 0, n = v.getUint32(80, true); i < n; i++) for (let k = 0; k < 3; k++) { const z = v.getFloat32(84 + i * 50 + 12 + k * 12 + 8, true); lo = Math.min(lo, z); hi = Math.max(hi, z); }
        resolve(hi - lo);
      });
      return create(b);
    };
    const a = (window as unknown as { __parametric: { store: { change(l: string, fn: (d: { features: { id: string; depth?: number }[] }) => void): void }; commands: { run(id: string): boolean } } }).__parametric;
    a.store.change('Depth', (d) => { d.features.find((f) => f.id === 'f1')!.depth = 80; });
    a.commands.run('exportStl');
  }));
  expect((await download).suggestedFilename()).toBe('Mounting Bracket.stl');
  expect(await height).toBeCloseTo(80, 3);
});

test('a feature panel with changes not applied asks before another part replaces it', async ({ page }) => {
  await openApp(page);
  await page.getByRole('button', { name: /Mounting Bracket/ }).click();
  await expect(page.getByRole('treeitem', { name: 'Fillet1' })).toBeVisible();
  await page.getByRole('treeitem', { name: 'Extrude1', exact: true }).dblclick();
  const depth = page.getByRole('textbox', { name: /Depth/ }).first();
  await depth.fill('55');
  await depth.press('Tab');
  type Handle = { panel: unknown; store: { dirty: boolean; doc: { name: string; features: { id: string; depth?: unknown }[] } }; commands: { run(id: string): boolean } };
  const run = (id: string) => page.evaluate((c) => (window as unknown as { __parametric: Handle }).__parametric.commands.run(c), id);
  await run('new');
  const ask = page.getByRole('dialog', { name: 'Save changes?' });
  await expect(ask).toContainText('Extrude1');
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('.doc-title')).toHaveText('Mounting Bracket');
  await expect(depth).toHaveValue('55');
  // Save applies the panel first, then saves.
  await run('new');
  await ask.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.doc-title')).not.toHaveText('Mounting Bracket');
  // The saved part has the depth typed in the panel.
  const saved = await page.evaluate(async () => {
    const texts: string[] = [];
    const walk = async (d: FileSystemDirectoryHandle) => {
      for await (const h of (d as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()) {
        if (h.kind === 'directory') await walk(h as FileSystemDirectoryHandle);
        else texts.push(await (await (h as FileSystemFileHandle).getFile()).text());
      }
    };
    await walk(await navigator.storage.getDirectory());
    return texts.some((t) => t.includes('"name":"Mounting Bracket"') && t.includes('"depth":55'));
  });
  expect(saved).toBe(true);
});

test('a part file too large to read is refused with a message, before it is read', async ({ page }, info) => {
  const errors = await openApp(page);
  // A sparse file: its size without its bytes on disk.
  const fs = await import('node:fs');
  const path = info.outputPath('huge.parametric');
  fs.mkdirSync(info.outputDir, { recursive: true });
  fs.writeFileSync(path, '');
  fs.truncateSync(path, 250_000_000);
  try {
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: /Open from device/ }).click();
    await (await chooser).setFiles(path);
    await expect(page.locator('.toast.error')).toContainText('too large to open as a part (200 MB limit)');
  } finally {
    fs.rmSync(path);
  }
  expect(errors).toEqual([]);
});

test('a browser storage deletion failure leaves the part listed and can be retried', async ({ page }) => {
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  const run = (id: string) => page.evaluate((id) => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run(id), id);
  await run('saveAs');
  await page.getByRole('dialog', { name: 'Save As' }).getByRole('textbox').fill('Local bracket');
  await page.getByRole('button', { name: 'OK', exact: true }).click();
  await expect(page).toHaveTitle('Local bracket - Parametric');
  await page.evaluate(() => {
    const original = FileSystemDirectoryHandle.prototype.removeEntry;
    (window as unknown as { restoreDeletion: () => void }).restoreDeletion = () => { FileSystemDirectoryHandle.prototype.removeEntry = original; };
    FileSystemDirectoryHandle.prototype.removeEntry = async () => { throw new DOMException('The file is in use', 'NoModificationAllowedError'); };
  });
  await run('open');
  const open = page.getByRole('dialog', { name: 'Open', exact: true });
  const remove = open.getByRole('button', { name: 'Delete Local bracket', exact: true });
  await remove.click();
  await page.getByRole('dialog', { name: 'Delete part', exact: true }).getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('The file is in use');
  await expect(remove).toBeVisible();
  await page.evaluate(() => (window as unknown as { restoreDeletion: () => void }).restoreDeletion());
  await remove.click();
  await page.getByRole('dialog', { name: 'Delete part', exact: true }).getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(remove).toHaveCount(0);
  await expect(open).toContainText('No parts saved');
  expect(errors).toEqual([]);
});

test('damaged sketch contents are rejected before replacing an unsaved part', async ({ page }) => {
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.store.change('Variable', (d) => { d.variables.push({ name: 'Keep', expr: '17' }); }));
  for (const broken of [{ entities: [null], constraints: [] }, { entities: [], constraints: [null] }]) {
    const chooser = page.waitForEvent('filechooser');
    await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('openDevice'));
    const text = JSON.stringify({ format: 'parametric-part', version: 1, name: 'Damaged', features: [{ id: 's1', name: 'Sketch1', type: 'sketch', plane: { kind: 'base', plane: 'front' }, ...broken }] });
    await (await chooser).setFiles({ name: 'damaged.parametric', mimeType: 'application/json', buffer: bytes(text) });
    await expect(page.getByRole('alert').filter({ hasText: 'invalid sketch' }).first()).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page).toHaveTitle('* Part1 - Parametric');
    expect(await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.store.doc.variables[0].name)).toBe('Keep');
  }
  expect(errors).toEqual([]);
});

test('damaged file-list rows do not block startup, opening valid parts, or saving', async ({ page }) => {
  const errors = await openApp(page);
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('parametric-parts', { create: true });
    const file = await dir.getFileHandle('kept.parametric', { create: true });
    const writer = await file.createWritable();
    await writer.write(JSON.stringify({ format: 'parametric-part', version: 1, name: 'Kept part', features: [] }));
    await writer.close();
    localStorage.setItem('parametric:local-parts', JSON.stringify([null, {}, { id: 'kept', name: 'Kept part', modified: 1, size: 100 }]));
    localStorage.setItem('parametric:recent', JSON.stringify([null, { name: 'Broken', location: { type: 'cloud' } }, { name: 'Kept part', location: { type: 'local', id: 'kept' }, opened: 1 }]));
  });
  await page.reload();
  const start = page.getByRole('dialog', { name: 'Parametric', exact: true });
  await expect(start).toBeVisible();
  await start.getByRole('button', { name: /Kept part/ }).click();
  await expect(page).toHaveTitle('Kept part - Parametric');
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('saveAs'));
  await page.getByRole('dialog', { name: 'Save As' }).getByRole('textbox').fill('Saved copy');
  await page.getByRole('button', { name: 'OK', exact: true }).click();
  await expect(page).toHaveTitle('Saved copy - Parametric');
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('open'));
  const open = page.getByRole('dialog', { name: 'Open', exact: true });
  await expect(open.getByRole('button', { name: /^Kept part/ })).toBeVisible();
  await expect(open.getByRole('button', { name: /^Saved copy/ })).toBeVisible();
  expect(errors).toEqual([]);
});

test('damaged drawing contents are rejected before replacing an unsaved part', async ({ page }) => {
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.store.change('Variable', (d) => { d.variables.push({ name: 'Keep', expr: '17' }); }));
  for (const broken of [{ views: [null] }, { sheet: 'A0', views: [] }]) {
    const chooser = page.waitForEvent('filechooser');
    await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('openDevice'));
    const text = JSON.stringify({ format: 'parametric-part', version: 1, name: 'Damaged', features: [], drawing: { sheet: 'A4', landscape: true, scale: 1, title: '', drawnBy: '', notes: '', ...broken } });
    await (await chooser).setFiles({ name: 'damaged.parametric', mimeType: 'application/json', buffer: bytes(text) });
    const alert = page.getByRole('alert').filter({ hasText: 'invalid drawing' });
    await expect(alert).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page).toHaveTitle('* Part1 - Parametric');
    expect(await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.store.doc.variables[0].name)).toBe('Keep');
    await alert.getByRole('button', { name: 'Dismiss notification' }).click();
  }
  expect(errors).toEqual([]);
});

for (const command of ['save', 'saveAs'] as const) test(`a delayed ${command} cannot attach the previous file to a new part`, async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate((command) => {
    type W = { __parametric: import('../../src/app/app').App; puter: { fs: { write: (...args: unknown[]) => Promise<unknown> } }; __savePick: () => Promise<string>; releaseSave: () => void; pendingSave: Promise<void>; saveStarted: boolean };
    const w = window as unknown as W;
    const gate = new Promise<void>((resolve) => { w.releaseSave = resolve; });
    w.saveStarted = false;
    if (command === 'save') {
      const write = w.puter.fs.write.bind(w.puter.fs);
      w.puter.fs.write = async (...args) => { w.saveStarted = true; await gate; return write(...args); };
    } else w.__savePick = async () => { w.saveStarted = true; await gate; return '/tester/Documents/Original.parametric'; };
    w.__parametric.store.change('Old work', (d) => { d.variables.push({ id: 'v1', name: 'Original', expr: '10' }); });
    w.pendingSave = Promise.resolve(w.__parametric.commands.get(command)!.run());
  }, command);
  await page.waitForFunction(() => (window as unknown as { saveStarted: boolean }).saveStarted);
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('new'));
  await page.getByRole('dialog', { name: 'Save changes?' }).getByRole('button', { name: "Don't save" }).click();
  await expect(page).toHaveTitle('Part2 - Parametric');
  await page.evaluate(async () => {
    type W = { __parametric: import('../../src/app/app').App; releaseSave: () => void; pendingSave: Promise<void> };
    const w = window as unknown as W;
    w.__parametric.store.change('New work', (d) => { d.variables.push({ id: 'v1', name: 'Keep', expr: '20' }); });
    w.releaseSave();
    await w.pendingSave;
  });
  await page.waitForFunction(() => (window as unknown as Mock).__files.size === 1);
  await expect(page).toHaveTitle('* Part2 - Parametric');
  expect(await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.location)).toBeNull();
  await page.evaluate(async () => { await (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.commands.get('save')!.run(); });
  await expect.poll(() => page.evaluate(() => [...(window as unknown as Mock).__files.values()].map((f) => JSON.parse(f.text).variables[0].name).sort())).toEqual(['Keep', 'Original']);
  await expect(page).toHaveTitle('Part2 - Parametric');
  expect(errors).toEqual([]);
});

test('undo during save destination lookup does not mark a different snapshot saved', async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  const result = await page.evaluate(async () => {
    type W = Mock & { __parametric: import('../../src/app/app').App; puter: { fs: { readdir: (...args: unknown[]) => Promise<unknown> } } };
    const w = window as unknown as W, app = w.__parametric;
    const readdir = w.puter.fs.readdir.bind(w.puter.fs);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const started = new Promise<void>((r) => { entered = r; });
    w.puter.fs.readdir = async (...args) => { entered(); await gate; return readdir(...args); };
    app.store.change('Original', (d) => { d.variables.push({ id: 'v1', name: 'Original', expr: '10' }); });
    const saving = new Promise<void>((resolve) => {
      const off = app.store.on((reason) => { if (reason === 'saved') { off(); resolve(); } });
    });
    app.commands.run('save');
    await started;
    app.store.change('Temporary', (d) => { d.variables.push({ id: 'v2', name: 'Temporary', expr: '20' }); });
    app.store.undo();
    release();
    await saving;
    const saved = JSON.parse([...w.__files.values()][0].text);
    return { saved: saved.variables.map((v: { name: string }) => v.name), current: app.store.doc.variables.map((v) => v.name), dirty: app.store.dirty };
  });
  expect(result.saved).toEqual(result.current);
  expect(result.dirty).toBe(false);
  expect(errors).toEqual([]);
});

test('a part launched from the desktop asks before replacing unsaved work', async ({ page }) => {
  await mockPuter(page);
  await page.addInitScript(() => {
    type Launch = (items: { name: string; path: string }[]) => Promise<void>;
    const w = window as unknown as Mock & { puter: { ui: { onLaunchedWithItems(fn: Launch): void } }; launchPart: Launch };
    w.puter.ui.onLaunchedWithItems = (fn) => { w.launchPart = fn; };
    w.__files.set('/tester/Documents/Opened.parametric', { text: JSON.stringify({ format: 'parametric-part', version: 1, name: 'Opened', features: [] }) });
  });
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.store.change('Unsaved work', (d) => { d.variables.push({ name: 'Keep', expr: '17' }); }));
  const launch = () => page.evaluate(() => {
    const w = window as unknown as { launchPart(items: { name: string; path: string }[]): Promise<void>; pendingLaunch: Promise<void> };
    w.pendingLaunch = w.launchPart([{ name: 'Opened.parametric', path: '/tester/Documents/Opened.parametric' }]);
  });
  await launch();
  const ask = page.getByRole('dialog', { name: 'Save changes?' });
  await expect(ask).toBeVisible();
  await ask.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.evaluate(() => (window as unknown as { pendingLaunch: Promise<void> }).pendingLaunch);
  await expect(page).toHaveTitle('* Part1 - Parametric');
  expect(await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.store.doc.variables[0].name)).toBe('Keep');
  await launch();
  await ask.getByRole('button', { name: 'Save', exact: true }).click();
  await page.evaluate(() => (window as unknown as { pendingLaunch: Promise<void> }).pendingLaunch);
  await expect(page).toHaveTitle('Opened - Parametric');
  const saved = await page.evaluate(() => JSON.parse((window as unknown as Mock).__files.get('/tester/AppData/parametric/Parts/Part1.parametric')!.text));
  expect(saved.variables[0].name).toBe('Keep');
  expect(errors).toEqual([]);
});

test('a part launched from the desktop by its home-folder path opens under its full path, once', async ({ page }) => {
  await mockPuter(page);
  await page.addInitScript(() => {
    type Item = { name: string; path: string; size: string; modified: string };
    type Launch = (items: Item[]) => Promise<void>;
    const w = window as unknown as Mock & { puter: { fs: { stat(p: string): Promise<unknown>; read(p: string): Promise<Blob> }; ui: { onLaunchedWithItems(fn: Launch): void } }; launchPart: Launch };
    w.puter.ui.onLaunchedWithItems = (fn) => { w.launchPart = fn; };
    // Puter reads ~ as the home folder, and stat names the file by its full path.
    const { stat, read } = w.puter.fs;
    w.puter.fs.stat = (p) => stat.call(w.puter.fs, p.replace(/^~/, '/tester'));
    w.puter.fs.read = (p) => read.call(w.puter.fs, p.replace(/^~/, '/tester'));
    w.__files.set('/tester/Documents/Opened.parametric', { text: JSON.stringify({ format: 'parametric-part', version: 1, name: 'Opened', features: [] }) });
  });
  const errors = await openApp(page);
  await app(page);
  // As puter.js hands them over from the launch URL: size and time as text.
  const launch = () => page.evaluate(() => (window as unknown as { launchPart(items: unknown[]): Promise<void> }).launchPart([{ name: 'Opened.parametric', path: '~/Documents/Opened.parametric', size: '80', modified: '1700000000' }]));
  await launch();
  await expect(page).toHaveTitle('Opened - Parametric');
  expect(await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.location)).toEqual({ type: 'cloud', path: '/tester/Documents/Opened.parametric' });
  await launch();
  await expect(page.getByRole('region', { name: 'Notifications' })).toContainText('"Opened" is already open.');
  const recent = await page.evaluate(() => JSON.parse(localStorage.getItem('parametric:recent') || '[]'));
  expect(recent.map((r: { location: { path: string } }) => r.location.path)).toEqual(['/tester/Documents/Opened.parametric']);
  expect(errors).toEqual([]);
});

test('a cloud part renamed on the Puter desktop opens under its file name', async ({ page }) => {
  await mockPuter(page);
  await page.addInitScript(() => {
    type Launch = (items: { name: string; path: string }[]) => Promise<void>;
    const w = window as unknown as Mock & { puter: { ui: { onLaunchedWithItems(fn: Launch): void } }; launchPart: Launch };
    w.puter.ui.onLaunchedWithItems = (fn) => { w.launchPart = fn; };
    // Saved as Part1, then renamed in a desktop folder window.
    w.__files.set('/tester/Documents/Gear.parametric', { text: JSON.stringify({ format: 'parametric-part', version: 1, name: 'Part1', features: [] }) });
  });
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => (window as unknown as { launchPart(items: unknown[]): Promise<void> }).launchPart([{ name: 'Gear.parametric', path: '/tester/Documents/Gear.parametric' }]));
  await expect(page).toHaveTitle('Gear - Parametric');
  const recent = await page.evaluate(() => JSON.parse(localStorage.getItem('parametric:recent') || '[]'));
  expect(recent[0]).toMatchObject({ name: 'Gear', location: { type: 'cloud', path: '/tester/Documents/Gear.parametric' } });
  expect(errors).toEqual([]);
});

test('files from the Puter desktop: folders and other files are not read, one part opens at a time', async ({ page }) => {
  await mockPuter(page);
  await page.addInitScript(() => {
    type Launch = (items: { name: string; path: string; is_dir?: boolean }[]) => Promise<void>;
    const w = window as unknown as Mock & { puter: { fs: { read(path: string): Promise<Blob> }; ui: { onLaunchedWithItems(fn: Launch): void } }; launchPart: Launch; __reads: string[] };
    w.puter.ui.onLaunchedWithItems = (fn) => { w.launchPart = fn; };
    w.__reads = [];
    const read = w.puter.fs.read;
    w.puter.fs.read = (path) => { w.__reads.push(path); return read(path); };
    for (const name of ['Opened', 'Second']) w.__files.set(`/tester/Documents/${name}.parametric`, { text: JSON.stringify({ format: 'parametric-part', version: 1, name, features: [] }) });
  });
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  const launch = (items: { name: string; path: string; is_dir?: boolean }[]) => page.evaluate((items) => (window as unknown as { launchPart(items: unknown[]): Promise<void> }).launchPart(items), items);
  const reads = () => page.evaluate(() => (window as unknown as { __reads: string[] }).__reads);
  const notes = page.getByRole('region', { name: 'Notifications' });

  await launch([{ name: 'Documents', path: '/tester/Documents', is_dir: true }]);
  await expect(notes.getByText('Folders cannot be opened.')).toBeVisible();
  await launch([{ name: 'photo.png', path: '/tester/Desktop/photo.png' }]);
  await expect(notes.getByText(/photo\.png is not a file Parametric opens/)).toBeVisible();
  expect(await reads()).toEqual([]);
  await expect(page).toHaveTitle('Part1 - Parametric');

  await launch([{ name: 'Opened.parametric', path: '/tester/Documents/Opened.parametric' }, { name: 'Second.parametric', path: '/tester/Documents/Second.parametric' }]);
  await expect(page).toHaveTitle('Opened - Parametric');
  await expect(notes.getByText('only Opened.parametric is opened')).toBeVisible();
  expect(await reads()).toEqual(['/tester/Documents/Opened.parametric']);

  // The open part is not read again.
  await launch([{ name: 'Opened.parametric', path: '/tester/Documents/Opened.parametric' }]);
  await expect(notes.getByText('"Opened" is already open.')).toBeVisible();
  expect(await reads()).toEqual(['/tester/Documents/Opened.parametric']);
  expect(errors).toEqual([]);
});

test('files dropped from a Puter folder window or this device open as parts, and are attached on the assistant', async ({ page }) => {
  await mockPuter(page);
  await page.addInitScript(() => {
    const w = window as unknown as Mock;
    w.__files.set('/tester/Documents/Dragged.parametric', { text: JSON.stringify({ format: 'parametric-part', version: 1, name: 'Dragged', features: [] }) });
    w.__files.set('/tester/Documents/holes.csv', { text: 'hole,x,y\nA,10,10\n' });
  });
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  // The SDK turns a drop from a desktop folder into a drop event of its own: drive entries in its detail, no dataTransfer.
  const driveDrop = (selector: string, items: { name: string; path: string }[]) => page.locator(selector).first().evaluate((el, items) => {
    const e = new CustomEvent('drop', { bubbles: true, cancelable: true, detail: { items } });
    el.dispatchEvent(e);
    return e.defaultPrevented;
  }, items);

  expect(await driveDrop('canvas', [{ name: 'Dragged.parametric', path: '/tester/Documents/Dragged.parametric' }])).toBe(true);
  await expect(page).toHaveTitle('Dragged - Parametric');
  expect(await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.location)).toEqual({ type: 'cloud', path: '/tester/Documents/Dragged.parametric' });

  // On the assistant, a drive file goes with the next message instead.
  expect(await driveDrop('.assistant', [{ name: 'holes.csv', path: '/tester/Documents/holes.csv' }])).toBe(true);
  await expect(page.locator('.as-tray').getByRole('listitem')).toHaveCount(1);
  await expect(page).toHaveTitle('Dragged - Parametric');

  // From this device: opened as From device does, so it is not saved anywhere yet.
  await page.locator('canvas').first().evaluate((el, text) => {
    const dt = new DataTransfer();
    dt.items.add(new File([text], 'Device.parametric', { type: '' }));
    el.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, JSON.stringify({ format: 'parametric-part', version: 1, name: 'Device', features: [] }));
  await expect(page).toHaveTitle('* Device - Parametric');
  expect(errors).toEqual([]);
});

for (const change of ['edits', 'a new part'] as const) test(`saving before New keeps ${change} made while that save was pending`, async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => {
    type W = { __parametric: import('../../src/app/app').App; puter: { fs: { write: (...args: unknown[]) => Promise<unknown> } }; saveStarted: boolean; releaseSave: () => void; pendingNew: Promise<void> };
    const w = window as unknown as W;
    const write = w.puter.fs.write.bind(w.puter.fs);
    const gate = new Promise<void>((resolve) => { w.releaseSave = resolve; });
    w.puter.fs.write = async (...args) => { w.saveStarted = true; await gate; return write(...args); };
    w.__parametric.store.change('Original', (d) => { d.variables.push({ id: 'v1', name: 'Original', expr: '10' }); });
    w.pendingNew = Promise.resolve(w.__parametric.commands.get('new')!.run());
  });
  const ask = page.getByRole('dialog', { name: 'Save changes?' });
  await ask.getByRole('button', { name: 'Save', exact: true }).click();
  await page.waitForFunction(() => (window as unknown as { saveStarted: boolean }).saveStarted);
  if (change === 'a new part') {
    await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('new'));
    await ask.getByRole('button', { name: "Don't save" }).click();
    await expect(page).toHaveTitle('Part2 - Parametric');
    await page.evaluate(async () => {
      const w = window as unknown as { releaseSave: () => void; pendingNew: Promise<void> };
      w.releaseSave();
      await w.pendingNew;
    });
    await expect(page).toHaveTitle('Part2 - Parametric');
    expect(errors).toEqual([]);
    return;
  }
  await page.evaluate(async () => {
    type W = { __parametric: import('../../src/app/app').App; releaseSave: () => void; pendingNew: Promise<void> };
    const w = window as unknown as W;
    w.__parametric.store.change('More work', (d) => { d.variables.push({ id: 'v2', name: 'Keep', expr: '20' }); });
    w.releaseSave();
    await w.pendingNew;
  });
  await expect(page).toHaveTitle('* Part1 - Parametric');
  expect(await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.store.doc.variables.map((v) => v.name))).toEqual(['Original', 'Keep']);
  const savedNames = () => page.evaluate(() => JSON.parse([...(window as unknown as Mock).__files.values()][0].text).variables.map((v: { name: string }) => v.name));
  expect(await savedNames()).toEqual(['Original']);
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('new'));
  await ask.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page).toHaveTitle('Part2 - Parametric');
  expect(await savedNames()).toEqual(['Original', 'Keep']);
  expect(errors).toEqual([]);
});

for (const command of ['importStep', 'openDevice'] as const) for (const stage of ['convertSolidWorks', 'convertIges', 'checkImport'] as const) test(`a ${command} finishing ${stage} after New does not modify the new part`, async ({ page }) => {
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate((stage) => {
    type W = { __parametric: import('../../src/app/app').App; importStarted: boolean; releaseImport: () => void; pendingImport: Promise<void> };
    const w = window as unknown as W;
    const gate = new Promise<void>((r) => { w.releaseImport = r; });
    if (stage === 'convertSolidWorks') {
      const convert = w.__parametric.kernel.convertSolidWorks.bind(w.__parametric.kernel);
      w.__parametric.kernel.convertSolidWorks = async (...args) => { const result = await convert(...args); w.importStarted = true; await gate; return result; };
    } else if (stage === 'convertIges') {
      const convert = w.__parametric.kernel.convertIges.bind(w.__parametric.kernel);
      w.__parametric.kernel.convertIges = async (...args) => { const result = await convert(...args); w.importStarted = true; await gate; return result; };
    } else {
      const check = w.__parametric.kernel.checkImport.bind(w.__parametric.kernel);
      w.__parametric.kernel.checkImport = async (...args) => { const result = await check(...args); w.importStarted = true; await gate; return result; };
    }
  }, stage);
  const chooser = page.waitForEvent('filechooser');
  await page.evaluate((command) => {
    const w = window as unknown as { __parametric: import('../../src/app/app').App; pendingImport: Promise<void> };
    w.pendingImport = Promise.resolve(w.__parametric.commands.get(command)!.run());
  }, command);
  const path = decodeURIComponent(new URL(stage === 'convertIges' ? '../fixtures/iges/plate-brep.igs' : '../fixtures/sldprt/cube-hole-sw2022.sldprt', import.meta.url).pathname);
  await (await chooser).setFiles(path);
  await page.waitForFunction(() => (window as unknown as { importStarted: boolean }).importStarted);
  await page.evaluate(async () => { await (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.commands.get('new')!.run(); });
  await expect(page).toHaveTitle('Part2 - Parametric');
  await page.evaluate(async () => {
    const w = window as unknown as { releaseImport: () => void; pendingImport: Promise<void> };
    w.releaseImport();
    await w.pendingImport;
  });
  const untouched = await page.evaluate(() => {
    const a = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
    return { features: a.store.doc.features, blobs: Object.keys(a.store.doc.blobs), dirty: a.store.dirty };
  });
  expect(untouched).toEqual({ features: [], blobs: [], dirty: false });
  const retry = page.waitForEvent('filechooser');
  await page.evaluate((command) => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run(command), command);
  await (await retry).setFiles(path);
  await expect(page.getByRole('treeitem', { name: 'Imported1' })).toBeVisible();
  await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.whenBuilt());
  await expect(page.locator('.ti.error')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a cloud part renamed while a sketch is open keeps its new name when the sketch changes are discarded', async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => {
    const a = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
    a.commands.run('save');
  });
  await expect(page).toHaveTitle('Part1 - Parametric');
  await page.evaluate(() => {
    const a = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
    a.startSketchOn({ kind: 'base', plane: 'front' });
    void a.commands.run('rename');
  });
  await page.getByRole('dialog', { name: 'Rename part' }).getByRole('textbox').fill('Renamed');
  await page.getByRole('button', { name: 'OK', exact: true }).click();
  await expect(page).toHaveTitle('* Renamed - Parametric');
  // The sketch was finished for the rename: the name stays that of the renamed file.
  expect(await page.evaluate(() => !!(window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.sketchEditor)).toBe(false);
  await page.evaluate(() => { void (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.discardSketch(); });
  await expect(page).toHaveTitle('* Renamed - Parametric');
  expect(await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.location)).toEqual({
    type: 'cloud', path: '/tester/AppData/parametric/Parts/Renamed.parametric',
  });
  expect(errors).toEqual([]);
});

test('a cloud part whose file cannot take the new name keeps its name, and says why', async ({ page }) => {
  type W = Mock & { __parametric: import('../../src/app/app').App };
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => {
    const w = window as unknown as W;
    w.__files.set('/tester/AppData/parametric/Parts/Bracket.parametric', { text: '{}' });
    w.__parametric.commands.run('save');
  });
  await expect(page).toHaveTitle('Part1 - Parametric');
  await page.evaluate(() => { void (window as unknown as W).__parametric.commands.run('rename'); });
  await page.getByRole('dialog', { name: 'Rename part' }).getByRole('textbox').fill('Bracket');
  await page.getByRole('button', { name: 'OK', exact: true }).click();
  await expect(page.getByText('A file named "Bracket.parametric" already exists in this folder. Choose another name.')).toBeVisible();
  // Opened again, a cloud part takes its file's name: the part keeps the name the file has.
  await expect(page).toHaveTitle('Part1 - Parametric');
  expect(await page.evaluate(() => (window as unknown as W).__parametric.location)).toEqual({ type: 'cloud', path: '/tester/AppData/parametric/Parts/Part1.parametric' });
  expect(await page.evaluate(() => (window as unknown as W).__files.get('/tester/AppData/parametric/Parts/Bracket.parametric')!.text)).toBe('{}');
  expect(errors).toEqual([]);
});

test('renaming a cloud part to the name it already has leaves its file alone', async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => {
    const w = window as unknown as { __parametric: AppHandle; puter: { fs: { rename: (...args: unknown[]) => Promise<unknown> } }; renames: number };
    w.renames = 0;
    const rename = w.puter.fs.rename.bind(w.puter.fs);
    w.puter.fs.rename = (...args) => { w.renames++; return rename(...args); };
    w.__parametric.commands.run('save');
  });
  await expect(page).toHaveTitle('Part1 - Parametric');
  await page.evaluate(() => { void (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('rename'); });
  await page.getByRole('dialog', { name: 'Rename part' }).getByRole('button', { name: 'OK', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Rename part' })).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('save'));
  await expect(page.getByText('Saved to Parts/Part1.parametric')).toHaveCount(1);
  expect(await page.evaluate(() => (window as unknown as { renames: number }).renames)).toBe(0);
  await expect(page).toHaveTitle('Part1 - Parametric');
  expect(errors).toEqual([]);
});

test('a delayed cloud rename does not attach its file to a new part', async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => {
    const a = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
    a.store.change('Original', (d) => { d.variables.push({ id: 'v1', name: 'Original', expr: '10' }); });
    a.commands.run('save');
  });
  await expect(page).toHaveTitle('Part1 - Parametric');
  // Unsaved work, so New asks while the rename is pending.
  await page.evaluate(() => { (window as unknown as { __parametric: AppHandle }).__parametric.store.change('Edit', (d) => { d.variables[0].expr = '11'; }); });
  await page.evaluate(() => {
    type W = { __parametric: import('../../src/app/app').App; puter: { fs: { rename: (...args: unknown[]) => Promise<unknown> } }; renameStarted: boolean; releaseRename: () => void; pendingRename: Promise<void> };
    const w = window as unknown as W;
    const rename = w.puter.fs.rename.bind(w.puter.fs);
    const gate = new Promise<void>((r) => { w.releaseRename = r; });
    w.puter.fs.rename = async (...args) => { w.renameStarted = true; await gate; return rename(...args); };
    w.pendingRename = Promise.resolve(w.__parametric.commands.get('rename')!.run());
  });
  await page.getByRole('dialog', { name: 'Rename part' }).getByRole('textbox').fill('Renamed');
  await page.getByRole('button', { name: 'OK', exact: true }).click();
  await page.waitForFunction(() => (window as unknown as { renameStarted: boolean }).renameStarted);
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('new'));
  await page.getByRole('dialog', { name: 'Save changes?' }).getByRole('button', { name: "Don't save" }).click();
  await expect(page).toHaveTitle('Part2 - Parametric');
  await page.evaluate(async () => {
    const w = window as unknown as { releaseRename: () => void; pendingRename: Promise<void> };
    w.releaseRename();
    await w.pendingRename;
  });
  expect(await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.location)).toBeNull();
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('save'));
  await expect.poll(() => page.evaluate(() => [...(window as unknown as Mock).__files.keys()].sort())).toEqual([
    '/tester/AppData/parametric/Parts/Part2.parametric', '/tester/AppData/parametric/Parts/Renamed.parametric',
  ]);
  const recent = await page.evaluate(() => JSON.parse(localStorage.getItem('parametric:recent') || '[]'));
  expect(recent.map((r: { name: string }) => r.name).sort()).toEqual(['Part2', 'Renamed']);
  expect(errors).toEqual([]);
});

for (const work of ['drawing notes', 'deleted features', 'part properties'] as const) test(`recovery preserves ${work} even without features or variables`, async ({ context }) => {
  const a = await context.newPage();
  await mockPuter(a);
  const errors = await openApp(a);
  if (work === 'deleted features') {
    await a.getByRole('button', { name: /Mounting Bracket/ }).click();
    await a.evaluate(() => {
      const app = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
      app.store.change('Remove all features', (d) => { d.features = []; });
    });
  } else {
    await a.getByRole('button', { name: /New part/ }).click();
    if (work === 'drawing notes') {
      await a.getByRole('tab', { name: 'Drawing' }).click();
      await a.getByRole('textbox', { name: 'Notes', exact: true }).fill('Keep these manufacturing notes');
      await a.getByRole('textbox', { name: 'Notes', exact: true }).press('Tab');
    } else await a.evaluate(() => {
      const app = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
      app.store.change('Part properties', (d) => { d.name = 'Custom part'; d.color = '#123456'; });
    });
  }
  const expected = await a.evaluate(() => {
    const app = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    return { doc: app.store.doc, location: app.location };
  });
  await expect.poll(() => a.evaluate(async (url) => (await import(url)).readRecovery(), '/src/platform/files.ts')).toContain(expected.doc.name);
  await a.close();
  const b = await context.newPage();
  await mockPuter(b);
  const recoveryErrors = await openApp(b);
  const dialog = b.getByRole('dialog', { name: 'Recover unsaved work?' });
  await expect(dialog).toContainText(expected.doc.name);
  await dialog.getByRole('button', { name: 'Restore', exact: true }).click();
  const restored = await b.evaluate(() => {
    const app = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
    return { doc: app.store.doc, location: app.location, dirty: app.store.dirty };
  });
  expect(restored).toEqual({ ...expected, dirty: true });
  expect(errors).toEqual([]);
  expect(recoveryErrors).toEqual([]);
});

for (const next of ['close', 'save', 'retry backup', 'discard'] as const) test(`a failed recovery handoff preserves its backup through ${next}`, async ({ context }) => {
  const a = await context.newPage();
  await mockPuter(a);
  await openApp(a);
  await a.getByRole('button', { name: /New part/ }).click();
  await a.evaluate(() => {
    const app = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
    app.store.change('Unsaved work', (d) => { d.name = 'Keep backup'; d.variables.push({ id: 'v1', name: 'Keep', expr: '17' }); });
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(() => a.evaluate(async (url) => (await import(url)).readRecovery(), '/src/platform/files.ts')).toContain('Keep backup');
  // Start the next tab while the source is still open; its automatic recovery
  // check leaves the live source alone. Run the same check after it closes,
  // keeping its promise so the assertion waits for the entire handoff.
  const b = await context.newPage();
  await mockPuter(b);
  const errors = await openApp(b);
  await b.getByRole('button', { name: /New part/ }).click();
  await a.close();
  await b.evaluate(async (url) => {
    const { FileOps } = await import(url);
    const w = window as unknown as { __parametric: import('../../src/app/app').App; pendingRecovery: Promise<boolean>; restoreWrites: () => void; recoveryOps: import('../../src/app/fileops').FileOps };
    const writable = FileSystemFileHandle.prototype.createWritable;
    w.restoreWrites = () => { FileSystemFileHandle.prototype.createWritable = writable; };
    FileSystemFileHandle.prototype.createWritable = async () => { throw new DOMException('No space left', 'QuotaExceededError'); };
    w.recoveryOps = new FileOps(w.__parametric);
    w.pendingRecovery = w.recoveryOps.checkRecovery();
  }, '/src/app/fileops.ts');
  const recover = b.getByRole('dialog', { name: 'Recover unsaved work?' });
  await recover.getByRole('button', { name: 'Restore', exact: true }).click();
  expect(await b.evaluate(() => (window as unknown as { pendingRecovery: Promise<boolean> }).pendingRecovery)).toBe(true);
  await expect(b).toHaveTitle('* Keep backup - Parametric');
  // The backup is kept in browser storage, and other tabs do not offer it while this one holds it.
  const retained = await b.evaluate(async () => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('parametric-parts');
    const texts: string[] = [];
    for await (const [name, handle] of (dir as unknown as { entries(): AsyncIterable<[string, FileSystemFileHandle]> }).entries()) {
      if (name.startsWith('recovery-')) texts.push(await (await handle.getFile()).text());
    }
    // The failed write leaves this tab's own file empty.
    return texts.filter(Boolean);
  });
  expect(retained).toHaveLength(1);
  expect(retained[0]).toContain('Keep backup');
  expect(await b.evaluate(async (url) => (await import(url)).orphanRecoveries(), '/src/platform/files.ts')).toHaveLength(0);
  if (next !== 'close') {
    await b.evaluate(() => (window as unknown as { restoreWrites: () => void }).restoreWrites());
    if (next === 'save') {
      await b.evaluate(() => (window as unknown as { recoveryOps: import('../../src/app/fileops').FileOps }).recoveryOps.save());
      await expect(b).toHaveTitle('Keep backup - Parametric');
    } else if (next === 'discard') {
      await b.evaluate(() => { void (window as unknown as { recoveryOps: import('../../src/app/fileops').FileOps }).recoveryOps.newPart(); });
      await b.getByRole('dialog', { name: 'Save changes?' }).getByRole('button', { name: "Don't save" }).click();
      await expect(b).toHaveTitle('Part2 - Parametric');
    } else {
      await b.evaluate(() => {
        const a = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
        a.store.change('More work', (d) => { d.variables.push({ id: 'v2', name: 'Newer', expr: '42' }); });
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await expect.poll(() => b.evaluate(async (url) => (await import(url)).readRecovery(), '/src/platform/files.ts')).toContain('Newer');
    }
    await expect.poll(() => b.evaluate(async (url) => (await import(url)).orphanRecoveries(), '/src/platform/files.ts')).toHaveLength(0);
    expect(errors).toEqual([]);
    return;
  }
  await b.close();
  const c = await context.newPage();
  await mockPuter(c);
  const reopenErrors = await openApp(c);
  const retry = c.getByRole('dialog', { name: 'Recover unsaved work?' });
  await expect(retry).toContainText('Keep backup');
  await retry.getByRole('button', { name: 'Restore', exact: true }).click();
  expect(await c.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.store.doc.variables[0].name)).toBe('Keep');
  expect(errors).toEqual([]);
  expect(reopenErrors).toEqual([]);
});

test('a failed Save As keeps the original document name and file location', async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await page.evaluate(() => {
    const a = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
    a.store.change('Work', (d) => { d.variables.push({ id: 'v1', name: 'Keep', expr: '17' }); });
    a.commands.run('save');
  });
  await expect(page).toHaveTitle('Part1 - Parametric');
  const original = await page.evaluate(() => {
    type W = { __parametric: import('../../src/app/app').App; puter: { fs: { write: (...args: unknown[]) => Promise<unknown> }; ui: { showSaveFilePicker?: unknown } }; restoreWrite: () => void };
    const w = window as unknown as W;
    delete w.puter.ui.showSaveFilePicker;
    const write = w.puter.fs.write;
    w.restoreWrite = () => { w.puter.fs.write = write; };
    w.puter.fs.write = async () => { throw new Error('Storage unavailable'); };
    return { doc: w.__parametric.store.doc, location: w.__parametric.location };
  });
  const saveAs = async () => {
    await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('saveAs'));
    await page.getByRole('dialog', { name: 'Save As' }).getByRole('textbox').fill('Copy');
    await page.getByRole('button', { name: 'OK', exact: true }).click();
  };
  await saveAs();
  await expect(page.getByRole('alert').filter({ hasText: 'Storage unavailable' })).toBeVisible();
  const current = await page.evaluate(() => {
    const a = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
    return { doc: a.store.doc, location: a.location };
  });
  expect(current).toEqual(original);
  await page.evaluate(() => (window as unknown as { restoreWrite: () => void }).restoreWrite());
  await saveAs();
  await expect(page).toHaveTitle('Copy - Parametric');
  expect(await page.evaluate(() => [...(window as unknown as Mock).__files.keys()].sort())).toEqual([
    '/tester/AppData/parametric/Parts/Copy.parametric', '/tester/AppData/parametric/Parts/Part1.parametric',
  ]);
  expect(errors).toEqual([]);
});

for (const first of ['save', 'saveAs', 'rename', 'samePath'] as const) test(`Save As after a delayed ${first === 'samePath' ? 'Save As to the same file' : first} keeps the newer destination`, async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.store.change('Work', (d) => { d.variables.push({ id: 'v1', name: 'Keep', expr: '17' }); }));
  if (first === 'rename') {
    await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('save'));
    await expect(page).toHaveTitle('Part1 - Parametric');
  }
  await page.evaluate((first) => {
    type W = { __parametric: import('../../src/app/app').App; puter: { fs: { write: (...args: unknown[]) => Promise<unknown>; rename: (...args: unknown[]) => Promise<unknown> } }; __savePick: (name: string) => Promise<string>; firstStarted: boolean; releaseFirst: () => void; pendingCopy: Promise<void>; copyDone: boolean; saves: number };
    const w = window as unknown as W;
    const gate = new Promise<void>((r) => { w.releaseFirst = r; });
    w.saves = 0;
    w.__parametric.store.on((reason) => { if (reason === 'saved') w.saves++; });
    if (first === 'save' || first === 'rename') {
      const method = first === 'save' ? 'write' : 'rename';
      const original = w.puter.fs[method].bind(w.puter.fs);
      w.puter.fs[method] = async (...args) => { w.firstStarted = true; await gate; return original(...args); };
    }
    let picks = 0;
    w.__savePick = async () => {
      const firstPick = (first === 'saveAs' || first === 'samePath') && picks++ === 0;
      if (firstPick) { w.firstStarted = true; await gate; }
      return first === 'samePath' ? '/tester/Documents/Shared.parametric' : `/tester/Documents/${firstPick ? 'Original' : 'Copy'}.parametric`;
    };
    w.__parametric.commands.run(first === 'samePath' ? 'saveAs' : first);
  }, first);
  if (first === 'rename') {
    await page.getByRole('dialog', { name: 'Rename part' }).getByRole('textbox').fill('Original');
    await page.getByRole('button', { name: 'OK', exact: true }).click();
  }
  await page.waitForFunction(() => (window as unknown as { firstStarted: boolean }).firstStarted);
  await page.evaluate(() => {
    const w = window as unknown as { __parametric: import('../../src/app/app').App; pendingCopy: Promise<void>; copyDone: boolean };
    w.copyDone = false;
    w.pendingCopy = Promise.resolve(w.__parametric.commands.get('saveAs')!.run()).then(() => { w.copyDone = true; });
  });
  // The second operation either completed (the old bug) or explains that it
  // is waiting for the current operation. Neither path relies on a sleep.
  await page.waitForFunction(() => (window as unknown as { copyDone: boolean }).copyDone || document.querySelector('.toasts')?.textContent?.includes('Waiting for the current file operation'));
  await page.evaluate(async () => {
    const w = window as unknown as { releaseFirst: () => void; pendingCopy: Promise<void> };
    w.releaseFirst();
    await w.pendingCopy;
  });
  await expect.poll(() => page.evaluate(() => (window as unknown as { saves: number }).saves)).toBe(first === 'rename' ? 1 : 2);
  // A file name chosen in Puter's save dialog names the part.
  await expect(page).toHaveTitle(`${first === 'samePath' ? 'Shared' : 'Copy'} - Parametric`);
  const path = `/tester/Documents/${first === 'samePath' ? 'Shared' : 'Copy'}.parametric`;
  expect(await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.location)).toEqual({ type: 'cloud', path });
  expect(await page.evaluate((path) => JSON.parse((window as unknown as Mock).__files.get(path)!.text).variables[0].name, path)).toBe('Keep');
  await expect(page.locator('.toast', { hasText: 'Waiting for the current file operation' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

for (const target of ['same part', 'new part', 'renamed part'] as const) test(`Save requested during a write saves newer work in the ${target}`, async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await page.evaluate(() => {
    type W = { __parametric: import('../../src/app/app').App; puter: { fs: { write: (...args: unknown[]) => Promise<unknown> } }; started: boolean; releaseWrite: () => void; writes: number };
    const w = window as unknown as W;
    const write = w.puter.fs.write.bind(w.puter.fs);
    const gate = new Promise<void>((r) => { w.releaseWrite = r; });
    w.writes = 0;
    w.puter.fs.write = async (...args) => { w.started = true; w.writes++; await gate; return write(...args); };
    w.__parametric.store.change('Original work', (d) => { d.variables.push({ id: 'v1', name: 'Original', expr: '17' }); });
    w.__parametric.commands.run('save');
  });
  await page.waitForFunction(() => (window as unknown as { started: boolean }).started);
  if (target === 'new part') {
    await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('new'));
    await page.getByRole('dialog', { name: 'Save changes?' }).getByRole('button', { name: "Don't save" }).click();
    await expect(page).toHaveTitle('Part2 - Parametric');
  }
  await page.evaluate(() => {
    const a = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
    a.store.change('Newer work', (d) => { d.variables.push({ id: 'v2', name: 'Newer', expr: '42' }); });
  });
  if (target === 'renamed part') {
    await page.evaluate(() => {
      const a = (window as unknown as { __parametric: AppHandle }).__parametric;
      a.commands.run('save');
      a.commands.run('rename');
    });
    await page.getByRole('dialog', { name: 'Rename part' }).getByRole('textbox').fill('Renamed');
    await page.getByRole('button', { name: 'OK', exact: true }).click();
  }
  await page.evaluate(() => {
    const w = window as unknown as { __parametric: AppHandle; releaseWrite: () => void };
    for (let i = 0; i < 5; i++) w.__parametric.commands.run('save');
    w.releaseWrite();
  });
  const name = target === 'same part' ? 'Part1' : target === 'new part' ? 'Part2' : 'Renamed';
  await expect.poll(() => page.evaluate((name) => {
    const text = (window as unknown as Mock).__files.get(`/tester/AppData/parametric/Parts/${name}.parametric`)?.text;
    if (!text) return null;
    const doc = JSON.parse(text);
    return { name: doc.name, variables: doc.variables.map((v: { name: string }) => v.name) };
  }, name)).toEqual({ name, variables: target === 'new part' ? ['Newer'] : ['Original', 'Newer'] });
  await expect(page).toHaveTitle(`${name} - Parametric`);
  expect(await page.evaluate(() => (window as unknown as { writes: number }).writes)).toBe(target === 'renamed part' ? 3 : 2);
  await expect(page.locator('.toast', { hasText: 'Waiting for the current file operation' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

for (const change of ['new part', 'edit current part', 'clean new part', 'during discovery'] as const) test(`startup recovery cannot overwrite ${change} started while recovery is pending`, async ({ context }) => {
  const source = await context.newPage();
  await mockPuter(source);
  await openApp(source);
  await source.getByRole('button', { name: /New part/ }).click();
  await source.evaluate(async (url) => {
    const { writeRecovery } = await import(url);
    const a = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
    const doc = { ...a.store.doc, name: 'Older backup', variables: [{ id: 'v1', name: 'Older', expr: '17' }] };
    await writeRecovery(JSON.stringify({ doc, location: null, savedAt: Date.now() }));
  }, '/src/platform/files.ts');
  await source.close();
  const page = await context.newPage();
  await mockPuter(page);
  if (change === 'during discovery') await page.addInitScript(() => {
    const w = window as unknown as { discoveryStarted: boolean; discoveryRead: boolean; releaseDiscovery: () => void };
    const gate = new Promise<void>((resolve) => { w.releaseDiscovery = resolve; });
    const getFile = FileSystemFileHandle.prototype.getFile;
    FileSystemFileHandle.prototype.getFile = async function () {
      const file = await getFile.call(this);
      if (this.name.startsWith('recovery-')) {
        w.discoveryStarted = true;
        await gate;
        const text = file.text.bind(file);
        file.text = async () => { const value = await text(); w.discoveryRead = true; return value; };
      }
      return file;
    };
  });
  const errors = await openApp(page);
  const dialog = page.getByRole('dialog', { name: 'Recover unsaved work?', exact: true });
  if (change === 'during discovery') await page.waitForFunction(() => (window as unknown as { discoveryStarted: boolean }).discoveryStarted);
  else await expect(dialog).toContainText('Older backup');
  await page.evaluate((change) => {
    const a = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
    if (change !== 'edit current part') a.newDocument('Current work');
    if (change !== 'clean new part') a.store.change('Newer work', (d) => { d.name = 'Current work'; d.variables = [{ id: 'v2', name: 'Newer', expr: '42' }]; });
  }, change);
  if (change === 'during discovery') {
    await page.evaluate(() => (window as unknown as { releaseDiscovery: () => void }).releaseDiscovery());
    await page.waitForFunction(() => (window as unknown as { discoveryRead: boolean }).discoveryRead);
  }
  if (await dialog.isVisible()) await dialog.getByRole('button', { name: 'Restore', exact: true }).click();
  expect(await page.evaluate(() => {
    const a = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
    return { name: a.store.doc.name, variables: a.store.doc.variables.map((v) => v.name), dirty: a.store.dirty };
  })).toEqual({ name: 'Current work', variables: change === 'clean new part' ? [] : ['Newer'], dirty: change !== 'clean new part' });
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.start')).toHaveCount(0);
  const retained = await page.evaluate(async (url) => (await import(url)).orphanRecoveries(), '/src/platform/files.ts');
  expect(retained).toHaveLength(1);
  expect(retained[0].text).toContain('Older backup');
  expect(errors).toEqual([]);
});

test('a clean part chosen before the SDK arrives skips startup recovery and the start screen', async ({ page }) => {
  await mockPuter(page);
  await page.addInitScript(() => {
    type W = { puter?: { auth: { getUser: () => Promise<unknown> } }; releaseSDK: () => void; sdkReady: boolean; recoveryCalls: number };
    const w = window as unknown as W;
    const sdk = w.puter!;
    const getUser = sdk.auth.getUser;
    sdk.auth.getUser = async () => { const user = await getUser(); w.sdkReady = true; return user; };
    delete w.puter;
    w.releaseSDK = () => { w.puter = sdk; };
    w.recoveryCalls = 0;
  });
  const errors = await openApp(page);
  await app(page);
  await page.evaluate(async (url) => {
    const { FileOps } = await import(url);
    const w = window as unknown as { __parametric: import('../../src/app/app').App; releaseSDK: () => void; recoveryCalls: number };
    FileOps.prototype.checkRecovery = async () => { w.recoveryCalls++; return false; };
    w.__parametric.newDocument('Chosen part');
    w.releaseSDK();
  }, '/src/app/fileops.ts');
  await page.waitForFunction(() => (window as unknown as { sdkReady: boolean }).sdkReady);
  expect(await page.evaluate(() => (window as unknown as { recoveryCalls: number }).recoveryCalls)).toBe(0);
  await expect(page.locator('.start')).toHaveCount(0);
  await expect(page).toHaveTitle('Chosen part - Parametric');
  expect(errors).toEqual([]);
});

for (const command of ['rename', 'saveAs', 'new'] as const) test(`the ${command} file dialog closes when another document replaces its part`, async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await page.evaluate((command) => {
    const w = window as unknown as { __parametric: import('../../src/app/app').App; puter: { ui: { showSaveFilePicker?: unknown } } };
    // Save As asks for a name itself only without Puter's save dialog.
    delete w.puter.ui.showSaveFilePicker;
    const a = w.__parametric;
    a.store.change('Original work', (d) => { d.variables.push({ id: 'v1', name: 'Original', expr: '17' }); });
    a.commands.run(command);
  }, command);
  const title = command === 'rename' ? 'Rename part' : command === 'saveAs' ? 'Save As' : 'Save changes?';
  const dialog = page.getByRole('dialog', { name: title, exact: true });
  await expect(dialog).toBeVisible();
  // Undo changes the document object, but it is still the same part.
  await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.store.undo());
  await expect(dialog).toBeVisible();
  await page.evaluate(() => {
    const a = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
    a.newDocument('Replacement');
    a.store.change('Replacement work', (d) => { d.variables.push({ id: 'v2', name: 'Keep', expr: '42' }); });
  });
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveTitle('* Replacement - Parametric');
  expect(await page.evaluate(() => {
    const a = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
    return { name: a.store.doc.name, variables: a.store.doc.variables.map((v) => v.name), location: a.location, dirty: a.store.dirty };
  })).toEqual({ name: 'Replacement', variables: ['Keep'], location: null, dirty: true });
  expect(await page.evaluate(() => [...(window as unknown as Mock).__files.keys()])).toEqual([]);
  expect(errors).toEqual([]);
});

for (const source of ['listed part', 'shared part', 'cloud picker', 'desktop launch', 'device file'] as const) test(`a delayed open from ${source} does not replace a newer part`, async ({ page }) => {
  await mockPuter(page);
  await page.addInitScript((source) => {
    type Item = { name: string; path: string; read?: () => Promise<Blob> };
    type W = Mock & { puter: { fs: { read: (path: string) => Promise<Blob>; listShared: () => Promise<unknown> }; ui: { onLaunchedWithItems: (fn: (items: Item[]) => Promise<void>) => void; showOpenFilePicker: () => Promise<Item> } }; launchPart: (items: Item[]) => Promise<void>; openStarted: boolean; releaseOpen: () => void };
    const w = window as unknown as W;
    const path = '/tester/AppData/parametric/Parts/Older.parametric';
    w.__files.set(path, { text: JSON.stringify({ format: 'parametric-part', version: 1, name: 'Older', features: [] }) });
    const gate = new Promise<void>((resolve) => { w.releaseOpen = resolve; });
    const read = w.puter.fs.read;
    w.puter.fs.read = async (path) => { const blob = await read(path); w.openStarted = true; await gate; return blob; };
    w.puter.ui.onLaunchedWithItems = (fn) => { w.launchPart = fn; };
    w.puter.ui.showOpenFilePicker = async () => ({ name: 'Older.parametric', path, read: () => w.puter.fs.read(path) });
    if (source === 'shared part') w.puter.fs.listShared = async () => ({ items: [{ name: 'Older.parametric', path, mode: 'read', owner: 'other' }] });
    if (source === 'device file') {
      const text = File.prototype.text;
      File.prototype.text = async function () { const value = await text.call(this); w.openStarted = true; await gate; return value; };
    }
  }, source);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  if (source === 'desktop launch') {
    await page.evaluate(() => {
      const w = window as unknown as { launchPart: (items: { name: string; path: string }[]) => Promise<void>; pendingOpen: Promise<void> };
      w.pendingOpen = w.launchPart([{ name: 'Older.parametric', path: '/tester/AppData/parametric/Parts/Older.parametric' }]);
    });
  } else if (source === 'device file') {
    const chooser = page.waitForEvent('filechooser');
    await page.evaluate(() => {
      const w = window as unknown as { __parametric: import('../../src/app/app').App; pendingOpen: Promise<void> };
      w.pendingOpen = Promise.resolve(w.__parametric.commands.get('openDevice')!.run());
    });
    await (await chooser).setFiles({ name: 'Older.parametric', mimeType: 'application/json', buffer: bytes(JSON.stringify({ format: 'parametric-part', version: 1, name: 'Older', features: [] })) });
  } else {
    await page.evaluate(() => {
      const w = window as unknown as { __parametric: import('../../src/app/app').App; pendingOpen: Promise<void> };
      w.pendingOpen = Promise.resolve(w.__parametric.commands.get('open')!.run());
    });
    const open = page.getByRole('dialog', { name: 'Open', exact: true });
    if (source === 'cloud picker') await open.getByRole('button', { name: 'Browse Puter...', exact: true }).click();
    else if (source === 'shared part') await open.getByRole('button', { name: /Older.*View only/ }).click();
    else await open.getByRole('button', { name: /^Older/ }).click();
  }
  await page.waitForFunction(() => (window as unknown as { openStarted: boolean }).openStarted);
  await page.evaluate(async () => {
    const w = window as unknown as { __parametric: import('../../src/app/app').App; releaseOpen: () => void; pendingOpen: Promise<void> };
    await w.__parametric.commands.get('new')!.run();
    w.releaseOpen();
    await w.pendingOpen;
  });
  expect(await page.evaluate(() => {
    const a = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
    return { name: a.store.doc.name, features: a.store.doc.features, location: a.location, dirty: a.store.dirty };
  })).toEqual({ name: 'Part2', features: [], location: null, dirty: false });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(errors).toEqual([]);
});

for (const stage of ['listing', 'dialog'] as const) test(`the Open dialog does not outlive its document during ${stage}`, async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await page.evaluate((stage) => {
    type W = { __parametric: import('../../src/app/app').App; puter: { fs: { readdir: (...args: unknown[]) => Promise<unknown> } }; listStarted: boolean; releaseList: () => void; pendingOpen: Promise<void> };
    const w = window as unknown as W;
    const gate = new Promise<void>((resolve) => { w.releaseList = resolve; });
    const readdir = w.puter.fs.readdir;
    w.puter.fs.readdir = async (...args) => { w.listStarted = true; if (stage === 'listing') await gate; return readdir(...args); };
    w.pendingOpen = Promise.resolve(w.__parametric.commands.get('open')!.run());
  }, stage);
  const dialog = page.getByRole('dialog', { name: 'Open', exact: true });
  if (stage === 'listing') await page.waitForFunction(() => (window as unknown as { listStarted: boolean }).listStarted);
  else await expect(dialog).toBeVisible();
  await page.evaluate(async () => {
    const w = window as unknown as { __parametric: import('../../src/app/app').App; releaseList: () => void; pendingOpen: Promise<void>; openDone: boolean };
    await w.__parametric.commands.get('new')!.run();
    w.releaseList();
    void w.pendingOpen.then(() => { w.openDone = true; });
  });
  await expect.poll(() => page.evaluate(() => (window as unknown as { openDone: boolean }).openDone)).toBe(true);
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveTitle('Part2 - Parametric');
  expect(errors).toEqual([]);
});

for (const first of ['older', 'newer'] as const) test(`overlapping opens keep the latest choice when the ${first} read finishes first`, async ({ page }) => {
  await mockPuter(page);
  await page.addInitScript(() => {
    type Item = { name: string; path: string; read: () => Promise<Blob> };
    const w = window as unknown as { puter: { ui: { onLaunchedWithItems: (fn: (items: Item[]) => Promise<void>) => void } }; launchPart: (items: Item[]) => Promise<void> };
    w.puter.ui.onLaunchedWithItems = (fn) => { w.launchPart = fn; };
  });
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await page.evaluate(() => {
    type Item = { name: string; path: string; read: () => Promise<Blob> };
    const w = window as unknown as { launchPart: (items: Item[]) => Promise<void>; releases: Record<string, () => void>; opens: Record<string, Promise<void>> };
    w.releases = {}; w.opens = {};
    for (const name of ['older', 'newer']) {
      const gate = new Promise<void>((resolve) => { w.releases[name] = resolve; });
      w.opens[name] = w.launchPart([{ name: `${name}.parametric`, path: `/tester/${name}.parametric`, read: async () => {
        await gate;
        return new Blob([JSON.stringify({ format: 'parametric-part', version: 1, name, features: [] })]);
      } }]);
    }
  });
  for (const name of [first, first === 'older' ? 'newer' : 'older']) {
    await page.evaluate(async (name) => {
      const w = window as unknown as { releases: Record<string, () => void>; opens: Record<string, Promise<void>> };
      w.releases[name](); await w.opens[name];
    }, name);
    await expect(page).toHaveTitle(name === 'older' && first === 'older' ? 'Part1 - Parametric' : 'newer - Parametric');
  }
  expect(await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.location)).toEqual({ type: 'cloud', path: '/tester/newer.parametric' });
  expect(errors).toEqual([]);
});

test('the Parts task pane lists a part as soon as it is saved, saved as or renamed', async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.getByRole('tab', { name: 'Parts' }).click();
  const pane = page.getByRole('complementary', { name: 'Task pane' });
  await expect(pane.getByText('No saved parts yet.')).toBeVisible();
  const run = (id: string) => page.evaluate((id) => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run(id), id);
  const names = pane.locator('.file-item .n');
  await run('save');
  await expect(names).toHaveText(['Part1']);
  await page.evaluate(() => { (window as unknown as { __savePick: () => Promise<string> }).__savePick = async () => '/tester/AppData/parametric/Parts/Bracket.parametric'; });
  await run('saveAs');
  // Parts saved within a second of each other may list in either order.
  const listed = () => names.allTextContents().then((t) => t.sort());
  await expect.poll(listed).toEqual(['Bracket', 'Part1']);
  await run('rename');
  await page.getByRole('dialog', { name: 'Rename part' }).getByRole('textbox').fill('Holder');
  await page.getByRole('dialog', { name: 'Rename part' }).getByRole('button', { name: 'OK' }).click();
  await expect.poll(listed).toEqual(['Holder', 'Part1']);
  expect(errors).toEqual([]);
});

for (const choice of ['Cancel', 'Save as a copy', 'Replace'] as const) test(`a cloud part saved elsewhere since it was opened asks before replacing that version: ${choice}`, async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  const path = '/tester/AppData/parametric/Parts/Part1.parametric';
  const edit = (name: string) => page.evaluate((name) => (window as unknown as { __parametric: AppHandle }).__parametric.store.change('E', (d) => { d.variables.push({ name, expr: '1' }); }), name);
  const save = () => page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('save'));
  const stored = (p: string) => page.evaluate((p) => (window as unknown as Mock).__files.get(p)?.text ?? null, p);
  await edit('Mine');
  await save();
  await expect(page).toHaveTitle('Part1 - Parametric');
  // Another device (or a person it is shared with) saves the file.
  await page.evaluate((path) => { (window as unknown as Mock).__files.set(path, { text: 'their version' }); }, path);
  await edit('More');
  await save();
  const ask = page.getByRole('dialog', { name: 'Replace the saved part?' });
  await expect(ask).toContainText('saved elsewhere');
  await ask.getByRole('button', { name: choice, exact: true }).click();
  if (choice === 'Cancel') {
    await expect(page).toHaveTitle('* Part1 - Parametric');
    expect(await stored(path)).toBe('their version');
  } else if (choice === 'Save as a copy') {
    await expect(page).toHaveTitle('Part1 (2) - Parametric');
    expect(await stored(path)).toBe('their version');
    const copy = '/tester/AppData/parametric/Parts/Part1 (2).parametric';
    expect(JSON.parse((await stored(copy))!).variables.map((v: { name: string }) => v.name)).toEqual(['Mine', 'More']);
    expect(await page.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.location)).toEqual({ type: 'cloud', path: copy });
  } else {
    await expect(page).toHaveTitle('Part1 - Parametric');
    expect(JSON.parse((await stored(path))!).variables).toHaveLength(2);
  }
  if (choice !== 'Cancel') {
    // The version just written is the one known now: saving again does not ask.
    await edit('Again');
    await save();
    await expect(page).toHaveTitle(/^Part1( \(2\))? - Parametric$/);
    await expect(ask).toHaveCount(0);
  }
  expect(errors).toEqual([]);
});

test('a cloud part saves as usual when whether it changed elsewhere cannot be checked', async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('save'));
  await expect(page).toHaveTitle('Part1 - Parametric');
  await page.evaluate(() => {
    const w = window as unknown as { __parametric: AppHandle; puter: { fs: { stat: () => Promise<unknown> } } };
    w.puter.fs.stat = async () => { throw new TypeError('Failed to fetch'); };
    w.__parametric.store.change('E', (d) => { d.variables.push({ name: 'Offline', expr: '1' }); });
    w.__parametric.commands.run('save');
  });
  await expect(page).toHaveTitle('Part1 - Parametric');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a new part never replaces a file of the same name another tab created meanwhile, and takes the name it got', async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => {
    const w = window as unknown as Mock & { __parametric: AppHandle; puter: { fs: { readdir: () => Promise<unknown[]> } } };
    // Created by another tab after this one listed the folder.
    w.__files.set('/tester/AppData/parametric/Parts/Part1.parametric', { text: 'other tab' });
    w.puter.fs.readdir = async () => [];
    w.__parametric.commands.run('save');
  });
  await expect(page).toHaveTitle('Part1 (1) - Parametric');
  const files = await page.evaluate(() => Object.fromEntries([...(window as unknown as Mock).__files].map(([k, v]) => [k, v.text.slice(0, 10)])));
  expect(files['/tester/AppData/parametric/Parts/Part1.parametric']).toBe('other tab');
  expect(Object.keys(files)).toContain('/tester/AppData/parametric/Parts/Part1 (1).parametric');
  expect(errors).toEqual([]);
});

for (const later of [false, true]) test(`recovering work on a cloud part ${later ? 'saved again since restores it as a copy' : 'restores it to the same file'}`, async ({ context }) => {
  const path = '/tester/AppData/parametric/Parts/Part1.parametric';
  const first = await context.newPage();
  await mockPuter(first);
  await openApp(first);
  await first.getByRole('button', { name: /New part/ }).click();
  await app(first);
  await first.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('save'));
  // A new part's title has no edit mark before the save either: wait for the file.
  await expect.poll(() => first.evaluate((path) => (window as unknown as Mock).__files.has(path), path)).toBe(true);
  const saved = await first.evaluate((path) => (window as unknown as Mock).__files.get(path)!, path);
  await first.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.store.change('E', (d) => { d.variables.push({ name: 'Unsaved', expr: '1' }); }));
  await expect.poll(() => first.evaluate(async (url) => (await import(url)).readRecovery(), '/src/platform/files.ts'), { timeout: 10_000 }).toContain('"name":"Unsaved"');
  await first.close({ runBeforeUnload: false });
  // The next visit sees the file as saved, or as saved again later (another device).
  const second = await context.newPage();
  await mockPuter(second);
  await second.addInitScript(({ path, saved, later }) => {
    (window as unknown as Mock).__files.set(path, later ? { text: 'saved later', modified: (saved.modified ?? 0) + 100 } : saved);
  }, { path, saved, later });
  await openApp(second);
  const offer = second.getByRole('dialog', { name: 'Recover unsaved work?' });
  if (later) await expect(offer).toContainText('restored as a new, unsaved copy');
  else await expect(offer).not.toContainText('copy');
  await offer.getByRole('button', { name: 'Restore' }).click();
  await expect(second).toHaveTitle('* Part1 - Parametric');
  expect(await second.evaluate(() => (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric.location)).toEqual(later ? null : { type: 'cloud', path });
  await second.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('save'));
  await expect(second).toHaveTitle(later ? 'Part1 (2) - Parametric' : 'Part1 - Parametric');
  expect(await second.evaluate((path) => (window as unknown as Mock).__files.get(path)!.text.slice(0, 11), path)).toBe(later ? 'saved later' : saved.text.slice(0, 11));
});

test('a cloud part too large to open is refused before it is downloaded, and a slow one says it is opening', async ({ page }) => {
  await mockPuter(page);
  await page.addInitScript(() => {
    const w = window as unknown as Mock & { puter: { fs: { readdir: (p: string) => Promise<{ name: string; size: number }[]>; read: (p: string) => Promise<Blob> } }; reads: string[]; releaseRead: () => void };
    w.__files.set('/tester/AppData/parametric/Parts/Huge.parametric', { text: '{}' });
    w.__files.set('/tester/AppData/parametric/Parts/Slow.parametric', { text: JSON.stringify({ format: 'parametric-part', version: 1, name: 'Slow', features: [] }) });
    const readdir = w.puter.fs.readdir;
    w.puter.fs.readdir = async (p) => (await readdir(p)).map((it) => (it.name === 'Huge.parametric' ? { ...it, size: 300_000_000 } : it));
    w.reads = [];
    const read = w.puter.fs.read;
    const gate = new Promise<void>((r) => { w.releaseRead = r; });
    w.puter.fs.read = async (p) => { w.reads.push(p); if (p.endsWith('Slow.parametric')) await gate; return read(p); };
  });
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  const open = async (name: string) => {
    await page.evaluate(() => { void (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('open'); });
    await page.getByRole('dialog', { name: 'Open' }).getByRole('button', { name: new RegExp(`^${name}`) }).click();
  };
  await open('Huge');
  await expect(page.locator('.toast.error')).toContainText('too large to open as a part (200 MB limit)');
  expect(await page.evaluate(() => (window as unknown as { reads: string[] }).reads)).toEqual([]);
  await open('Slow');
  await expect(page.getByRole('region', { name: 'Notifications' }).getByText('Opening "Slow"...')).toBeVisible();
  await page.evaluate(() => (window as unknown as { releaseRead: () => void }).releaseRead());
  await expect(page).toHaveTitle('Slow - Parametric');
  await expect(page.locator('.toast', { hasText: 'Opening "Slow"...' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a rename in another tab is kept when this tab discards the changes of a sketch it had open', async ({ context }) => {
  type W = Mock & { __parametric: import('../../src/app/app').App };
  const errors: string[] = [];
  const start = async () => {
    const p = await context.newPage();
    await mockPuter(p);
    errors.push(...await openApp(p));
    p.on('pageerror', (e) => errors.push(e.message));
    await app(p);
    return p;
  };
  const a = await start();
  await a.getByRole('button', { name: /New part/ }).click();
  await a.evaluate(() => (window as unknown as W).__parametric.commands.run('save'));
  // The title reads the same before the save: wait for the file itself.
  await expect.poll(() => a.evaluate(() => (window as unknown as W).__files.has('/tester/AppData/parametric/Parts/Part1.parametric'))).toBe(true);
  const text = await a.evaluate(() => (window as unknown as W).__files.get('/tester/AppData/parametric/Parts/Part1.parametric')!.text);
  const b = await start();
  await b.evaluate((t) => { (window as unknown as W).__files.set('/tester/AppData/parametric/Parts/Part1.parametric', { text: t }); }, text);
  await b.getByRole('button', { name: /Part1\.parametric/ }).click();
  await expect.poll(() => b.evaluate(() => (window as unknown as W).__parametric.location)).toEqual({ type: 'cloud', path: '/tester/AppData/parametric/Parts/Part1.parametric' });
  await b.evaluate(() => (window as unknown as W).__parametric.startSketchOn({ kind: 'base', plane: 'front' }));
  await a.evaluate(() => { void (window as unknown as W).__parametric.commands.get('rename')!.run(); });
  await a.getByRole('dialog', { name: 'Rename part' }).getByRole('textbox').fill('Renamed');
  await a.getByRole('button', { name: 'OK', exact: true }).click();
  await expect(b, errors.join('\n')).toHaveTitle('* Renamed - Parametric');
  // The sketch was finished for the rename, so nothing restores the old name.
  expect(await b.evaluate(() => !!(window as unknown as W).__parametric.sketchEditor)).toBe(false);
  await b.evaluate(() => { void (window as unknown as W).__parametric.discardSketch(); });
  await expect(b).toHaveTitle('* Renamed - Parametric');
  expect(errors).toEqual([]);
});

test('device file pickers name the media types of the files they open, and accept any file on iPhone and iPad', async ({ browser }) => {
  for (const ios of [false, true]) {
    const context = await browser.newContext(ios ? { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1' } : {});
    const page = await context.newPage();
    await openApp(page);
    await page.getByRole('button', { name: /New part/ }).click();
    for (const command of ['openDevice', 'importStep']) {
      const chooser = page.waitForEvent('filechooser');
      await page.evaluate((c) => { void (window as unknown as { __parametric: AppHandle }).__parametric.commands.run(c); }, command);
      const accept = (await (await chooser).element().getAttribute('accept'))!.split(',');
      expect(accept).toEqual(expect.arrayContaining(['.step', '.stp', '.igs', '.iges', '.sldprt', 'model/step', 'model/iges']));
      if (command === 'openDevice') expect(accept).toEqual(expect.arrayContaining(['.parametric', 'application/json']));
      expect(accept.includes('application/octet-stream')).toBe(ios);
    }
    await context.close();
  }
});

test('a hole whose positions point at a feature that is not a sketch can still be edited', async ({ page }) => {
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  const opened = await page.evaluate(async (urls) => {
    const { EXAMPLES } = await import(urls[0]);
    const { parseDocument, serializeDocument } = await import(urls[1]);
    const a = (window as unknown as { __parametric: import('../../src/app/app').App }).__parametric;
    const doc = JSON.parse(serializeDocument(EXAMPLES[0].make()));
    const hole = doc.features.find((f: { type: string }) => f.type === 'hole');
    // A damaged or hand-edited file: the hole's positions are the hole itself.
    hole.sketch = hole.id;
    a.loadDocument(parseDocument(JSON.stringify(doc)), null);
    await a.whenBuilt();
    a.editFeature(hole.id);
    return !!a.panel;
  }, ['/src/app/examples.ts', '/src/model/document.ts']);
  expect(opened).toBe(true);
  await expect(page.locator('.pm')).toContainText('Positions');
  expect(errors).toEqual([]);
});

test('a save Puter refuses for lack of permission says so and offers Save As', async ({ page }) => {
  await mockPuter(page);
  const errors = await openApp(page);
  await page.getByRole('button', { name: /New part/ }).click();
  await app(page);
  await page.evaluate(() => (window as unknown as { __parametric: AppHandle }).__parametric.commands.run('save'));
  await expect(page).toHaveTitle('Part1 - Parametric');
  await page.evaluate(() => {
    const w = window as unknown as { __parametric: AppHandle; puter: { fs: { write: () => Promise<unknown> } }; __savePick: () => Promise<string> };
    // The owner made the share view only.
    w.puter.fs.write = async () => { throw { status: 403, code: 'forbidden', message: 'Forbidden' }; };
    w.__savePick = async () => '/tester/Documents/My copy.parametric';
    w.__parametric.store.change('E', (d) => { d.variables.push({ name: 'Mine', expr: '1' }); });
    w.__parametric.commands.run('save');
  });
  const alert = page.getByRole('alert').filter({ hasText: 'Could not save' });
  await expect(alert).toContainText('You do not have permission to change this file');
  await alert.getByRole('button', { name: 'Save As...' }).click();
  await expect(page).toHaveTitle('My copy - Parametric');
  expect(await page.evaluate(() => JSON.parse((window as unknown as Mock).__files.get('/tester/Documents/My copy.parametric')!.text).variables[0].name)).toBe('Mine');
  expect(errors).toEqual([]);
});
