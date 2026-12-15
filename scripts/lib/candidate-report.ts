import fs from "node:fs";
import path from "node:path";

/**
 * A field that looks like a reference the kit's relation spec does not cover: by name (`name`: a
 * proposal, or a link accepted from the name alone in a strict table), or by its values matching a
 * table's keys (`static` rows, or `state-dump` rows from --state-dump-dir). Accepting one means
 * adding the printed entry to the spec (`relations.spec.ts`).
 */
export interface Candidate {
    sourceTable: string;
    sourceField: string;
    targetTable: string;
    sourceKind: "name" | "static" | "state-dump";
    reason?: string;
    matchRate?: number;
    reverseRate?: number;
    alternateTargets?: string[];
    sampleSize?: number;
}

interface CandidateReport {
    generatedAt: string;
    tags: Record<string, Candidate[]>;
}

const KIND_ORDER = ["name", "static", "state-dump"];

function sortCandidates(a: Candidate, b: Candidate) {
    if (a.sourceKind !== b.sourceKind) return KIND_ORDER.indexOf(a.sourceKind) - KIND_ORDER.indexOf(b.sourceKind);
    if ((b.matchRate ?? 0) !== (a.matchRate ?? 0)) return (b.matchRate ?? 0) - (a.matchRate ?? 0);
    if (a.sourceTable !== b.sourceTable) return a.sourceTable.localeCompare(b.sourceTable);
    return a.sourceField.localeCompare(b.sourceField);
}

const specEntry = (c: Candidate) => `"${c.sourceTable}.${c.sourceField}": "${c.targetTable}",`;

export function writeCandidateReport(reportPath: string, tag: string, matches: Candidate[]): void {
    let report: CandidateReport = {generatedAt: new Date().toISOString(), tags: {}};
    if (fs.existsSync(reportPath)) report = JSON.parse(fs.readFileSync(reportPath, "utf-8")) as CandidateReport;
    report.generatedAt = new Date().toISOString();
    report.tags[tag] = [...matches].sort(sortCandidates);
    fs.mkdirSync(path.dirname(reportPath), {recursive: true});
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf-8");
}

export function printCandidateReport(tag: string, matches: Candidate[]): void {
    if (matches.length === 0) {
        console.log("  No FK candidates.");
        return;
    }
    const sorted = [...matches].sort(sortCandidates);
    console.log(`  FK candidates for ${tag}: ${sorted.length}`);
    let group = "";
    for (const c of sorted) {
        if (c.sourceKind !== group) {
            group = c.sourceKind;
            console.log(`\n  [${group}]`);
        }
        const rate = c.matchRate !== undefined ? ` ${(c.matchRate * 100).toFixed(0)}%` : "";
        const rev = c.reverseRate !== undefined ? ` rev=${(c.reverseRate * 100).toFixed(0)}%` : "";
        const n = c.sampleSize !== undefined ? ` n=${c.sampleSize}` : "";
        const alts = c.alternateTargets?.length ? ` alt=[${c.alternateTargets.join(", ")}]` : "";
        console.log(`  ${specEntry(c)} //${rate}${rev}${n}${alts}${c.reason ? ` ${c.reason}` : ""}`);
    }
}
