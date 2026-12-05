// Run from the wavesync folder: node --test
const test = require('node:test');
const assert = require('node:assert');
const dsp = require('../dsp.js');
const mp4 = require('../mp4meta.js');

const RATE = 16000;

function noise(length, seed = 1) {
    let state = seed;
    const out = new Float32Array(length);
    for (let i = 0; i < length; i++) {
        state = (state * 48271) % 2147483647;
        out[i] = state / 2147483647 - 0.5;
    }
    return out;
}

function sine(freq, rate, length) {
    return Float32Array.from({ length }, (_, i) => Math.sin(2 * Math.PI * freq * i / rate));
}

function rms(data, from = 0, to = data.length) {
    let sum = 0;
    for (let i = from; i < to; i++) sum += data[i] * data[i];
    return Math.sqrt(sum / (to - from));
}

test('parseDuration reads seconds, minutes and both', () => {
    assert.strictEqual(dsp.parseDuration('30s'), 30);
    assert.strictEqual(dsp.parseDuration('2m'), 120);
    assert.strictEqual(dsp.parseDuration('1m30s'), 90);
    assert.strictEqual(dsp.parseDuration('45'), 45);
    assert.strictEqual(dsp.parseDuration(''), 0);
});

test('parseDuration rejects other text', () => {
    assert.throws(() => dsp.parseDuration('soon'), /30s, 2m, 1m30s/);
    assert.throws(() => dsp.parseDuration('-5s'));
});

test('parseDate accepts exiftool and ISO forms with Z or an offset', () => {
    const expected = Date.UTC(2026, 8, 30, 3, 49, 0);
    assert.strictEqual(dsp.parseDate('2026:09:30 03:49:00Z'), expected);
    assert.strictEqual(dsp.parseDate('2026-09-30T15:49:00+12:00'), expected);
    assert.strictEqual(dsp.parseDate('2026-09-30 16:49:00+1300'), expected);
    assert.strictEqual(dsp.parseDate(' 2026-09-30T03:49:00.000Z '), expected);
});

test('parseDate refuses missing zones and nonsense', () => {
    assert.strictEqual(dsp.parseDate('2026-09-30 03:49:00'), null);
    assert.strictEqual(dsp.parseDate('2026-09-30'), null);
    assert.strictEqual(dsp.parseDate('2026-13-30 03:49:00Z'), null);
    assert.strictEqual(dsp.parseDate(''), null);
});

test('pickedDate keeps the zone it is given and fills in missing seconds', () => {
    assert.strictEqual(dsp.pickedDate('2026-11-27T04:27:00', 'Z'), '2026-11-27T04:27:00Z');
    assert.strictEqual(dsp.pickedDate('2026-11-27T17:27', '+13:00'), '2026-11-27T17:27:00+13:00');
    assert.strictEqual(dsp.pickedDate('2026-11-27T17:27:05.000', '-05:30'), '2026-11-27T17:27:05-05:30');
});

test('pickedDate uses this device\'s zone when given none', () => {
    for (const wall of ['2026-01-15T12:00:00', '2026-07-15T12:00:00']) {
        assert.strictEqual(dsp.parseDate(dsp.pickedDate(wall, '')), new Date(wall).getTime());
    }
});

test('pickedDate gives nothing for an unfinished or impossible date', () => {
    assert.strictEqual(dsp.pickedDate('', 'Z'), null);
    assert.strictEqual(dsp.pickedDate('', ''), null);
    assert.strictEqual(dsp.pickedDate('20260-11-27T17:27', 'Z'), null);
});

test('switchZone keeps the moment and swaps between UTC and the device offset', () => {
    for (const utc of ['2026-01-15T12:00:00Z', '2026-07-15T23:30:00Z']) {
        const local = dsp.switchZone(utc);
        assert.match(local, /[+-]\d\d:\d\d$/);
        assert.strictEqual(dsp.parseDate(local), dsp.parseDate(utc));
        assert.strictEqual(new Date(local.slice(0, 19)).getTime(), dsp.parseDate(utc));
        assert.strictEqual(dsp.switchZone(local), utc);
    }
    assert.strictEqual(dsp.switchZone('2026-11-27T17:27:00+13:00'), '2026-11-27T04:27:00Z');
    assert.strictEqual(dsp.switchZone('not a date'), null);
});

test('highpass removes engine-range rumble and keeps speech range', () => {
    const low = dsp.highpass(sine(60, RATE, RATE), RATE);
    const high = dsp.highpass(sine(1500, RATE, RATE), RATE);
    assert.ok(rms(low, 4000, 12000) < 0.001, `60 Hz left at ${rms(low, 4000, 12000)}`);
    assert.ok(Math.abs(rms(high, 4000, 12000) - Math.SQRT1_2) < 0.01);
});

test('resampler keeps timing and level from 48 kHz and 44.1 kHz', () => {
    for (const inRate of [48000, 44100, 8000]) {
        const resampler = new dsp.Resampler(inRate, RATE);
        const out = dsp.concat([resampler.process(sine(1000, inRate, inRate)), resampler.flush()]);
        assert.ok(Math.abs(out.length - RATE) <= 2, `${inRate}: length ${out.length}`);
        const expected = sine(1000, RATE, out.length);
        const error = out.map((v, i) => v - expected[i]);
        assert.ok(rms(error, 200, out.length - 200) < 0.01, `${inRate}: error ${rms(error, 200, out.length - 200)}`);
    }
});

test('resampler suppresses tones above the new Nyquist', () => {
    const resampler = new dsp.Resampler(48000, RATE);
    const out = dsp.concat([resampler.process(sine(12000, 48000, 48000)), resampler.flush()]);
    assert.ok(rms(out, 200, out.length - 200) < 0.01);
});

test('resampler gives the same result when fed in uneven chunks', () => {
    const input = noise(20000);
    const whole = new dsp.Resampler(44100, RATE);
    const expected = dsp.concat([whole.process(input), whole.flush()]);
    const split = new dsp.Resampler(44100, RATE);
    const parts = [];
    for (let at = 0, size = 1; at < input.length; at += size, size = (size * 7) % 1999 + 1) {
        parts.push(split.process(input.subarray(at, at + size)));
    }
    parts.push(split.flush());
    assert.deepStrictEqual(dsp.concat(parts), expected);
});

// ── Matching ────────────────────────────────────────────────────────────────

const WEAK = 5; // MIN_CONFIDENCE in app.js
const SIZES = { pieceLength: 5000, leeway: 20 };

function add(target, at, source, gain) {
    for (let i = 0; i < source.length; i++) target[at + i] += gain * source[i];
}

// `shared` is what both devices hear; the camera adds noise of its own. The seeds are far apart because
// noise() gives related sequences for small related seeds such as 1, 2 and 3.
function scene() {
    const shared = noise(30000, 104729);
    const camera = noise(30000, 15485863);
    add(camera, 0, shared, 1);
    return { shared, camera, recording: noise(200000, 899809343) };
}

test('findLag locates a clip in a long recording, across FFT blocks', () => {
    const recording = noise(300000);
    for (const lag of [0, 17, 123456, 300000 - 5000]) {
        const clip = recording.slice(lag, lag + 5000);
        const result = dsp.findLag(recording, clip, { pieceLength: 1000, leeway: 20, fftSize: 4096 });
        assert.strictEqual(result.lag, lag);
        assert.ok(result.confidence > WEAK, `confidence ${result.confidence}`);
    }
});

test('findLag matches the same method written out directly', () => {
    const recording = noise(3000, 5);
    const clip = noise(256, 9);
    add(clip, 0, recording.slice(1700, 1956), 0.8);
    for (let i = 600; i < 900; i++) recording[i] *= 20;
    const size = 64, count = 4, leeway = 5, lags = recording.length - clip.length + 1;

    const similarity = (i, k) => {
        let dot = 0, a = 0, b = 0;
        for (let n = 0; n < size; n++) {
            const x = recording[k + n], y = clip[i * size + n];
            dot += x * y; a += x * x; b += y * y;
        }
        return Math.abs(dot) / Math.sqrt(a * b);
    };
    const near = (i, lag) => {
        let best = { value: -1, place: 0 };
        const from = Math.max(0, lag + i * size - leeway);
        for (let k = from; k <= Math.min(recording.length - size, lag + i * size + leeway); k++) {
            const value = similarity(i, k);
            if (value > best.value) best = { value, place: k - i * size };
        }
        return best;
    };
    const pieces = [0, 1, 2, 3];
    const scores = Array.from({ length: lags }, (_, lag) => pieces.reduce((sum, i) => sum + near(i, lag).value, 0));
    const peak = Math.max(...scores);
    const mean = scores.reduce((x, y) => x + y) / lags;
    const places = pieces.map((i) => near(i, scores.indexOf(peak))).sort((x, y) => x.place - y.place);
    const half = places.reduce((sum, p) => sum + p.value, 0) / 2;
    let running = 0;
    const expected = places.find((p) => (running += p.value) >= half).place;

    const result = dsp.findLag(recording, clip, { pieceLength: size, leeway, fftSize: 128 });
    assert.strictEqual(count, Math.floor(clip.length / size + 0.5));
    assert.strictEqual(result.lag, expected);
    assert.ok(Math.abs(result.confidence - peak / mean) < 1e-4, `${result.confidence} against ${peak / mean}`);
});

test('findLag is not fooled by a loud unrelated stretch', () => {
    const { shared, camera, recording } = scene();
    add(recording, 50000, shared, 0.3);
    for (let i = 120000; i < 180000; i++) recording[i] *= 20;
    const result = dsp.findLag(recording, camera, SIZES);
    assert.strictEqual(result.lag, 50000);
    assert.ok(result.confidence >= WEAK, `confidence ${result.confidence}`);
});

test('findLag allows for small timing differences between pieces', () => {
    const { shared, camera, recording } = scene();
    // Each piece sits 3 samples later than the one before, next to a weaker copy with no such difference.
    for (let i = 0; i < 6; i++) add(recording, 50000 + i * 5003, shared.slice(i * 5000, (i + 1) * 5000), 0.6);
    add(recording, 130000, camera, 0.15);
    const { lag } = dsp.findLag(recording, camera, SIZES);
    assert.ok(Math.abs(lag - 50000) <= 15, `lag ${lag}`);
});

test('findLag finds a clip that starts before the recording does', () => {
    const { shared, camera, recording } = scene();
    recording.fill(0, 0, 10000);
    add(recording, 10000, shared.slice(10000), 1);
    assert.strictEqual(dsp.findLag(recording, camera, SIZES).lag, 0);
});

test('findLag takes a clip shorter than one piece', () => {
    const recording = noise(50000);
    assert.strictEqual(dsp.findLag(recording, recording.slice(20000, 23000), SIZES).lag, 20000);
});

test('findLag does not let padded silence inflate confidence', () => {
    const padded = new Float32Array(200000);
    padded.set(noise(40000, 3), 150000);
    const result = dsp.findLag(padded, noise(30000, 11), SIZES);
    assert.ok(result.confidence < WEAK, `unrelated audio scored ${result.confidence}`);
});

test('findLag reports no confidence for a silent clip or recording', () => {
    for (const [recording, clip] of [[noise(20000), new Float32Array(1000)], [new Float32Array(20000), noise(1000)]]) {
        const result = dsp.findLag(recording, clip, SIZES);
        assert.strictEqual(result.confidence, 0);
    }
});

// ── MP4 metadata ────────────────────────────────────────────────────────────

const text = (s) => Uint8Array.from(Buffer.from(s, 'latin1'));
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return Uint8Array.from(b); };

function box(type, ...parts) {
    const body = Buffer.concat(parts.map((p) => Buffer.from(p)));
    return Uint8Array.from(Buffer.concat([Buffer.from(u32(body.length + 8)), Buffer.from(text(type)), body]));
}

const header = (type, creation, modification) =>
    box(type, u32(0), u32(creation), u32(modification), new Uint8Array(20));

function keysMeta(dateText) {
    const key = (name) => Uint8Array.from(Buffer.concat([Buffer.from(u32(name.length + 8)), Buffer.from(text('mdta' + name))]));
    const item = (index, value) => box(String.fromCharCode(0, 0, 0, index), box('data', u32(1), u32(0), text(value)));
    return box('meta',
        box('hdlr', u32(0), u32(0), text('mdta'), new Uint8Array(13)),
        box('keys', u32(0), u32(2), key('com.apple.quicktime.make'), key('com.apple.quicktime.creationdate')),
        box('ilst', item(1, 'Meta'), item(2, dateText)));
}

const trak = (creation) => box('trak', header('tkhd', creation, creation), box('mdia', header('mdhd', creation, creation)));
const has = (bytes, s) => Buffer.from(bytes).includes(Buffer.from(s, 'latin1'));

function allTimes(moov) {
    const found = [];
    const buffer = Buffer.from(moov);
    for (const type of ['mvhd', 'tkhd', 'mdhd']) {
        const at = buffer.indexOf(type);
        found.push([buffer.readUInt32BE(at + 8), buffer.readUInt32BE(at + 12)]);
    }
    return found;
}

const sourceMoov = box('moov', header('mvhd', 3000000000, 3000000500), trak(3000000000),
    box('udta', box('©xyz', text('+00.0000+000.0000/'))), keysMeta('2020-05-05T22:00:00+12:00'));
const outputMoov = box('moov', header('mvhd', 99, 99), trak(99), box('udta', box('name', text('processing-day'))));

test('patchMoov copies the original times and metadata boxes', () => {
    const result = mp4.patchMoov(outputMoov, sourceMoov, {});
    const track = [3000000000, 3000000000];
    assert.deepStrictEqual(allTimes(result), [[3000000000, 3000000500], track, track]);
    assert.ok(has(result, '+00.0000+000.0000/') && has(result, '2020-05-05T22:00:00+12:00'));
    assert.ok(!has(result, 'processing-day'));
    assert.strictEqual(Buffer.from(result).readUInt32BE(0), result.length);
});

test('patchMoov writes an edited date everywhere, keeping other metadata', () => {
    const date = new Date(Date.UTC(2021, 0, 2, 3, 4, 5));
    const seconds = date.getTime() / 1000 + 2082844800;
    const result = mp4.patchMoov(outputMoov, sourceMoov, { date, dateText: '2021-01-02T16:04:05+13:00', override: true });
    assert.deepStrictEqual(allTimes(result), Array(3).fill([seconds, seconds]));
    assert.ok(has(result, '2021-01-02T16:04:05+13:00') && !has(result, '2020-05-05'));
    assert.ok(has(result, 'Meta') && has(result, '+00.0000+000.0000/'));
    const again = mp4.patchMoov(outputMoov, result, {});
    assert.deepStrictEqual(Buffer.from(again), Buffer.from(result), 'rewritten boxes must still parse');
});

test('patchMoov keeps each track\'s own times, matched by media type', () => {
    const typed = (handler, track, media) => box('trak', header('tkhd', ...track),
        box('mdia', header('mdhd', ...media), box('hdlr', u32(0), u32(0), text(handler), new Uint8Array(13))));
    const source = box('moov', header('mvhd', 100, 101), typed('soun', [300, 301], [302, 303]), typed('vide', [200, 201], [202, 203]));
    const output = box('moov', header('mvhd', 9, 9), typed('vide', [9, 9], [9, 9]), typed('soun', [9, 9], [9, 9]));
    const result = Buffer.from(mp4.patchMoov(output, source, {}));
    const times = (type, from) => {
        const at = result.indexOf(type, from);
        return [result.readUInt32BE(at + 8), result.readUInt32BE(at + 12)];
    };
    const second = result.indexOf('trak', result.indexOf('trak') + 4);
    assert.deepStrictEqual([times('tkhd', 0), times('mdhd', 0)], [[200, 201], [202, 203]]);
    assert.deepStrictEqual([times('tkhd', second), times('mdhd', second)], [[300, 301], [302, 303]]);
});

test('patchMoov uses the given date when the original has no header time', () => {
    const date = new Date(Date.UTC(2021, 0, 2));
    const seconds = date.getTime() / 1000 + 2082844800;
    const source = box('moov', header('mvhd', 0, 0));
    assert.deepStrictEqual(allTimes(mp4.patchMoov(outputMoov, source, { date })), Array(3).fill([seconds, seconds]));
});

test('replaceMoov rebuilds a file around the new moov', async () => {
    const file = new Blob([box('ftyp', text('isom')), box('mdat', noiseBytes(1000)), sourceMoov]);
    const moov = await mp4.readMoov(file);
    assert.deepStrictEqual(Buffer.from(moov.bytes), Buffer.from(sourceMoov));
    const replaced = await mp4.replaceMoov(file, outputMoov);
    assert.deepStrictEqual(Buffer.from((await mp4.readMoov(replaced)).bytes), Buffer.from(outputMoov));
    assert.strictEqual(replaced.size, file.size - sourceMoov.length + outputMoov.length);
});

function noiseBytes(length) {
    return Uint8Array.from({ length }, (_, i) => (i * 31) & 255);
}

test('pickDate prefers the Apple creation date, then the header time', () => {
    const header1 = new Date(Date.UTC(2020, 4, 5, 10));
    const apple = mp4.pickDate({ creationTime: header1, raw: { 'com.apple.quicktime.creationdate': '2020-05-05T22:01:00+1200' } });
    assert.strictEqual(apple.text, '2020-05-05T22:01:00+12:00');
    assert.match(apple.source, /camera/i);
    const fallback = mp4.pickDate({ creationTime: header1, raw: { '©day': '2020' } });
    assert.strictEqual(fallback.text, '2020-05-05T10:00:00Z');
    assert.match(fallback.source, /header/i);
    assert.strictEqual(mp4.pickDate({}), null);
});
