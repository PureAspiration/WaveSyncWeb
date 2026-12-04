// The sums behind "Adjust by hand". Run from the project folder: node --test
const test = require('node:test');
const assert = require('node:assert');
const dsp = require('../dsp.js');
const manual = require('../manual.js');

test('findLag can return its score curve, reduced to the best score in each bin', () => {
    const recording = Float32Array.from({ length: 40000 }, (_, i) => Math.sin(i * i * 0.37) * 0.5);
    const clip = recording.slice(12345, 17345);
    const plain = dsp.findLag(recording, clip, { pieceLength: 1000, leeway: 8 });
    const result = dsp.findLag(recording, clip, { pieceLength: 1000, leeway: 8, curveStep: 16 });
    assert.strictEqual(plain.curve, undefined);
    assert.strictEqual(result.curve.length, Math.ceil((40000 - 5000 + 1) / 16));
    const top = result.curve.indexOf(Math.max(...result.curve));
    assert.ok(Math.abs(top * 16 - 12345) <= 16 + 8, `top bin ${top}`);
    assert.ok(Math.abs(result.curve[top] / result.mean - result.confidence) < 1e-3);
});

test('dragging the recording to the right makes the video start earlier in it', () => {
    // 10 s across 1000 px: 100 px is 1 s
    assert.strictEqual(manual.slide(50, 100, 1000, 10), 49);
    assert.strictEqual(manual.slide(50, -100, 1000, 10), 51);
});

test('zooming keeps the anchor where it is and stays inside the video', () => {
    const view = manual.zoom({ start: 0, span: 100 }, 4, 50, 100);
    assert.deepStrictEqual(view, { start: 37.5, span: 25 });
    assert.deepStrictEqual(manual.zoom(view, 0.01, 50, 100), { start: 0, span: 100 });
    assert.deepStrictEqual(manual.zoom({ start: 0, span: 100 }, 1e9, 0, 100), { start: 0, span: manual.MIN_SPAN });
    assert.deepStrictEqual(manual.pan({ start: 90, span: 10 }, 5, 100), { start: 90, span: 10 });
});

test('envelope columns match the lowest and highest sample', () => {
    const data = Float32Array.from({ length: 50000 }, (_, i) => Math.sin(i * 0.013) * Math.cos(i * 0.0007));
    const wave = manual.envelope(data);
    for (const [from, to] of [[0, 50000], [1000, 1040], [1234, 9876], [49000, 60000], [-500, 700]]) {
        const inside = data.subarray(Math.max(0, from), Math.min(data.length, to));
        const [low, high] = wave.range(from, to);
        // Blocks may reach a little past the asked range, never fall short of it.
        assert.ok(low <= Math.min(...inside) + 1e-7 && high >= Math.max(...inside) - 1e-7, `${from}..${to}`);
        assert.ok(high <= 1 && low >= -1);
    }
    assert.deepStrictEqual(wave.range(60000, 70000), [0, 0]);
});

test('peaks are the highest places that are far enough apart', () => {
    const curve = new Float32Array(1000);
    curve[100] = 5; curve[103] = 4.9; curve[500] = 3; curve[900] = 4;
    assert.deepStrictEqual(manual.topPeaks(curve, 50, 3), [100, 900, 500]);
    assert.strictEqual(manual.highest(curve, 480, 520), 500);
    assert.strictEqual(manual.highest(curve, -5, 2000), 100);
});

test('times are shown as minutes and seconds to the millisecond', () => {
    assert.strictEqual(manual.clock(1919.9884), '31:59.988');
    assert.strictEqual(manual.clock(-3.5), '-0:03.500');
    assert.strictEqual(manual.clock(59.9996), '1:00.000');
});

test('preview volume never lets the two tracks together clip', () => {
    // mostly silent, with loud bursts, like a radio recording
    const radio = new Float32Array(160000);
    for (let i = 0; i < 1600; i++) radio[50000 + i] = i % 2 ? 1.07 : -1.07;
    assert.ok(Math.abs(manual.previewGain(radio) * 1.07 - 0.5) < 1e-6);
    // a quiet steady track is turned up, but not without limit
    const hum = Float32Array.from({ length: 16000 }, (_, i) => (i % 2 ? 0.02 : -0.02));
    assert.ok(Math.abs(manual.previewGain(hum) - 5) < 1e-4);
    assert.strictEqual(manual.previewGain(new Float32Array(1000)), 30);
});
