// The note of what was under way, shown if the page is killed. Run from the project folder: node --test
// app.js is loaded as it is, with the stand-ins in page.js.
const test = require('node:test');
const assert = require('node:assert');
const { loadPage, settle } = require('./page.js');

const only = (stored) => Object.values(stored);

test('the step under way is kept while a video syncs, and dropped when it finishes', async () => {
    const page = await loadPage();
    await page.start();
    page.reply({ type: 'progress', text: 'Mixing audio', fraction: 0.75 });
    assert.strictEqual(only(page.stored).length, 1);
    assert.match(only(page.stored)[0], /Mixing audio.*video 1 of 1.*414 MB/);
    page.reply({ type: 'error', message: 'This video has no sound to match.' });
    await settle();
    assert.deepStrictEqual(only(page.stored), [], 'an error is shown on the page, so it is not a crash');
});

test('the worker is told it is on a phone, so it will not hold a large output in memory', async () => {
    const page = await loadPage();
    await page.start();
    assert.strictEqual(page.sent.at(-1).job.phone, true);
});

test('a note left behind is shown on the next visit, but not while another tab is working', async () => {
    const before = await loadPage();
    await before.start();
    before.reply({ type: 'progress', text: 'Saving video', fraction: 0.8 });

    const next = await loadPage({ stored: { ...before.stored } });
    assert.match(next.notices().join(' '), /stopped.*Saving video/);
    const second = await loadPage({ stored: { ...before.stored }, alone: false });
    assert.deepStrictEqual(second.notices(), []);
    assert.deepStrictEqual((await loadPage()).notices(), []);
});

test('leaving the page on purpose during a sync leaves no note', async () => {
    const page = await loadPage();
    await page.start();
    page.windowListeners.pagehide();
    assert.deepStrictEqual(only(page.stored), []);
});

test('leaving an idle page keeps the note from an earlier stop', async () => {
    const page = await loadPage({ stored: { 'wavesync-unfinished': 'Matching (video 1 of 1, 414 MB)' } });
    page.windowListeners.pagehide();
    assert.strictEqual(only(page.stored).length, 1);
});
