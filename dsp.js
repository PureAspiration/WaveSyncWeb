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

    // This device's zone on `date`, as "+13:00".
    function deviceZone(date) {
        const minutes = -date.getTimezoneOffset();
        const two = (n) => String(Math.floor(n)).padStart(2, '0');
        return `${minutes < 0 ? '-' : '+'}${two(Math.abs(minutes) / 60)}:${two(Math.abs(minutes) % 60)}`;
    }

    // The same moment written the other way: UTC becomes this device's offset, any other offset becomes UTC.
    function switchZone(text) {
        const iso = normalizeDate(text);
        if (iso === null) return null;
        const date = new Date(iso);
        const zone = iso.endsWith('Z') ? deviceZone(date) : 'Z';
        const shift = zone === 'Z' ? 0 : -date.getTimezoneOffset() * 60000;
        return normalizeDate(new Date(date.getTime() + shift).toISOString().slice(0, 19) + zone);
    }

    // A datetime-local value has no zone, so add one: `zone` ("Z" or "+13:00"), else this device's on that date.
    function pickedDate(value, zone) {
        const wall = value.length === 16 ? `${value}:00` : value.slice(0, 19);
        return normalizeDate(wall + (zone || deviceZone(new Date(wall))));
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

    function energyOf(data, from, length) {
        let sum = 0;
        for (let i = from; i < from + length; i++) sum += data[i] * data[i];
        return sum;
    }

    // Calls emit(k, value) for k from `from` to `to` in order: the cross-correlation of `piece` with the
    // recording starting at k. Overlap-save, so memory stays small however long the recording is.
    function correlate(recording, piece, from, to, fftSize, emit) {
        const m = piece.length;
        let size = fftSize || 65536;
        while (size < 2 * m) size *= 2;
        const step = size - m + 1;
        const fft = createFFT(size);

        const pieceRe = new Float64Array(size);
        const pieceIm = new Float64Array(size);
        pieceRe.set(piece);
        fft.forward(pieceRe, pieceIm);

        const re = new Float64Array(size);
        const im = new Float64Array(size);
        const scan = (values, start) => {
            for (let i = 0, end = Math.min(step, to - start + 1); i < end; i++) emit(start + i, values[i]);
        };

        // Two real blocks share one complex FFT: one in the real part, the next in the imaginary part.
        for (let start = from; start <= to; start += 2 * step) {
            re.fill(0);
            im.fill(0);
            re.set(recording.subarray(start, start + size));
            im.set(recording.subarray(Math.min(start + step, recording.length), start + step + size));
            fft.forward(re, im);
            for (let i = 0; i < size; i++) {
                const a = re[i], b = im[i];
                re[i] = a * pieceRe[i] + b * pieceIm[i];
                im[i] = b * pieceRe[i] - a * pieceIm[i];
            }
            fft.inverse(re, im);
            scan(re, start);
            if (start + step <= to) scan(im, start + step);
        }
    }

    /**
     * Where does the video start inside `recording`? The same method as find_offset_filtered in main.py.
     *
     * The clip is matched in pieces (10 s at 16 kHz by default). A piece's similarity at a position is its
     * correlation divided by how loud the recording is there, so a loud stretch cannot win by loudness alone:
     * 0 is unrelated, 1 identical. A position scores the sum over the pieces, and each piece may sit `leeway`
     * samples (10 ms) early or late, because camera and recorder drift, which would cancel one long match.
     * Confidence is the best score over the average score. Silence, including padding, must be exact zeros.
     * With `curveStep`, also returns `curve`, the best score in each run of that many positions, and `mean`.
     * `apart` lists the parts of the clip that fit somewhere else than the rest, as { from, to, lag }: the clip
     * samples they cover and where the clip's start would be for them. It means one side has a gap or a jump.
     * `rivals` lists other places that score nearly as well, as { lag, strength } (strength is on the same scale as
     * confidence), strongest first. Places already in `apart` are left out.
     */
    function findLag(recording, clip, options = {}) {
        const { pieceLength = 160000, leeway = 160, fftSize, onProgress, curveStep } = options;
        // shortcut: a part more than `reach` (5 s) from the rest goes unreported; widen it if bigger gaps turn up.
        const { minShift = 1600, reach = 80000 } = options;
        // A rival scores at least this share of the best, at least 1 s from it. On the real test videos, the best
        // place that was not the match scored 0.4 of it at most.
        const { rivalRatio = 0.8, rivalGap = 16000 } = options;
        const lags = recording.length - clip.length + 1;
        if (clip.length === 0 || lags < 1) throw new Error('The video is longer than the audio searched.');

        const count = Math.max(1, Math.floor(clip.length / pieceLength + 0.5));
        const size = Math.floor(clip.length / count);
        const pieces = Array.from({ length: count }, (_, i) => {
            const data = clip.subarray(i * size, (i + 1) * size);
            return { data, at: i * size, energy: energyOf(data, 0, size) };
        });
        // Quieter than this counts as silence. The running sum below is never exactly zero again after sound.
        const floor = energyOf(recording, 0, recording.length) / recording.length * size * 1e-6;
        const similarity = (dot, energy, piece) => (
            energy > floor && piece.energy > 0 ? Math.abs(dot) / Math.sqrt(energy * piece.energy) : 0);

        // shortcut: one score per sample position is held in memory, as much as the recording itself takes;
        // switch to a rolling buffer if long search windows run out of memory on phones.
        const scores = new Float32Array(lags);

        // Calls emit(k, similarity of `piece` to the recording at k) for k from `from` to `to` in order.
        function compare(piece, from, to, emit) {
            let energy = energyOf(recording, from, size);
            correlate(recording, piece.data, from, to, fftSize, (k, dot) => {
                if (k > from) {
                    const entering = recording[k + size - 1], leaving = recording[k - 1];
                    energy += entering * entering - leaving * leaving;
                }
                emit(k, similarity(dot, energy, piece));
            });
        }

        // The best similarity within `leeway` of each position, kept in a sliding-maximum queue.
        let capacity = 1;
        while (capacity < 2 * leeway + 2) capacity *= 2;
        const queueAt = new Int32Array(capacity);
        const queueValue = new Float64Array(capacity);
        const mask = capacity - 1;

        pieces.forEach((piece, index) => {
            const first = Math.max(0, piece.at - leeway);
            const last = Math.min(recording.length - size, piece.at + lags - 1 + leeway);
            let head = 0, tail = 0;

            const add = (centre) => { // adds the queue's maximum to the position centred on `centre`
                while (queueAt[head & mask] < centre - leeway) head++;
                const lag = centre - piece.at;
                if (lag >= 0 && lag < lags) scores[lag] += queueValue[head & mask];
            };

            compare(piece, first, last, (k, value) => {
                while (tail > head && queueValue[(tail - 1) & mask] <= value) tail--;
                queueAt[tail & mask] = k;
                queueValue[tail & mask] = value;
                tail++;
                if (k - leeway >= first) add(k - leeway);
                if (((k - first) & 0xfffff) === 0) onProgress?.((index + (k - first) / (last - first + 1)) / count);
            });
            for (let centre = Math.max(first, last - leeway + 1); centre <= piece.at + lags - 1; centre++) add(centre);
        });

        let peak = 0, best = 0, sum = 0, heard = 0;
        for (let i = 0; i < lags; i++) {
            const score = scores[i];
            if (score > peak) { peak = score; best = i; }
            if (score > 0) { sum += score; heard++; }
        }

        // The leeway flattens the top of the peak, so take the exact position from the pieces themselves:
        // their median, counting the ones that match well for more. Each is also compared `reach` either side,
        // to see whether it fits somewhere else.
        const places = pieces.map((piece) => {
            const expected = best + piece.at;
            const to = Math.min(recording.length - size, expected + reach);
            let place = Math.max(0, expected - leeway) - piece.at, weight = -1;
            let away = place, strength = 0, sum = 0, heard = 0;
            compare(piece, Math.max(0, expected - reach), to, (k, value) => {
                if (Math.abs(k - expected) <= leeway && value > weight) { weight = value; place = k - piece.at; }
                if (value > strength) { strength = value; away = k - piece.at; }
                if (value > 0) { sum += value; heard++; }
            });
            // How far its best place stands above the others nearby: chance matches reach about 7.
            return { at: piece.at, place, weight, away, strength, standout: heard ? strength * heard / sum : 0 };
        });
        const ordered = [...places].sort((a, b) => a.place - b.place);
        const half = ordered.reduce((total, p) => total + p.weight, 0) / 2;
        let running = 0;
        const { place } = ordered.find((p) => (running += p.weight) >= half);

        // A piece is apart when its best place is a clear one, far from the rest, and much better than here.
        const apart = [];
        for (const p of places) {
            if (!(p.standout >= 9 && p.strength > 2.5 * p.weight && Math.abs(p.away - place) >= minShift)) continue;
            const last = apart[apart.length - 1];
            if (last && last.to === p.at && Math.abs(last.lag - p.away) < minShift) last.to = p.at + size;
            else apart.push({ from: p.at, to: p.at + size, lag: p.away });
        }
        onProgress?.(1);

        const mean = heard ? sum / heard : 0;

        // Found without copying the scores, which are as large as the recording.
        const rivals = [];
        const taken = [best];
        while (peak > 0 && taken.length <= 3) {
            let score = 0, at = -1;
            for (let i = 0; i < lags; i++) {
                if (scores[i] > score && taken.every((other) => Math.abs(i - other) >= rivalGap)) { score = scores[i]; at = i; }
            }
            if (!(score >= rivalRatio * peak)) break;
            taken.push(at);
            if (apart.every((part) => Math.abs(part.lag - at) > 2 * leeway)) rivals.push({ lag: at, strength: score / mean });
        }
        const result = { lag: place, confidence: heard ? peak / mean : 0, apart, rivals };
        if (curveStep) {
            result.mean = mean;
            result.curve = new Float32Array(Math.ceil(lags / curveStep));
            for (let i = 0; i < lags; i++) {
                const bin = Math.floor(i / curveStep);
                if (scores[i] > result.curve[bin]) result.curve[bin] = scores[i];
            }
        }
        return result;
    }

    const api = { parseDuration, normalizeDate, parseDate, pickedDate, switchZone, highpass, concat, Resampler, findLag };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.WaveSyncDSP = api;
})(globalThis);
