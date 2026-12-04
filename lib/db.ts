import type { Language, Phase, StudyGroup, TestPhase } from "./types";

/**
 * StuckPoint's database: one SQLite schema, reached two ways.
 *
 * - Online (Vercel): set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN. The data lives in Turso, a hosted
 *   SQLite service, because a file on a Vercel server is temporary and would lose the study data.
 * - On your own computer: leave those unset and the data goes in data/stuckpoint.db, using Node's
 *   built-in SQLite (node:sqlite, Node 22.13 or newer). Nothing has to be compiled.
 *
 * Every function is async so both work the same way. Every row that belongs to a session also
 * stores the study group, as required for the study mode comparison.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id          TEXT PRIMARY KEY,
  student_id  TEXT NOT NULL,
  class_code  TEXT,
  language    TEXT NOT NULL,
  study_group TEXT NOT NULL,
  phase       TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS answers (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  TEXT NOT NULL,
  study_group TEXT NOT NULL,
  phase       TEXT NOT NULL,
  qid         TEXT NOT NULL,
  choice      INTEGER,
  correct     INTEGER NOT NULL,
  option_tag  TEXT,
  reason      TEXT,
  time_ms     INTEGER NOT NULL,
  guess       INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  UNIQUE (session_id, phase, qid)
);

CREATE TABLE IF NOT EXISTS diagnoses (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id     TEXT NOT NULL,
  study_group    TEXT NOT NULL,
  code           TEXT NOT NULL,
  evidence_count INTEGER NOT NULL,
  status         TEXT NOT NULL,
  evidence_json  TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  UNIQUE (session_id, code)
);

CREATE TABLE IF NOT EXISTS diagnosis_runs (
  session_id  TEXT PRIMARY KEY,
  study_group TEXT NOT NULL,
  used_ai     INTEGER NOT NULL,
  note        TEXT,
  result_json TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tutoring_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  TEXT NOT NULL,
  study_group TEXT NOT NULL,
  code        TEXT NOT NULL,
  role        TEXT NOT NULL,
  message     TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mastery_checks (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id   TEXT NOT NULL,
  study_group  TEXT NOT NULL,
  code         TEXT NOT NULL,
  q1_correct   INTEGER NOT NULL,
  q2_correct   INTEGER NOT NULL,
  explain_pass INTEGER NOT NULL,
  mastered     INTEGER NOT NULL,
  explanation  TEXT,
  created_at   TEXT NOT NULL,
  UNIQUE (session_id, code)
);

CREATE TABLE IF NOT EXISTS llm_calls (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id    TEXT NOT NULL,
  study_group   TEXT,
  purpose       TEXT NOT NULL,
  model         TEXT NOT NULL,
  latency_ms    INTEGER NOT NULL,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  ok            INTEGER NOT NULL,
  error_code    TEXT,
  created_at    TEXT NOT NULL
);
`;


type Value = string | number | null;
type Row = Record<string, unknown>;
type Statement = { sql: string; args: Value[] };

/** The two places the data can live. Both take SQL with ? placeholders. */
interface Backend {
  all(sql: string, args: Value[]): Promise<Row[]>;
  run(sql: string, args: Value[]): Promise<void>;
  /** Run several statements as one transaction: all of them, or none. */
  batch(statements: Statement[]): Promise<void>;
}

/** Turso over HTTPS, with the official client's web build (plain fetch, nothing native). */
async function tursoBackend(url: string, authToken: string): Promise<Backend> {
  const { createClient } = await import("@libsql/client/web");
  // Use plain HTTPS: it works everywhere a fetch works, including Vercel functions.
  const client = createClient({ url: url.replace(/^libsql:\/\//, "https://"), authToken });
  await client.executeMultiple(SCHEMA);
  const rows = (rs: { columns: string[]; rows: ArrayLike<unknown>[] }): Row[] =>
    Array.from(rs.rows, (r) => Object.fromEntries(rs.columns.map((c, i) => [c, normalise(r[i])])));
  return {
    async all(sql, args) {
      return rows(await client.execute({ sql, args }));
    },
    async run(sql, args) {
      await client.execute({ sql, args });
    },
    async batch(statements) {
      await client.batch(statements, "write");
    },
  };
}

/** A local SQLite file through Node's built-in driver. */
async function fileBackend(): Promise<Backend> {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdirSync } = await import("node:fs");
  const path = (await import("node:path")).default;
  const file = process.env.DB_PATH ?? path.join(process.cwd(), "data", "stuckpoint.db");
  // Only used without Turso (on your own computer), so the bundler need not trace it.
  const absolute = path.isAbsolute(file) ? file : path.join(/*turbopackIgnore: true*/ process.cwd(), file);
  mkdirSync(path.dirname(absolute), { recursive: true });
  const db = new DatabaseSync(absolute);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(SCHEMA);
  return {
    async all(sql, args) {
      return (db.prepare(sql).all(...args) as Row[]).map((r) =>
        Object.fromEntries(Object.entries(r).map(([k, v]) => [k, normalise(v)])),
      );
    },
    async run(sql, args) {
      db.prepare(sql).run(...args);
    },
    async batch(statements) {
      db.exec("BEGIN");
      try {
        for (const s of statements) db.prepare(s.sql).run(...s.args);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

/** Whole numbers can come back as bigint; the app only needs plain numbers. */
function normalise(value: unknown): unknown {
  return typeof value === "bigint" ? Number(value) : value;
}

let backend: Promise<Backend> | null = null;

function db(): Promise<Backend> {
  if (!backend) {
    const url = (process.env.TURSO_DATABASE_URL ?? "").trim();
    const token = (process.env.TURSO_AUTH_TOKEN ?? "").trim();
    backend = url ? tursoBackend(url, token) : fileBackend();
    // If setup fails (a wrong URL, say), try again on the next request instead of failing forever.
    backend.catch(() => {
      backend = null;
    });
  }
  return backend;
}

/** True when the data is stored online in Turso rather than in a local file. */
export function usingTurso(): boolean {
  return (process.env.TURSO_DATABASE_URL ?? "").trim().length > 0;
}

/**
 * Write SQL with @name placeholders and pass an object; this turns it into ? placeholders and an
 * argument list, which both backends accept.
 */
function named(sql: string, values: Record<string, Value>): Statement {
  const args: Value[] = [];
  const text = sql.replace(/@([A-Za-z_][A-Za-z0-9_]*)/g, (_, name: string) => {
    if (!(name in values)) throw new Error(`Missing value for @${name}`);
    args.push(values[name]);
    return "?";
  });
  return { sql: text, args };
}

async function all<T>(sql: string, ...args: Value[]): Promise<T[]> {
  return (await (await db()).all(sql, args)) as T[];
}

async function run(statement: Statement): Promise<void> {
  await (await db()).run(statement.sql, statement.args);
}

export type SessionRow = {
  id: string;
  student_id: string;
  class_code: string | null;
  language: Language;
  study_group: StudyGroup;
  phase: Phase;
  created_at: string;
};

export type AnswerRow = {
  session_id: string;
  study_group: StudyGroup;
  phase: TestPhase;
  qid: string;
  choice: number | null;
  correct: number;
  option_tag: string | null;
  reason: string | null;
  time_ms: number;
  guess: number;
  created_at: string;
};

function now(): string {
  return new Date().toISOString();
}

export async function createSession(input: {
  studentId: string;
  classCode: string | null;
  language: Language;
  studyGroup: StudyGroup;
}): Promise<SessionRow> {
  const row: SessionRow = {
    id: crypto.randomUUID(),
    student_id: input.studentId,
    class_code: input.classCode,
    language: input.language,
    study_group: input.studyGroup,
    phase: "pretest",
    created_at: now(),
  };
  await run(
    named(
      `INSERT INTO sessions (id, student_id, class_code, language, study_group, phase, created_at)
       VALUES (@id, @student_id, @class_code, @language, @study_group, @phase, @created_at)`,
      row,
    ),
  );
  return row;
}

export async function getSession(id: string): Promise<SessionRow | null> {
  const rows = await all<SessionRow>("SELECT * FROM sessions WHERE id = ?", id);
  return rows[0] ?? null;
}

/** The newest session for a student ID that has finished the post-test (for the retention test). */
export async function latestSessionFor(studentId: string): Promise<SessionRow | null> {
  const rows = await all<SessionRow>(
    "SELECT * FROM sessions WHERE student_id = ? AND phase IN ('results', 'retention') ORDER BY created_at DESC LIMIT 1",
    studentId,
  );
  return rows[0] ?? null;
}

export async function setPhase(id: string, phase: Phase): Promise<void> {
  await run({ sql: "UPDATE sessions SET phase = ? WHERE id = ?", args: [phase, id] });
}

/** Save one answer. Revisiting a question replaces the earlier answer. */
export async function saveAnswer(input: {
  sessionId: string;
  studyGroup: StudyGroup;
  phase: TestPhase;
  qid: string;
  choice: number | null;
  correct: boolean;
  optionTag: string | null;
  reason: string;
  timeMs: number;
  guess: boolean;
}): Promise<void> {
  await run(
    named(
      `INSERT INTO answers
         (session_id, study_group, phase, qid, choice, correct, option_tag, reason, time_ms, guess, created_at)
       VALUES (@sessionId, @studyGroup, @phase, @qid, @choice, @correct, @optionTag, @reason, @timeMs, @guess, @createdAt)
       ON CONFLICT (session_id, phase, qid) DO UPDATE SET
         choice = excluded.choice,
         correct = excluded.correct,
         option_tag = excluded.option_tag,
         reason = excluded.reason,
         time_ms = excluded.time_ms,
         guess = excluded.guess,
         created_at = excluded.created_at`,
      {
        sessionId: input.sessionId,
        studyGroup: input.studyGroup,
        phase: input.phase,
        qid: input.qid,
        choice: input.choice,
        correct: input.correct ? 1 : 0,
        optionTag: input.optionTag,
        reason: input.reason,
        timeMs: input.timeMs,
        guess: input.guess ? 1 : 0,
        createdAt: now(),
      },
    ),
  );
}

export async function getAnswers(sessionId: string, phase: TestPhase): Promise<AnswerRow[]> {
  return all<AnswerRow>("SELECT * FROM answers WHERE session_id = ? AND phase = ? ORDER BY id", sessionId, phase);
}

export async function getDiagnoses(sessionId: string) {
  return all<{ code: string; evidence_count: number; status: string; evidence_json: string }>(
    "SELECT * FROM diagnoses WHERE session_id = ? ORDER BY evidence_count DESC",
    sessionId,
  );
}

export type TutoringEventRow = { code: string; role: string; message: string; created_at: string };

export async function getTutoringEvents(sessionId: string): Promise<TutoringEventRow[]> {
  return all<TutoringEventRow>("SELECT * FROM tutoring_events WHERE session_id = ? ORDER BY id", sessionId);
}

export type MasteryCheckRow = {
  code: string;
  q1_correct: number;
  q2_correct: number;
  explain_pass: number;
  mastered: number;
  explanation: string | null;
};

export async function getMasteryChecks(sessionId: string): Promise<MasteryCheckRow[]> {
  return all<MasteryCheckRow>("SELECT * FROM mastery_checks WHERE session_id = ? ORDER BY id", sessionId);
}

/** Record one LLM call: what it was for, how long it took, tokens, and whether it worked. */
export async function logLlmCall(input: {
  sessionId: string;
  studyGroup: StudyGroup | null;
  purpose: string;
  model: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  ok: boolean;
  errorCode: string | null;
}): Promise<void> {
  await run(
    named(
      `INSERT INTO llm_calls
         (session_id, study_group, purpose, model, latency_ms, input_tokens, output_tokens, ok, error_code, created_at)
       VALUES (@sessionId, @studyGroup, @purpose, @model, @latencyMs, @inputTokens, @outputTokens, @ok, @errorCode, @createdAt)`,
      {
        sessionId: input.sessionId,
        studyGroup: input.studyGroup,
        purpose: input.purpose,
        model: input.model,
        latencyMs: input.latencyMs,
        inputTokens: input.inputTokens,
        outputTokens: input.outputTokens,
        ok: input.ok ? 1 : 0,
        errorCode: input.errorCode,
        createdAt: now(),
      },
    ),
  );
}

export type DiagnosisRunRow = {
  session_id: string;
  used_ai: number;
  note: string | null;
  result_json: string;
  created_at: string;
};

export async function getDiagnosisRun(sessionId: string): Promise<DiagnosisRunRow | null> {
  const rows = await all<DiagnosisRunRow>("SELECT * FROM diagnosis_runs WHERE session_id = ?", sessionId);
  return rows[0] ?? null;
}

/**
 * Store one session's diagnosis: the full result for the page, plus one row per
 * misconception for the teacher view and the CSV log. Saving twice replaces the first.
 */
export async function saveDiagnosisRun(input: {
  sessionId: string;
  studyGroup: StudyGroup;
  usedAi: boolean;
  note: string | null;
  resultJson: string;
  codes: { code: string; evidenceCount: number; status: string; evidenceJson: string }[];
}): Promise<void> {
  const createdAt = now();
  await (await db()).batch([
    named(
      `INSERT INTO diagnosis_runs (session_id, study_group, used_ai, note, result_json, created_at)
       VALUES (@sessionId, @studyGroup, @usedAi, @note, @resultJson, @createdAt)
       ON CONFLICT (session_id) DO UPDATE SET
         used_ai = excluded.used_ai, note = excluded.note, result_json = excluded.result_json, created_at = excluded.created_at`,
      {
        sessionId: input.sessionId,
        studyGroup: input.studyGroup,
        usedAi: input.usedAi ? 1 : 0,
        note: input.note,
        resultJson: input.resultJson,
        createdAt,
      },
    ),
    { sql: "DELETE FROM diagnoses WHERE session_id = ?", args: [input.sessionId] },
    ...input.codes.map((row) =>
      named(
        `INSERT INTO diagnoses (session_id, study_group, code, evidence_count, status, evidence_json, created_at)
         VALUES (@sessionId, @studyGroup, @code, @evidenceCount, @status, @evidenceJson, @createdAt)`,
        {
          sessionId: input.sessionId,
          studyGroup: input.studyGroup,
          code: row.code,
          evidenceCount: row.evidenceCount,
          status: row.status,
          evidenceJson: row.evidenceJson,
          createdAt,
        },
      ),
    ),
  ]);
}

/* ---------- Tutoring ---------- */

/** One line of a tutoring conversation, or a marker such as a skipped idea or a generated check. */
export async function addTutoringEvent(input: {
  sessionId: string;
  studyGroup: StudyGroup;
  code: string;
  role: "student" | "tutor" | "check" | "skip" | "done";
  message: string;
}): Promise<void> {
  await run(
    named(
      `INSERT INTO tutoring_events (session_id, study_group, code, role, message, created_at)
       VALUES (@sessionId, @studyGroup, @code, @role, @message, @createdAt)`,
      { ...input, createdAt: now() },
    ),
  );
}

/** Save the mastery check for one idea. A retry replaces the earlier attempt. */
export async function saveMasteryCheck(input: {
  sessionId: string;
  studyGroup: StudyGroup;
  code: string;
  q1Correct: number;
  q2Correct: number;
  explainPass: boolean;
  mastered: boolean;
  explanation: string;
}): Promise<void> {
  await run(
    named(
      `INSERT INTO mastery_checks
         (session_id, study_group, code, q1_correct, q2_correct, explain_pass, mastered, explanation, created_at)
       VALUES (@sessionId, @studyGroup, @code, @q1Correct, @q2Correct, @explainPass, @mastered, @explanation, @createdAt)
       ON CONFLICT (session_id, code) DO UPDATE SET
         q1_correct = excluded.q1_correct, q2_correct = excluded.q2_correct, explain_pass = excluded.explain_pass,
         mastered = excluded.mastered, explanation = excluded.explanation, created_at = excluded.created_at`,
      {
        sessionId: input.sessionId,
        studyGroup: input.studyGroup,
        code: input.code,
        q1Correct: input.q1Correct,
        q2Correct: input.q2Correct,
        explainPass: input.explainPass ? 1 : 0,
        mastered: input.mastered ? 1 : 0,
        explanation: input.explanation,
        createdAt: now(),
      },
    ),
  );
}

/* ---------- Teacher view ---------- */

export async function allSessions(): Promise<SessionRow[]> {
  return all<SessionRow>("SELECT * FROM sessions ORDER BY created_at DESC");
}

export async function allAnswers(): Promise<AnswerRow[]> {
  return all<AnswerRow>("SELECT * FROM answers ORDER BY session_id, phase, id");
}

export async function allMasteryChecks(): Promise<(MasteryCheckRow & { session_id: string })[]> {
  return all<MasteryCheckRow & { session_id: string }>("SELECT * FROM mastery_checks");
}

export type LlmCallRow = {
  session_id: string;
  purpose: string;
  model: string;
  latency_ms: number;
  ok: number;
  error_code: string | null;
};

export async function allLlmCalls(): Promise<LlmCallRow[]> {
  return all<LlmCallRow>("SELECT session_id, purpose, model, latency_ms, ok, error_code FROM llm_calls");
}
