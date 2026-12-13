import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";

const extension = fileURLToPath(new URL("../", import.meta.url));
const shared = resolve(extension, "../userscripts");
const personal = process.env.BROWSER_USE_USERSCRIPTS_DIR || join(homedir(), ".browser-use/userscripts");
const hostname = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;
const timings = new Map(["document-start", "document-end", "document-idle"].map(t => [t, t.replace("-", "_")]));

export function compile(source, host, path) {
    const lines = source.split(/\r?\n/);
    const end = lines.indexOf("// ==/UserScript==");
    if (lines[0] !== "// ==UserScript==" || end < 1) throw Error("Expected a userscript header");
    const fields = new Map();
    const matches = new Set();
    let origin;
    for (const line of lines.slice(1, end)) {
        const [, key, value] = /^\/\/\s+@([\w-]+)\s+(.+)$/.exec(line.trim()) ?? [];
        if (key === "match") {
            const parsed = new URL(value);
            const local = host === "127.0.0.1" && parsed.protocol === "http:" && parsed.port;
            if (parsed.hostname !== host || !value.startsWith(parsed.origin + "/") ||
                !(local || (hostname.test(host) && parsed.protocol === "https:" && !parsed.port)) ||
                (origin && parsed.origin !== origin) || /[\s#\\]/.test(value)) {
                throw Error("Expected one literal HTTPS host matching " + host);
            }
            origin = parsed.origin;
            // WebExtension match patterns omit ports. The wrapper checks the exact origin.
            matches.add(parsed.protocol + "//" + host + value.slice(origin.length));
        } else {
            if (!["name", "description", "version", "grant", "run-at"].includes(key) || fields.has(key))
                throw Error("Unsupported or duplicate metadata: " + line);
            fields.set(key, value);
        }
    }
    const run_at = timings.get(fields.get("run-at") ?? "document-idle");
    if (!matches.size || !fields.get("name") || !run_at || (fields.get("grant") ?? "none") !== "none")
        throw Error("Require @name, @match, supported @run-at and no privileged grants");
    const body = lines.slice(end + 1).join("\n");
    if (!body.trim()) throw Error("Empty userscript");
    // Parse independently so the body cannot break out of the generated guard.
    new Script(body, { filename: path });
    const code = `(() => {
    "use strict";
    if (window !== window.top || location.origin !== ${JSON.stringify(origin)}) return;
${body}
})();\n`;
    new Script(code, { filename: path });
    return {
        name: fields.get("name"), code,
        entry: { matches: [...matches], run_at, world: "MAIN", all_frames: false, js: [path] },
    };
}

function entries(directory) {
    if (!lstatSync(directory).isDirectory()) throw Error("Expected directory: " + directory);
    return readdirSync(directory, { withFileTypes: true }).filter(e => !e.name.startsWith("."))
        .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

export function collect(roots) {
    const scripts = new Map();
    for (const root of roots) {
        for (const host of entries(root)) {
            if (!host.isDirectory() || !(hostname.test(host.name) || host.name === "127.0.0.1"))
                throw Error("Invalid userscript directory: " + host.name);
            for (const file of entries(join(root, host.name))) {
                if (file.name.endsWith(".user.js.disabled")) continue;
                if (!file.isFile() || !/^[a-z0-9][a-z0-9_-]*\.user\.js$/.test(file.name))
                    throw Error("Expected a regular <name>.user.js file: " + file.name);
                const path = "userscripts/" + host.name + "/" + file.name;
                if (scripts.has(path)) throw Error("Duplicate userscript: " + path);
                const filename = join(root, host.name, file.name);
                try {
                    scripts.set(path, compile(readFileSync(filename, "utf8"), host.name, path));
                } catch (error) {
                    throw Error(filename + ": " + error.message);
                }
            }
        }
    }
    return scripts;
}

export function stage(destination, scripts) {
    mkdirSync(destination, { mode: 0o700 });
    cpSync(join(extension, "src"), destination, { recursive: true, errorOnExist: true, force: false });
    const file = join(destination, "manifest.json");
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    for (const [path, { entry, code }] of scripts) {
        mkdirSync(resolve(destination, path, ".."), { recursive: true });
        writeFileSync(join(destination, path), code, { flag: "wx" });
        manifest.content_scripts.push(entry);
    }
    writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
}

export function scriptsFor(action, local = personal) {
    if (action === "build" || action === "stage") {
        mkdirSync(local, { recursive: true, mode: 0o700 });
        return collect([shared, local]);
    }
    return collect([shared]);
}

function main(action, option) {
    // Release packaging always builds directly into its own staging directory.
    const release = action === "release";
    if (release && !option) throw Error("Expected release <directory>");
    const scripts = scriptsFor(action);
    for (const [path, { name, entry }] of scripts)
        console.log(path, name, entry.run_at, entry.matches.join(", "));
    if (action === "check") return;
    if (action === "stage" && option) return stage(option, scripts);
    if (!release && !["build", "lint"].includes(action)) throw Error("Unknown userscript command");
    const work = mkdtempSync(join(tmpdir(), "browser-use-"));
    try {
        const src = join(work, "src");
        stage(src, scripts);
        const args = [release ? "build" : action, "--source-dir", src];
        if (release || action === "build") args.push("--artifacts-dir",
            release ? resolve(option) : resolve(extension, "../build"),
            "--filename", "browser-use.xpi", "--overwrite-dest");
        const result = spawnSync("web-ext", args, { stdio: "inherit" });
        if (result.error) throw result.error;
        process.exitCode = result.status ?? 1;
    } finally {
        rmSync(work, { recursive: true, force: true });
    }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(...process.argv.slice(2));
}
