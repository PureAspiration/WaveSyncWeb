// A stand-in page and worker, with app.js loaded into them as it is.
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
    const workers = [];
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
            constructor() { workers.push(this); }
            postMessage(message) { sent.push(message); }
            terminate() { this.terminated = true; }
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

    const reply = (message) => workers.at(-1).onmessage({ data: { id: sent.at(-1).id, ...message } });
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
    return { $, window, workers, stored, sent, start, reply, notices, windowListeners };
}

module.exports = { loadPage, settle };
