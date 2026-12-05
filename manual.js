// "Adjust by hand": slide the recording under the video's sound, listen, watch the picture, and pick the position.
// The sums at the top also run in the Node tests; the rest is the dialog.
(function (root) {
    'use strict';

    const RATE = 16000; // samples per second of both tracks, as matched in worker.js
    const MIN_SPAN = 0.05; // seconds across the waveforms at the closest zoom
    const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

    // Dragging the recording right by `dx` pixels: the video then starts that much earlier in the recording.
    const slide = (offset, dx, width, span) => offset - dx * span / width;

    function pan(view, seconds, length) {
        return { start: clamp(view.start + seconds, 0, length - view.span), span: view.span };
    }

    // `factor` above 1 zooms in. The time `anchor` stays at the same place on screen where it can.
    function zoom(view, factor, anchor, length) {
        const span = clamp(view.span / factor, Math.min(MIN_SPAN, length), length);
        return { start: clamp(anchor - (anchor - view.start) * span / view.span, 0, length - span), span };
    }

    // Lowest and highest sample of any stretch, quickly: kept for blocks of 64 and of 1024 samples.
    function envelope(data) {
        const levels = [64, 1024].map((size) => {
            const low = new Float32Array(Math.ceil(data.length / size));
            const high = new Float32Array(low.length);
            for (let i = 0; i < data.length; i++) {
                const block = Math.floor(i / size);
                if (data[i] < low[block]) low[block] = data[i];
                if (data[i] > high[block]) high[block] = data[i];
            }
            return { size, low, high };
        });
        function range(from, to) {
            from = Math.max(0, Math.floor(from));
            to = Math.min(data.length, Math.ceil(to));
            if (to <= from) return [0, 0];
            const level = to - from >= 4096 ? levels[1] : to - from >= 256 ? levels[0] : null;
            let low = Infinity, high = -Infinity;
            if (level) {
                for (let b = Math.floor(from / level.size), end = Math.ceil(to / level.size); b < end; b++) {
                    if (level.low[b] < low) low = level.low[b];
                    if (level.high[b] > high) high = level.high[b];
                }
            } else {
                for (let i = from; i < to; i++) {
                    if (data[i] < low) low = data[i];
                    if (data[i] > high) high = data[i];
                }
            }
            return [low, high];
        }
        return { range };
    }

    // Index of the largest value from `from` to `to`.
    function highest(curve, from, to) {
        let best = clamp(Math.floor(from), 0, curve.length - 1);
        for (let i = best + 1, end = Math.min(curve.length - 1, Math.ceil(to)); i <= end; i++) {
            if (curve[i] > curve[best]) best = i;
        }
        return best;
    }

    // The `count` highest places at least `gap` apart, best first.
    function topPeaks(curve, gap, count) {
        const left = Float32Array.from(curve);
        const peaks = [];
        while (peaks.length < count) {
            const at = highest(left, 0, left.length - 1);
            if (!(left[at] > 0)) break;
            peaks.push(at);
            left.fill(0, Math.max(0, at - gap), at + gap + 1);
        }
        return peaks;
    }

    function clock(seconds) {
        const ms = Math.round(Math.abs(seconds) * 1000);
        const rest = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
        return `${seconds < 0 && ms ? '-' : ''}${Math.floor(ms / 60000)}:${rest}`;
    }

    function rms(data) {
        let sum = 0;
        for (let i = 0; i < data.length; i += 7) sum += data[i] * data[i];
        return Math.sqrt(sum / Math.ceil(data.length / 7));
    }

    // Turns quiet sound up, but keeps every sample under half of full scale, so both tracks together cannot clip.
    // Filtered recorder sound is mostly silence with bursts far above its average.
    function previewGain(data) {
        let peak = 0;
        for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]));
        return Math.min(30, 0.1 / (rms(data) || 1e-9), 0.5 / (peak || 1e-9));
    }

    const helpers = { MIN_SPAN, slide, pan, zoom, envelope, highest, topPeaks, clock, previewGain };
    if (typeof module !== 'undefined' && module.exports) module.exports = helpers;
    if (typeof document === 'undefined') return;

    // ── The dialog ──────────────────────────────────────────

    const $ = (id) => document.getElementById(id);
    let session = null; // everything about the open dialog; null when closed

    const offsetLimits = () => [session.windowStart, session.windowStart + 2 * session.windowSecs];
    function setOffset(value) {
        const [low, high] = offsetLimits();
        // Nudging away and back lands exactly where it was, so nothing counts as changed.
        const home = [session.auto, session.opened].find((at) => Math.abs(value - at) < 0.5 / RATE);
        session.offset = clamp(home ?? value, low, high);
        if (session.playing && !session.dragging) play(position());
        draw();
    }

    function setView(view) {
        session.view = view;
        draw();
    }

    function zoomBy(factor, anchor) {
        const { view, cursor } = session;
        const shown = cursor >= view.start && cursor <= view.start + view.span;
        setView(zoom(view, factor, anchor ?? (shown ? cursor : view.start + view.span / 2), session.length));
    }

    // ── Sound and picture ───────────────────────────────────

    function position() {
        if (!session.playing) return session.cursor;
        return clamp(session.from + session.context.currentTime - session.startedAt, 0, session.length);
    }

    function stopSources() {
        for (const source of session.sources) {
            source.onended = null;
            source.stop();
        }
        session.sources = [];
    }

    // Both tracks play from one clock, so what you hear is exactly the position shown.
    function play(from) {
        // On iPhone, Web Audio is silenced by the ring/silent switch unless the page says it is playback.
        if (navigator.audioSession) navigator.audioSession.type = 'playback';
        // Made on a click, as iOS requires.
        session.context ??= new (window.AudioContext || window.webkitAudioContext)();
        session.context.resume();
        stopSources();
        const { context, camera, recording, length } = session;
        from = from >= length - 0.01 ? 0 : from;
        const when = context.currentTime + 0.05;
        const listen = $('manualDialog').querySelector('input[name=listen]:checked').value;

        const start = (data, volume, trackFrom, wanted) => {
            // The part of this track under video times `from` to the end; silence where it has none.
            const delay = Math.max(0, -trackFrom);
            const first = Math.max(0, Math.round(trackFrom * RATE));
            const last = Math.min(data.length, Math.round((trackFrom + length - from) * RATE));
            if (!wanted || last <= first) return;
            const buffer = context.createBuffer(1, last - first, RATE);
            buffer.copyToChannel(data.subarray(first, last), 0);
            const source = context.createBufferSource();
            const gain = context.createGain();
            gain.gain.value = volume;
            source.buffer = buffer;
            source.connect(gain).connect(context.destination);
            source.start(when + delay);
            session.sources.push(source);
        };
        start(camera, session.cameraGain, from, listen !== 'recording');
        start(recording, session.recordingGain, session.offset - session.windowStart + from, listen !== 'video');

        session.from = from;
        session.startedAt = when;
        session.cursor = from;
        if (!session.playing) {
            session.playing = true;
            requestAnimationFrame(tick);
        }
        followVideo(true);
        $('manualPlay').textContent = 'Pause';
    }

    function pause() {
        if (!session.playing) return;
        session.cursor = position();
        session.playing = false;
        stopSources();
        followVideo(true);
        $('manualPlay').textContent = 'Play';
        draw();
    }

    // The picture follows the sound. Seeking often makes phone video stutter, so while playing it is left to run
    // and only pulled back when it has drifted visibly.
    function followVideo(now) {
        const video = $('manualVideo');
        if (!session.videoWorks) return;
        const at = position();
        if (session.playing) {
            if (now || Math.abs(video.currentTime - at) > 0.15) video.currentTime = at;
            if (video.paused) video.play().catch(() => { });
        } else {
            video.pause();
            if (Math.abs(video.currentTime - at) > 0.001) video.currentTime = at;
        }
    }

    function tick() {
        if (!session?.playing) return;
        const at = position();
        if (at >= session.length) return pause();
        session.cursor = at;
        const { view } = session;
        // Turn the page when the cursor runs off it.
        if (at < view.start || at > view.start + view.span) session.view = pan(view, at - view.start, session.length);
        followVideo(false);
        draw();
        requestAnimationFrame(tick);
    }

    function seek(time) {
        session.cursor = clamp(time, 0, session.length);
        if (session.playing) play(session.cursor);
        else followVideo(true);
        draw();
    }

    // ── Drawing ─────────────────────────────────────────────

    function prepare(canvas) {
        const { width, height } = canvas.getBoundingClientRect();
        const ratio = window.devicePixelRatio || 1;
        if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
            canvas.width = Math.round(width * ratio);
            canvas.height = Math.round(height * ratio);
        }
        const pen = canvas.getContext('2d');
        pen.setTransform(ratio, 0, 0, ratio, 0, 0);
        pen.clearRect(0, 0, width, height);
        const css = getComputedStyle(canvas);
        const colour = (name) => css.getPropertyValue(name).trim();
        return { pen, width: Math.round(width), height, colour };
    }

    const RULER = 18;

    function drawLanes() {
        const { pen, width, height, colour } = prepare($('manualLanes'));
        const { view, offset, windowStart } = session;
        const lane = (height - RULER) / 2;
        const perPixel = view.span / width;

        pen.font = `11px ${colour('--mono')}`;
        pen.textBaseline = 'middle';
        const step = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]
            .find((s) => s / perPixel >= 80) ?? 1200;
        pen.fillStyle = colour('--text-muted');
        for (let t = Math.ceil(view.start / step) * step; t <= view.start + view.span; t += step) {
            const x = (t - view.start) / perPixel;
            pen.fillRect(x, 0, 1, 5);
            pen.fillText(step >= 1 ? clock(t).slice(0, -4) : clock(t), x + 3, RULER / 2);
        }

        const track = (index, wave, shift, scale, colourName, label) => {
            const top = RULER + index * lane;
            const middle = top + lane / 2;
            pen.fillStyle = colour('--border');
            pen.fillRect(0, top, width, 1);
            // Each lane is scaled to what is on screen, so a quiet track is still readable.
            const columns = [];
            let loudest = scale;
            for (let x = 0; x < width; x++) {
                const from = (view.start + x * perPixel + shift) * RATE;
                const [low, high] = wave.range(from, from + perPixel * RATE);
                columns.push(low, high);
                loudest = Math.max(loudest, -low, high);
            }
            pen.fillStyle = colour(colourName);
            const half = lane / 2 - 4;
            for (let x = 0; x < width; x++) {
                const from = middle - columns[2 * x + 1] / loudest * half;
                const to = middle - columns[2 * x] / loudest * half;
                pen.fillRect(x, from, 1, Math.max(1, to - from));
            }
            pen.fillStyle = colour('--surface');
            pen.fillRect(4, top + 4, pen.measureText(label).width + 8, 15);
            pen.fillStyle = colour('--text');
            pen.fillText(label, 8, top + 12);
        };
        track(0, session.cameraWave, 0, session.cameraFloor, '--text-muted', 'Video sound');
        track(1, session.recordingWave, offset - windowStart, session.recordingFloor, '--accent', 'Recording: drag to slide');

        const x = (position() - view.start) / perPixel;
        if (x >= 0 && x <= width) {
            pen.fillStyle = colour('--danger');
            pen.fillRect(x - 0.5, 0, 1.5, height);
        }
    }

    // The part of the match graph on screen: the whole search at zoom 1, closing in on the position as you zoom.
    function graphView() {
        const total = 2 * session.windowSecs;
        const span = clamp(total * session.view.span / session.length, Math.min(0.4, total), total);
        const start = clamp(session.offset - session.windowStart - span / 2, 0, total - span);
        return { start, span };
    }

    function drawGraph() {
        const { pen, width, height, colour } = prepare($('manualGraph'));
        const { curve, binSecs, offset, windowStart, top } = session;
        const view = session.graphDrag ?? graphView();
        const x = (seconds) => (seconds - view.start) / view.span * width;

        pen.fillStyle = colour('--text-muted');
        for (let px = 0; px < width; px++) {
            const from = (view.start + px / width * view.span) / binSecs;
            const to = from + view.span / width / binSecs;
            if (from >= curve.length) break;
            const value = curve[highest(curve, from, Math.max(from, to - 1))];
            const tall = value / top * (height - 16);
            pen.fillRect(px, height - tall, 1, tall);
        }

        // Peaks are only milliseconds wide, so the numbered ones are drawn thick enough to see.
        pen.font = `11px ${colour('--mono')}`;
        pen.textAlign = 'center';
        pen.fillStyle = colour('--text');
        const labelled = [];
        session.peaks.forEach((bin, i) => {
            // The best peak's exact place is known, so mark that rather than the highest millisecond.
            const px = x(i === 0 ? session.auto - windowStart : (bin + 0.5) * binSecs);
            if (px < 0 || px > width) return;
            const tall = curve[bin] / top * (height - 16);
            if (0.02 / view.span * width < 3) pen.fillRect(px - 1.5, height - tall, 3, tall); // too thin to see otherwise
            if (labelled.some((other) => Math.abs(other - px) < 9)) return; // better peaks are labelled first
            labelled.push(px);
            pen.fillText(String(i + 1), clamp(px, 6, width - 6), 10);
        });

        // Where we are: a line, and a dot on the graph at this position's score.
        const here = x(offset - windowStart);
        pen.fillStyle = colour('--accent');
        pen.fillRect(here - 0.5, 13, 1, height - 13);
        pen.beginPath();
        pen.arc(here, height - scoreAt(offset) / top * (height - 16), 4.5, 0, 2 * Math.PI);
        pen.fill();
        pen.textAlign = 'left';
    }

    // The graph's height at a position, allowing the same 10 ms either side that matching does.
    function scoreAt(offset) {
        const { curve, binSecs, windowStart } = session;
        const bin = (offset - windowStart) / binSecs;
        return curve[highest(curve, bin - 0.01 / binSecs, bin + 0.01 / binSecs)];
    }

    function readout() {
        const { offset, auto, binSecs, windowStart, mean } = session;
        $('manualOffset').textContent = clock(offset);
        const change = Math.round((offset - auto) * 1000);
        $('manualChange').textContent = change === 0 ? 'automatic position'
            : `${change > 0 ? '+' : '−'}${(Math.abs(change) / 1000).toFixed(3)} s from automatic`;
        $('manualScore').textContent = `Match here: ${mean ? (scoreAt(offset) / mean).toFixed(1) : '0'}×`;
        $('manualTime').textContent = `${clock(position())} / ${clock(session.length)}`;
        for (const button of $('manualPeaks').children) {
            const at = windowStart + (Number(button.dataset.bin) + 0.5) * binSecs;
            button.setAttribute('aria-pressed', String(Math.abs(offset - Number(button.dataset.offset || at)) < 0.015));
        }
    }

    function draw() {
        if (!session) return;
        drawLanes();
        drawGraph();
        readout();
    }

    // ── Pointer and keys ────────────────────────────────────

    // One finger on the recording lane slides it, on the video lane drags the cursor, on the ruler scrolls; a tap
    // places the cursor; two fingers zoom.
    function wireLanes(canvas) {
        const pointers = new Map();
        let gesture = null;
        const local = (event) => {
            const box = canvas.getBoundingClientRect();
            return { x: event.clientX - box.left, y: event.clientY - box.top, width: box.width, height: box.height };
        };

        canvas.addEventListener('pointerdown', (event) => {
            if (!session || event.button > 0) return;
            canvas.setPointerCapture(event.pointerId);
            const at = local(event);
            pointers.set(event.pointerId, at);
            if (pointers.size === 2) {
                const [a, b] = [...pointers.values()];
                gesture = { type: 'pinch', apart: Math.abs(a.x - b.x) || 1, resume: gesture?.resume };
            } else {
                const type = at.y <= RULER ? 'pan' : at.y > RULER + (at.height - RULER) / 2 ? 'slide' : 'scrub';
                gesture = { type, x: at.x, last: at.x, moved: false };
            }
        });

        canvas.addEventListener('pointermove', (event) => {
            if (!pointers.has(event.pointerId) || !gesture) return;
            const at = local(event);
            pointers.set(event.pointerId, at);
            const { view } = session;
            if (gesture.type === 'pinch') {
                if (pointers.size < 2) return;
                const [a, b] = [...pointers.values()];
                const apart = Math.abs(a.x - b.x) || 1;
                zoomBy(apart / gesture.apart, view.start + (a.x + b.x) / 2 / at.width * view.span);
                gesture.apart = apart;
                return;
            }
            if (!gesture.moved && Math.abs(at.x - gesture.x) < 5) return;
            gesture.moved = true;
            const dx = at.x - gesture.last;
            gesture.last = at.x;
            if (gesture.type === 'scrub') {
                // Quiet while dragging: restarting the sound at every movement would only crackle.
                if (session.playing) {
                    gesture.resume = true;
                    pause();
                }
                seek(view.start + clamp(at.x, 0, at.width) / at.width * view.span);
            } else if (gesture.type === 'slide') {
                session.dragging = true;
                setOffset(slide(session.offset, dx, at.width, view.span));
            } else {
                setView(pan(view, -dx / at.width * view.span, session.length));
            }
        });

        const release = (event) => {
            if (!pointers.delete(event.pointerId) || !session) return;
            if (gesture && gesture.type !== 'pinch' && !gesture.moved && event.type === 'pointerup') {
                const at = local(event);
                seek(session.view.start + at.x / at.width * session.view.span);
            }
            if (gesture?.resume) play(session.cursor);
            gesture = null;
            if (session.dragging) {
                session.dragging = false;
                if (session.playing) play(position());
            }
        };
        canvas.addEventListener('pointerup', release);
        canvas.addEventListener('pointercancel', release);

        canvas.addEventListener('wheel', (event) => {
            if (!session) return;
            event.preventDefault();
            const at = local(event);
            const { view } = session;
            if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
                setView(pan(view, (event.deltaX || event.deltaY) / at.width * view.span, session.length));
            } else {
                zoomBy(Math.exp(-event.deltaY / 300), view.start + at.x / at.width * view.span);
            }
        }, { passive: false });
    }

    // Pressing or dragging on the match graph moves there, onto the highest point within a few pixels.
    function wireGraph(canvas) {
        const go = (event) => {
            const box = canvas.getBoundingClientRect();
            const view = session.graphDrag;
            const bin = (view.start + (event.clientX - box.left) / box.width * view.span) / session.binSecs;
            const reach = 6 / box.width * view.span / session.binSecs;
            const best = highest(session.curve, bin - reach, bin + reach);
            setOffset(session.windowStart + (best + 0.5) * session.binSecs);
        };
        canvas.addEventListener('pointerdown', (event) => {
            if (!session || event.button > 0) return;
            canvas.setPointerCapture(event.pointerId);
            session.graphDrag = graphView(); // held still while dragging, or it would move under the finger
            session.dragging = true;
            go(event);
        });
        canvas.addEventListener('pointermove', (event) => { if (session?.graphDrag) go(event); });
        const release = () => {
            if (!session?.graphDrag) return;
            session.graphDrag = null;
            session.dragging = false;
            if (session.playing) play(position());
            draw();
        };
        canvas.addEventListener('pointerup', release);
        canvas.addEventListener('pointercancel', release);
    }

    function wireDialog() {
        const dialog = $('manualDialog');
        wireLanes($('manualLanes'));
        wireGraph($('manualGraph'));
        $('manualPlay').addEventListener('click', () => (session.playing ? pause() : play(session.cursor)));
        $('manualZoomIn').addEventListener('click', () => zoomBy(2));
        $('manualZoomOut').addEventListener('click', () => zoomBy(0.5));
        $('manualFit').addEventListener('click', () => setView({ start: 0, span: session.length }));
        for (const button of dialog.querySelectorAll('[data-nudge]')) {
            button.addEventListener('click', () => setOffset(session.offset + Number(button.dataset.nudge) / 1000));
        }
        $('manualReset').addEventListener('click', () => setOffset(session.auto));
        for (const radio of dialog.querySelectorAll('input[name=listen]')) {
            radio.addEventListener('change', () => session.playing && play(position()));
        }
        dialog.addEventListener('keydown', (event) => {
            if (!session?.ready || event.ctrlKey || event.metaKey || event.altKey) return;
            const control = event.target.closest('button, input');
            if (event.key === ' ' && !control) $('manualPlay').click();
            else if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && control?.type !== 'radio') {
                // The arrow moves the recording's waveform the way it points.
                const ms = (event.shiftKey ? 10 : 1) * (event.key === 'ArrowLeft' ? 1 : -1);
                setOffset(session.offset + ms / 1000);
            } else if (event.key === '+' || event.key === '=') zoomBy(2);
            else if (event.key === '-') zoomBy(0.5);
            else return;
            event.preventDefault();
        });
        $('manualCancel').addEventListener('click', () => dialog.close(''));
        $('manualClose').addEventListener('click', () => dialog.close(''));
        $('manualApply').addEventListener('click', () => dialog.close('apply'));
        $('manualVideo').addEventListener('error', () => {
            if (!session || !$('manualVideo').getAttribute('src')) return;
            session.videoWorks = false;
            $('manualVideo').hidden = true;
            $('manualNoVideo').hidden = false;
        });
        $('manualVideo').addEventListener('loadedmetadata', () => session && followVideo(true));
        window.addEventListener('resize', () => session?.ready && draw());

        dialog.addEventListener('close', () => {
            const closing = session;
            if (!closing) return;
            if (closing.ready) pause();
            closing.context?.close();
            const video = $('manualVideo');
            video.removeAttribute('src');
            video.load();
            URL.revokeObjectURL(closing.url);
            // The sound is large. The peak buttons' handlers reach this session, so both go.
            $('manualPeaks').replaceChildren();
            closing.camera = closing.recording = closing.cameraWave = closing.recordingWave = null;
            session = null;
            closing.finish(dialog.returnValue === 'apply' ? closing.offset : null);
        });
    }

    /**
     * Opens the dialog. `load()` resolves to { camera, recording }: filtered 16 kHz sound of the video and of the
     * recording from `windowStart`. Resolves to the chosen offset in seconds, or null if cancelled.
     */
    function open({ file, offset, auto, windowStart, windowSecs, curve, binSecs, mean, load }) {
        const dialog = $('manualDialog');
        return new Promise((finish) => {
            const mine = session = {
                finish, offset, opened: offset, auto, windowStart, windowSecs, curve, binSecs, mean, ready: false, playing: false,
                sources: [], cursor: 0, videoWorks: true, url: URL.createObjectURL(file),
            };
            $('manualName').textContent = file.name;
            $('manualLoading').textContent = 'Reading the sound…';
            $('manualLoading').hidden = false;
            $('manualBody').hidden = true;
            $('manualApply').disabled = true;
            $('manualVideo').hidden = false;
            $('manualNoVideo').hidden = true;
            dialog.querySelector('input[name=listen][value=both]').checked = true;
            dialog.returnValue = '';
            dialog.showModal();

            // Reading ends at 0.4 of the progress the worker reports for a whole sync.
            load(({ fraction }) => {
                if (session !== mine) return;
                $('manualLoading').textContent = `Reading the sound… ${Math.min(99, Math.round(fraction / 0.4 * 100))}%`;
            }).then(({ camera, recording }) => {
                if (session !== mine) return;
                const floor = (data) => Math.max(1 / 150, 2 * rms(data)); // silence is not stretched to fill a lane
                Object.assign(mine, {
                    camera, recording,
                    cameraWave: envelope(camera), recordingWave: envelope(recording),
                    cameraFloor: floor(camera), recordingFloor: floor(recording),
                    cameraGain: previewGain(camera), recordingGain: previewGain(recording),
                    length: camera.length / RATE, view: { start: 0, span: camera.length / RATE },
                    peaks: topPeaks(curve, Math.round(1 / binSecs), 5), ready: true,
                });
                mine.top = (mine.peaks.length ? curve[mine.peaks[0]] : 0) || 1;
                $('manualPeaks').replaceChildren(...mine.peaks.map((bin, i) => {
                    // The best peak's exact place is known from matching; the others to within about 10 ms.
                    const at = i === 0 ? auto : windowStart + (bin + 0.5) * binSecs;
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.dataset.bin = bin;
                    button.dataset.offset = at;
                    button.textContent = `${i + 1}: ${clock(at)} · ${(curve[bin] / (mean || 1)).toFixed(1)}×`;
                    button.addEventListener('click', () => setOffset(at));
                    return button;
                }));
                $('manualLoading').hidden = true;
                $('manualBody').hidden = false;
                $('manualApply').disabled = false;
                $('manualPlay').textContent = 'Play';
                $('manualVideo').src = mine.url;
                $('manualPlay').focus();
                draw();
            }).catch((error) => {
                if (session === mine) $('manualLoading').textContent = error.message;
            });
        });
    }

    wireDialog();
    root.WaveSyncManual = { open };
})(typeof self !== 'undefined' ? self : this);
