// Nightly/release QA for a disposable Windows CI runner, never a desktop install.
import {spawn} from "node:child_process";
import {createHash} from "node:crypto";
import {access, readFile, writeFile} from "node:fs/promises";
import {dirname, join, relative, isAbsolute} from "node:path";
import assert from "node:assert/strict";
import {setTimeout as sleep} from "node:timers/promises";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.platform, "win32");
const {TEST_EXE, RUNNER_TEMP, TINVEST_HOME, BASE_TAG, TARGET_VERSION, RELEASE_REPO} = process.env;
for (const path of [TEST_EXE, TINVEST_HOME]) {
    const rel = relative(RUNNER_TEMP, path);
    assert(rel && !rel.startsWith("..") && !isAbsolute(rel), "Expected disposable runner paths");
}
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
const version = "(async()=>{const r=await fetch('/api/config'); return r.ok && (await r.json()).version;})()";
let before;
try {
    before = await waitFor("baseline with served UI", target, 85);
} catch (error) {
    console.error(`Baseline exit: ${exitResult ?? "still running"}; baseline pid: ${app.pid ?? "not started"}`);
    console.error(output.join("").slice(-5000));
    throw error;
}
assert.equal(await evaluate(before, version), BASE_TAG.slice(1));
console.log("Installed baseline responds with the expected v0.41 backend.");
const update = await evaluate(before, "window.__TAURI_INTERNALS__.invoke('tauri_update_check')");
assert.equal(update?.version, manifest.version, "App updater did not discover and verify the public artifact");
console.log("Built-in updater discovered the expected release.");
await evaluate(before, `(() => {
    setTimeout(() => window.__TAURI_INTERNALS__.invoke('tauri_update_apply')
        .catch(e => {window.__updaterFailure = String(e);}), 100);
    return true;
})()`);
await waitFor("updater replaces the runner's baseline binary", async () => (await checksum()) !== oldChecksum, 180);
await waitFor("restarted app serves target version", async () => {
    const t = await target();
    if (!t) return false;
    const err = await evaluate(t, "window.__updaterFailure");
    if (err) throw new Error(err);
    return await evaluate(t, version) === TARGET_VERSION;
}, 90);
assert.equal(await readFile(sentinel, "utf8"), "persist");
console.log(`Built-in updater verified: ${BASE_TAG} → ${manifest.version}; restarted and preserved sample data.`);
