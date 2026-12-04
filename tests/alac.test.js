// ALAC is lossless, so the decoder must match ffmpeg bit for bit. Each hash is the SHA-256 of
// `ffmpeg -i <fixture> -f s16le -` (or s24le), so ffmpeg is not needed to run the tests.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Mediabunny = require('../vendor/mediabunny.min.js');
const { alacConfig, readMoov } = require('../mp4meta.js');
const { createAlacDecoder } = require('../alac.js');

console.warn = () => { }; // Mediabunny warns that it does not know the codec, which is the point here.

async function open(name) {
    const bytes = fs.readFileSync(path.join(__dirname, 'fixtures', name));
    const config = alacConfig((await readMoov(new Blob([bytes]))).bytes);
    const input = new Mediabunny.Input({ source: new Mediabunny.BufferSource(bytes), formats: Mediabunny.ALL_FORMATS });
    const track = await input.getPrimaryAudioTrack();
    return { config, packets: new Mediabunny.EncodedPacketSink(track).packets() };
}

for (const [name, channels, bitDepth, sampleRate, frames, sha256] of [
    ['alac16-stereo.m4a', 2, 16, 44100, 13230, '06a2d70908d8018db09e7eb1d1f4001facf23fac37915c64eaefce6cf5a1812d'],
    ['alac24-mono.m4a', 1, 24, 48000, 14400, '526ac1f9624570746b452177f5e54ea602d90b4911e8e93366fe24de24a56e56'],
    ['alac24-stereo.m4a', 2, 24, 48000, 14400, '3807b4b89ffad641005ce0f4506f1f5e9d7622995d96a56b97c5c0d7c5af6a57'],
]) {
    test(`ALAC ${name} decodes exactly as ffmpeg does`, async () => {
        const { config, packets } = await open(name);
        assert.deepStrictEqual([config.numChannels, config.bitDepth, config.sampleRate], [channels, bitDepth, sampleRate]);

        const decode = createAlacDecoder(config);
        const width = bitDepth / 8;
        const pcm = [];
        let count = 0;
        for await (const packet of packets) {
            const planes = decode(packet.data);
            assert.strictEqual(planes.length, channels);
            const bytes = Buffer.alloc(planes[0].length * channels * width);
            for (let i = 0, at = 0; i < planes[0].length; i++) {
                for (const plane of planes) at = bytes.writeIntLE(plane[i], at, width);
            }
            pcm.push(bytes);
            count += planes[0].length;
        }
        assert.strictEqual(count, frames);
        assert.strictEqual(crypto.createHash('sha256').update(Buffer.concat(pcm)).digest('hex'), sha256);
    });
}

test('ALAC decoder rejects a damaged packet instead of returning noise or hanging', async () => {
    const { config, packets } = await open('alac24-mono.m4a');
    const { value: packet } = await packets.next();
    const decode = createAlacDecoder(config);
    assert.throws(() => decode(packet.data.subarray(0, 40)), /damaged/);
});

test('ALAC packet holding zero samples decodes to nothing', () => {
    // The last packet of a real 97 minute recording. ffmpeg skips it.
    const decode = createAlacDecoder({ frameLength: 4096, bitDepth: 24, pb: 40, mb: 10, kb: 14, numChannels: 1 });
    const planes = decode(Buffer.from('00001200000001c0', 'hex'));
    assert.deepStrictEqual(planes.map((plane) => plane.length), [0]);
});

test('alacConfig is null when there is no Apple Lossless track', () => {
    assert.strictEqual(alacConfig(undefined), null);
    assert.strictEqual(alacConfig(new Uint8Array([0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76])), null);
});
