import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as d from '../deploy/deploy.mjs';

const settings = {
    SITE_URL: 'https://example.com/app/',
    FTP_HOST: 'ftp.example.com',
    FTP_USERNAME: 'u',
    FTP_PASSWORD: 'p#"\\x',
    FTP_REMOTE_DIR: 'app',
    CF_API_URL: 'https://api.example.com/v4/',
    CF_ZONE_ID: 'z',
    CF_API_TOKEN: 't',
    DEPLOY_FILES: 'index.html app.js vendor',
    SITE_MARKER: '<title>App</title>',
    TEST_COMMAND: 'node --test',
};
const envText = (over = {}) => Object.entries({ ...settings, ...over })
    .map(([name, value]) => `${name}='${value}'`).join('\n');
const config = d.loadConfig(envText({ REQUIRE_HEADERS: 'worker.js:content-security-policy' }));

test('settings', () => {
    assert.equal(config.password, 'p#"\\x');
    assert.deepEqual(config.files, ['index.html', 'app.js', 'vendor']);
    assert.deepEqual(config.requireHeaders, [['worker.js', 'content-security-policy']]);
    assert.deepEqual(d.loadConfig(envText()).requireHeaders, []);
    assert.throws(() => d.loadConfig(''), e => Object.keys(settings).every(name => e.message.includes(name)));
    d.loadConfig(envText().replaceAll('\n', '\r\n'));
});

test('a secret that would be misread or unsendable is refused without being printed', () => {
    for (const raw of ['se#cret', '"se\\"cret"', "'se'cret'"]) {
        const text = envText().replace(/FTP_PASSWORD=.*/, () => `FTP_PASSWORD=${raw}`);
        assert.throws(() => d.loadConfig(text),
            e => e.message.includes('FTP_PASSWORD') && !e.message.includes('cret'), raw);
    }
    assert.throws(() => d.loadConfig(envText({ CF_API_TOKEN: 'se cret' })),
        e => e.message.includes('CF_API_TOKEN') && !e.message.includes('cret'));
});

test('addresses that would leak the token or miss the folder are refused', () => {
    assert.throws(() => d.loadConfig(envText({ CF_API_URL: 'http://api.example.com/v4/' })), /CF_API_URL/);
    assert.throws(() => d.loadConfig(envText({ CF_API_URL: 'https://api.example.com/v4' })), /CF_API_URL/);
    assert.throws(() => d.loadConfig(envText({ SITE_URL: 'https://example.com/app' })), /SITE_URL/);
    assert.throws(() => d.loadConfig(envText({ REQUIRE_HEADERS: 'worker.js' })), /REQUIRE_HEADERS/);
});

test('URLs and the curl config', () => {
    assert.equal(d.ftpUrl(config, 'js/a b.js'), 'ftp://ftp.example.com/app/js/a%20b.js');
    assert.equal(d.ftpUrl({ ...config, remoteDir: '/' }, 'a.js'), 'ftp://ftp.example.com/a.js');
    assert.equal(d.liveUrl(config, 'index.html'), 'https://example.com/app/');
    assert.equal(d.liveUrl(config, 'app.js'), 'https://example.com/app/app.js');
    assert.equal(d.curlStdin(config, [['a.js', 'ftp://h/a.js']]),
        'user = "u:p#\\"\\\\x"\nupload-file = "a.js"\nurl = "ftp://h/a.js"\n');
    assert.throws(() => d.curlStdin({ user: 'u', password: 'a\nb' }));
});

test('arguments', () => {
    assert.deepEqual(d.parseArgs([]), { mode: 'check', skipTests: false });
    assert.deepEqual(d.parseArgs(['deploy', '--skip-tests']), { mode: 'deploy', skipTests: true });
    for (const bad of [['deplpy'], ['--force'], ['deploy', 'check']]) assert.throws(() => d.parseArgs(bad));
});

test('upload list is the tracked files, HTML last, and every entry must match', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'deploy-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'vendor'));
    for (const file of ['index.html', 'app.js', 'vendor/lib.js', 'secret.txt']) writeFileSync(join(root, file), 'x');
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', 'index.html', 'app.js', 'vendor'], { cwd: root });
    writeFileSync(join(root, 'vendor/untracked.js'), 'x');
    assert.deepEqual(d.listFiles(root, config.files), ['app.js', 'vendor/lib.js', 'index.html']);
    assert.throws(() => d.listFiles(root, ['app.js', 'gone.js']), /gone\.js/);
});

const files = ['app.js', 'index.html'];
const deploy = { mode: 'deploy', skipTests: false };
const fail = async () => { throw new Error('boom'); };
function fake(over = {}) {
    const calls = [];
    const io = {
        gitState: () => ({ branch: 'main', dirty: false }),
        runTests: () => calls.push('tests'),
        ftpRead: async () => Buffer.from('<title>App</title>'),
        verifyToken: async () => calls.push('token'),
        purge: async () => calls.push('purge'),
        upload: async paths => calls.push(`upload ${paths}`),
        verify: async paths => calls.push(`verify ${paths}`),
        checkHeader: async (path, name) => calls.push(`header ${path} ${name}`),
        log: () => {},
        ...over,
    };
    return { io, calls };
}

test('deploy order: HTML goes up only after the other files verify', async () => {
    const { io, calls } = fake();
    await d.run(deploy, config, files, io);
    assert.deepEqual(calls, ['tests', 'token', 'purge', 'upload app.js', 'purge', 'verify app.js',
        'upload index.html', 'purge', 'verify index.html', 'header worker.js content-security-policy']);
});

test('check writes nothing; --skip-tests skips them', async () => {
    let { io, calls } = fake();
    await d.run({ ...deploy, mode: 'check' }, config, files, io);
    assert.deepEqual(calls, ['tests', 'token']);
    ({ io, calls } = fake());
    await d.run({ ...deploy, skipTests: true }, config, files, io);
    assert.ok(!calls.includes('tests'));
});

test('a failed guard uploads nothing', async () => {
    let asked = 0;
    const stops = {
        'wrong branch': { gitState: () => ({ branch: 'x', dirty: false }) },
        'dirty tree': { gitState: () => ({ branch: 'main', dirty: true }) },
        'edited during tests': { gitState: () => ({ branch: 'main', dirty: asked++ > 0 }) },
        'tests fail': { runTests: fail },
        'wrong folder': { ftpRead: async () => Buffer.from('<title>Other</title>') },
        'bad token': { verifyToken: fail },
        'bad zone': { purge: fail },
    };
    for (const [name, over] of Object.entries(stops)) {
        const { io, calls } = fake(over);
        await assert.rejects(d.run(deploy, config, files, io), undefined, name);
        assert.ok(!calls.some(call => call.startsWith('upload')), name);
        if (name === 'wrong folder') assert.ok(!calls.includes('purge'));
    }
});

test('a failed asset verification keeps the old HTML', async () => {
    const { io, calls } = fake({ verify: fail });
    await assert.rejects(d.run(deploy, config, files, io));
    assert.ok(!calls.includes('upload index.html'));
});

test('verification compares bytes, and HTML over FTP', async () => {
    const io = (httpGet, ftp = 'local') => ({
        localRead: () => Buffer.from('local'), ftpRead: async () => Buffer.from(ftp), httpGet,
    });
    const reply = (body, status = 200) => async () => ({ status, body: Buffer.from(body) });
    const check = (paths, over) => d.verifyFiles(config, paths, over, { tries: 2, delayMs: 0 });
    await check(['index.html'], io(reply('rewritten by the CDN')));
    await assert.rejects(check(['index.html'], io(reply('x', 500))), /index\.html/);
    await assert.rejects(check(['index.html'], io(reply('x'), 'old')), /index\.html/);
    await assert.rejects(check(['app.js'], io(reply('old'))), /app\.js/);
    let n = 0;
    await check(['app.js'], io(async () => ({ status: 200, body: Buffer.from(n++ ? 'local' : 'old') })));
});

test('the script itself names no URL or IP address', () => {
    const source = readFileSync(new URL('../deploy/deploy.mjs', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /(https?|ftps?):\/\/[A-Za-z0-9]/);
    assert.doesNotMatch(source, /\b\d{1,3}(\.\d{1,3}){3}\b/);
});
