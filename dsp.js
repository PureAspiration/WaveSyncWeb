// Audio matching maths, shared by the worker and the Node tests. Mirrors main.py of the WaveSync script.
(function (root) {
    'use strict';

    function parseDuration(text) {
        const s = String(text).trim().toLowerCase();
        if (!s) return 0;
        const match = /^(?:(\d+)m)?(?:(\d+)s?)?$/.exec(s);
        if (!match) throw new Error(`Unrecognised duration "${text}". Use e.g. 30s, 2m, 1m30s.`);
        return Number(match[1] || 0) * 60 + Number(match[2] || 0);
    }

    // Accepts exiftool (2026:09:30 03:49:00Z) and ISO forms. A zone is required, so a date can never shift silently.
    function normalizeDate(text) {
        const match = /^(\d{4})[-:](\d\d)[-:](\d\d)[ T](\d\d):(\d\d):(\d\d)(?:\.\d+)?\s*(Z|[+-]\d\d:?\d\d)$/i
            .exec(String(text ?? '').trim());
        if (!match) return null;
        const [, year, month, day, hour, minute, second, zone] = match;
        const offset = zone.toUpperCase() === 'Z' ? 'Z' : `${zone.slice(0, 3)}:${zone.slice(-2)}`;
        const iso = `${year}-${month}-${day}T${hour}:${minute}:${second}${offset}`;
        return Number.isNaN(Date.parse(iso)) ? null : iso;
    }

    function parseDate(text) {
        const iso = normalizeDate(text);
        return iso === null ? null : Date.parse(iso);
    }

    // 4th order Butterworth high-pass run forwards then backwards, like scipy filtfilt. Works in place.
    function highpass(data, rate, cutoff = 300) {
        const w = 2 * Math.PI * cutoff / rate;
        const cos = Math.cos(w);
        const sections = [0.5411961001461969, 1.3065629648763764].map((q) => {
            const alpha = Math.sin(w) / (2 * q);
            const a0 = 1 + alpha;
            return { b0: (1 + cos) / 2 / a0, b1: -(1 + cos) / a0, a1: -2 * cos / a0, a2: (1 - alpha) / a0 };
        });
        for (const direction of [1, -1]) {
            for (const { b0, b1, a1, a2 } of sections) {
                let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
                let i = direction === 1 ? 0 : data.length - 1;
                for (let n = 0; n < data.length; n++, i += direction) {
                    const x = data[i];
                    const y = b0 * x + b1 * x1 + b0 * x2 - a1 * y1 - a2 * y2;
                    x2 = x1; x1 = x; y2 = y1; y1 = y;
                    data[i] = y;
                }
            }
        }
        return data;
    }

    function concat(parts) {
        const out = new Float32Array(parts.reduce((sum, p) => sum + p.length, 0));
        let at = 0;
        for (const part of parts) {
            out.set(part, at);
            at += part.length;
        }
        return out;
    }

    const PHASES = 512;

    // Streaming windowed-sinc resampler. Output sample 0 lines up with input sample 0.
    class Resampler {
        constructor(inRate, outRate) {
            this.step = inRate / outRate;
            this.next = 0;
            this.total = 0;
            if (inRate === outRate) return;
            const cutoff = Math.min(1, outRate / inRate) * 0.92;
            const half = this.half = Math.ceil(8 / cutoff);
            this.kernel = Array.from({ length: PHASES + 1 }, (_, phase) => {
                const taps = new Float32Array(2 * half);
                let sum = 0;
                for (let j = 0; j < taps.length; j++) {
                    const x = j - (half - 1) - phase / PHASES;
                    const t = Math.PI * x * cutoff;
                    const window = 0.5 + 0.5 * Math.cos(Math.PI * Math.max(-1, Math.min(1, x / half)));
                    taps[j] = (t === 0 ? 1 : Math.sin(t) / t) * window;
                    sum += taps[j];
                }
                for (let j = 0; j < taps.length; j++) taps[j] /= sum;
                return taps;
            });
            this.buffer = new Float32Array(half - 1);
            this.offset = -(half - 1); // input index of buffer[0]
        }

        process(chunk) {
            this.total += chunk.length;
            if (!this.kernel) return chunk.slice();
            this.buffer = concat([this.buffer, chunk]);
            return this.produce(this.offset + this.buffer.length - this.half);
        }

        flush() {
            if (!this.kernel) return new Float32Array(0);
            this.buffer = concat([this.buffer, new Float32Array(this.half + 1)]);
            return this.produce(this.total);
        }

        // Emits every output sample whose position is below `limit` (in input samples).
        produce(limit) {
            const { step, half, kernel, buffer } = this;
            const out = new Float32Array(Math.max(0, Math.ceil(limit / step) - this.next + 1));
            let count = 0;
            for (let position = this.next * step; position < limit; position = ++this.next * step) {
                const base = Math.floor(position);
                const taps = kernel[Math.round((position - base) * PHASES)];
                const from = base - half + 1 - this.offset;
                let sum = 0;
                for (let j = 0; j < taps.length; j++) sum += buffer[from + j] * taps[j];
                out[count++] = sum;
            }
            const keepFrom = Math.max(0, Math.floor(this.next * step) - half + 1 - this.offset);
            this.buffer = buffer.slice(keepFrom);
            this.offset += keepFrom;
            return out.subarray(0, count);
        }
    }

    // Radix-2 FFT pair without bit reversal: forward leaves the spectrum in bit-reversed order and inverse
    // takes it in that order. Multiplying two spectra does not care about the order, and this is much faster.
    function createFFT(size) {
        // Twiddles for the stage with half-length h sit contiguously at [h, 2h).
        const cos = new Float64Array(size);
        const sin = new Float64Array(size);
        for (let half = 1; half < size; half <<= 1) {
            for (let k = 0; k < half; k++) {
                cos[half + k] = Math.cos(Math.PI * k / half);
                sin[half + k] = -Math.sin(Math.PI * k / half);
            }
        }

        function forward(re, im) {
            for (let half = size >> 1; half >= 1; half >>= 1) {
                for (let start = 0; start < size; start += 2 * half) {
                    for (let k = 0; k < half; k++) {
                        const a = start + k, b = a + half;
                        const wr = cos[half + k], wi = sin[half + k];
                        const tr = re[a] - re[b], ti = im[a] - im[b];
                        re[a] += re[b]; im[a] += im[b];
                        re[b] = tr * wr - ti * wi;
                        im[b] = tr * wi + ti * wr;
                    }
                }
            }
        }

        function inverse(re, im) {
            for (let half = 1; half < size; half <<= 1) {
                for (let start = 0; start < size; start += 2 * half) {
                    for (let k = 0; k < half; k++) {
                        const a = start + k, b = a + half;
                        const wr = cos[half + k], wi = -sin[half + k];
                        const tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
                        re[b] = re[a] - tr; im[b] = im[a] - ti;
                        re[a] += tr; im[a] += ti;
                    }
                }
            }
            for (let i = 0; i < size; i++) { re[i] /= size; im[i] /= size; }
        }

        return { forward, inverse };
    }

    /**
     * Where does `clip` best match inside `recording`? Overlap-save cross-correlation, so memory stays
     * small however long the recording is. Confidence is peak / mean magnitude, as in main.py.
     * audioStart/audioEnd bound the real audio; lags that only see padded silence are left out of the mean.
     */
    function findLag(recording, clip, options = {}) {
        const { audioStart = 0, audioEnd = recording.length, onProgress } = options;
        const m = clip.length;
        const lags = recording.length - m + 1;
        if (m === 0 || lags < 1) throw new Error('The video is longer than the audio searched.');

        let size = options.fftSize || 65536;
        while (size < 2 * m) size *= 2;
        const step = size - m + 1;
        const fft = createFFT(size);

        const clipRe = new Float64Array(size);
        const clipIm = new Float64Array(size);
        clipRe.set(clip);
        fft.forward(clipRe, clipIm);

        const re = new Float64Array(size);
        const im = new Float64Array(size);
        let peak = 0, lag = 0, sum = 0, count = 0;

        function scan(values, start) {
            const end = Math.min(step, lags - start);
            for (let i = 0; i < end; i++) {
                const k = start + i;
                const magnitude = Math.abs(values[i]);
                if (magnitude > peak) { peak = magnitude; lag = k; }
                if (k + m > audioStart && k < audioEnd) { sum += magnitude; count++; }
            }
        }

        // Two real blocks share one complex FFT: one in the real part, the next in the imaginary part.
        for (let start = 0; start < lags; start += 2 * step) {
            re.fill(0);
            im.fill(0);
            re.set(recording.subarray(start, start + size));
            im.set(recording.subarray(Math.min(start + step, recording.length), start + step + size));
            fft.forward(re, im);
            for (let i = 0; i < size; i++) {
                const a = re[i], b = im[i];
                re[i] = a * clipRe[i] + b * clipIm[i];
                im[i] = b * clipRe[i] - a * clipIm[i];
            }
            fft.inverse(re, im);
            scan(re, start);
            if (start + step < lags) scan(im, start + step);
            onProgress?.(Math.min(1, (start + 2 * step) / lags));
        }

        return { lag, confidence: peak / (sum / count) };
    }

    const api = { parseDuration, normalizeDate, parseDate, highpass, concat, Resampler, findLag };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.WaveSyncDSP = api;
})(globalThis);
