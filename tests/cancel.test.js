// Closing "Adjust by hand" while it is still reading. Run from the project folder: node --test
// app.js is loaded as it is, with the stand-ins in page.js.
const test = require('node:test');
const assert = require('node:assert');
const { loadPage, settle } = require('./page.js');

const find = (node, className) => (node.className === className ? node
    : (node.children ?? []).reduce((found, child) => found ?? find(child, className), undefined));

// Syncs a video, opens the dialog, and closes it before or after its sound has arrived.
async function closed({ afterReading }) {
    const page = await loadPage();
    await page.start();
    const graph = { curve: new Float32Array(1), mean: 1, binSecs: 0.001, windowStart: 0, windowSecs: 600 };
    const result = { blob: new Blob(['x']), offset: 600, confidence: 9, graph, apart: [], rivals: [] };
    page.reply({ type: 'done', result });
    await settle();

    let close;
    page.window.WaveSyncManual = {
        open: ({ load }) => {
            load(() => { }).catch(() => { });
            return new Promise((done) => { close = done; });
        },
    };
    find(page.$('videoList').children[0], 'manual').listeners.click();
    await settle();
    assert.strictEqual(page.sent.at(-1).type, 'tracks');
    if (afterReading) page.reply({ type: 'done', result: {} });
    await settle();
    close(null);
    await settle();
    return page;
}

test('closing while the sound is still being read stops the reading', async () => {
    const page = await closed({ afterReading: false });
    assert.strictEqual(page.workers[0].terminated, true);
    assert.strictEqual(page.workers.length, 2, 'a new worker takes over');

    page.$('form').listeners.submit({ preventDefault() { } });
    await settle();
    assert.strictEqual(page.sent.at(-1).type, 'sync');
    page.reply({ type: 'error', message: 'from the new worker' });
    await settle();
    assert.match(page.$('formError').textContent, /1 of 1 videos failed/, 'its answers are heard');
});

test('closing after the sound has arrived leaves the worker running', async () => {
    const page = await closed({ afterReading: true });
    assert.strictEqual(page.workers.length, 1);
    assert.strictEqual(page.workers[0].terminated, undefined);
});
