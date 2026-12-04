// Deploys this repository over FTPS and purges the Cloudflare cache.
// Nothing here is specific to one project: every setting comes from .env.deploy (see the README).
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REQUIRED = {
    siteUrl: 'SITE_URL', ftpHost: 'FTP_HOST', user: 'FTP_USERNAME', password: 'FTP_PASSWORD',
    remoteDir: 'FTP_REMOTE_DIR', apiUrl: 'CF_API_URL', zoneId: 'CF_ZONE_ID', token: 'CF_API_TOKEN',
    files: 'DEPLOY_FILES', marker: 'SITE_MARKER', testCommand: 'TEST_COMMAND',
};
const OPTIONAL = { ftpAddress: 'FTP_ADDRESS', requireHeaders: 'REQUIRE_HEADERS', curl: 'CURL' };

const isHtml = file => file.endsWith('.html');
const words = text => text.split(/\s+/).filter(Boolean);

// Parsed into an object, not process.env, so the test run never sees the secrets.
export function loadConfig(envText) {
    const env = parseEnv(envText);
    const missing = Object.values(REQUIRED).filter(name => !env[name]);
    if (missing.length) throw new Error(`Set these in .env.deploy: ${missing.join(', ')}`);
    // parseEnv silently cuts or rewrites some values (a bare #, \" or \n), which would send a wrong login.
    const names = Object.values({ ...REQUIRED, ...OPTIONAL });
    const lines = envText.split('\n').map(line => line.trim());
    const altered = names.filter(name => {
        if (!env[name]) return false;
        const written = lines.findLast(line => line.startsWith(`${name}=`))?.slice(name.length + 1);
        return !['', '"', "'", '`'].some(quote => written === `${quote}${env[name]}${quote}`);
    });
    if (altered.length)
        throw new Error(`Cannot read ${altered.join(', ')} in .env.deploy exactly as written. `
            + "Write NAME='value'. If the value contains ', wrap it in backticks.");
    // fetch() puts an unsendable header value in its error text, so catch that here without echoing it.
    if (!/^[\x21-\x7e]+$/.test(env.CF_API_TOKEN))
        throw new Error('CF_API_TOKEN contains a space or a non-ASCII character. Paste it again.');
    for (const name of ['SITE_URL', 'CF_API_URL']) {
        if (!env[name].startsWith('https:') || !env[name].endsWith('/') || !URL.canParse(env[name]))
            throw new Error(`${name} must be an HTTPS address ending in /`);
    }

    const config = Object.fromEntries(Object.entries({ ...REQUIRED, ...OPTIONAL })
        .map(([key, name]) => [key, env[name]]));
    // shortcut: both lists are split on spaces, so a path containing a space cannot be named.
    config.files = words(config.files);
    config.requireHeaders = words(config.requireHeaders ?? '').map(entry => {
        const parts = entry.split(':');
        if (parts.length !== 2 || !parts.every(Boolean))
            throw new Error('Write REQUIRE_HEADERS entries as path:header-name');
        return parts;
    });
    config.curl ||= process.platform === 'win32' ? join(process.env.SystemRoot, 'System32', 'curl.exe') : 'curl';
    return config;
}

export function parseArgs(argv) {
    const options = { mode: 'check', skipTests: false };
    let modeSeen = false;
    for (const arg of argv) {
        if (arg === '--skip-tests') options.skipTests = true;
        else if (!modeSeen && (arg === 'check' || arg === 'deploy')) {
            options.mode = arg;
            modeSeen = true;
        } else throw new Error(`Unknown argument: ${arg}. Usage: node deploy/deploy.mjs [check|deploy] [--skip-tests]`);
    }
    return options;
}

// Only Git-tracked files are uploaded. HTML goes last, after the files it loads.
export function listFiles(root, specs) {
    const tracked = list => execFileSync('git', ['ls-files', '-z', '--', ...list], { cwd: root, encoding: 'utf8' })
        .split('\0').filter(Boolean);
    const unmatched = specs.filter(spec => !tracked([spec]).length);
    if (unmatched.length) throw new Error(`DEPLOY_FILES entries match no tracked file: ${unmatched.join(', ')}`);
    return tracked(specs).sort((a, b) => isHtml(a) - isHtml(b));
}

export function ftpUrl(config, path) {
    const dir = config.remoteDir.replace(/^\/+|\/+$/g, '');
    return `ftp://${config.ftpHost}/${encodeURI(dir ? `${dir}/${path}` : path)}`;
}

export function liveUrl(config, path) {
    return path === 'index.html' ? config.siteUrl : new URL(path, config.siteUrl).href;
}

// curl config-file text, passed on stdin so the login never appears on a command line.
export function curlStdin(config, uploads = []) {
    const quote = value => {
        if (/[\r\n]/.test(value)) throw new Error('A setting or path contains a line break');
        return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
    };
    return [
        `user = ${quote(`${config.user}:${config.password}`)}`,
        ...uploads.flatMap(([local, url]) => [`upload-file = ${quote(local)}`, `url = ${quote(url)}`]),
    ].join('\n') + '\n';
}

// Guards first, then a purge that proves the token and zone, then the upload with the HTML held back.
export async function run(options, config, files, io) {
    const requireCleanMain = () => {
        const { branch, dirty } = io.gitState();
        if (branch !== 'main') throw new Error(`Deploy from main only (current branch: ${branch})`);
        if (dirty) throw new Error('The Git tree is not clean. Commit or discard local changes first.');
    };
    requireCleanMain();
    if (!options.skipTests) {
        await io.runTests();
        requireCleanMain(); // uploads read the working tree, which may have changed during the tests
    }

    if (!String(await io.ftpRead('index.html')).includes(config.marker))
        throw new Error('index.html in the FTP folder does not contain SITE_MARKER. Check FTP_REMOTE_DIR.');
    await io.verifyToken();
    io.log(`${files.length} files`);

    if (options.mode !== 'deploy') {
        io.log(files.join('\n'));
        io.log('Check passed. Nothing was written.');
        return;
    }

    await io.purge();
    for (const batch of [files.filter(file => !isHtml(file)), files.filter(isHtml)]) {
        if (!batch.length) continue;
        io.log(`Uploading ${batch.length} files`);
        await io.upload(batch);
        await io.purge();
        io.log('Verifying');
        await io.verify(batch);
    }
    for (const [path, name] of config.requireHeaders) await io.checkHeader(path, name);
    io.log('Deployed');
}

export async function verifyFiles(config, paths, io, { tries = 5, delayMs = 2000 } = {}) {
    // A CDN may rewrite served HTML, so HTML bytes are compared over FTPS instead.
    const matches = async path => {
        const local = Buffer.from(io.localRead(path));
        if (isHtml(path) && !local.equals(await io.ftpRead(path))) return false;
        const { status, body } = await io.httpGet(liveUrl(config, path));
        return status === 200 && (isHtml(path) || local.equals(body));
    };
    let pending = paths;
    let lastError;
    for (let attempt = 1; pending.length && attempt <= tries; attempt++) {
        if (attempt > 1) await new Promise(resolve => setTimeout(resolve, delayMs));
        const failed = [];
        for (const path of pending) {
            try {
                if (!await matches(path)) failed.push(path);
            } catch (error) {
                lastError = error;
                failed.push(path);
            }
        }
        pending = failed;
    }
    if (pending.length) {
        const reason = lastError ? ` (last error: ${lastError.message})` : '';
        throw new Error(`Verification failed for: ${pending.join(', ')}${reason}`);
    }
}

function realIo(config) {
    const resolve = config.ftpAddress ? ['--resolve', `${config.ftpHost}:21:${config.ftpAddress}`] : [];
    const curl = (args, uploads) => {
        const result = spawnSync(config.curl, ['-sS', '-K', '-', '--ssl-reqd', ...resolve,
            '--connect-timeout', '15', '--max-time', '600', ...args],
        { cwd: ROOT, input: curlStdin(config, uploads), maxBuffer: 20 * 1024 * 1024 });
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error(`curl failed (exit ${result.status}): ${result.stderr.toString().trim()}`);
        return result.stdout;
    };
    const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
    const http = (url, init) => fetch(url, { signal: AbortSignal.timeout(30_000), ...init });
    const cloudflare = async (path, init = {}) => {
        const response = await http(new URL(path, config.apiUrl), {
            ...init,
            headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
        });
        const reply = await response.json();
        if (!reply.success) throw new Error(`Cloudflare refused ${path} (HTTP ${response.status}): ${JSON.stringify(reply.errors)}`);
        return reply.result;
    };
    const site = new URL(config.siteUrl);
    const io = {
        gitState: () => ({ branch: git('rev-parse', '--abbrev-ref', 'HEAD'), dirty: git('status', '--porcelain') !== '' }),
        runTests: () => {
            const { status } = spawnSync(config.testCommand, { cwd: ROOT, shell: true, stdio: 'inherit' });
            if (status !== 0) throw new Error('Tests failed');
        },
        localRead: path => readFileSync(join(ROOT, path)),
        ftpRead: async path => curl([ftpUrl(config, path)]),
        upload: async paths => {
            curl(['--ftp-create-dirs', '--fail-early'], paths.map(path => [path, ftpUrl(config, path)]));
        },
        httpGet: async url => {
            const response = await http(url);
            return { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
        },
        verifyToken: async () => {
            const { status } = await cloudflare('user/tokens/verify');
            if (status !== 'active') throw new Error(`The Cloudflare token is ${status}, not active`);
        },
        purge: async () => {
            await cloudflare(`zones/${encodeURIComponent(config.zoneId)}/purge_cache`, {
                method: 'POST',
                body: JSON.stringify({ prefixes: [site.host + site.pathname] }),
            });
        },
        verify: paths => verifyFiles(config, paths, io),
        checkHeader: async (path, name) => {
            const response = await http(liveUrl(config, path));
            if (!response.ok || !response.headers.has(name))
                throw new Error(`Files are uploaded, but ${path} is not served with the ${name} header`);
        },
        log: text => console.log(text),
    };
    return io;
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    const envFile = join(ROOT, '.env.deploy');
    if (!existsSync(envFile)) throw new Error('.env.deploy not found. See the Deploy section of the README.');
    const config = loadConfig(readFileSync(envFile, 'utf8'));
    await run(options, config, listFiles(ROOT, config.files), realIo(config));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch(error => {
        console.error(error.cause ? `${error.message}: ${error.cause.message}` : error.message);
        process.exitCode = 1;
    });
}
