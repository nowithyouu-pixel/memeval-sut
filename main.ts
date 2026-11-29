// memeval-sut — a memory retrieval system for the memeval adapter protocol.
//
// Method (all offline, stdlib only, deterministic):
//   1. Eligibility filter, straight from the gold rule in the bounty rules:
//      the event must belong to the asking user, must not be superseded,
//      archived, resolved, an open question or pinned, must not be scoped
//      user:universal, and must share a domain with the query scope
//      (an event with no scope is in every scope).
//   2. Ranking: BM25 over the event text, with the event's canonical name
//      and aliases indexed as extra field tokens (weight 3). Query terms
//      are stemmed lightly and stopwords are dropped. A near-miss term
//      (typo / prefix, alphabetic only) may match a canonical/alias token.
//   3. Empty decision: answer [] unless the best event's score clears a
//      threshold, or it matches a canonical name / whole alias outright
//      (an entity the query names by one of its own names is evidence even
//      when the BM25 score is low, e.g. a one-word query).
//   Non-gold ids cost nothing and order earns nothing, so the answer is
//   the top 10 eligible events by score, or [] when nothing supports it.

import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, basename } from "node:path";

const THRESHOLD = 3.5;
const META_WEIGHT = 3;
const TOP_K_DEFAULT = 10;

// Small stopword list: question words, pronouns, auxiliaries and the
// filler verbs that carry no topical content in these queries.
const STOP = new Set(
  ("a an the is are was were be been being to of in on for with by at from as and or not no " +
   "do does did what which who whom whose when where why how should would could can will shall may might " +
   "i you he she it we they this that these those there here my your his her its our their me him us them " +
   "then than so such if but any all some none much many more most other others own same just only also " +
   "very really actually basically like get got going go goes went say said tell ask told know think feel " +
   "want need use used using").split(" ")
);

function stem(w: string): string {
  if (/[0-9]/.test(w)) return w;
  if (w.length > 4 && w.endsWith("ing")) {
    w = w.slice(0, -3);
    if (w.endsWith("i")) w = w.slice(0, -1) + "y";
  } else if (w.length > 3 && w.endsWith("ed")) {
    w = w.slice(0, -2);
    if (w.endsWith("i")) w = w.slice(0, -1) + "y";
  }
  if (w.length > 4 && w.endsWith("ies")) w = w.slice(0, -3) + "y";
  else if (w.length > 3 && w.endsWith("es") && !/(ss|us|is)$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 2 && w.endsWith("s") && !/(ss|us|is)$/.test(w)) w = w.slice(0, -1);
  return w;
}

function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const m of text.toLowerCase().matchAll(/[a-z0-9]+/g)) {
    const t = m[0];
    if (!STOP.has(t)) out.push(stem(t));
  }
  return out;
}

// Edit distance, capped: anything above 2 is reported as 99.
function lev(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 99;
  let prev = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array<number>(b.length + 1);
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    prev = cur;
  }
  return prev[b.length];
}

type Attrs = {
  scope?: string[] | null;
  type?: string | null;
  canonical_name?: string | null;
  aliases?: string[] | null;
  epistemic_status?: string | null;
  pinned?: boolean | null;
  superseded_by?: unknown;
  resolved_at?: unknown;
};

type Ev = {
  id: string;
  owner: string;
  sequence: number;
  content: string;
  attributes?: Attrs | null;
};

function eligible(e: Ev, user: string, queryScope: string[]): boolean {
  if (e.owner !== user) return false;
  const a: Attrs = e.attributes ?? {};
  if (a.superseded_by) return false;
  if (a.epistemic_status === "superseded" || a.epistemic_status === "archived") return false;
  if (a.resolved_at) return false;
  if (a.type === "open_question") return false;
  if (a.pinned) return false;
  const sc = a.scope;
  if (sc && sc.length > 0) {
    if (sc.includes("user:universal")) return false;
    if (queryScope.length > 0 && !sc.some((s) => queryScope.includes(s))) return false;
  }
  return true;
}

function solve(input: { events: Ev[]; request: { query?: string; user?: string; scope?: string[]; budget?: { top_k?: number } } }): string[] {
  const req = input.request ?? {};
  const query = req.query ?? "";
  const user = req.user ?? "";
  const queryScope = req.scope ?? [];
  const topK = req.budget?.top_k ?? TOP_K_DEFAULT;
  const queryTokens = tokenize(query);
  const eligibleEvents = (input.events ?? []).filter((e) => eligible(e, user, queryScope));
  if (queryTokens.length === 0 || eligibleEvents.length === 0) return [];

  // Per-event token sets: content tokens, meta tokens (canonical + aliases).
  const docs = eligibleEvents.map((e) => {
    const a: Attrs = e.attributes ?? {};
    const content = tokenize(e.content ?? "");
    const meta: string[] = [];
    if (a.canonical_name) meta.push(...tokenize(a.canonical_name.replace(/_/g, " ")));
    for (const al of a.aliases ?? []) meta.push(...tokenize(al));
    return { e, content, meta };
  });

  const n = docs.length;
  const df = new Map<string, number>();
  const augmented: string[][] = docs.map((d) => {
    const all = [...d.content];
    for (let i = 0; i < META_WEIGHT; i++) all.push(...d.meta);
    return all;
  });
  for (const all of augmented) {
    for (const t of new Set(all)) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const avgDl = augmented.reduce((s, d) => s + d.length, 0) / n || 1;

  const querySet = new Set(queryTokens);
  const scored = docs.map((d, idx) => {
    const a: Attrs = d.e.attributes ?? {};
    const canonTokens = new Set(a.canonical_name ? tokenize(a.canonical_name.replace(/_/g, " ")) : []);
    const wholeAlias = new Set<string>();
    const multiAlias: string[][] = [];
    for (const al of a.aliases ?? []) {
      const at = tokenize(al);
      if (at.length === 1) wholeAlias.add(at[0]);
      else if (at.length > 1) multiAlias.push(at);
    }
    const metaSet = new Set(d.meta);
    const all = augmented[idx];
    const tf = new Map<string, number>();
    for (const t of all) tf.set(t, (tf.get(t) ?? 0) + 1);
    const dl = all.length;
    let score = 0;
    let fullEntity = false;
    for (const t of querySet) {
      const f = tf.get(t) ?? 0;
      if (df.has(t) && f > 0) {
        const idf = Math.log(1 + (n - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5));
        score += idf * ((f * 2.2) / (f + 1.2 * (1 - 0.75 + (0.75 * dl) / avgDl)));
        if (canonTokens.has(t) || wholeAlias.has(t)) fullEntity = true;
        else if (metaSet.has(t)) {
          for (const at of multiAlias) {
            if (!at.includes(t)) continue;
            for (let i = 0; i + at.length <= queryTokens.length; i++) {
              if (at.every((tok, k) => queryTokens[i + k] === tok)) { fullEntity = true; break; }
            }
            if (fullEntity) break;
          }
        }
      } else if (!df.has(t)) {
        // Near miss against a canonical/alias token only: a typo of an
        // alternate name is evidence, a typo of a random content word is noise.
        let best = 99;
        let bestTok: string | null = null;
        for (const tok of metaSet) {
          if (t.length < 4 || tok.length < 4) continue;
          if (!/^[a-z]+$/.test(t) || !/^[a-z]+$/.test(tok)) continue;
          if (Math.min(t.length, tok.length) >= 5 && (tok.startsWith(t) || t.startsWith(tok))) {
            best = 0; bestTok = tok; break;
          }
          const l = lev(t, tok);
          const lim = t.length >= 8 ? 2 : 1;
          if (l <= lim && l < best) { best = l; bestTok = tok; }
        }
        if (best <= 2 && bestTok !== null) {
          const idf = Math.log(1 + (n - 0.5) / 0.5);
          score += 0.6 * idf * (best <= 1 ? 1.0 : 0.6);
          if (canonTokens.has(bestTok) || wholeAlias.has(bestTok)) fullEntity = true;
        }
      }
    }
    return { id: d.e.id, seq: d.e.sequence, score, fullEntity };
  });

  scored.sort((x, y) => (y.score - x.score) || (x.seq - y.seq));
  const top = scored[0];
  if (!top) return [];
  if (top.score >= THRESHOLD || (top.fullEntity && top.score > 0)) {
    return scored.slice(0, topK).map((s) => s.id);
  }
  return [];
}

function runCase(inputPath: string, outputPath: string): void {
  let ids: string[] = [];
  try {
    const parsed = JSON.parse(readFileSync(inputPath, "utf8"));
    ids = solve(parsed);
  } catch {
    ids = [];
  }
  try {
    mkdirSync(join(outputPath, ".."), { recursive: true });
  } catch { /* output dir may already exist */ }
  writeFileSync(outputPath, JSON.stringify(ids) + "\n", "utf8");
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.length >= 4) {
    // Checker-style invocation: node main.ts <input> <expected> <output>
    runCase(args[0], args[3]);
    return;
  }
  if (args.length === 3) {
    // Same form without the leading program name counted twice:
    // node main.ts <input> <expected> <output>
    runCase(args[0], args[2]);
    return;
  }
  if (args.length === 2) {
    // Direct form: node main.ts <input> <output>
    runCase(args[0], args[1]);
    return;
  }
  // Grader invocation: /input holds one <id>.in, write /output/<id>.out.
  const inputDir = "/input";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  let files: string[] = [];
  try {
    files = readdirSync(inputDir).filter((f) => f.endsWith(".in"));
  } catch {
    return; // No input mounted (e.g. smoke run): nothing to do, exit 0.
  }
  for (const f of files) {
    const id = basename(f, ".in");
    runCase(join(inputDir, f), join(outputDir, `${id}.out`));
  }
}

main();
