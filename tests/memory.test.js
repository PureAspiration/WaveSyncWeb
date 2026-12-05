// How the worker keeps memory low while it saves a video. Run from the project folder: node --test
// worker.js is loaded as it is, with stand-ins for the browser and for Mediabunny.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// `storage` stands in for the browser's private file storage; without it that storage is unavailable.
function loadWorker(storage) {
    const context = vm.createContext({
        importScripts() { },
        console: { warn() { }, log() { } },
        self: {},
        navigator: { storage: storage ?? { getDirectory: async () => { throw new DOMException('denied', 'SecurityError'); } } },
        WritableStream, Blob,
        Mediabunny: {
            AudioSample: class { constructor(init) { Object.assign(this, init); } close() { } },
            EncodedPacketSink: class {
                constructor(track) { this.track = track; }
                async *packets() { yield* this.track.packets; }
            },
            StreamTarget: class StreamTarget { },
            BufferTarget: class BufferTarget { },
        },
        WaveSyncDSP: require('../dsp.js'),
        WaveSyncMP4: {},
        WaveSyncALAC: {},
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'worker.js'), 'utf8'), context);
    return context;
}

const RATE = 100;
const planes = (seconds) => [0, 1].map((c) => Float32Array.from({ length: seconds * RATE }, (_, i) => i + c / 2));

// Copies a video of one packet every half second next to `audioSecs` of sound, recording the order of both.
async function copy(videoSecs, audioSecs) {
    const worker = loadWorker();
    const events = [];
    const samples = [];
    const audio = {
        closed: 0,
        async add(sample) { events.push(['audio', sample.timestamp]); samples.push(sample); },
        close() { this.closed++; },
    };
    const video = {
        closed: 0,
        async add(packet) { events.push(['video', packet.timestamp]); },
        close() { this.closed++; },
    };
    const track = {
        getDecoderConfig: async () => ({}),
        packets: Array.from({ length: videoSecs * 2 }, (_, i) => ({ timestamp: i / 2 })),
    };
    const writeAudio = worker.audioWriter(audio, planes(audioSecs), RATE);
    await worker.copyVideo(video, track, writeAudio, () => { }, videoSecs);
    return { events, samples, audio, video };
}

test('copied video never runs ahead of the audio, nor the audio far ahead of it', async () => {
    const { events } = await copy(20, 20);
    let audioEnd = 0, videoAt = 0;
    for (const [kind, at] of events) {
        if (kind === 'audio') {
            assert.ok(at <= videoAt + 1, `audio at ${at} s while video is at ${videoAt} s`);
            audioEnd = at + 1;
        } else {
            videoAt = at;
            assert.ok(at < audioEnd, `video at ${at} s but audio only reaches ${audioEnd} s`);
        }
    }
});

test('all the audio is written once, unchanged, whichever of the two is longer', async () => {
    for (const [videoSecs, audioSecs] of [[5, 5], [3, 8], [8, 3]]) {
        const { samples, audio, video, events } = await copy(videoSecs, audioSecs);
        const [left, right] = planes(audioSecs);
        const got = samples.map((s) => [s.data.subarray(0, s.data.length / 2), s.data.subarray(s.data.length / 2)]);
        assert.deepStrictEqual(got.flatMap(([l]) => Array.from(l)), Array.from(left));
        assert.deepStrictEqual(got.flatMap(([, r]) => Array.from(r)), Array.from(right));
        assert.strictEqual(events.filter(([kind]) => kind === 'video').length, videoSecs * 2);
        assert.deepStrictEqual([audio.closed, video.closed], [1, 1], `video ${videoSecs} s, audio ${audioSecs} s`);
    }
});

test('without private storage a phone refuses a large video instead of holding it in memory', async () => {
    const worker = loadWorker();
    await assert.rejects(worker.createTarget('a.mp4', 400e6, true), /Private Browsing.*Storage error: SecurityError/);
    for (const [size, phone] of [[50e6, true], [400e6, false]]) {
        const target = await worker.createTarget('a.mp4', size, phone);
        assert.strictEqual(target.target.constructor.name, 'BufferTarget', `${size} bytes, phone ${phone}`);
    }
});

test('with private storage a phone takes a large video', async () => {
    const handle = { createSyncAccessHandle: async () => ({ truncate() { } }) };
    const worker = loadWorker({ getDirectory: async () => ({ getFileHandle: async () => handle }) });
    const target = await worker.createTarget('a.mp4', 400e6, true);
    assert.strictEqual(target.target.constructor.name, 'StreamTarget');
});
