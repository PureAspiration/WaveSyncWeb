// The note of what was under way, shown if the page is killed. Run from the project folder: node --test
// app.js is loaded as it is, with a stand-in page and worker.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function element(props = {}) {
    return {
        children: [], listeners: {}, dataset: {}, files: [], value: '', textContent: '', validity: {},
        classList: { toggle() { } }, parentElement: { classList: { toggle() { } } }, nextElementSibling: { textContent: '', dataset: {} },
        addEventListener(type, handler) { this.listeners[type] = handler; },
        append(...nodes) { this.children.push(...nodes); },
        prepend(...nodes) { this.children.unshift(...nodes); },
        replaceChildren(...nodes) { this.children = nodes; },
        before() { }, setAttribute() { },
        get previousElementSibling() { return element(); }, querySelectorAll: () => [],
        ...props,
    };
}

const settle = () => new Promise((done) => setImmediate(done));

// Loads the page. `stored` is what localStorage holds; `alone` is false when another WaveSync tab is open.
async function loadPage({ stored = {}, alone = true } = {}) {
    const byId = {};
    const windowListeners = {};
    const sent = [];
    let worker;
    const $ = (id) => (byId[id] ??= element());
    const window = {
        WaveSyncDSP: require('../dsp.js'),
        Worker: true, AudioDecoder: true, AudioEncoder: true,
        addEventListener(type, handler) { windowListeners[type] = handler; },
    };
    const context = vm.createContext({
        window,
        document: { getElementById: $, createElement: () => element(), querySelectorAll: () => [] },
        Worker: class {
            constructor() { worker = this; }
            postMessage(message) { sent.push(message); }
        },
        localStorage: {
            getItem: (key) => stored[key] ?? null,
            setItem(key, value) { stored[key] = String(value); },
            removeItem(key) { delete stored[key]; },
        },
        navigator: {
            locks: { request: async (name, options, run) => (options.ifAvailable ? run(alone ? {} : null) : undefined) },
            storage: { getDirectory: async () => ({ keys: async function* () { } }) },
        },
        matchMedia: () => ({ matches: true }),
        URL: { createObjectURL: () => 'blob:x', revokeObjectURL() { } },
        File, Blob,
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8'), context);
    await settle();

    const reply = (message) => worker.onmessage({ data: { id: sent.at(-1).id, ...message } });
    // Starts a sync of one 414 MB video and stops once the worker has been asked.
    async function start() {
        $('videos').files = [{ name: 'clip.mov', size: 414e6 }];
        const listed = $('videos').listeners.change();
        await settle();
        reply({ type: 'done', result: { date: null } });
        await listed;
        $('recording').files = [{ name: 'rec.m4a', size: 1 }];
        $('recordingStart').value = '2026-01-01T00:00:00Z';
        $('windowSecs').value = '600';
        $('padding').value = '0';
        const row = $('videoList').children[0];
        row.children.find((c) => c.type === 'text').value = '2026-01-01T00:10:00Z';
        $('form').listeners.submit({ preventDefault() { } });
        await settle();
    }

    const notices = () => $('form').children.map((c) => c.textContent);
    return { $, stored, sent, start, reply, notices, windowListeners };
}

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
