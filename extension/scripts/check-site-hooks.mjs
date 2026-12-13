import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";

// Keep this inventory outside src so it never runs with extension privileges.
const source = new URL("../src/", import.meta.url);
const hosts = new URL("site-hooks/", source);
const hostname = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

export function inventory() {
    const files = new Set();
    for (const host of readdirSync(hosts, { withFileTypes: true })) {
        if (!host.isDirectory() || !hostname.test(host.name)) {
            throw new Error("Invalid hook hostname directory: " + host.name);
        }
        const dir = new URL(host.name + "/", hosts);
        for (const file of readdirSync(dir, { withFileTypes: true })) {
            if (!file.isFile() || !/^[a-z0-9][a-z0-9_-]*\.js$/.test(file.name)) {
                throw new Error("Expected a regular hook script: " + file.name);
            }
            const path = "site-hooks/" + host.name + "/" + file.name;
            new Script(readFileSync(new URL(path, source), "utf8"), { filename: path });
            files.add(path);
        }
    }
    return files;
}

export function checkRegistrations(manifest, files) {
    const unregistered = new Set(files);
    for (const entry of manifest.content_scripts) {
        for (const path of entry.js ?? []) {
            const normalized = new URL(path, source).href;
            if (!normalized.startsWith(hosts.href) && !path.includes("site-hooks/")) continue;
            if (!files.has(path)) throw new Error("Missing or noncanonical hook: " + path);
            if (!unregistered.delete(path)) throw new Error("Duplicate hook registration: " + path);
            const origin = "https://" + path.split("/")[1] + "/";
            if (!Array.isArray(entry.matches) || !entry.matches.length ||
                !entry.matches.every(match => match.startsWith(origin))) {
                throw new Error("Hook must match only " + origin + " for " + path);
            }
            if (entry.all_frames || entry.match_about_blank || entry.match_origin_as_fallback ||
                entry.run_at !== "document_start" || entry.world !== "MAIN") {
                throw new Error("Expected a top-level document_start MAIN script: " + path);
            }
        }
    }
    if (unregistered.size) throw new Error("Unregistered site hooks: " + [...unregistered].join(", "));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const files = inventory();
    checkRegistrations(JSON.parse(readFileSync(new URL("manifest.json", source), "utf8")), files);
    console.log("Validated site hooks: " + [...files].join(", "));
}
