// Copies dates and metadata between MP4/MOV files, so galleries show when a clip was filmed.
// Mediabunny writes "now" into the header times, and the browser cannot set file times.
(function (root) {
    'use strict';

    const dsp = typeof require === 'function' ? require('./dsp.js') : root.WaveSyncDSP;
    const SECONDS_1904_TO_1970 = 2082844800;
    const METADATA_BOXES = ['udta', 'meta', 'uuid'];
    const CREATION_KEY = 'com.apple.quicktime.creationdate';

    const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const latin1 = (bytes) => String.fromCharCode(...bytes);

    // Child boxes found in bytes[from..to].
    function boxes(bytes, from = 0, to = bytes.length) {
        const data = view(bytes);
        const found = [];
        for (let at = from; at + 8 <= to;) {
            let size = data.getUint32(at);
            let header = 8;
            if (size === 1) {
                size = Number(data.getBigUint64(at + 8));
                header = 16;
            } else if (size === 0) {
                size = to - at;
            }
            if (size < header || at + size > to) break;
            found.push({
                type: latin1(bytes.subarray(at + 4, at + 8)),
                index: data.getUint32(at + 4),
                bytes: bytes.subarray(at, at + size),
                body: bytes.subarray(at + header, at + size),
            });
            at += size;
        }
        return found;
    }

    // Wraps parts in a box with the same type bytes as `original`.
    function rebox(original, parts) {
        const out = new Uint8Array(8 + parts.reduce((sum, p) => sum + p.length, 0));
        view(out).setUint32(0, out.length);
        out.set(original.bytes.subarray(4, 8), 4);
        let at = 8;
        for (const part of parts) {
            out.set(part, at);
            at += part.length;
        }
        return out;
    }

    function readTimes(headerBox) {
        const data = view(headerBox.body);
        return headerBox.body[0] === 1
            ? { creation: Number(data.getBigUint64(4)), modification: Number(data.getBigUint64(12)) }
            : { creation: data.getUint32(4), modification: data.getUint32(8) };
    }

    function writeTimes(headerBox, times) {
        const data = view(headerBox.body);
        if (headerBox.body[0] === 1) {
            data.setBigUint64(4, BigInt(times.creation));
            data.setBigUint64(12, BigInt(times.modification));
        } else {
            data.setUint32(4, times.creation);
            data.setUint32(8, times.modification);
        }
    }

    // A trak's header boxes and its media type ('vide', 'soun', ...).
    function trackParts(trak) {
        const parts = boxes(trak.body);
        const media = boxes(parts.find((c) => c.type === 'mdia')?.body ?? new Uint8Array(0));
        const handler = media.find((c) => c.type === 'hdlr');
        return {
            handler: handler ? latin1(handler.body.subarray(8, 12)) : '',
            tkhd: parts.find((c) => c.type === 'tkhd'),
            mdhd: media.find((c) => c.type === 'mdhd'),
        };
    }

    // Replaces the Apple creation date inside a meta box, leaving every other key as it was.
    function setCreationDate(meta, dateText) {
        const skip = view(meta.body).getUint32(0) === 0 ? 4 : 0; // MP4 meta has version/flags, QuickTime meta has none
        const children = boxes(meta.body, skip);
        const keys = children.find((c) => c.type === 'keys');
        if (!keys) return meta.bytes;
        let wanted = 0;
        const data = view(keys.body);
        for (let i = 1, at = 8; i <= data.getUint32(4); i++) {
            const size = data.getUint32(at);
            if (size < 8) break;
            if (latin1(keys.body.subarray(at + 8, at + size)) === CREATION_KEY) wanted = i;
            at += size;
        }
        if (!wanted) return meta.bytes;

        const parts = children.map((child) => {
            if (child.type !== 'ilst') return child.bytes;
            return rebox(child, boxes(child.body).map((item) => {
                if (item.index !== wanted) return item.bytes;
                return rebox(item, boxes(item.body).map((value) => {
                    if (value.type !== 'data') return value.bytes;
                    return rebox(value, [value.body.subarray(0, 8), new TextEncoder().encode(dateText)]);
                }));
            }));
        });
        return rebox(meta, [meta.body.subarray(0, skip), ...parts]);
    }

    /**
     * Returns a new moov: the written file's tracks, with the original's header times and metadata boxes.
     * With override (the user edited the date), `date` and `dateText` replace the original's.
     */
    function patchMoov(outputMoov, sourceMoov, { date = null, dateText = null, override = false }) {
        const output = boxes(outputMoov.slice())[0];
        const source = sourceMoov ? boxes(sourceMoov)[0] : null;
        const sourceChildren = source ? boxes(source.body) : [];
        const sourceHeader = sourceChildren.find((c) => c.type === 'mvhd');

        // An edited or missing date replaces the original's times everywhere.
        let dated = null;
        if (date) {
            const seconds = Math.floor(date.getTime() / 1000) + SECONDS_1904_TO_1970;
            dated = { creation: seconds, modification: seconds };
        }
        const original = sourceHeader ? readTimes(sourceHeader) : null;
        const useDate = dated && (override || !original?.creation);
        const movie = useDate ? dated : original;

        // Each written track takes the times of the original track of the same media type.
        const sourceTracks = sourceChildren.filter((c) => c.type === 'trak').map(trackParts);
        function timesFor(handler, name) {
            const header = sourceTracks.find((t) => t.handler === handler)?.[name];
            const own = header ? readTimes(header) : null;
            return useDate || !own?.creation ? movie : own;
        }

        const children = boxes(output.body).filter((c) => !METADATA_BOXES.includes(c.type));
        if (movie?.creation) {
            for (const child of children) {
                if (child.type === 'mvhd') writeTimes(child, movie);
                if (child.type !== 'trak') continue;
                const { handler, tkhd, mdhd } = trackParts(child);
                if (tkhd) writeTimes(tkhd, timesFor(handler, 'tkhd'));
                if (mdhd) writeTimes(mdhd, timesFor(handler, 'mdhd'));
            }
        }

        const metadata = sourceChildren.filter((c) => METADATA_BOXES.includes(c.type)).map((child) => {
            if (!override || !dateText) return child.bytes;
            if (child.type === 'meta') return setCreationDate(child, dateText);
            if (child.type !== 'udta') return child.bytes;
            return rebox(child, boxes(child.body).map((c) => (c.type === 'meta' ? setCreationDate(c, dateText) : c.bytes)));
        });

        return rebox(output, [...children.map((c) => c.bytes), ...metadata]);
    }

    // Finds the moov box of a file without reading the media data.
    async function readMoov(blob) {
        for (let start = 0; start + 8 <= blob.size;) {
            const head = new Uint8Array(await blob.slice(start, start + 16).arrayBuffer());
            let size = view(head).getUint32(0);
            if (size === 1 && head.length === 16) size = Number(view(head).getBigUint64(8));
            else if (size === 0) size = blob.size - start;
            if (size < 8) break;
            if (latin1(head.subarray(4, 8)) === 'moov') {
                return { start, size, bytes: new Uint8Array(await blob.slice(start, start + size).arrayBuffer()) };
            }
            start += size;
        }
        return null;
    }

    // Swaps the moov at the end of a file. Nothing before it moves, so the media offsets stay valid.
    async function replaceMoov(blob, moov) {
        const old = await readMoov(blob);
        if (!old || old.start + old.size !== blob.size) throw new Error('Expected the moov box at the end of the file.');
        return new Blob([blob.slice(0, old.start), moov], { type: 'video/mp4' });
    }

    // When was this filmed? The Apple key (what exiftool reports as CreationDate) first, then the header time.
    function pickDate(tags) {
        const apple = dsp.normalizeDate(tags.raw?.[CREATION_KEY]);
        if (apple) return { text: apple, source: 'camera metadata' };
        if (tags.creationTime instanceof Date && !Number.isNaN(tags.creationTime.getTime())) {
            return { text: tags.creationTime.toISOString().replace(/\.\d{3}Z$/, 'Z'), source: 'file header' };
        }
        return null;
    }

    // Apple Lossless settings from a track's sample description, or null if no track uses it.
    function alacConfig(moov) {
        const child = (box, type) => box && boxes(box.body).find((c) => c.type === type);
        const tracks = moov ? boxes(boxes(moov)[0]?.body ?? new Uint8Array(0)).filter((c) => c.type === 'trak') : [];
        for (const trak of tracks) {
            const stsd = child(child(child(child(trak, 'mdia'), 'minf'), 'stbl'), 'stsd');
            const entry = stsd && boxes(stsd.body, 8).find((c) => c.type === 'alac');
            if (!entry) continue;
            // The settings box follows the audio fields, whose size depends on the QuickTime version.
            const version = view(entry.body).getUint16(8);
            const inner = boxes(entry.body, version === 2 ? 64 : version === 1 ? 44 : 28);
            const settings = inner.find((c) => c.type === 'alac') ?? child(inner.find((c) => c.type === 'wave'), 'alac');
            if (!settings || settings.body.length < 28) continue;
            const data = view(settings.body);
            const [bitDepth, pb, mb, kb, numChannels] = settings.body.subarray(9, 14);
            return { frameLength: data.getUint32(4), bitDepth, pb, mb, kb, numChannels, sampleRate: data.getUint32(24) };
        }
        return null;
    }

    const api = { patchMoov, readMoov, replaceMoov, pickDate, alacConfig };
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.WaveSyncMP4 = api;
})(globalThis);
