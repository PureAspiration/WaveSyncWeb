// Apple Lossless (ALAC) decoder. Browsers cannot decode ALAC, which many voice recorders and phones use.
// Ported to JavaScript for WaveSync (2026) from Apple's ALAC reference decoder: ALACDecoder.cpp, ag_dec.c,
// dp_dec.c and matrix_dec.c, Copyright (c) 2011 Apple Inc., Apache License 2.0
// (vendor/LICENSE-Apache-2.0.txt). The tests check it bit for bit against ffmpeg.
(function (root) {
    'use strict';

    const DAMAGED = 'The Apple Lossless audio is damaged or uses a layout this page cannot read.';
    const MAX_PREFIX = 9;
    const SINGLE = 0, PAIR = 1, LOW_FREQUENCY = 3, DATA = 4, FILL = 6, END = 7; // element types

    function fail() {
        throw new Error(DAMAGED);
    }

    // Reads big-endian bit fields from one packet.
    class BitReader {
        constructor(packet) {
            this.data = new Uint8Array(packet.length + 8); // spare bytes, so peeking near the end stays in range
            this.data.set(packet);
            this.length = packet.length * 8;
            this.pos = 0;
        }

        // The next 32 bits, without consuming them.
        peek() {
            const d = this.data, i = this.pos >>> 3, s = this.pos & 7;
            const word = d[i] << 24 | d[i + 1] << 16 | d[i + 2] << 8 | d[i + 3];
            return (s ? (word << s) | (d[i + 4] >>> (8 - s)) : word) >>> 0;
        }

        skip(count) {
            this.pos += count;
            if (this.pos > this.length) fail();
        }

        read(count) { // 1 to 32 bits
            const value = this.peek() >>> (32 - count);
            this.skip(count);
            return value;
        }
    }

    // One adaptive Golomb-Rice code: a run of ones, then k bits. `escapeBits` holds values too big to code.
    function readCode(bits, k, m, escapeBits) {
        const next = bits.peek();
        const prefix = Math.clz32(~next);
        if (prefix >= MAX_PREFIX) {
            bits.skip(MAX_PREFIX);
            return bits.read(escapeBits);
        }
        bits.skip(prefix + 1);
        if (k === 1) return prefix;
        const rest = (next << (prefix + 1)) >>> (32 - k);
        if (rest < 2) {
            bits.skip(k - 1);
            return prefix * m;
        }
        bits.skip(k);
        return prefix * m + rest - 1;
    }

    // The prediction residuals of one channel.
    function readResiduals(bits, out, count, config, pbFactor, sampleBits) {
        const pb = (config.pb * pbFactor) >>> 2;
        const zeroMask = (1 << config.kb) - 1;
        let mean = config.mb;
        let afterRun = 0;
        for (let c = 0; c < count;) {
            const k = Math.min(31 - Math.clz32((mean >>> 9) + 3), config.kb);
            const n = readCode(bits, k, (1 << k) - 1, sampleBits);
            const folded = n + afterRun; // the lowest bit is the sign
            out[c++] = folded & 1 ? -((folded + 1) >>> 1) : folded >>> 1;
            mean = n > 0xffff ? 0xffff : pb * folded + mean - ((pb * mean) >> 9);
            afterRun = 0;

            // A quiet stretch: the next code is a count of zeros.
            if (mean * 4 < 512 && c < count) {
                const zeroK = Math.clz32(mean) - 24 + ((mean + 16) >> 6);
                const run = readCode(bits, zeroK, ((1 << zeroK) - 1) & zeroMask, 16);
                if (c + run > count) fail();
                out.fill(0, c, c + run);
                c += run;
                afterRun = run >= 65535 ? 0 : 1;
                mean = 0;
            }
        }
    }

    // Undoes the adaptive linear prediction. Order 31 means plain first differences.
    function unpredict(residual, out, count, coefs, order, sampleBits, shift) {
        const wrap = 32 - sampleBits;
        const warmup = order === 31 ? count : Math.min(order + 1, count);
        out[0] = residual[0];
        if (order === 0) {
            out.set(residual.subarray(1, count), 1);
            return;
        }
        for (let j = 1; j < warmup; j++) out[j] = ((residual[j] + out[j - 1]) << wrap) >> wrap;

        const half = shift ? 1 << (shift - 1) : 0;
        for (let j = warmup; j < count; j++) {
            const top = out[j - order - 1];
            let sum = 0;
            for (let k = 0; k < order; k++) sum = (sum + Math.imul(coefs[k], out[j - 1 - k] - top)) | 0;
            let error = residual[j];
            const sign = Math.sign(error);
            out[j] = ((error + top + ((sum + half) >> shift)) << wrap) >> wrap;
            if (!sign) continue;
            // Nudge the coefficients towards what would have predicted this sample.
            for (let k = order - 1; k >= 0; k--) {
                const difference = top - out[j - 1 - k];
                const step = Math.sign(difference) * sign;
                coefs[k] -= step;
                error -= (order - k) * ((step * difference) >> shift);
                if (sign > 0 ? error <= 0 : error >= 0) break;
            }
        }
    }

    /**
     * config: the track's ALACSpecificConfig (see alacConfig in mp4meta.js). Returns decode(packet), which gives
     * one Int32Array of samples per channel.
     */
    function createAlacDecoder(config) {
        const { frameLength, bitDepth, numChannels } = config;
        if (![16, 20, 24, 32].includes(bitDepth) || !(frameLength >= 1 && frameLength <= 65536)
            || !(numChannels >= 1 && numChannels <= 8) || !(config.kb >= 1 && config.kb <= 16)) {
            throw new Error('This Apple Lossless format is not supported.');
        }
        const mixed = [new Int32Array(frameLength), new Int32Array(frameLength)];
        const residual = new Int32Array(frameLength);
        const lowBits = new Uint16Array(frameLength * 2); // samples over 16 bits keep their low bytes uncoded
        const coefficients = [new Int16Array(32), new Int16Array(32)];

        // One mono or stereo element; appends its channels to `planes`.
        function decodeElement(bits, channels, planes) {
            bits.skip(4); // element instance tag
            if (bits.read(12) !== 0) fail();
            const partial = bits.read(1);
            const bytesShifted = bits.read(2);
            const uncompressed = bits.read(1);
            const count = partial ? bits.read(32) : frameLength;
            if (bytesShifted === 3 || count > frameLength) fail(); // zero samples is valid: some files end with it
            let shift = bytesShifted * 8, mixBits = 0, mixRes = 0;

            if (uncompressed) {
                shift = 0;
                for (let i = 0; i < count; i++) {
                    for (let c = 0; c < channels; c++) {
                        mixed[c][i] = (bits.read(bitDepth) << (32 - bitDepth)) >> (32 - bitDepth);
                    }
                }
            } else {
                const sampleBits = bitDepth - shift + channels - 1;
                mixBits = bits.read(8);
                mixRes = (bits.read(8) << 24) >> 24;
                const headers = [];
                for (let c = 0; c < channels; c++) {
                    const header = { mode: bits.read(4), denShift: bits.read(4), pbFactor: bits.read(3), order: bits.read(5) };
                    for (let i = 0; i < header.order; i++) coefficients[c][i] = bits.read(16);
                    headers.push(header);
                }
                const lowStart = bits.pos;
                bits.skip(shift * channels * count);
                headers.forEach(({ mode, denShift, pbFactor, order }, c) => {
                    readResiduals(bits, residual, count, config, pbFactor, sampleBits);
                    if (mode !== 0) unpredict(residual, residual, count, null, 31, sampleBits, 0);
                    unpredict(residual, mixed[c], count, coefficients[c], order, sampleBits, denShift);
                });
                if (shift) {
                    const end = bits.pos;
                    bits.pos = lowStart;
                    for (let i = 0; i < count * channels; i++) lowBits[i] = bits.read(shift);
                    bits.pos = end;
                }
            }

            const [u, v] = mixed;
            const out = Array.from({ length: channels }, () => new Int32Array(count));
            for (let i = 0; i < count; i++) {
                let first = u[i];
                if (channels === 2) {
                    let second = v[i];
                    if (mixRes !== 0) {
                        first = u[i] + v[i] - ((mixRes * v[i]) >> mixBits);
                        second = first - v[i];
                    }
                    out[1][i] = shift ? (second << shift) | lowBits[2 * i + 1] : second;
                }
                out[0][i] = shift ? (first << shift) | lowBits[channels * i] : first;
            }
            planes.push(...out);
        }

        return function decode(packet) {
            const bits = new BitReader(packet);
            const planes = [];
            while (planes.length < numChannels) {
                const type = bits.read(3);
                if (type === SINGLE || type === LOW_FREQUENCY) decodeElement(bits, 1, planes);
                else if (type === PAIR) decodeElement(bits, 2, planes);
                else if (type === DATA) {
                    bits.skip(4);
                    const aligned = bits.read(1);
                    let bytes = bits.read(8);
                    if (bytes === 255) bytes += bits.read(8);
                    if (aligned) bits.skip((8 - (bits.pos & 7)) & 7);
                    bits.skip(bytes * 8);
                } else if (type === FILL) {
                    let bytes = bits.read(4);
                    if (bytes === 15) bytes += bits.read(8) - 1;
                    bits.skip(bytes * 8);
                } else if (type === END) break;
                else fail();
            }
            if (planes.length !== numChannels) fail();
            return planes;
        };
    }

    const api = { createAlacDecoder };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.WaveSyncALAC = api;
})(globalThis);
