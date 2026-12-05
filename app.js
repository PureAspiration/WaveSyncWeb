// UI only: collects the files and settings, then hands each video to worker.js.
(function () {
    'use strict';

    const { parseDuration, normalizeDate, parseDate, pickedDate, switchZone } = window.WaveSyncDSP;
    const MIN_CONFIDENCE = 5; // same as main.py: best score against the average score
    const OUTPUT_PREFIX = 'wavesync-';
    const UNFINISHED = 'wavesync-unfinished'; // localStorage: what was under way, kept in case the page is killed
    const $ = (id) => document.getElementById(id);

    function lockForm(locked) {
        for (const control of document.querySelectorAll('#form input, #start, #form .manual, #form .convert')) control.disabled = locked;
    }

    if (!window.Worker || !window.AudioDecoder || !window.AudioEncoder && !window.WebAssembly) {
        $('unsupported').hidden = false;
        lockForm(true);
        return;
    }

    let worker;
    const pending = new Map();
    let nextId = 0;
    startWorker();

    function ask(message, onProgress) {
        const id = ++nextId;
        return new Promise((resolve, reject) => {
            pending.set(id, { resolve, reject, onProgress });
            worker.postMessage({ id, ...message });
        });
    }

    function startWorker() {
        worker = new Worker('worker.js');
        worker.onmessage = ({ data }) => {
            const request = pending.get(data.id);
            if (!request) return;
            if (data.type === 'progress') return request.onProgress?.(data);
            pending.delete(data.id);
            if (data.type === 'done') request.resolve(data.result);
            else request.reject(new Error(data.message));
        };
        worker.onerror = (event) => failPending(event.message || 'The processor stopped. Reload the page.');
    }

    function failPending(message) {
        for (const request of pending.values()) request.reject(new Error(message));
        pending.clear();
    }

    // Stops whatever the worker is doing and frees its memory.
    function restartWorker() {
        worker.terminate();
        failPending('Cancelled.');
        startWorker();
    }

    // Private browser storage holds finished videos until they are downloaded; it is optional.
    async function removeStored(match) {
        const root = await navigator.storage.getDirectory();
        for await (const name of root.keys()) {
            if (name.startsWith(match)) await root.removeEntry(name).catch(() => { });
        }
    }

    // A killed page cannot say why, so what is under way is noted as it goes and shown on the next visit.
    // Blocked storage only loses the note.
    let working = false;
    function note(step) {
        working = step !== null;
        try {
            if (working) localStorage.setItem(UNFINISHED, step);
            else localStorage.removeItem(UNFINISHED);
        } catch { /* storage blocked */ }
    }
    // Closing or reloading on purpose runs this; a killed page does not.
    window.addEventListener('pagehide', () => working && note(null));

    function showUnfinished() {
        let step = null;
        try { step = localStorage.getItem(UNFINISHED); } catch { /* storage blocked */ }
        if (!step) return;
        $('form').prepend(element('p', {
            className: 'warn',
            role: 'status',
            textContent: `Last time, this page stopped during: ${step}. If you did not close it, the device may have `
                + 'run out of memory. Close other tabs and apps, then sync one video at a time.',
        }));
    }

    // Report and clear what earlier visits left behind, unless another open WaveSync tab might still be using it.
    navigator.locks?.request('wavesync', { ifAvailable: true }, (lock) => {
        if (!lock) return undefined;
        showUnfinished();
        return removeStored(OUTPUT_PREFIX);
    })
        .catch(() => { })
        .finally(() => navigator.locks.request('wavesync', { mode: 'shared' }, () => new Promise(() => { })));

    function element(tag, props = {}, ...children) {
        const node = Object.assign(document.createElement(tag), props);
        node.append(...children);
        return node;
    }

    function localTime(text) {
        const time = parseDate(text);
        return time === null ? '' : new Date(time).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
    }

    // Shows the typed date in this device's time zone, so a wrong zone is easy to spot.
    function dateNote(input, note, source) {
        const local = localTime(input.value);
        input.setAttribute('aria-invalid', String(input.value !== '' && !local));
        note.classList.toggle('warn', !local);
        if (local) note.textContent = `${local} on this device${source ? `, from ${source}` : ''}.`;
        else note.textContent = input.value
            ? 'Not a date with a zone. Use 2026-09-30 03:49:00Z or end with +13:00.'
            : 'No date found in the file. Type it, ending with Z or an offset such as +13:00.';
    }

    // A native date and time picker beside or under a text date field, and a button that switches the text between
    // UTC and an offset. The text stays what is used: the picker writes into it, in the zone it already has.
    // Returns the function to call after code changes the text.
    function addPicker(input, note) {
        const picker = element('input', { type: 'datetime-local', step: '1', max: '9999-12-31T23:59:59' });
        const caption = element('span');
        const title = "Convert between UTC and this device's time";
        const convert = element('button', { type: 'button', className: 'convert', textContent: '⇄', title });
        convert.setAttribute('aria-label', title);
        let zone = ''; // the typed or detected text's zone; empty means this device's

        function follow() {
            const iso = normalizeDate(input.value);
            zone = iso?.slice(19) ?? '';
            picker.value = iso?.slice(0, 19) ?? '';
            const name = zone === 'Z' ? 'UTC' : zone ? `UTC${zone}` : "this device's time";
            caption.textContent = `Or pick it, in ${name}`;
        }

        function show(source) {
            dateNote(input, note, source);
            follow();
        }

        // The field's label stays above the text box, and the picker's above the picker, side by side or stacked.
        const label = input.previousElementSibling;
        const fields = element('div', { className: 'dates' });
        label.before(fields);
        fields.append(
            element('div', {}, label, element('div', { className: 'entry' }, input, convert)),
            element('label', { className: 'field picker' }, caption, picker));
        // The moment is unchanged, so the note under the field still holds.
        convert.addEventListener('click', () => {
            const converted = switchZone(input.value);
            if (!converted) return;
            input.value = converted;
            follow();
        });
        input.addEventListener('input', () => show());
        picker.addEventListener('input', () => {
            const picked = pickedDate(picker.value, zone);
            if (!picked) return; // not all filled in yet
            input.value = picked;
            dateNote(input, note);
        });
        follow();
        return show;
    }

    async function readDate(file) {
        try {
            return (await ask({ type: 'probe', file })).date;
        } catch {
            return null;
        }
    }

    // The file inputs are invisible, so the dashed box around each one says what is picked.
    function showChoice(input, chosen) {
        const label = input.nextElementSibling;
        label.dataset.prompt ??= label.textContent;
        label.textContent = chosen || label.dataset.prompt;
        input.parentElement.classList.toggle('chosen', chosen !== '');
    }

    const showRecordingDate = addPicker($('recordingStart'), $('recordingNote'));
    let recordingDetected = '';
    $('recording').addEventListener('change', async () => {
        const file = $('recording').files[0];
        const input = $('recordingStart');
        showChoice($('recording'), file?.name ?? '');
        if (!file) return;
        input.value = '';
        $('recordingNote').textContent = 'Reading date…';
        const date = await readDate(file);
        if ($('recording').files[0] !== file) return;
        recordingDetected = date?.text || '';
        input.value = recordingDetected;
        showRecordingDate(date?.source);
        // Some recorder apps store when the recording stopped, which would put every search in the wrong place.
        if (date) $('recordingNote').textContent += ' Check this is when it started, not when it ended.';
    });

    // Frees the memory and storage held by a video's previous result.
    function discardResult(video) {
        if (video.url) URL.revokeObjectURL(video.url);
        video.url = null;
        if (video.outputName) removeStored(video.outputName).catch(() => { });
        video.outputName = '';
    }

    let videos = [];
    let listVersion = 0;
    $('videos').addEventListener('change', async () => {
        const version = ++listVersion;
        const count = $('videos').files.length;
        showChoice($('videos'), count ? `${count} ${count === 1 ? 'video' : 'videos'} chosen` : '');
        videos.forEach(discardResult);
        videos = Array.from($('videos').files, (file, index) => {
            const input = element('input', { type: 'text', id: `date${index}`, className: 'mono', autocomplete: 'off', spellcheck: false });
            const note = element('p', { className: 'note', id: `note${index}`, textContent: 'Reading date…' });
            input.setAttribute('aria-describedby', note.id);
            const progress = element('progress', { max: 1, hidden: true });
            progress.setAttribute('aria-label', `Progress for ${file.name}`);
            const status = element('div', { className: 'status' });
            status.setAttribute('aria-live', 'polite');
            const video = { file, input, note, progress, status, detected: '', url: null, outputName: '' };
            video.row = element('li', {},
                element('p', { className: 'name', textContent: file.name }),
                element('label', { htmlFor: input.id, className: 'field', textContent: 'Filmed at' }),
                input, note, progress, status);
            video.showDate = addPicker(input, note);
            return video;
        });
        $('videoList').replaceChildren(...videos.map((video) => video.row));

        for (const video of videos) {
            const date = await readDate(video.file);
            if (version !== listVersion) return;
            if (video.input.value) continue; // the user typed one while we were reading
            video.detected = date?.text || '';
            video.input.value = video.detected;
            video.showDate(date?.source);
        }
    });

    function readSettings() {
        const recording = $('recording').files[0];
        if (!recording) throw new Error('Choose the recording first.');
        if (!videos.length) throw new Error('Choose at least one video.');
        const recordingStart = parseDate($('recordingStart').value);
        if (recordingStart === null) throw new Error('Enter when the recording started, ending with Z or an offset.');
        const windowSecs = Number($('windowSecs').value);
        // Empty means the whole clip, sent as 0. A number input also reads as empty when it holds a non-number.
        const matchInput = $('matchSecs');
        const matchSecs = matchInput.value === '' && !matchInput.validity.badInput ? 0 : Number(matchInput.value || NaN);
        if (!(windowSecs >= 1 && windowSecs <= 7200)) throw new Error('Search window must be from 1 to 7200 seconds.');
        if (!(matchSecs === 0 || matchSecs >= 1)) throw new Error('Video audio used must be at least 1 second, or empty.');
        return { recording, recordingStart, windowSecs, matchSecs, padding: parseDuration($('padding').value) };
    }

    function duration(seconds) {
        const sign = seconds < 0 ? '-' : '';
        const value = Math.abs(seconds);
        const minutes = Math.floor(value / 60);
        return `${sign}${minutes}:${(value % 60).toFixed(3).padStart(6, '0')}`;
    }

    // A place in the video, to the second.
    function clock(seconds) {
        const value = Math.round(seconds);
        return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
    }

    // Which video, for the note.
    const about = (video) => `video ${videos.indexOf(video) + 1} of ${videos.length}, `
        + `${Math.round(video.file.size / 1e6)} MB`;

    // `auto`, `apart` and `rivals` are what matching found, so they still describe the files after a pick by hand.
    function showResult(video, { blob, offset, confidence }, { auto, apart, rivals = [] }) {
        const byHand = confidence === null;
        const name = `${video.file.name.replace(/\.[^.]+$/, '')}_merged.mp4`;
        const file = new File([blob], name, { type: 'video/mp4' });
        video.url = URL.createObjectURL(file);

        const stat = (value, label) => element('div', { className: 'stat' },
            element('b', { textContent: value }), element('span', { textContent: label }));
        video.status.replaceChildren(element('div', { className: 'stats' },
            stat(duration(offset), 'Starts this far into the recording'),
            byHand ? stat('By hand', 'Position you picked')
                : stat(`${Number.isFinite(confidence) ? confidence.toFixed(1) : 0}×`, 'Match strength')));
        if (!byHand && !(confidence >= MIN_CONFIDENCE)) {
            video.status.append(
                element('span', { className: 'badge', textContent: 'Weak match' }),
                element('p', {
                    className: 'warn',
                    textContent: 'The recording is probably out of sync in this video. Check the start times.',
                }));
        }

        // Not for a weak match: that is already warned about, and everything then scores alike.
        if (confidence >= MIN_CONFIDENCE && rivals.length) {
            video.status.append(
                element('span', { className: 'badge', textContent: 'More than one match' }),
                element('p', {
                    className: 'warn',
                    textContent: `The strongest was used, but ${rivals.length === 1 ? 'another position matches' : 'other positions match'} `
                        + 'nearly as well. Check by ear with Adjust by hand.',
                }),
                ...rivals.map((rival) => element('p', {
                    className: 'warn',
                    textContent: `${duration(rival.offset)} into the recording, ${rival.strength.toFixed(1)}×.`,
                })));
        }

        if (apart.length) {
            video.status.append(
                element('span', { className: 'badge', textContent: 'Out of step' }),
                element('p', {
                    className: 'warn',
                    textContent: `Most of this video fits at ${duration(auto)}, but not all of it, so expect an echo. `
                        + 'The video or the recording has a gap or a jump.',
                }),
                ...apart.map((part) => element('p', {
                    className: 'warn',
                    textContent: `${clock(part.from)} to ${clock(part.to)} of the video fits at ${duration(part.offset)}.`,
                })));
        }

        const actions = element('div', { className: 'actions' },
            element('a', { className: 'button', href: video.url, download: name, textContent: 'Download' }));
        if (navigator.canShare?.({ files: [file] })) {
            const share = element('button', { type: 'button', textContent: 'Save or share' });
            share.addEventListener('click', () => {
                if (!busy) note(`Save or share (${about(video)})`);
                navigator.share({ files: [file] }).catch((error) => {
                    if (error.name !== 'AbortError') video.status.append(element('p', { className: 'error', textContent: 'Sharing failed. Use Download.' }));
                }).finally(() => busy || note(null));
            });
            actions.append(share);
        }
        video.status.append(actions, manualButton(video));
    }

    function manualButton(video) {
        const button = element('button', { type: 'button', className: 'manual', textContent: 'Adjust by hand', disabled: busy });
        button.addEventListener('click', () => adjust(video));
        return button;
    }

    let busy = false;
    window.addEventListener('beforeunload', (event) => {
        if (busy) event.preventDefault();
    });

    $('form').addEventListener('submit', async (event) => {
        event.preventDefault();
        if (busy) return;
        $('formError').textContent = '';
        let settings;
        try {
            settings = readSettings();
        } catch (error) {
            $('formError').textContent = error.message;
            return;
        }

        let failed = 0;
        await whileBusy(async () => {
            for (const [index, video] of videos.entries()) {
                $('start').textContent = `Syncing ${index + 1} of ${videos.length}. Keep this page open.`;
                video.analysis = null;
                const ok = await run(video, () => {
                    const videoDate = parseDate(video.input.value);
                    if (videoDate === null) throw new Error('Enter when this video was filmed.');
                    const dateText = normalizeDate(video.input.value);
                    return {
                        ...settings,
                        // A touch screen as the main pointer: a phone or tablet, with little memory to spare.
                        phone: matchMedia('(pointer: coarse)').matches,
                        video: video.file,
                        videoDate,
                        dateText,
                        // By moment, so converting the zone keeps the camera's own date in the saved file.
                        dateEdited: videoDate !== parseDate(video.detected),
                    };
                });
                if (!ok) failed++;
            }
        });
        if (failed) $('formError').textContent = `${failed} of ${videos.length} videos failed. Each one says why.`;
    });

    async function whileBusy(work) {
        busy = true;
        lockForm(true);
        $('start').textContent = 'Starting…';
        // Phones stop background work, so keep the screen on while processing.
        const wakeLock = await navigator.wakeLock?.request('screen').catch(() => null);
        await work();
        await wakeLock?.release().catch(() => { });
        busy = false;
        lockForm(false);
        $('start').textContent = 'Sync videos';
    }

    // Makes one video's output. `makeJob` may throw with the reason it cannot.
    async function run(video, makeJob) {
        discardResult(video);
        video.status.replaceChildren();
        let ok = true;
        try {
            const job = makeJob();
            video.progress.hidden = false;
            video.progress.value = 0;
            video.outputName = `${OUTPUT_PREFIX}${Date.now()}-${videos.indexOf(video)}.mp4`;
            note(`Starting (${about(video)})`);
            let step = '';
            const result = await ask({ type: 'sync', job: { ...job, outputName: video.outputName } },
                ({ text, fraction }) => {
                    if (text !== step) note(`${step = text} (${about(video)})`);
                    video.progress.value = fraction;
                    if (video.status.textContent !== text) video.status.textContent = text;
                });
            // Kept so the position can be adjusted by hand: what was searched, and where it was put.
            if (result.graph) {
                const { graph, offset: auto, confidence, apart, rivals } = result;
                video.analysis = { job, graph, auto, confidence, apart, rivals };
            }
            video.analysis.offset = result.offset;
            // Going back to the automatic position is not "by hand": show its strength, and any warning, again.
            if (result.offset === video.analysis.auto) result.confidence = video.analysis.confidence;
            showResult(video, result, video.analysis);
        } catch (error) {
            ok = false;
            video.status.replaceChildren(element('p', { className: 'error', textContent: error.message }));
            if (video.analysis) video.status.append(manualButton(video));
        }
        note(null);
        video.progress.hidden = true;
        return ok;
    }

    async function adjust(video) {
        const { job, graph, auto, offset } = video.analysis;
        note(`Adjust by hand (${about(video)})`);
        let reading = false;
        const picked = await window.WaveSyncManual.open({
            ...graph,
            file: video.file,
            auto,
            offset,
            load: (onProgress) => {
                reading = true;
                return ask({
                    type: 'tracks',
                    job: { video: job.video, recording: job.recording, windowStart: graph.windowStart, windowSecs: graph.windowSecs },
                }, onProgress).finally(() => { reading = false; });
            },
        });
        // Closed before the sound arrived. The dialog is modal, so the worker has nothing else to lose.
        if (reading) restartWorker();
        if (!busy) note(null);
        if (picked === null || picked === offset || busy) return; // nothing to remake
        $('formError').textContent = '';
        await whileBusy(async () => {
            $('start').textContent = 'Syncing at your position. Keep this page open.';
            await run(video, () => ({ ...job, offset: picked }));
        });
    }
})();
