// Nightly/release QA for a disposable Windows CI runner, never a desktop install.
import {spawn, execFile} from "node:child_process";
import {createHash} from "node:crypto";
import {access, readFile, writeFile} from "node:fs/promises";
import {dirname, join, relative, isAbsolute} from "node:path";
import {promisify} from "node:util";
import assert from "node:assert/strict";
import {setTimeout as sleep} from "node:timers/promises";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.platform, "win32");
const {TEST_EXE, RUNNER_TEMP, TINVEST_HOME, BASE_TAG, TARGET_VERSION, RELEASE_REPO} = process.env;
const rel = relative(RUNNER_TEMP, TEST_EXE);
assert(rel && !rel.startsWith("..") && !isAbsolute(rel), "Expected disposable runner install path");
assert.equal(relative(join(process.env.USERPROFILE, ".tinvest_analytics"), TINVEST_HOME), "",
    "Expected the default profile of the disposable Windows runner");
const sentinel = join(TINVEST_HOME, "updater-smoke-preserve.txt");
await writeFile(sentinel, "persist", {flag: "wx"});
const checksum = async () => createHash("sha256").update(await readFile(TEST_EXE)).digest("hex");
const oldChecksum = await checksum();
const port = 29942;
const latest = await fetch(`https://github.com/${RELEASE_REPO}/releases/latest/download/latest.json`);
assert(latest.ok);
const manifest = await latest.json();
assert.equal(manifest.version, TARGET_VERSION + ".0", "The public channel no longer resolves to the target release");
assert(manifest.platforms["windows-x86_64"].signature);
console.log(`Public manifest advertises ${manifest.version} for windows-x86_64.`);
const appDir = dirname(TEST_EXE);
await access(join(appDir, "backend", "TAnalytic-backend.exe"));

async function target() {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`, {signal: AbortSignal.timeout(2000)});
    return (await r.json()).find(t => t.type === "page" && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url));
}
async function evaluate(target, expression) {
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => done(new Error("CDP evaluation timed out")), 200000);
        function done(err, value) {
            clearTimeout(timeout);
            ws.close();
            err ? reject(err) : resolve(value);
        }
        ws.addEventListener("error", () => done(new Error("WebView2 debugger connection failed")));
        ws.addEventListener("open", () => ws.send(JSON.stringify({
            id: 1, method: "Runtime.evaluate", params: {expression, awaitPromise: true, returnByValue: true},
        })));
        ws.addEventListener("message", e => {
            const d = JSON.parse(e.data);
            if (d.id !== 1) return;
            if (d.error || d.result.exceptionDetails) {
                done(new Error(JSON.stringify(d.error || d.result.exceptionDetails)));
            } else done(null, d.result.result.value);
        });
    });
}
async function waitFor(label, fn, seconds = 60) {
    let error;
    for (let end = Date.now() + seconds * 1000; Date.now() < end; await sleep(1000)) {
        try {
            const result = await fn();
            if (result) return result;
        } catch (e) { error = e; }
    }
    throw new Error(`Timed out: ${label}${error ? ": " + error.message + (error.cause?.code ? " (" + error.cause.code + ")" : "") : ""}`);
}
const output = [];
let exitResult;
const app = spawn(TEST_EXE, [], {
    cwd: appDir,
    env: {...process.env, WEBVIEW2_USER_DATA_FOLDER: join(TINVEST_HOME, "wv2-test"), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
        `--remote-debugging-port=${port} --enable-logging --log-file=${join(TINVEST_HOME, "wv2-test.log")}`,
        WEBVIEW2_USER_DATA_FOLDER: join(TINVEST_HOME, "webview2-smoke")},
    stdio: ["ignore", "pipe", "pipe"],
});
for (const stream of [app.stdout, app.stderr]) {
    stream?.on("data", data => {
        output.push(data.toString());
        if (output.length > 20) output.shift();
    });
    stream?.unref?.();
}
app.on("error", error => { exitResult = error.message; });
app.on("exit", (code, signal) => { exitResult = `code=${code} signal=${signal}`; });
app.unref();
const powershell = promisify(execFile);
async function ps(code) {
    const encoded = Buffer.from(code, "utf16le").toString("base64");
    const {stdout} = await powershell("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {timeout: 15000});
    return stdout.trim();
}
async function sidecarVersion() {
    const ports = await ps(String.raw`
        $install = Split-Path $env:TEST_EXE
        Get-CimInstance Win32_Process -Filter "name='TAnalytic-backend.exe'" |
            Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($install + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) } |
            ForEach-Object { if ($_.CommandLine -match '--port\s+(\d+)') { $Matches[1] } }
    `);
    for (const port of ports.split(/\s+/).filter(p => /^\d+$/.test(p))) {
        try {
            const response = await fetch(`http://127.0.0.1:${port}/api/config`, {signal: AbortSignal.timeout(2000)});
            const cfg = await response.json();
            if (relative(TINVEST_HOME, cfg.data_dir) === "") return cfg.version;
            console.log(`Backend ${cfg.version ?? "unknown"} reachable, but not serving the test profile.`);
        } catch {}
    }
}
const oldVersion = await waitFor("baseline backend on its own port", sidecarVersion);
assert.equal(oldVersion, BASE_TAG.slice(1));
console.log(`Packaged baseline backend ready (${oldVersion}).`);
const python = promisify(execFile);
const db = join(TINVEST_HOME, "data.db");
await python("python", ["-c", "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute('CREATE TABLE updater_qa_marker (token TEXT)'); c.execute('INSERT INTO updater_qa_marker VALUES (?)', ('persist',)); c.commit(); c.close()", db]);
let debugTarget;
try {debugTarget = await waitFor("WebView2 CDP", target, 12);} catch (err) {console.log(err.message);}
if (debugTarget) {
    const update = await evaluate(debugTarget, "window.__TAURI_INTERNALS__.invoke('tauri_update_check')");
    assert.equal(update?.version, manifest.version);
    await evaluate(debugTarget, `(() => {
        setTimeout(() => window.__TAURI_INTERNALS__.invoke('tauri_update_apply')
          .catch(e => console.error(e)), 100);
        return true;
    })()`);
} else {
    console.log("Testing the documented built-in apply-on-normal-exit path.");
    await sleep(90000);
    const result = await ps(`
        $proc = Get-Process -Id ${app.pid} -ErrorAction Stop
        if (-not $proc.MainWindowHandle) { throw "No interactive application window" }
        if (-not $proc.CloseMainWindow()) { throw "Normal window close was not delivered" }
        'normal window close delivered'
    `);
    console.log(result);
}
const newChecksum = await waitFor("updater replaces the runner's baseline binary", async () => {
    const current = await checksum();
    return current !== oldChecksum && current;
}, 180);
assert.equal(newChecksum, "44f5425e01682c6d7b23a64cb14cdf08e3e31bc71bdd19faba7e369d0cc2b49a", "Replaced executable must match the published v0.42 NSIS payload");
console.log(`Installed EXE SHA-256 changed: ${oldChecksum} -> ${newChecksum} (matches published 0.42 payload).`);
if (!debugTarget && (await sidecarVersion()) !== TARGET_VERSION) {
    await waitFor("old app process exited", () => app.exitCode !== null || Boolean(exitResult), 60);
    await sleep(15000); // The NSIS stub can rewrite EXE before finishing resources and releasing its lock.
    for (let attempt = 1; attempt <= 2; attempt++) {
        if (await sidecarVersion() === TARGET_VERSION) break;
        const reopened = spawn(TEST_EXE, [], {cwd: appDir, stdio: "inherit"});
        reopened.unref();
        console.log(`Reopened the same installed app (attempt ${attempt}; no installer invoked).`);
        try {
            await waitFor("reopened app serves target version", async () => {
                if (reopened.exitCode !== null) throw new Error(`reopened process exited ${reopened.exitCode}`);
                return await sidecarVersion() === TARGET_VERSION;
            }, 35);
            break;
        } catch (error) { console.log(error.message); }
    }
}
assert.equal(await waitFor("app serves target version", sidecarVersion, 45), TARGET_VERSION);
console.log(`Packaged backend reports ${TARGET_VERSION} with the same isolated profile.`);
assert.equal(await readFile(sentinel, "utf8"), "persist");
const kept = await python("python", ["-c", "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); print(c.execute('SELECT token FROM updater_qa_marker').fetchone()[0]); c.close()", db]);
assert.equal(kept.stdout.trim(), "persist");
console.log("Isolated profile sentinel and an original SQLite marker survived.");
console.log(`Built-in updater verified: ${BASE_TAG} → ${manifest.version}; restarted and preserved sample data.`);
