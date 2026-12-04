/**
 * Measures how well the AI diagnosis reads student reasons:
 *   npm run eval
 * Sends the labelled reasons in eval/diagnosis-set.jsonl through the same prompt and the same rule as
 * the app (a code counts at confidence 0.6 or more), then writes eval/RESULTS.md.
 *
 * The reasons were written by the team to cover each misconception in English, Telugu and Hindi
 * (script and English letters), plus correct reasoning, vague reasons and arithmetic slips.
 * They are not from real students.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { CONFIDENCE_MIN } from "../lib/diagnosis.ts";
import { completeJSON, llmConfigured, LlmError } from "../lib/llm.ts";
import { loadPack } from "../lib/pack.ts";
import { diagnosisPrompt } from "../lib/prompts.ts";

type Item = { id: string; qid: string; choice: number; lang: string; reason: string; expected: string };
type Verdict = { q: string; code: string; confidence: number };

const items: Item[] = readFileSync("eval/diagnosis-set.jsonl", "utf8")
  .split("\n")
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l));
const pack = loadPack();
if (!llmConfigured()) {
  console.log("Not set up: add LLM_MODEL and LLM_API_KEY to .env first.");
  process.exit(1);
}

// One verdict per question per call, like a real session: no question twice in a batch.
const batches: Item[][] = [];
for (const item of items) {
  const batch = batches.find((b) => b.length < 10 && !b.some((x) => x.qid === item.qid));
  if (batch) batch.push(item);
  else batches.push([item]);
}

const Verdicts = z.array(z.object({ q: z.string(), code: z.string(), confidence: z.number() }).passthrough());
const predicted = new Map<string, { code: string; raw: string; confidence: number }>();
const started = Date.now();
let failedBatches = 0;

for (const [i, batch] of batches.entries()) {
  process.stdout.write(`Batch ${i + 1} of ${batches.length} (${batch.length} reasons)... `);
  try {
    const { system, user } = diagnosisPrompt(pack, batch.map((b) => ({ qid: b.qid, choice: b.choice, reason: b.reason })));
    const verdicts = await completeJSON<Verdict[]>(
      { sessionId: "eval", studyGroup: null, purpose: "eval-diagnosis" },
      { system, messages: [{ role: "user", content: user }], thinking: "low" },
      Verdicts,
    );
    for (const item of batch) {
      const v = verdicts.find((x) => x.q === item.qid);
      const known = v && (pack.misconceptions[v.code] || v.code === "C0");
      // The app's rule: a code counts only at confidence 0.6 or more.
      const code = v && known && v.confidence >= CONFIDENCE_MIN ? v.code : "none";
      predicted.set(item.id, { code, raw: v?.code ?? "(missing)", confidence: v?.confidence ?? 0 });
    }
    console.log("done");
  } catch (error) {
    failedBatches++;
    console.log(`FAILED: ${error instanceof LlmError ? error.message : String(error)}`);
  }
  // Stay well inside free-tier rate limits.
  if (i < batches.length - 1) await new Promise((r) => setTimeout(r, 4000));
}

const scored = items.filter((it) => predicted.has(it.id));
if (scored.length === 0) {
  console.log("\nNothing was scored, so eval/RESULTS.md was not changed. Check the AI with npm run ai:check.");
  process.exit(1);
}
const right = (it: Item) => predicted.get(it.id)!.code === it.expected;
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "–");
const count = (list: Item[]) => `${list.filter(right).length} of ${list.length} (${pct(list.filter(right).length, list.length)})`;

const mis = scored.filter((it) => it.expected.startsWith("M"));
const none = scored.filter((it) => it.expected === "none");
const slips = scored.filter((it) => it.expected === "C0");
const falseAlarms = none.filter((it) => predicted.get(it.id)!.code.startsWith("M"));
const langs = [...new Set(scored.map((it) => it.lang))];
const model = `${process.env.LLM_PROVIDER ?? "google"}/${process.env.LLM_MODEL}`;

const lines = [
  "# Diagnosis evaluation",
  "",
  `Run on ${new Date().toISOString().slice(0, 10)} with \`${model}\` (fallback \`${process.env.LLM_FALLBACK_MODEL || "none"}\`), ` +
    `${scored.length} of ${items.length} labelled reasons scored, in ${Math.round((Date.now() - started) / 1000)} s.` +
    (failedBatches ? ` ${failedBatches} batch(es) failed and are left out.` : ""),
  "",
  "The reasons in `eval/diagnosis-set.jsonl` were written by the team to cover each misconception in English,",
  "Telugu and Hindi (script and English letters), plus correct reasoning, vague reasons and arithmetic slips.",
  "They are not from real students. A code counts only at confidence 0.6 or more, the same rule as the app.",
  "",
  "| Measure | Result |",
  "| --- | --- |",
  `| All reasons, exact code | ${count(scored)} |`,
  `| Misconception found (the right one of 10) | ${count(mis)} |`,
  `| Correct or vague reasoning left alone ("none") | ${count(none)} |`,
  `| False alarms (a misconception where there is none) | ${falseAlarms.length} of ${none.length} |`,
  `| Arithmetic slips read as slips (C0) | ${count(slips)} |`,
  "",
  "By language:",
  "",
  "| Language | Exact code |",
  "| --- | --- |",
  ...langs.map((l) => `| ${l} | ${count(scored.filter((it) => it.lang === l))} |`),
  "",
  "Misses:",
  "",
  "| Item | Language | Expected | Got | Confidence | Reason |",
  "| --- | --- | --- | --- | --- | --- |",
  ...scored
    .filter((it) => !right(it))
    .map((it) => {
      const p = predicted.get(it.id)!;
      return `| ${it.id} | ${it.lang} | ${it.expected} | ${p.raw} | ${p.confidence} | ${it.reason.replace(/\|/g, "/")} |`;
    }),
  "",
];
writeFileSync("eval/RESULTS.md", lines.join("\n"));
console.log("\n" + lines.slice(8, 15).join("\n"));
console.log("\nWrote eval/RESULTS.md. Commit it with GitHub Desktop.");
