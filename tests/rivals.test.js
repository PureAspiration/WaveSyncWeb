// The warning that other places match nearly as well. Run from the project folder: node --test
// app.js is loaded as it is, with the stand-ins in page.js.
const test = require('node:test');
const assert = require('node:assert');
const { loadPage, settle } = require('./page.js');

// Everything written anywhere inside an element.
const words = (node) => [node.textContent, ...(node.children ?? []).map(words)].join(' ');

async function synced(confidence, rivals) {
    const page = await loadPage();
    await page.start();
    const graph = { curve: new Float32Array(1), mean: 1, binSecs: 0.001, windowStart: 0, windowSecs: 600 };
    page.reply({ type: 'done', result: { blob: new Blob(['x']), offset: 600, confidence, graph, apart: [], rivals } });
    await settle();
    return words(page.$('videoList').children[0]);
}

const RIVALS = [{ offset: 977.82, strength: 8.4 }];

test('a good match with a rival says where it is and how strong', async () => {
    const shown = await synced(9.1, RIVALS);
    assert.match(shown, /More than one match/);
    assert.match(shown, /16:17\.820.*8\.4×/);
});

test('a weak match is only called weak', async () => {
    const shown = await synced(4.9, [{ offset: 977.82, strength: 4.5 }]);
    assert.match(shown, /Weak match/);
    assert.doesNotMatch(shown, /More than one match/);
});

// Browsers keep scripts for hours, so after a deploy a new page can be answered by an old worker.
test('a result from a worker that does not list rivals is still shown', async () => {
    assert.match(await synced(9.1, undefined), /Download/);
});

test('a match with no rival says nothing about it', async () => {
    assert.doesNotMatch(await synced(9.1, []), /More than one match/);
});
