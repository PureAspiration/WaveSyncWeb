// The "Adjust by hand" dialog itself. Run from the project folder: node --test
// manual.js is loaded as it is, with a stand-in page and sound output.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const v8 = require('node:v8');

v8.setFlagsFromString('--expose-gc');
const collect = vm.runInNewContext('gc');

const settle = () => new Promise((done) => setImmediate(done));
const RATE = 16000;

// Canvases are 1000 px wide; below an 18 px ruler the video lane ends at 118 and the recording lane at 218.
function element() {
    const pen = new Proxy({ measureText: () => ({ width: 10 }) }, {
        get: (target, name) => target[name] ?? (() => { }),
        set: () => true,
    });
    return {
        listeners: {}, children: [], dataset: {}, textContent: '', returnValue: '',
        addEventListener(type, handler) { this.listeners[type] = handler; },
        replaceChildren(...nodes) { this.children = nodes; },
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 218 }),
        getContext: () => pen,
        querySelector: () => ({ value: 'both' }),
        querySelectorAll: () => [],
        close(value) { this.returnValue = value; this.listeners.close(); },
        play: async () => { },
        showModal() { }, setPointerCapture() { }, setAttribute() { }, getAttribute: () => null, removeAttribute() { },
        load() { }, pause() { }, focus() { },
    };
}

function loadDialog() {
    const byId = {};
    const $ = (id) => (byId[id] ??= element());
    const self = {};
    class AudioContext {
        currentTime = 0;
        destination = {};
        resume() { }
        close() { }
        createBuffer() { return { copyToChannel() { } }; }
        createBufferSource() { return { connect: (to) => to, start() { }, stop() { } }; }
        createGain() { return { gain: {}, connect() { } }; }
    }
    const context = vm.createContext({
        self,
        window: { AudioContext, addEventListener() { } },
        document: { getElementById: $, createElement: () => element() },
        navigator: {},
        getComputedStyle: () => ({ getPropertyValue: () => '' }),
        requestAnimationFrame() { },
        URL: { createObjectURL: () => 'blob:x', revokeObjectURL() { } },
        Float32Array,
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'manual.js'), 'utf8'), context);
    return { $, open: self.WaveSyncManual.open };
}

// Opens it on a 10 s video, so 100 px of the lanes is 1 s. `tracks` makes the two sounds.
async function opened(tracks = () => ({ camera: new Float32Array(10 * RATE), recording: new Float32Array(30 * RATE) })) {
    const { $, open } = loadDialog();
    const curve = new Float32Array(20000);
    curve[5000] = 9;
    curve[15000] = 8;
    const result = open({
        file: { name: 'clip.mov' }, offset: 5, auto: 5, windowStart: 0, windowSecs: 10, curve, binSecs: 0.001, mean: 1,
        load: async () => tracks(),
    });
    await settle();
    const lanes = (type, x, y, pointerId = 1) => $('manualLanes').listeners[type](
        { type, pointerId, button: 0, clientX: x, clientY: y });
    const time = () => $('manualTime').textContent.split(' / ')[0];
    return { $, result, lanes, time };
}

const VIDEO = 60, RECORDING = 170, RULER = 8;

test('dragging the video sound moves the playback cursor with the pointer', async () => {
    const { $, lanes, time } = await opened();
    const offset = $('manualOffset').textContent;
    lanes('pointerdown', 200, VIDEO);
    lanes('pointermove', 700, VIDEO);
    assert.strictEqual(time(), '0:07.000');
    lanes('pointermove', 350, VIDEO);
    assert.strictEqual(time(), '0:03.500');
    lanes('pointermove', 1400, VIDEO);
    assert.strictEqual(time(), '0:10.000', 'past the edge it stops at the edge of what is shown');
    lanes('pointerup', 1400, VIDEO);
    assert.strictEqual($('manualOffset').textContent, offset, 'the position is not moved');
});

test('while playing, the sound stops for the drag and carries on from where it was let go', async () => {
    for (const end of ['pointerup', 'pointercancel']) {
        const { $, lanes, time } = await opened();
        $('manualPlay').listeners.click();
        assert.strictEqual($('manualPlay').textContent, 'Pause');
        lanes('pointerdown', 100, VIDEO);
        lanes('pointermove', 600, VIDEO);
        assert.strictEqual($('manualPlay').textContent, 'Play', 'quiet while dragging');
        lanes(end, 600, VIDEO);
        assert.strictEqual($('manualPlay').textContent, 'Pause', end);
        assert.strictEqual(time(), '0:06.000');
    }
});

test('the ruler still scrolls and the recording lane still slides', async () => {
    const { $, lanes, time } = await opened();
    $('manualZoomIn').listeners.click();
    lanes('pointerdown', 500, RULER);
    lanes('pointermove', 300, RULER);
    lanes('pointerup', 300, RULER);
    assert.strictEqual(time(), '0:00.000', 'scrolling leaves the cursor');
    const offset = $('manualOffset').textContent;
    lanes('pointerdown', 500, RECORDING);
    lanes('pointermove', 600, RECORDING);
    lanes('pointerup', 600, RECORDING);
    assert.notStrictEqual($('manualOffset').textContent, offset);
});

test('closing the dialog lets go of its sound, however it is closed', async () => {
    for (const button of ['manualCancel', 'manualClose', 'manualApply']) {
        let sounds;
        const { $ } = await opened(() => {
            const tracks = { camera: new Float32Array(10 * RATE), recording: new Float32Array(30 * RATE) };
            sounds = [new WeakRef(tracks.camera), new WeakRef(tracks.recording)];
            return tracks;
        });
        $('manualPlay').listeners.click();
        $(button).listeners.click();
        await settle();
        collect();
        assert.deepStrictEqual(sounds.map((sound) => sound.deref() === undefined), [true, true], button);
    }
});
