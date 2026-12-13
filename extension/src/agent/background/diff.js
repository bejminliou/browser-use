// agent/background/diff.js — snapshot comparison and delta compression.
//
// Ported from agent-browser's diff.rs / actions.rs:
//   * snapshotComparisonText() strips generated [ref=eN] tokens so unrelated
//     renumbering does not look like a content change.
//   * diffSnapshots() produces a unified diff via a Myers edit script.
//   * computeSnapshotDelta() always emits a prefix/suffix splice when a base
//     revision exists, so delta snapshots stay focused on the changed region.

const REF_TOKEN = /\bref=e\d+\b/g;
const REF_TOKEN_TEST = /\bref=e\d+\b/;
const LCS_CELL_LIMIT = 4_000_000;

// Find the closing bracket for a group that may itself contain brackets
// (for example an input value such as `[1, 2]`).  Quoted text is skipped so a
// literal "]" inside a name cannot terminate the group early.
function bracketEnd(line, start) {
    let depth = 0;
    let inQuote = false;

    for (let i = start; i < line.length; i++) {
        const ch = line[i];

        if (ch === "\\") {
            i += 1;
            continue;
        }

        if (ch === '"') {
            inQuote = !inQuote;
            continue;
        }

        if (inQuote) continue;

        if (ch === "[") depth += 1;
        else if (ch === "]") {
            depth -= 1;
            if (depth === 0) return i;
        }
    }

    return -1;
}

function splitLines(value) {
    if (Array.isArray(value)) return value.map(line => String(line));
    if (typeof value !== "string" || value === "") return [];
    return value.split("\n");
}

// Remove [ref=eN] tokens that sit inside bracket groups, while preserving
// quoted text that merely mentions a ref (e.g. `"Save [ref=e3]"`).
export function snapshotComparisonText(tree) {
    const lines = splitLines(tree);
    const out = [];

    for (const line of lines) {
        let result = "";
        let inQuote = false;

        for (let i = 0; i < line.length; i++) {
            const ch = line[i];

            if (ch === "\\") {
                result += ch;
                if (i + 1 < line.length) {
                    result += line[i + 1];
                    i += 1;
                }
                continue;
            }

            if (ch === '"') {
                inQuote = !inQuote;
                result += ch;
                continue;
            }

            if (!inQuote && ch === "[") {
                const end = bracketEnd(line, i);
                if (end !== -1) {
                    const slice = line.slice(i, end + 1);

                    // Only groups that carry generated refs are rewritten.
                    // Attribute groups and values that merely contain brackets
                    // (for example `[value: [1, 2]]`) must survive verbatim.
                    if (REF_TOKEN_TEST.test(slice)) {
                        REF_TOKEN.lastIndex = 0;
                        const inner = line
                            .slice(i + 1, end)
                            .replace(REF_TOKEN, "")
                            .replace(/\s*,\s*,/g, ",")
                            .replace(/^\s*,\s*|\s*,\s*$/g, "")
                            .replace(/\s{2,}/g, " ")
                            .trim();

                        if (inner) {
                            result += `[${inner}]`;
                        } else if (result.endsWith(" ")) {
                            const next = line[end + 1];

                            if (next === ":") {
                                // `"Query" [ref=e4]: value` must not become
                                // `"Query" : value`, which looks like a change.
                                result = result.slice(0, -1);
                            } else if (next === " ") {
                                // Drop the separator too instead of leaving
                                // the double space that made `[ref=eN]
                                // clickable` compare differently.
                                i = end + 1;
                                continue;
                            }
                        }

                        i = end;
                        continue;
                    }
                }
            }

            result += ch;
        }

        out.push(result.replace(/[ \t]+$/g, ""));
    }

    return out.join("\n");
}

function myers(a, b) {
    const n = a.length;
    const m = b.length;

    // Fall back to a single replace block for pathological inputs.
    if (n * m > LCS_CELL_LIMIT) {
        return [
            ...a.map(line => ({ type: "delete", line })),
            ...b.map(line => ({ type: "insert", line })),
        ];
    }

    const max = n + m;
    const v = new Map([[1, 0]]);
    const trace = [];

    for (let d = 0; d <= max; d++) {
        trace.push(new Map(v));

        for (let k = -d; k <= d; k += 2) {
            let x;
            const down = v.get(k + 1) ?? Number.NEGATIVE_INFINITY;
            const right = v.get(k - 1) ?? Number.NEGATIVE_INFINITY;

            if (k === -d || (k !== d && right < down)) x = down;
            else x = right + 1;

            let y = x - k;

            while (x < n && y < m && a[x] === b[y]) {
                x += 1;
                y += 1;
            }

            v.set(k, x);

            if (x >= n && y >= m) return backtrack(trace, a, b);
        }
    }

    return [];
}

function backtrack(trace, a, b) {
    const edits = [];
    let x = a.length;
    let y = b.length;

    for (let d = trace.length - 1; d >= 0; d--) {
        const v = trace[d];
        const k = x - y;

        let prevK;
        if (k === -d || (k !== d && (v.get(k - 1) ?? Number.NEGATIVE_INFINITY) < (v.get(k + 1) ?? Number.NEGATIVE_INFINITY))) {
            prevK = k + 1;
        } else {
            prevK = k - 1;
        }

        const prevX = v.get(prevK) ?? 0;
        const prevY = prevX - prevK;

        while (x > prevX && y > prevY) {
            edits.push({ type: "equal", line: a[x - 1] });
            x -= 1;
            y -= 1;
        }

        if (d === 0) break;

        if (x === prevX && y > prevY) {
            edits.push({ type: "insert", line: b[y - 1] });
            y -= 1;
        } else if (y === prevY && x > prevX) {
            edits.push({ type: "delete", line: a[x - 1] });
            x -= 1;
        }
    }

    return edits.reverse();
}

function annotate(edits) {
    const records = [];
    let aLine = 0;
    let bLine = 0;

    for (const edit of edits) {
        records.push({
            type: edit.type,
            line: edit.line,
            aBefore: aLine,
            bBefore: bLine,
        });

        if (edit.type === "equal") {
            aLine += 1;
            bLine += 1;
        } else if (edit.type === "delete") {
            aLine += 1;
        } else {
            bLine += 1;
        }
    }

    return records;
}

function buildHunks(edits, context = 3) {
    const records = annotate(edits);
    const changes = [];

    for (let i = 0; i < records.length; i++) {
        if (records[i].type !== "equal") changes.push(i);
    }

    if (!changes.length) return [];

    // Merge change ranges separated by at most 2*context equal lines.
    const ranges = [];
    let first = changes[0];
    let last = changes[0];

    for (let i = 1; i < changes.length; i++) {
        if (changes[i] - last - 1 <= context * 2) {
            last = changes[i];
        } else {
            ranges.push([first, last]);
            first = changes[i];
            last = changes[i];
        }
    }
    ranges.push([first, last]);

    return ranges.map(([changeStart, changeEnd]) => {
        const start = Math.max(0, changeStart - context);
        const end = Math.min(records.length - 1, changeEnd + context);
        const slice = records.slice(start, end + 1);

        let aCount = 0;
        let bCount = 0;
        let aStart = records[start] ? records[start].aBefore : 0;
        let bStart = records[start] ? records[start].bBefore : 0;

        for (const record of slice) {
            if (record.type !== "insert") aCount += 1;
            if (record.type !== "delete") bCount += 1;
        }

        if (aCount > 0) aStart += 1;
        if (bCount > 0) bStart += 1;

        return {
            aStart,
            aCount,
            bStart,
            bCount,
            lines: slice.map(record => {
                if (record.type === "insert") return `+${record.line}`;
                if (record.type === "delete") return `-${record.line}`;
                return ` ${record.line}`;
            }),
        };
    });
}

export function diffSnapshots(before, after) {
    const a = splitLines(before);
    const b = splitLines(after);
    const edits = myers(a, b);

    const additions = edits.filter(edit => edit.type === "insert").length;
    const removals = edits.filter(edit => edit.type === "delete").length;
    const unchanged = edits.filter(edit => edit.type === "equal").length;

    const hunks = buildHunks(edits);
    const diff = hunks
        .map(hunk =>
            `@@ -${hunk.aStart},${hunk.aCount} +${hunk.bStart},${hunk.bCount} @@\n${hunk.lines.join("\n")}`
        )
        .join("\n");

    return {
        diff,
        hunks: hunks.length,
        additions,
        removals,
        unchanged,
        changed: additions + removals,
        identical: edits.every(edit => edit.type === "equal"),
    };
}

function refsToMap(refs) {
    const map = new Map();

    if (!refs) return map;

    if (Array.isArray(refs)) {
        for (const entry of refs) {
            if (!entry) continue;
            const ref = entry.ref ?? entry.id;
            if (!ref) continue;
            map.set(ref, {
                ref,
                role: entry.role ?? null,
                name: entry.name ?? null,
                nth: entry.nth ?? null,
            });
        }
        return map;
    }

    if (typeof refs === "object") {
        for (const [ref, entry] of Object.entries(refs)) {
            if (!entry) {
                map.set(ref, { ref, role: null, name: null, nth: null });
                continue;
            }
            map.set(ref, {
                ref,
                role: entry.role ?? null,
                name: entry.name ?? null,
                nth: entry.nth ?? null,
            });
        }
    }

    return map;
}

function refKey(entry) {
    return `${entry.role ?? ""}\u0000${entry.name ?? ""}\u0000${entry.nth ?? ""}`;
}

// Compute an incremental snapshot payload.
//
// prevRevision: { revision, tree, refs } | null
// nextRevision: { revision, tree, refs } | number
export function computeSnapshotDelta(prevRevision, nextRevision, tree, refs, origin = "snapshot") {
    const next = nextRevision && typeof nextRevision === "object" ? nextRevision : null;
    const nextTree = tree == null ? (next ? next.tree : undefined) : tree;
    const nextRefs = refs == null ? (next ? next.refs : undefined) : refs;
    const revision = next ? next.revision : nextRevision;

    if (!prevRevision) {
        return {
            kind: "full",
            reason: "no-base-revision",
            revision,
            tree: nextTree ?? "",
            refs: nextRefs ?? [],
            changes: [],
            origin,
        };
    }

    const baseRevision = prevRevision.revision ?? null;
    const previousTree = prevRevision.tree ?? "";

    if (previousTree === (nextTree ?? "")) {
        return {
            kind: "unchanged",
            baseRevision,
            revision,
            origin,
        };
    }

    const previousRefs = refsToMap(prevRevision.refs);
    const incomingRefs = refsToMap(nextRefs);
    const changes = [];

    for (const [ref, entry] of incomingRefs) {
        const previous = previousRefs.get(ref);

        if (!previous) {
            changes.push({ type: "add", ref, role: entry.role, name: entry.name });
            continue;
        }

        if (refKey(previous) !== refKey(entry)) {
            changes.push({
                type: "replace",
                ref,
                before: { role: previous.role, name: previous.name, nth: previous.nth },
                after: { role: entry.role, name: entry.name, nth: entry.nth },
            });
        }
    }

    for (const [ref, previous] of previousRefs) {
        if (!incomingRefs.has(ref)) {
            changes.push({ type: "remove", ref, role: previous.role, name: previous.name });
        }
    }

    const a = splitLines(previousTree);
    const b = splitLines(nextTree ?? "");

    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start += 1;

    let endA = a.length - 1;
    let endB = b.length - 1;
    while (endA >= start && endB >= start && a[endA] === b[endB]) {
        endA -= 1;
        endB -= 1;
    }

    const treeChange = {
        startLine: start,
        deleteCount: Math.max(0, endA - start + 1),
        lines: b.slice(start, endB + 1),
    };

    const delta = {
        kind: "delta",
        baseRevision,
        revision,
        changes,
        treeChange,
        origin,
    };

    // Never fall back to a full tree here: repeating the site header costs
    // more context than the splice ever saves.  Only the no-base-revision case
    // above returns a full snapshot.
    return delta;
}
