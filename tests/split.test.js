// Parts of a video that fit somewhere else than the rest. Run from the project folder: node --test
const test = require('node:test');
const assert = require('node:assert');
const dsp = require('../dsp.js');

// Samples stand in for the real units: pieces of 5000, 20 of leeway, parts 100 or more off count, within 2000.
const SIZES = { pieceLength: 5000, leeway: 20, minShift: 100, reach: 2000 };

function noise(length, seed) {
    let state = seed;
    return Float32Array.from({ length }, () => {
        state = (state * 48271) % 2147483647;
        return state / 2147483647 - 0.5;
    });
}

// Six pieces of the same sound as the recording at 50000, except that shift(i) moves piece i (null leaves it out).
function apartFor(shift) {
    const camera = noise(30000, 104729);
    const recording = noise(200000, 899809343);
    for (let i = 0; i < 6; i++) {
        const moved = shift(i);
        if (moved === null) continue;
        for (let n = i * 5000; n < (i + 1) * 5000; n++) recording[50000 + n + moved] += camera[n];
    }
    return dsp.findLag(recording, camera, SIZES);
}

test('findLag reports the part of a clip that fits somewhere else', () => {
    const result = apartFor((i) => (i < 2 ? 600 : 0));
    assert.strictEqual(result.lag, 50000);
    assert.deepStrictEqual(result.apart, [{ from: 0, to: 10000, lag: 50600 }]);
});

test('findLag keeps parts with different shifts apart, in either direction', () => {
    const result = apartFor((i) => (i === 1 ? -400 : i === 5 ? 900 : 0));
    assert.deepStrictEqual(result.apart, [{ from: 5000, to: 10000, lag: 49600 }, { from: 25000, to: 30000, lag: 50900 }]);
});

test('findLag does not report small differences, missing sound or a clip that fits', () => {
    assert.deepStrictEqual(apartFor(() => 0).apart, []);
    assert.deepStrictEqual(apartFor((i) => i * 15).apart, [], 'drift under the smallest shift');
    assert.deepStrictEqual(apartFor((i) => (i === 3 ? null : 0)).apart, [], 'a piece the recording does not have');
});

test('findLag by default reports parts at least 100 ms (1600 samples) from the rest', () => {
    const defaults = { pieceLength: 5000, leeway: 20, reach: 2000 };
    const camera = noise(30000, 104729);
    for (const [shift, expected] of [[1200, []], [1800, [{ from: 0, to: 5000, lag: 51800 }]]]) {
        const recording = noise(200000, 899809343);
        for (let n = 0; n < 30000; n++) recording[50000 + n + (n < 5000 ? shift : 0)] += camera[n];
        assert.deepStrictEqual(dsp.findLag(recording, camera, defaults).apart, expected);
    }
});

test('findLag does not report a sound that also fits where it should', () => {
    const camera = noise(30000, 104729);
    const recording = noise(200000, 899809343);
    for (let n = 0; n < 30000; n++) recording[50000 + n] += camera[n];
    for (let n = 0; n < 5000; n++) recording[50600 + n] += camera[n]; // an echo of piece 0, as loud as the real one
    assert.deepStrictEqual(dsp.findLag(recording, camera, SIZES).apart, []);
});

// The camera's sound at 50000 in the recording, and again at each [position, level] in `also`.
function rivalsFor(also, shift = () => 0, options = SIZES) {
    const camera = noise(30000, 104729);
    const recording = noise(200000, 899809343);
    for (let n = 0; n < 30000; n++) recording[50000 + n + shift(Math.floor(n / 5000))] += camera[n];
    for (const [at, level] of also) {
        for (let n = 0; n < 30000; n++) recording[at + n] += level * camera[n];
    }
    return dsp.findLag(recording, camera, { ...options, rivalGap: 1000 });
}

test('findLag reports other places that match nearly as well', () => {
    const result = rivalsFor([[120000, 1]]);
    assert.strictEqual(result.rivals.length, 1);
    const places = [result.lag, result.rivals[0].lag].sort((a, b) => a - b);
    assert.ok(Math.abs(places[0] - 50000) <= 20 && Math.abs(places[1] - 120000) <= 20, `${places}`);
    assert.ok(result.rivals[0].strength > 0.8 * result.confidence, `${result.rivals[0].strength}`);
});

test('findLag lists several rivals once each, strongest first', () => {
    const result = rivalsFor([[90000, 0.95], [140000, 1]]);
    assert.strictEqual(result.rivals.length, 2);
    assert.ok(result.rivals[0].strength >= result.rivals[1].strength);
});

test('findLag does not report a clearly weaker place, or one it already calls out of step', () => {
    assert.deepStrictEqual(rivalsFor([]).rivals, []);
    assert.deepStrictEqual(rivalsFor([[120000, 0.4]]).rivals, [], 'a much weaker copy');
    // half the clip 1500 later: its position scores like the first half's, and is reported as out of step
    const split = rivalsFor([], (i) => (i < 3 ? 1500 : 0));
    assert.ok(split.apart.length, 'the case really is out of step');
    assert.deepStrictEqual(split.rivals, []);
});
