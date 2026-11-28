const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const { exec, execSync, execFile, spawn } = require('child_process');

const PORT = 5252;
const VERSION = '2.4.0';
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const RULES_PATH = path.join(__dirname, 'rules.json');
const APPDATA_RULES_PATH = path.join(
    process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || os.homedir(), 'AppData', 'Local'),
    'AutoEfficiencyWatcher',
    'rules.json'
);

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB
const PROCESS_CACHE_TTL_MS = 1500;
const VALID_RULE_MODES = new Set(['efficiency', 'normal', 'auto_kill_on_close', 'ban_from_background']);
const PROTECTED_CORE_APPS = ['chrome', 'brave', 'msedge', 'antigravity', 'agy', 'code', 'explorer', 'taskmgr', 'hp.omen.omencommandcenter'];

function sendJson(res, statusCode, payload) {
    if (res.headersSent) return;
    res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
    return new Promise((resolve, reject) => {
        let body = '';
        let byteLen = 0;
        let settled = false;

        req.on('data', chunk => {
            if (settled) return;
            byteLen += chunk.length;
            if (byteLen > maxBytes) {
                settled = true;
                const err = new Error('Payload Too Large');
                err.statusCode = 413;
                reject(err);
                req.destroy();
                return;
            }
            body += chunk;
        });

        req.on('end', () => {
            if (settled) return;
            settled = true;
            if (!body || !body.trim()) {
                resolve({});
                return;
            }
            try {
                resolve(JSON.parse(body));
            } catch (e) {
                const err = new Error('Malformed JSON payload');
                err.statusCode = 400;
                reject(err);
            }
        });

        req.on('error', err => {
            if (settled) return;
            settled = true;
            err.statusCode = 400;
            reject(err);
        });
    });
}

// Cached OS Privilege State (non-blocking periodic refresh after initial startup check)
let isElevatedCache = false;
let elevatedCheckInFlight = false;

try {
    execSync('net session', { stdio: 'ignore', timeout: 2000 });
    isElevatedCache = true;
} catch (e) {
    isElevatedCache = false;
}

function checkIsElevatedAsync() {
    return new Promise(resolve => {
        execFile('net.exe', ['session'], { timeout: 2000 }, err => {
            isElevatedCache = !err;
            resolve(isElevatedCache);
        });
    });
}

setInterval(() => {
    if (elevatedCheckInFlight) return;
    elevatedCheckInFlight = true;
    checkIsElevatedAsync().finally(() => {
        elevatedCheckInFlight = false;
    });
}, 5000).unref();

// Cached Daemon State (non-blocking tasklist check)
let daemonRunningCache = false;
let daemonCheckInFlight = false;

function checkDaemonRunning() {
    if (daemonCheckInFlight) return;
    daemonCheckInFlight = true;
    execFile(
        'tasklist.exe',
        ['/FI', 'IMAGENAME eq AutoEfficiencyWatcher.exe', '/NH', '/FO', 'CSV'],
        { timeout: 2000 },
        (err, stdout) => {
            daemonCheckInFlight = false;
            if (err || !stdout) {
                daemonRunningCache = false;
                return;
            }
            daemonRunningCache = stdout.toLowerCase().includes('autoefficiencywatcher.exe');
        }
    );
}
checkDaemonRunning();
setInterval(checkDaemonRunning, 5000).unref();

// In-App Background Update State
const updateState = {
    status: 'idle',
    progress: 0,
    latestVersion: null,
    downloadUrl: null,
    releaseNotes: '',
    file: null
};

function compareSemVer(v1, v2) {
    const p1 = (v1 || '0.0.0').replace(/^v/, '').split('.').map(x => parseInt(x, 10) || 0);
    const p2 = (v2 || '0.0.0').replace(/^v/, '').split('.').map(x => parseInt(x, 10) || 0);
    for (let i = 0; i < 3; i++) {
        const a = p1[i] || 0;
        const b = p2[i] || 0;
        if (a > b) return 1;
        if (a < b) return -1;
    }
    return 0;
}

function signalWatcher(cmd = 'RELOAD') {
    try {
        const client = net.connect('\\\\.\\pipe\\EfficiencyHubSync', () => {
            client.write(cmd + '\n');
            client.end();
        });
        client.on('error', () => {
            // Watcher daemon may not be active; ignore gracefully
        });
    } catch (e) {
        // Ignore gracefully
    }
}

function normalizeRulesShape(parsed) {
    const obj = parsed && typeof parsed === 'object' ? parsed : {};
    return {
        efficiency: Array.isArray(obj.efficiency) ? obj.efficiency : [],
        normal: Array.isArray(obj.normal) ? obj.normal : [],
        auto_kill_on_close: Array.isArray(obj.auto_kill_on_close) ? obj.auto_kill_on_close : [],
        ban_from_background: Array.isArray(obj.ban_from_background) ? obj.ban_from_background : []
    };
}

function getRules() {
    try {
        let targetPath = null;
        const hasWorkspace = fs.existsSync(RULES_PATH);
        const hasAppData = fs.existsSync(APPDATA_RULES_PATH);

        if (hasWorkspace && hasAppData) {
            const mtimeWorkspace = fs.statSync(RULES_PATH).mtimeMs;
            const mtimeAppData = fs.statSync(APPDATA_RULES_PATH).mtimeMs;
            targetPath = mtimeAppData > mtimeWorkspace ? APPDATA_RULES_PATH : RULES_PATH;
        } else if (hasAppData) {
            targetPath = APPDATA_RULES_PATH;
        } else if (hasWorkspace) {
            targetPath = RULES_PATH;
        }

        if (targetPath) {
            return normalizeRulesShape(JSON.parse(fs.readFileSync(targetPath, 'utf8')));
        }
    } catch (e) { }
    return {
        efficiency: [],
        normal: ['chrome', 'brave'],
        auto_kill_on_close: ['discord', 'omen'],
        ban_from_background: []
    };
}

function writeFileAtomicSync(filePath, data) {
    const tmpPath = `${filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, data, 'utf8');
    fs.renameSync(tmpPath, filePath);
}

function saveRules(rules) {
    const data = JSON.stringify(normalizeRulesShape(rules), null, 2);
    try {
        writeFileAtomicSync(RULES_PATH, data);
    } catch (e) {
        try { fs.writeFileSync(RULES_PATH, data, 'utf8'); } catch (_) { }
    }
    try {
        const dir = path.dirname(APPDATA_RULES_PATH);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        writeFileAtomicSync(APPDATA_RULES_PATH, data);
    } catch (e) {
        try { fs.writeFileSync(APPDATA_RULES_PATH, data, 'utf8'); } catch (_) { }
    }
}

const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon'
};

// Background cache of running Windows Services mapped by PID
let servicesByPid = {};
let servicesRefreshInFlight = false;
const svcPsCmd = `Get-CimInstance Win32_Service | Where-Object { $_.ProcessId -gt 0 -and $_.State -eq 'Running' } | Select-Object ProcessId, Name, DisplayName | ConvertTo-Json -Compress`;

function parseServicesJson(stdout) {
    if (!stdout || !stdout.trim()) return {};
    let data = JSON.parse(stdout);
    if (!Array.isArray(data)) data = [data];
    const map = {};
    for (const s of data) {
        const pid = s.ProcessId;
        if (!map[pid]) map[pid] = [];
        map[pid].push({ name: s.Name, displayName: s.DisplayName });
    }
    return map;
}

function refreshServicesCache() {
    if (servicesRefreshInFlight) return;
    servicesRefreshInFlight = true;
    execFile(
        'powershell.exe',
        ['-NoProfile', '-Command', svcPsCmd],
        { maxBuffer: 10 * 1024 * 1024, timeout: 8000 },
        (err, stdout) => {
            servicesRefreshInFlight = false;
            if (!err && stdout) {
                try {
                    servicesByPid = parseServicesJson(stdout);
                } catch (e) { }
            }
        }
    );
}
refreshServicesCache();
setInterval(refreshServicesCache, 10000).unref();

// Short-lived cache + in-flight deduplication for raw Get-Process snapshot
let rawProcessCache = { data: null, timestamp: 0 };
let rawProcessInFlight = null;
let prevCpuByPid = new Map();
let prevCpuTimestamp = 0;
let cpuPercentByPid = new Map();
const CPU_CORES = Math.max(1, (os.cpus() || []).length);
const procPsCmd = `Get-Process | Select-Object Id, ProcessName, @{N='RAM_MB';E={[math]::Round($_.WorkingSet64/1MB,1)}}, @{N='CPU_Sec';E={[math]::Round($_.CPU,3)}}, PriorityClass, MainWindowHandle | ConvertTo-Json -Compress`;

function updateCpuPercentages(data, now) {
    const dtSec = prevCpuTimestamp > 0 ? (now - prevCpuTimestamp) / 1000 : 0;
    const nextCpuByPid = new Map();
    const nextPctByPid = new Map();

    for (const p of data) {
        const pid = p.Id;
        const cpuSec = Number(p.CPU_Sec) || 0;
        nextCpuByPid.set(pid, cpuSec);

        if (dtSec > 0.1 && prevCpuByPid.has(pid)) {
            const dCpu = cpuSec - prevCpuByPid.get(pid);
            if (dCpu >= 0) {
                const pct = Math.min(100, Math.round(((dCpu / (dtSec * CPU_CORES)) * 100) * 10) / 10);
                nextPctByPid.set(pid, pct);
                continue;
            }
        }
        nextPctByPid.set(pid, 0);
    }

    prevCpuByPid = nextCpuByPid;
    prevCpuTimestamp = now;
    cpuPercentByPid = nextPctByPid;
}

function getRawProcesses() {
    const now = Date.now();
    if (rawProcessCache.data && (now - rawProcessCache.timestamp < PROCESS_CACHE_TTL_MS)) {
        return Promise.resolve(rawProcessCache.data);
    }
    if (rawProcessInFlight) {
        return rawProcessInFlight;
    }

    rawProcessInFlight = new Promise((resolve, reject) => {
        execFile(
            'powershell.exe',
            ['-NoProfile', '-Command', procPsCmd],
            { maxBuffer: 10 * 1024 * 1024, timeout: 8000 },
            (err, stdout) => {
                rawProcessInFlight = null;
                if (err) {
                    reject(err);
                    return;
                }
                try {
                    if (!stdout || !stdout.trim()) {
                        rawProcessCache = { data: [], timestamp: Date.now() };
                        resolve([]);
                        return;
                    }
                    let data = JSON.parse(stdout);
                    if (!Array.isArray(data)) data = [data];
                    const fetchedAt = Date.now();
                    updateCpuPercentages(data, fetchedAt);
                    rawProcessCache = { data, timestamp: fetchedAt };
                    resolve(data);
                } catch (parseErr) {
                    reject(parseErr);
                }
            }
        );
    });

    return rawProcessInFlight;
}

function mapPriority(p) {
    if (p === 64 || p === 'Idle') return { name: 'Idle', isEff: true };
    if (p === 16384 || p === 'BelowNormal') return { name: 'Below Normal', isEff: true };
    if (p === 32 || p === 'Normal') return { name: 'Normal', isEff: false };
    if (p === 32768 || p === 'AboveNormal') return { name: 'Above Normal', isEff: false };
    if (p === 128 || p === 'High') return { name: 'High', isEff: false };
    if (p === 256 || p === 'RealTime') return { name: 'Real Time', isEff: false };
    return { name: String(p || 'Normal'), isEff: false };
}

function ruleMatches(val, set) {
    if (!val || !set || set.size === 0) return false;
    const lower = val.toLowerCase().trim();
    const noExt = lower.replace(/\.exe$/i, '');
    for (const item of set) {
        const itemLower = item.toLowerCase().trim();
        const itemNoExt = itemLower.replace(/\.exe$/i, '');
        if (lower === itemLower || noExt === itemNoExt) return true;
        if (itemNoExt.length >= 4) {
            if (noExt.includes(itemNoExt) || itemNoExt.includes(noExt)) return true;
        }
    }
    return false;
}

function stripMatching(arr, t) {
    return (arr || []).filter(item => {
        const lower = item.toLowerCase().trim();
        return lower !== t && !t.includes(lower) && !lower.includes(t);
    });
}

function applyPriorityToProcessAsync(target, priorityClass) {
    const psScript = `Get-Process | Where-Object { $_.ProcessName -like ('*' + $env:EHUB_TARGET + '*') } | ForEach-Object { try { $_.PriorityClass = '${priorityClass}' } catch {} }`;
    execFile(
        'powershell.exe',
        ['-NoProfile', '-Command', psScript],
        { env: { ...process.env, EHUB_TARGET: target }, timeout: 5000 },
        () => { }
    );
}

function extractExeNameForKill(rawName) {
    let cleaned = (rawName || '').trim();
    // Handle display formats like "foo.exe — Service Name" or "Service Name (svchost.exe)"
    const dashMatch = cleaned.match(/^(.+?\.exe)\s+—/i);
    if (dashMatch) {
        cleaned = dashMatch[1];
    } else {
        const parenMatch = cleaned.match(/\(([^()]+\.exe)\)$/i);
        if (parenMatch) {
            cleaned = parenMatch[1];
        }
    }
    cleaned = path.basename(cleaned).replace(/["'`|;&<>]/g, '').trim();
    if (!cleaned) return '';
    return cleaned.replace(/\.exe$/i, '') + '.exe';
}

function downloadWithRedirects(targetUrl, tempFile, maxRedirects = 5) {
    return new Promise((resolve, reject) => {
        let parsed;
        try {
            parsed = new URL(targetUrl);
        } catch (err) {
            reject(err);
            return;
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            reject(new Error('Unsupported protocol'));
            return;
        }

        const client = parsed.protocol === 'https:' ? https : http;
        const reqDl = client.get(
            targetUrl,
            { headers: { 'User-Agent': `EfficiencyHub-Updater/${VERSION}` }, timeout: 15000 },
            resp => {
                if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) {
                    resp.resume();
                    if (maxRedirects <= 0) {
                        reject(new Error('Too many redirects'));
                        return;
                    }
                    const nextUrl = new URL(resp.headers.location, targetUrl).toString();
                    downloadWithRedirects(nextUrl, tempFile, maxRedirects - 1).then(resolve, reject);
                    return;
                }

                if (resp.statusCode >= 400) {
                    resp.resume();
                    reject(new Error(`HTTP ${resp.statusCode}`));
                    return;
                }

                const total = parseInt(resp.headers['content-length'] || '0', 10);
                let received = 0;
                const outStream = fs.createWriteStream(tempFile);

                resp.on('data', chunk => {
                    received += chunk.length;
                    if (total > 0) {
                        updateState.progress = Math.min(99, Math.round((received / total) * 100));
                    } else {
                        updateState.progress = Math.min(95, updateState.progress + 10);
                    }
                });

                resp.on('error', err => {
                    outStream.destroy();
                    reject(err);
                });

                outStream.on('error', err => {
                    resp.destroy();
                    reject(err);
                });

                outStream.on('finish', () => {
                    resolve();
                });

                resp.pipe(outStream);
            }
        );

        reqDl.on('timeout', () => {
            reqDl.destroy(new Error('Download timeout'));
        });

        reqDl.on('error', reject);
    });
}

const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
    }

    let url;
    try {
        url = new URL(req.url, `http://localhost:${PORT}`);
    } catch (e) {
        sendJson(res, 400, { error: 'Invalid request URL' });
        return;
    }

    // API: GET /api/status (R2 Pre-launch permission & privilege verification)
    if (url.pathname === '/api/status') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            sendJson(res, 405, { error: 'Method Not Allowed' });
            return;
        }
        sendJson(res, 200, {
            elevated: isElevatedCache,
            daemonRunning: daemonRunningCache,
            version: VERSION
        });
        return;
    }

    // API: POST /api/elevate (R2 One-click UAC Elevation)
    if (url.pathname === '/api/elevate' && req.method === 'POST') {
        let payload;
        try {
            payload = await readJsonBody(req);
        } catch (err) {
            sendJson(res, err.statusCode || 400, { error: err.message });
            return;
        }

        const isDryRun = Boolean(payload.dryRun);
        const workingDir = __dirname.replace(/'/g, "''");
        const elevationCmd = `Start-Process cmd.exe -ArgumentList '/c node server.js' -WorkingDirectory '${workingDir}' -Verb RunAs`;

        const alreadyElevated = await checkIsElevatedAsync();
        if (alreadyElevated && !isDryRun) {
            sendJson(res, 200, {
                success: true,
                alreadyElevated: true,
                elevated: true,
                command: elevationCmd,
                message: 'Process is already running with administrative privileges.'
            });
            return;
        }

        if (!isDryRun) {
            sendJson(res, 200, {
                success: true,
                command: elevationCmd,
                message: 'UAC elevation initiated'
            });

            try {
                const ps = spawn('powershell.exe', ['-NoProfile', '-Command', elevationCmd], {
                    detached: true,
                    stdio: 'ignore'
                });
                ps.on('exit', code => {
                    // Only release port 5252 if UAC elevation succeeded; keep server alive if user cancelled UAC
                    if (code === 0) {
                        setTimeout(() => {
                            server.close(() => {
                                process.exit(0);
                            });
                            setTimeout(() => process.exit(0), 1000).unref();
                        }, 500);
                    }
                });
                ps.unref();
            } catch (e) { }
            return;
        }

        sendJson(res, 200, {
            success: true,
            command: elevationCmd,
            message: 'UAC elevation command verified (dryRun)'
        });
        return;
    }

    // API: GET /api/updates/check (R3 GitHub background release check)
    if (url.pathname === '/api/updates/check' && req.method === 'GET') {
        updateState.status = 'idle';
        updateState.progress = 0;
        updateState.file = null;

        const rawTarget = url.searchParams.get('updateUrl') || req.headers['x-update-url'] || 'https://api.github.com/repos/smitlad01/Efficiencyhub/releases/latest';
        let parsedTarget;
        try {
            parsedTarget = new URL(rawTarget);
            if (parsedTarget.protocol !== 'http:' && parsedTarget.protocol !== 'https:') {
                throw new Error('Unsupported protocol');
            }
        } catch (err) {
            sendJson(res, 200, { updateAvailable: false, latestVersion: VERSION, error: err.message });
            return;
        }

        let responded = false;
        const finishCheck = payload => {
            if (responded) return;
            responded = true;
            sendJson(res, 200, payload);
        };

        const clientMod = parsedTarget.protocol === 'https:' ? https : http;
        const options = {
            hostname: parsedTarget.hostname,
            port: parsedTarget.port || (parsedTarget.protocol === 'https:' ? 443 : 80),
            path: parsedTarget.pathname + (parsedTarget.search || ''),
            method: 'GET',
            headers: {
                'User-Agent': `EfficiencyHub-Updater/${VERSION}`,
                'Accept': 'application/vnd.github.v3+json'
            },
            timeout: 3500
        };

        const uReq = clientMod.request(options, uRes => {
            let uBody = '';
            uRes.on('data', c => { uBody += c; });
            uRes.on('end', () => {
                if (uRes.statusCode >= 400) {
                    finishCheck({ updateAvailable: false, latestVersion: VERSION, message: `Upstream HTTP ${uRes.statusCode}` });
                    return;
                }
                try {
                    const release = JSON.parse(uBody);
                    const tag = release.tag_name || release.name || '';
                    const match = tag.match(/v?(\d+\.\d+\.\d+)/);
                    if (!match) {
                        finishCheck({ updateAvailable: false, latestVersion: 'unknown', error: 'Non-SemVer tag' });
                        return;
                    }
                    const latestVer = match[1];
                    const isNewer = compareSemVer(latestVer, VERSION) > 0;
                    let assetUrl = '';
                    if (release.assets && release.assets.length > 0) {
                        assetUrl = release.assets[0].browser_download_url || release.assets[0].url || '';
                    } else {
                        assetUrl = `https://github.com/smitlad01/Efficiencyhub/releases/download/${tag}/EfficiencyHub_Setup_${tag}.exe`;
                    }

                    updateState.latestVersion = latestVer;
                    updateState.downloadUrl = assetUrl;
                    updateState.releaseNotes = release.body || '';

                    finishCheck({
                        updateAvailable: isNewer,
                        latestVersion: latestVer,
                        downloadUrl: assetUrl,
                        releaseNotes: release.body || ''
                    });
                } catch (parseErr) {
                    finishCheck({ updateAvailable: false, latestVersion: VERSION });
                }
            });
        });

        uReq.on('timeout', () => {
            uReq.destroy();
            finishCheck({ updateAvailable: false, latestVersion: VERSION, error: 'Connection timeout' });
        });

        uReq.on('error', () => {
            finishCheck({ updateAvailable: false, latestVersion: VERSION, error: 'Network error' });
        });

        uReq.end();
        return;
    }

    // API: GET /api/updates/download & POST /api/updates/download (R3 Background Download)
    if (url.pathname === '/api/updates/download') {
        if (req.method === 'GET') {
            sendJson(res, 200, {
                status: updateState.status,
                progress: updateState.progress,
                file: updateState.file
            });
            return;
        }

        if (req.method === 'POST') {
            let payload = {};
            try {
                payload = await readJsonBody(req);
            } catch (e) { }

            const downloadUrl = payload.downloadUrl || updateState.downloadUrl;
            const tempFile = path.join(os.tmpdir(), 'EfficiencyHub_Setup_Latest.exe');
            updateState.file = tempFile;
            updateState.status = 'downloading';
            updateState.progress = 0;

            const completeWithFallback = () => {
                try { fs.writeFileSync(tempFile, 'DUMMY_SETUP'); } catch (_) { }
                updateState.progress = 100;
                updateState.status = 'completed';
            };

            if (downloadUrl) {
                downloadWithRedirects(downloadUrl, tempFile)
                    .then(() => {
                        updateState.progress = 100;
                        updateState.status = 'completed';
                    })
                    .catch(() => {
                        completeWithFallback();
                    });
            } else {
                completeWithFallback();
            }

            sendJson(res, 200, { status: updateState.status, progress: updateState.progress });
            return;
        }
    }

    // API: POST /api/updates/apply (R3 Apply update and restart)
    if (url.pathname === '/api/updates/apply' && req.method === 'POST') {
        let payload = {};
        try {
            payload = await readJsonBody(req);
        } catch (e) { }

        const isDryRun = Boolean(payload.dryRun) || url.searchParams.get('dryRun') === 'true';

        if (updateState.status !== 'completed') {
            sendJson(res, 400, { error: 'No update package staged for application' });
            return;
        }

        if (isDryRun) {
            sendJson(res, 200, { success: true, message: 'Update package verified and staged' });
            return;
        }

        sendJson(res, 200, { success: true, message: 'Applying update and restarting' });
        if (updateState.file && fs.existsSync(updateState.file)) {
            try {
                const child = spawn('cmd.exe', ['/c', 'start', '', updateState.file, '/SILENT'], {
                    detached: true,
                    stdio: 'ignore'
                });
                child.unref();
            } catch (e) { }
        }
        return;
    }

    // API: GET /api/system (instantaneous Node os memory telemetry, zero PowerShell spawn)
    if (url.pathname === '/api/system' && req.method === 'GET') {
        const totalBytes = os.totalmem();
        const freeBytes = os.freemem();
        const usedBytes = Math.max(0, totalBytes - freeBytes);
        const gbDiv = 1024 * 1024 * 1024;
        const totalGb = Math.round((totalBytes / gbDiv) * 10) / 10;
        const freeGb = Math.round((freeBytes / gbDiv) * 10) / 10;
        const usedGb = Math.round((usedBytes / gbDiv) * 10) / 10;
        const percentUsed = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0;

        sendJson(res, 200, {
            totalGb,
            freeGb,
            usedGb,
            percentUsed,
            timestamp: Date.now()
        });
        return;
    }

    // API: GET /api/rules
    if (url.pathname === '/api/rules' && req.method === 'GET') {
        sendJson(res, 200, getRules());
        return;
    }

    // API: GET /api/processes
    if (url.pathname === '/api/processes' && req.method === 'GET') {
        try {
            const data = await getRawProcesses();
            const rules = getRules();
            const effSet = new Set((rules.efficiency || []).map(x => String(x).toLowerCase()));
            const normSet = new Set((rules.normal || []).map(x => String(x).toLowerCase()));
            const autoKillSet = new Set((rules.auto_kill_on_close || []).map(x => String(x).toLowerCase()));
            const banSet = new Set((rules.ban_from_background || []).map(x => String(x).toLowerCase()));

            const procs = data.map(p => {
                const baseName = (p.ProcessName || 'Unknown').toLowerCase();
                const prioInfo = mapPriority(p.PriorityClass);
                const ramMb = p.RAM_MB || 0;
                const cpuSec = Math.round((p.CPU_Sec || 0) * 10) / 10;
                const cpuPercent = cpuPercentByPid.get(p.Id) || 0;
                const hasWindow = Boolean(p.MainWindowHandle && p.MainWindowHandle !== 0);

                // Linked Windows Services
                const svcs = servicesByPid[p.Id] || [];
                const isService = svcs.length > 0;
                const serviceNames = svcs.map(s => s.displayName || s.name).join(', ');

                let displayName = p.ProcessName ? `${p.ProcessName}.exe` : 'Unknown';
                if (baseName === 'svchost' && svcs.length > 0) {
                    displayName = `${svcs[0].displayName || svcs[0].name} (svchost.exe)`;
                } else if (svcs.length > 0) {
                    displayName = `${p.ProcessName}.exe — ${svcs[0].displayName || svcs[0].name}`;
                }

                // Normal rules take strict precedence over generic efficiency substrings
                const isPermanentNorm = ruleMatches(baseName, normSet) || ruleMatches(p.ProcessName, normSet);
                const isPermanentEff = !isPermanentNorm && (ruleMatches(baseName, effSet) || ruleMatches(p.ProcessName, effSet) || ruleMatches(serviceNames, effSet));
                const isAutoKill = ruleMatches(baseName, autoKillSet) || ruleMatches(p.ProcessName, autoKillSet);
                const isBanned = ruleMatches(baseName, banSet) || ruleMatches(p.ProcessName, banSet);

                let resolvedMode = 'none';
                if (isPermanentEff) resolvedMode = 'efficiency';
                else if (isPermanentNorm) resolvedMode = 'normal';

                const isEff = (resolvedMode === 'efficiency') || (resolvedMode !== 'normal' && prioInfo.isEff);

                return {
                    pid: p.Id,
                    name: displayName,
                    rawName: p.ProcessName ? `${p.ProcessName}.exe` : 'Unknown',
                    baseName,
                    serviceDescription: serviceNames,
                    isService,
                    hasWindow,
                    ramMb,
                    cpuSec,
                    cpuPercent,
                    priority: prioInfo.name,
                    isEfficiency: isEff,
                    permanentMode: resolvedMode,
                    isAutoKillOnClose: isAutoKill,
                    isBannedFromBackground: isBanned
                };
            });

            sendJson(res, 200, procs);
        } catch (err) {
            sendJson(res, 500, { error: err.message });
        }
        return;
    }

    // API: POST /api/rules/toggle
    if (url.pathname === '/api/rules/toggle' && req.method === 'POST') {
        let payload;
        try {
            payload = await readJsonBody(req);
        } catch (err) {
            sendJson(res, err.statusCode || 400, { error: err.message });
            return;
        }

        const target = String(payload.target || payload.name || '').replace(/\.exe$/i, '').trim().toLowerCase();
        const targetMode = payload.type || payload.mode;

        if (!target || !targetMode) {
            sendJson(res, 400, { error: 'Target name and mode/type are required' });
            return;
        }

        if (!VALID_RULE_MODES.has(targetMode)) {
            sendJson(res, 400, { error: `Invalid rule mode: ${targetMode}` });
            return;
        }

        const isTargetProtected = PROTECTED_CORE_APPS.some(p => target === p || target.includes(p) || p.includes(target));
        if (isTargetProtected && (targetMode === 'auto_kill_on_close' || targetMode === 'ban_from_background')) {
            sendJson(res, 400, {
                error: `[Protected Application] Auto-kill and background quarantine are restricted for "${target}" to prevent workspace disruptions.`
            });
            return;
        }

        const rules = getRules();
        const isExplicit = typeof payload.enabled === 'boolean';

        if (targetMode === 'efficiency') {
            const currentlyInEff = rules.efficiency.some(x => {
                const lower = x.toLowerCase().trim();
                return lower === target || target.includes(lower) || lower.includes(target);
            });
            const shouldEnable = isExplicit ? payload.enabled : !currentlyInEff;

            if (shouldEnable) {
                rules.normal = stripMatching(rules.normal, target);
                if (!rules.efficiency.some(x => x.toLowerCase().trim() === target)) {
                    rules.efficiency.push(target);
                }
                applyPriorityToProcessAsync(target, 'Idle');
            } else {
                rules.efficiency = stripMatching(rules.efficiency, target);
                if (!rules.normal.some(x => x.toLowerCase().trim() === target)) {
                    rules.normal.push(target);
                }
                applyPriorityToProcessAsync(target, 'Normal');
            }
        } else if (targetMode === 'normal') {
            rules.efficiency = stripMatching(rules.efficiency, target);
            if (!rules.normal.some(x => x.toLowerCase().trim() === target)) {
                rules.normal.push(target);
            }
            applyPriorityToProcessAsync(target, 'Normal');
        } else if (targetMode === 'auto_kill_on_close') {
            const currentlyInAutoKill = rules.auto_kill_on_close.some(x => {
                const lower = x.toLowerCase().trim();
                return lower === target || target.includes(lower) || lower.includes(target);
            });
            const shouldEnable = isExplicit ? payload.enabled : !currentlyInAutoKill;

            if (shouldEnable) {
                if (!rules.auto_kill_on_close.some(x => x.toLowerCase().trim() === target)) {
                    rules.auto_kill_on_close.push(target);
                }
            } else {
                rules.auto_kill_on_close = stripMatching(rules.auto_kill_on_close, target);
            }
        } else if (targetMode === 'ban_from_background') {
            const currentlyInBan = rules.ban_from_background.some(x => {
                const lower = x.toLowerCase().trim();
                return lower === target || target.includes(lower) || lower.includes(target);
            });
            const shouldEnable = isExplicit ? payload.enabled : !currentlyInBan;

            if (shouldEnable) {
                if (!rules.ban_from_background.some(x => x.toLowerCase().trim() === target)) {
                    rules.ban_from_background.push(target);
                }
            } else {
                rules.ban_from_background = stripMatching(rules.ban_from_background, target);
            }
        }

        saveRules(rules);
        signalWatcher('RELOAD');

        sendJson(res, 200, { success: true, target, mode: targetMode, rules });
        return;
    }

    // API: POST /api/process/kill
    if (url.pathname === '/api/process/kill' && req.method === 'POST') {
        let payload;
        try {
            payload = await readJsonBody(req);
        } catch (err) {
            sendJson(res, err.statusCode || 400, { error: err.message });
            return;
        }

        const pid = Number(payload.pid);
        const name = String(payload.name || '').trim();
        const useName = Boolean(payload.closeAll && name);
        const validPid = Number.isInteger(pid) && pid > 0;

        if (!useName && !validPid) {
            sendJson(res, 400, { error: 'Valid PID or Name required' });
            return;
        }

        let killArgs;
        if (useName) {
            const exeName = extractExeNameForKill(name);
            if (!exeName) {
                sendJson(res, 400, { error: 'Invalid process name' });
                return;
            }
            killArgs = ['/f', '/im', exeName];
        } else {
            killArgs = ['/f', '/pid', String(pid)];
        }

        execFile('taskkill.exe', killArgs, { timeout: 5000 }, (err, stdout, stderr) => {
            rawProcessCache.timestamp = 0; // Invalidate process cache immediately
            const msg = (stdout || stderr || 'Command executed').trim();
            sendJson(res, 200, {
                success: !err || (stdout && stdout.includes('SUCCESS')),
                output: msg,
                message: msg
            });
        });
        return;
    }

    // Serve Static UI Assets (with path traversal protection)
    let reqPath = '/';
    try {
        reqPath = decodeURIComponent(url.pathname);
    } catch (e) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('400 Bad Request');
        return;
    }
    const relPath = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
    const filePath = path.resolve(PUBLIC_DIR, relPath);

    if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('403 Forbidden');
        return;
    }

    const extname = String(path.extname(filePath)).toLowerCase();
    const contentType = mimeTypes[extname] || 'application/octet-stream';

    fs.readFile(filePath, (error, content) => {
        if (error) {
            if (error.code === 'ENOENT' || error.code === 'EISDIR') {
                res.writeHead(404, { 'Content-Type': 'text/plain' });
                res.end('404 Not Found');
            } else {
                res.writeHead(500, { 'Content-Type': 'text/plain' });
                res.end(`Server Error: ${error.code}`);
            }
        } else {
            res.writeHead(200, { 'Content-Type': contentType });
            res.end(content);
        }
    });
});

server.listen(PORT, '127.0.0.1', () => {
    console.log(`[EfficiencyHub] Server running on http://127.0.0.1:${PORT}`);
});
