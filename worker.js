// All media work happens here, off the UI thread. Nothing in this file makes a network request.
/* global Mediabunny, MediabunnyAacEncoder, WaveSyncALAC, WaveSyncDSP, WaveSyncMP4 */
importScripts('vendor/mediabunny.min.js', 'dsp.js', 'mp4meta.js', 'alac.js');

const {
    ALL_FORMATS, AudioSample, AudioSampleSink, AudioSampleSource, BlobSource, BufferTarget, EncodedPacketSink,
    EncodedVideoPacketSource, Input, Mp4OutputFormat, Output, StreamTarget, VideoSample, VideoSampleSink,
    VideoSampleSource, canEncodeAudio, canEncodeVideo,
} = Mediabunny;
const { highpass, concat, Resampler, findLag } = WaveSyncDSP;
const { patchMoov, readMoov, replaceMoov, pickDate, alacConfig } = WaveSyncMP4;
const { createAlacDecoder } = WaveSyncALAC;

// Mediabunny warns that it does not know Apple Lossless. alac.js decodes it, so that one warning is noise.
const warn = console.warn.bind(console);
console.warn = (...args) => {
    if (!String(args[0]).includes("sample entry type 'alac'")) warn(...args);
};

const MATCH_RATE = 16000;
const CAMERA_VOLUME = 0.3;
const AUDIO_BITRATE = 192000;
const OUTSIDE = 'This video is outside the recording. Check both start times.';
const CURVE_STEP = 16; // the match graph keeps one value per millisecond
// shortcut: the largest video a phone may hold in memory is a cautious guess; raise it if phones cope with more.
const PHONE_MEMORY_LIMIT = 150e6;

const open = (file) => new Input({ source: new BlobSource(file), formats: ALL_FORMATS });

async function probe(file) {
    const input = open(file);
    try {
        return { date: pickDate(await input.getMetadataTags()) };
    } finally {
        input.dispose();
    }
}

// Decoded sound covering `from` to `to` seconds, a piece at a time.
async function* browserDecoded(track, from, to) {
    for await (const sample of new AudioSampleSink(track).samples(from, to)) {
        const planes = Array.from({ length: sample.numberOfChannels }, (_, c) => {
            const plane = new Float32Array(sample.numberOfFrames);
            sample.copyTo(plane, { planeIndex: c, format: 'f32-planar' });
            return plane;
        });
        const { timestamp, sampleRate } = sample;
        sample.close();
        yield { timestamp, sampleRate, planes };
    }
}

// The same for Apple Lossless, which browsers cannot decode. Each packet decodes on its own.
async function* alacDecoded(track, config, from, to) {
    const sink = new EncodedPacketSink(track);
    const decode = createAlacDecoder(config);
    const scale = 2 ** (1 - config.bitDepth);
    const first = await sink.getPacket(Math.max(0, from)) ?? await sink.getFirstPacket();
    for await (const packet of sink.packets(first)) {
        if (packet.timestamp >= to) break;
        const planes = decode(packet.data).map((samples) => {
            const plane = new Float32Array(samples.length);
            for (let i = 0; i < samples.length; i++) plane[i] = samples[i] * scale;
            return plane;
        });
        yield { timestamp: packet.timestamp, sampleRate: config.sampleRate, planes };
    }
}

// Picks the decoder for a file's audio track: returns read(from, to).
async function audioReader(track, file) {
    const failure = `This browser cannot decode the audio in ${file.name}.`;
    if (await track.getCodec()) {
        if (!await track.canDecode()) throw new Error(failure);
        return (from, to) => browserDecoded(track, from, to);
    }
    const config = alacConfig((await readMoov(file))?.bytes);
    if (!config) throw new Error(failure);
    return (from, to) => alacDecoded(track, config, from, to);
}

/**
 * Decodes `duration` seconds starting at `from` into `channels` planes at `rate` Hz. Times the track does
 * not cover (before it starts, after it ends) stay silent. start/end bound the samples that hold real audio.
 */
async function readAudio(read, from, duration, rate, channels, onProgress) {
    const length = Math.max(0, Math.round(duration * rate));
    const data = Array.from({ length: channels }, () => new Float32Array(length));
    let start = length, end = 0;
    let resamplers = null, inRate = 0, origin = 0, outStart = 0, fed = 0, written = 0;

    function write(planes) {
        const count = planes[0].length;
        const at = outStart + written;
        const lo = Math.max(0, -at);
        const hi = Math.min(count, length - at);
        if (hi > lo) {
            planes.forEach((plane, c) => data[c].set(plane.subarray(lo, hi), at + lo));
            start = Math.min(start, at + lo);
            end = Math.max(end, at + hi);
        }
        written += count;
    }

    for await (const { timestamp, sampleRate, planes: source } of read(from, from + duration)) {
        const frames = source[0].length;
        if (!resamplers) {
            inRate = sampleRate;
            origin = timestamp;
            outStart = Math.round((origin - from) * rate);
            resamplers = data.map(() => new Resampler(inRate, rate));
        }

        // One channel out averages the inputs (ffmpeg -ac 1); two takes left/right, doubling mono.
        let planes = channels === 1
            ? [source.reduce((mix, plane) => mix.map((v, i) => v + plane[i] / source.length), new Float32Array(frames))]
            : data.map((_, c) => source[Math.min(c, source.length - 1)]);

        // Keep the timeline honest across gaps and overlaps between decoded packets.
        const gap = Math.round((timestamp - origin) * inRate) - fed;
        if (gap > 1) planes = planes.map((plane) => concat([new Float32Array(gap), plane]));
        else if (gap < -1) planes = planes.map((plane) => plane.subarray(Math.min(plane.length, -gap)));
        fed += planes[0].length;

        write(planes.map((plane, c) => resamplers[c].process(plane)));
        onProgress?.(Math.min(1, Math.max(0, (timestamp - from) / duration)));
        if (outStart + written >= length) break;
    }
    if (resamplers) write(resamplers.map((r) => r.flush()));
    return { data, start: Math.min(start, end), end };
}

// Both tracks as matching compares them: the first `seconds` of the video's sound, and the recording from
// `windowStart` for that long plus `windowSecs` either side, with engine noise filtered out.
async function readTracks(readVideo, readRecording, windowStart, windowSecs, seconds, report) {

    report('Reading video audio', 0);
    const camera = await readAudio(readVideo, 0, seconds, MATCH_RATE, 1);
    const clip = camera.data[0].subarray(0, camera.end);
    if (!clip.length) throw new Error('This video has no sound to match.');

    const recording = await readAudio(readRecording, windowStart, clip.length / MATCH_RATE + 2 * windowSecs, MATCH_RATE, 1,
        (done) => report('Reading recording', 0.05 + 0.35 * done));
    if (recording.end <= recording.start) throw new Error(OUTSIDE);

    report('Filtering engine noise', 0.4);
    highpass(clip, MATCH_RATE);
    highpass(recording.data[0], MATCH_RATE);
    // The filter rings into the padding. Keep it silent, or matching would judge that faint ringing as real sound
    recording.data[0].fill(0, 0, recording.start);
    recording.data[0].fill(0, recording.end);
    return { clip, recording: recording.data[0] };
}

// Finds where the start of the video sits inside the recording, in seconds. Same method as main.py.
// matchSecs is the video audio to use: never more than the clip holds, so the search window is not widened.
async function findOffset(readVideo, readRecording, roughOffset, windowSecs, matchSecs, report) {
    const windowStart = roughOffset - windowSecs;
    if (roughOffset + matchSecs + windowSecs <= 0) throw new Error(OUTSIDE);
    const tracks = await readTracks(readVideo, readRecording, windowStart, windowSecs, matchSecs, report);
    const { lag, confidence, curve, mean, apart, rivals } = findLag(tracks.recording, tracks.clip, {
        curveStep: CURVE_STEP,
        onProgress: (done) => report('Matching', 0.45 + 0.3 * done),
    });
    const graph = { curve, mean, binSecs: CURVE_STEP / MATCH_RATE, windowStart, windowSecs };
    // Parts of the video that fit elsewhere: seconds into the video, and the offset that would suit them.
    const parts = apart.map((part) => ({
        from: part.from / MATCH_RATE, to: part.to / MATCH_RATE, offset: windowStart + part.lag / MATCH_RATE,
    }));
    const others = rivals.map((rival) => ({ offset: windowStart + rival.lag / MATCH_RATE, strength: rival.strength }));
    return { offset: windowStart + lag / MATCH_RATE, confidence, graph, apart: parts, rivals: others };
}

// Writes into the browser's private file storage where possible, so large videos do not sit in memory.
async function createTarget(name, videoBytes, phone) {
    try {
        const root = await navigator.storage.getDirectory();
        const handle = await root.getFileHandle(name, { create: true });
        const access = await handle.createSyncAccessHandle();
        access.truncate(0);
        const writable = new WritableStream({
            write({ data, position }) {
                if (access.write(data, { at: position }) !== data.byteLength) throw new Error('Out of storage space.');
            },
        });
        return {
            target: new StreamTarget(writable, { chunked: true }),
            async file() {
                access.flush();
                access.close();
                return handle.getFile();
            },
            async discard() {
                try { access.close(); } catch { /* already closed */ }
                await root.removeEntry(name).catch(() => { });
            },
        };
    } catch (error) {
        // Without private storage the whole output is held in memory. A phone kills the page for that, so say so.
        if (phone && videoBytes > PHONE_MEMORY_LIMIT) {
            throw new Error('This video is too large to save without the browser\'s private storage. '
                + 'Turn off Private Browsing or free some space on this device, then try again. '
                + `(Storage error: ${error.name})`);
        }
        const target = new BufferTarget();
        return { target, file: async () => new Blob([target.buffer]), discard: async () => { } };
    }
}

let polyfilled = false;
async function ensureAac(config) {
    if (await canEncodeAudio('aac', config)) return;
    if (!polyfilled) {
        importScripts('vendor/mediabunny-aac-encoder.min.js');
        MediabunnyAacEncoder.registerAacEncoder();
        polyfilled = true;
    }
    if (!await canEncodeAudio('aac', config)) throw new Error('This browser cannot create AAC audio.');
}

// Returns write(until): adds the audio a second at a time up to `until` seconds, all of it by default, and
// closes the source once all of it is in.
function audioWriter(source, planes, rate) {
    const length = planes[0].length;
    let at = 0;
    return async function write(until = Infinity) {
        if (at >= length) return;
        for (; at < length && at / rate <= until; at += rate) {
            const frames = Math.min(rate, length - at);
            const data = new Float32Array(frames * planes.length);
            planes.forEach((plane, c) => data.set(plane.subarray(at, at + frames), c * frames));
            const sample = new AudioSample({
                data, format: 'f32-planar', numberOfChannels: planes.length, sampleRate: rate, timestamp: at / rate,
            });
            await source.add(sample);
            sample.close();
        }
        if (at >= length) source.close();
    };
}

// No padding: the video stream is copied bit for bit. The audio is fed in step with it, because the file writer
// holds in memory whatever one of the two is ahead of the other, and copying is far faster than encoding.
async function copyVideo(source, track, writeAudio, report, duration) {
    const meta = { decoderConfig: await track.getDecoderConfig() };
    for await (const packet of new EncodedPacketSink(track).packets()) {
        await writeAudio(packet.timestamp);
        await source.add(packet, meta);
        report('Saving video', 0.8 + 0.18 * Math.min(1, Math.max(0, packet.timestamp / duration)));
    }
    source.close();
    await writeAudio();
}

// Padding: every frame is re-encoded, with black frames before and after.
async function padVideo(source, track, pad, duration, fps, report) {
    const frame = 1 / fps;
    let black = null;
    let end = 0;

    async function addBlack(from, to) {
        for (let i = 0; from + i * frame < to - frame / 2; i++) {
            const sample = new VideoSample(black.data, { ...black.init, timestamp: from + i * frame, duration: frame });
            await source.add(sample);
            sample.close();
        }
    }

    for await (const sample of new VideoSampleSink(track).samples()) {
        if (!black) {
            const { codedWidth, codedHeight } = sample;
            const chroma = Math.ceil(codedWidth / 2) * Math.ceil(codedHeight / 2);
            const colorSpace = sample.colorSpace.toJSON();
            const data = new Uint8Array(codedWidth * codedHeight + 2 * chroma);
            data.fill(colorSpace.fullRange ? 0 : 16, 0, codedWidth * codedHeight);
            data.fill(128, codedWidth * codedHeight);
            black = { data, init: { format: 'I420', codedWidth, codedHeight, colorSpace } };
            await addBlack(0, pad);
        }
        const timestamp = Math.max(0, sample.timestamp) + pad;
        end = timestamp + sample.duration;
        sample.setTimestamp(timestamp);
        await source.add(sample);
        sample.close();
        report('Re-encoding video', 0.8 + 0.18 * Math.min(1, (timestamp - pad) / duration));
    }
    if (!black) throw new Error('This video has no frames.');
    await addBlack(end, end + pad);
    source.close();
}

async function sync(job, report) {
    const video = open(job.video);
    const recording = open(job.recording);
    let target = null;
    try {
        const videoTrack = await video.getPrimaryVideoTrack();
        const videoAudio = await video.getPrimaryAudioTrack();
        const recordingAudio = await recording.getPrimaryAudioTrack();
        if (!videoTrack) throw new Error('This file has no video.');
        if (!videoAudio) throw new Error('This video has no sound to match.');
        if (!recordingAudio) throw new Error('The recording has no audio this browser can read.');
        // Opened first, so a device that cannot hold the output says so before the long work.
        target = await createTarget(job.outputName, job.video.size, job.phone);

        const readVideo = await audioReader(videoAudio, job.video);
        const readRecording = await audioReader(recordingAudio, job.recording);
        const rough = (job.videoDate - job.recordingStart) / 1000;
        let { offset } = job; // set when picked by hand
        let confidence = null, graph = null, apart = [], rivals = [];
        if (offset === undefined) {
            const matchSecs = Math.min(job.matchSecs || Infinity, await videoAudio.computeDuration());
            ({ offset, confidence, graph, apart, rivals } = await findOffset(readVideo, readRecording, rough, job.windowSecs, matchSecs, report));
        }

        const pad = job.padding;
        const duration = pad ? await video.computeDuration() : await videoAudio.computeDuration();
        const sourceRate = await videoAudio.getSampleRate();
        const rate = sourceRate === 44100 ? 44100 : 48000;
        const channels = Math.min(2, await videoAudio.getNumberOfChannels());
        const audioConfig = { numberOfChannels: channels, sampleRate: rate, bitrate: AUDIO_BITRATE };
        await ensureAac(audioConfig);

        const rotation = await videoTrack.getRotation();
        const codec = await videoTrack.getCodec();
        if (!codec) throw new Error('Unsupported video format.');

        report('Mixing audio', 0.75);
        const total = duration + 2 * pad;
        const camera = await readAudio(readVideo, -pad, total, rate, channels);
        const headset = await readAudio(readRecording, offset - pad, total, rate, channels);
        // Mixed into the headset planes, so a long clip does not need a third copy.
        const mixed = headset.data;
        mixed.forEach((plane, c) => {
            for (let i = 0; i < plane.length; i++) {
                plane[i] = Math.max(-1, Math.min(1, plane[i] + CAMERA_VOLUME * camera.data[c][i]));
            }
        });

        const output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target: target.target });
        const audioSource = new AudioSampleSource({ codec: 'aac', bitrate: AUDIO_BITRATE });
        let videoSource, stats;
        if (pad) {
            if (!await videoTrack.canDecode()) {
                throw new Error('This browser cannot decode this video, so it cannot add padding. Set padding to 0.');
            }
            stats = await videoTrack.computePacketStats();
            const bitrate = Math.max(2e6, Math.round(stats.averageBitrate * (codec === 'avc' ? 1.2 : 1.8)));
            const size = { width: await videoTrack.getCodedWidth(), height: await videoTrack.getCodedHeight(), bitrate };
            if (!await canEncodeVideo('avc', size)) {
                throw new Error('This browser cannot re-encode video at this size, so it cannot add padding.');
            }
            videoSource = new VideoSampleSource({ codec: 'avc', bitrate, keyFrameInterval: 2 });
        } else {
            videoSource = new EncodedVideoPacketSource(codec);
        }
        output.addVideoTrack(videoSource, { rotation, flip: await videoTrack.getFlip() });
        output.addAudioTrack(audioSource);
        await output.start();

        const writeAudio = audioWriter(audioSource, mixed, rate);
        // Re-encoding is the slower side, and the audio that gets ahead of it is small, so those two run freely.
        await (pad ? Promise.all([
            padVideo(videoSource, videoTrack, pad, duration, stats.averagePacketRate || 30, report), writeAudio(),
        ]) : copyVideo(videoSource, videoTrack, writeAudio, report, duration));
        await output.finalize();

        report('Writing date and metadata', 0.98);
        let blob = await target.file();
        const original = await readMoov(job.video);
        const written = await readMoov(blob);
        const moov = patchMoov(written.bytes, original?.bytes, {
            date: new Date(job.videoDate), dateText: job.dateText, override: job.dateEdited,
        });
        blob = await replaceMoov(blob, moov);
        return { blob, offset, confidence, graph, apart, rivals };
    } catch (error) {
        await target?.discard();
        throw error;
    } finally {
        video.dispose();
        recording.dispose();
    }
}

// The sound "Adjust by hand" draws and plays: the whole video's, and the recording around it.
async function tracks(job, report) {
    const video = open(job.video);
    const recording = open(job.recording);
    try {
        const videoAudio = await video.getPrimaryAudioTrack();
        const recordingAudio = await recording.getPrimaryAudioTrack();
        const read = await readTracks(await audioReader(videoAudio, job.video),
            await audioReader(recordingAudio, job.recording), job.windowStart, job.windowSecs,
            await videoAudio.computeDuration(), report);
        return { camera: read.clip.slice(), recording: read.recording };
    } finally {
        video.dispose();
        recording.dispose();
    }
}

self.onmessage = async ({ data: { id, type, job, file } }) => {
    const report = (text, fraction) => self.postMessage({ id, type: 'progress', text, fraction });
    try {
        const result = type === 'probe' ? await probe(file)
            : type === 'tracks' ? await tracks(job, report) : await sync(job, report);
        // Hand the big arrays over instead of copying them.
        const transfer = [result.camera, result.recording, result.graph?.curve].flatMap((a) => (a ? [a.buffer] : []));
        self.postMessage({ id, type: 'done', result }, transfer);
    } catch (error) {
        self.postMessage({ id, type: 'error', message: error?.message || String(error) });
    }
};
