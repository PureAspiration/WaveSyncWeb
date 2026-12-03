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

test('findLag locates a clip in a long recording, across FFT blocks', () => {
    const recording = noise(300000);
    for (const lag of [0, 17, 123456, 300000 - 5000]) {
        const clip = recording.slice(lag, lag + 5000);
        const result = dsp.findLag(recording, clip, { fftSize: 16384 });
        assert.strictEqual(result.lag, lag);
        assert.ok(result.confidence > 10, `confidence ${result.confidence}`);
    }
});

test('findLag matches a brute-force correlation, including confidence', () => {
    const recording = noise(3000, 5);
    const clip = noise(256, 9);
    const magnitudes = [];
    for (let k = 0; k <= recording.length - clip.length; k++) {
        let sum = 0;
        for (let i = 0; i < clip.length; i++) sum += recording[k + i] * clip[i];
        magnitudes.push(Math.abs(sum));
    }
    const peak = Math.max(...magnitudes);
    const mean = magnitudes.reduce((a, b) => a + b) / magnitudes.length;
    const result = dsp.findLag(recording, clip, { fftSize: 1024 });
    assert.strictEqual(result.lag, magnitudes.indexOf(peak));
    assert.ok(Math.abs(result.confidence - peak / mean) < 1e-6);
});

test('findLag does not let padded silence inflate confidence', () => {
    const padded = new Float32Array(200000);
    padded.set(noise(20000, 3), 150000);
    const result = dsp.findLag(padded, noise(5000, 11), { audioStart: 150000, audioEnd: 170000 });
    assert.ok(result.confidence < 10, `unrelated audio scored ${result.confidence}`);
});

test('findLag reports no confidence for a silent clip', () => {
    const result = dsp.findLag(noise(20000), new Float32Array(1000));
    assert.ok(!(result.confidence >= 10));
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
