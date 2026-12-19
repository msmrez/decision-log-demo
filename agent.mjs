// An AI agent that makes a market call every half hour and keeps a log in which a later change shows.
// Each run: read a public price, ask the model for buy/hold/sell with a reason, save both as files,
// then record the files' fingerprints (SHA-256) at timestamped.io, one ordered stream per asset.
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ASSETS = {
  btc: { id: "bitcoin", name: "Bitcoin (BTC)", stream: "btc-usd-calls" },
  eth: { id: "ethereum", name: "Ethereum (ETH)", stream: "eth-usd-calls" },
};
// A log that was stopped. It gets no new calls. Its files and records stay: they are still checked, shown and published.
export const ENDED = {
  bsv: { name: "Bitcoin SV (BSV)", stream: "bsv-usd-calls", ended: "2026-12-08" },
};
export const LOGS = { ...ASSETS, ...ENDED };
const API = "https://timestamped.io/api/v1";
const PRICE_URL = "https://api.coingecko.com/api/v3/simple/price?vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true&ids=" +
  Object.values(ASSETS).map((a) => a.id).join(",");
export const MODEL = "claude-opus-5-5";
export const SYSTEM =
  "You keep a public demonstration log of market calls. You get the latest price of one asset and your own earlier calls. " +
  "Answer with one call for a hypothetical position (buy, hold or sell) and your reason in at most two plain sentences. " +
  "Nothing is traded and this is not advice: the log exists to show that a record of decisions cannot be changed afterwards.";
const ANSWER = {
  type: "object", additionalProperties: false, required: ["call", "reason"],
  properties: { call: { type: "string", enum: ["buy", "hold", "sell"] }, reason: { type: "string" } },
};

export const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
/** The fingerprint of this very file: each call names the code that made it, so a changed agent shows in the log. */
const CODE_SHA256 = sha256(readFileSync(fileURLToPath(import.meta.url), "utf8"));
/** The half-hour slot a moment falls in, e.g. 2026-12-08T1230Z. One call per asset per slot, ever. */
export const slotOf = (now) => `${now.toISOString().slice(0, 13)}${now.getUTCMinutes() < 30 ? "00" : "30"}Z`;
/** Time order of slot names. The log's first slots were six hours wide and are named by the hour alone (2026-12-08T06Z). */
const inTime = (a, b) => (a.length === 14 ? `${a.slice(0, 13)}00Z` : a).localeCompare(b.length === 14 ? `${b.slice(0, 13)}00Z` : b);
const file = (dir, asset, slot, kind) => join(dir, asset, `${slot}.${kind}.json`);
const slotsOf = (dir, asset, kind) => (existsSync(join(dir, asset)) ? readdirSync(join(dir, asset)) : [])
  .filter((f) => f.endsWith(`.${kind}.json`)).map((f) => f.split(".")[0]).sort(inTime);
/**
 * From this half hour on, a record also says what its content is (the format's field `content_kind`): the price
 * data as the agent got it, or text a model wrote. Earlier half hours keep the labels they were recorded with,
 * so a late record of one of them is the same request as its first try.
 */
export const LABELLED_FROM = "2026-12-19T2000Z";
/**
 * Records of a log that are not calls: a scope or gap document (section 10.20 of the format), in which the log's
 * owner says what the log records and when it did not. Each is kept as <asset>/documents/<record number>.<kind>.json,
 * so its place in the log is known and file n of the calls is still found.
 */
const DOCUMENT = /^([0-9]+)\.(scope|gap)\.json$/;
/**
 * A document counts only with the service's receipt beside it, for the record number in its name: a file merely
 * put in the folder is not a record. Whether the document still is the file that was recorded is for check(),
 * which compares it with the pack.
 */
function receiptFits(path, sequence) {
  try {
    return JSON.parse(readFileSync(path.replace(/\.json$/, ".receipt.json"), "utf8")).record.sequence === sequence;
  } catch {
    return false;
  }
}
export const documentsOf = (dir, asset) => (existsSync(join(dir, asset, "documents")) ? readdirSync(join(dir, asset, "documents")) : [])
  .map((name) => DOCUMENT.exec(name)).filter(Boolean)
  .map((m) => ({ sequence: Number(m[1]), kind: m[2], file: `${asset}/documents/${m[0]}`, path: join(dir, asset, "documents", m[0]) }))
  .filter((d) => receiptFits(d.path, d.sequence))
  .sort((a, b) => a.sequence - b.sequence);

/** Write a file that must never change: whole or not at all (a full disk leaves no half file), and never over an existing one. */
function writeOnce(path, text) {
  writeFileSync(`${path}.tmp`, text);
  try { linkSync(`${path}.tmp`, path); } finally { unlinkSync(`${path}.tmp`); } // link fails if the file exists
}

/** The key from the environment, or from a systemd credential file of that name. */
function secret(env, credential) {
  if (process.env[env]) return process.env[env];
  const dir = process.env.CREDENTIALS_DIRECTORY;
  return dir && existsSync(join(dir, credential)) ? readFileSync(join(dir, credential), "utf8").trim() : null;
}

async function fetchPrices() {
  const res = await fetch(PRICE_URL, { headers: { Accept: "application/json", "User-Agent": "decision-log-demo" }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`price source answered ${res.status}`);
  const body = await res.json();
  return Object.fromEntries(Object.entries(ASSETS).map(([asset, a]) => {
    const p = body[a.id];
    if (typeof p?.usd !== "number") throw new Error(`no price for ${a.id}`);
    return [asset, { price_usd: p.usd, change_24h_percent: p.usd_24h_change ?? null, source_updated_at: p.last_updated_at ? new Date(p.last_updated_at * 1000).toISOString() : null }];
  }));
}

/** One model call. Whatever comes back is the slot's result, a refusal or an unreadable answer included. */
async function askModel(asset, data, history) {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  // Short limits: the whole run must end well inside the job's seven minutes, or a kill leaves a slot half made.
  const client = new Anthropic({ apiKey: secret("ANTHROPIC_API_KEY", "model"), timeout: 60_000, maxRetries: 1 });
  const question = JSON.stringify({ asset: ASSETS[asset].name, latest: data, your_earlier_calls: history });
  const res = await client.beta.messages.create({
    model: MODEL, max_tokens: 16000, system: SYSTEM,
    betas: ["server-side-fallback-2026-07-01"], fallbacks: "default", // if the model declines, another model answers; `model` below says which
    output_config: { effort: "low", format: { type: "json_schema", schema: ANSWER } },
    messages: [{ role: "user", content: question }],
  });
  const text = res.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  let answer = {};
  try { answer = JSON.parse(text); } catch { /* recorded below as no call */ }
  const ok = res.stop_reason === "end_turn" && ANSWER.properties.call.enum.includes(answer.call);
  return { model: res.model, question, stop_reason: res.stop_reason, call: ok ? answer.call : null, reason: ok ? answer.reason : null, ...(ok ? {} : { raw_answer: text }) };
}

async function postBatch(slot, items) {
  const headers = { Authorization: `Bearer ${secret("TIMESTAMPED_API_KEY", "timestamped")}`, "Content-Type": "application/json", "User-Agent": "decision-log-demo" };
  const res = await fetch(`${API}/timestamp/batch`, {
    method: "POST", signal: AbortSignal.timeout(30_000),
    headers: { ...headers, "Idempotency-Key": `decision-log-${slot}` }, body: JSON.stringify({ method: "merkle", items }),
  });
  const body = await res.json().catch(() => null);
  // 409: this slot was recorded before with other files (the log folder was lost and made again). It can never be recorded.
  if (res.status === 409) return { conflict: true, detail: body?.detail ?? null };
  if (res.status !== 202) throw new Error(`recording ${slot} failed (${res.status}): ${JSON.stringify(body?.detail ?? body)}`);
  if (body.state === "failed") { // a repeat of a request whose anchor could not be started: start it again
    await fetch(`${API}/timestamp/batch/${body.batch_id}/reanchor`, { method: "POST", headers, signal: AbortSignal.timeout(30_000) }).catch(() => null);
  }
  return body;
}

async function fetchPack(stream) {
  const res = await fetch(`${API}/streams/${stream}/evidence`, { headers: { Authorization: `Bearer ${secret("TIMESTAMPED_API_KEY", "timestamped")}`, "User-Agent": "decision-log-demo" }, signal: AbortSignal.timeout(10_000) }); // short: the call that follows must not run out of time
  return res.ok ? res.text() : null;
}

/**
 * One run. The order is what makes the log honest:
 * 1. a slot's files are written once (flag wx) BEFORE anything is recorded, and never written again,
 *    so a second run in the same slot cannot ask the model again and keep the answer it likes better;
 * 2. slots are recorded oldest first and recording stops at the first failure, so stream order is time order.
 */
export async function run({ dir, now = new Date(), prices = fetchPrices, decide = askModel, post = postBatch, pack = fetchPack, log = console.log }) {
  // The packs are saved first, before this run adds records: they then end with the previous run's records,
  // which have had half an hour to reach a block, so a pack normally checks as VALID and not as UNCONFIRMED.
  for (const [asset, a] of Object.entries(LOGS)) {
    const text = await pack(a.stream).catch(() => null); // a convenience copy; the next run fetches it again
    if (text) writeFileSync(join(dir, `${asset}.pack.json`), text);
  }

  const slot = slotOf(now);
  // A slot that has its marker is closed: its one batch was sent. Nothing more is asked in it, or a coin added
  // to the agent in that half hour would get files that no batch ever records.
  const todo = existsSync(join(dir, `${slot}.batch.json`)) ? [] : Object.keys(ASSETS).filter((asset) => !existsSync(file(dir, asset, slot, "decision")));
  if (todo.length) {
    const seen = await prices();
    for (const asset of todo) {
      mkdirSync(join(dir, asset), { recursive: true });
      const dataPath = file(dir, asset, slot, "data");
      if (!existsSync(dataPath)) {
        writeOnce(dataPath, JSON.stringify({ asset, slot, fetched_at: now.toISOString(), source: "CoinGecko public API", ...seen[asset] }, null, 2));
      }
      const dataText = readFileSync(dataPath, "utf8");
      const history = slotsOf(dir, asset, "decision").slice(-8).map((s) => {
        const d = JSON.parse(readFileSync(file(dir, asset, s, "decision"), "utf8"));
        return { slot: s, call: d.call, price_usd: JSON.parse(readFileSync(file(dir, asset, s, "data"), "utf8")).price_usd };
      });
      let answer;
      try {
        answer = await decide(asset, JSON.parse(dataText), history);
      } catch (e) {
        answer = { model: MODEL, call: null, reason: null, error: String(e?.message ?? e) }; // a failed call is the slot's result too
      }
      // The standing instructions and the code's fingerprint go into every call: the log holds the commands, not only the answers.
      writeOnce(file(dir, asset, slot, "decision"), JSON.stringify({ asset, slot, data_sha256: sha256(dataText), instructions: SYSTEM, code_sha256: CODE_SHA256, ...answer }, null, 2));
      log(`${slot} ${asset}: ${answer.call ?? "no call"}`);
    }
  }

  // Every log, a stopped one included: a call of its last run that could not be recorded then is still recorded now.
  const slots = [...new Set(Object.keys(LOGS).flatMap((asset) => slotsOf(dir, asset, "decision")))].sort(inTime);
  for (const s of slots) {
    const marker = join(dir, `${s}.batch.json`);
    if (existsSync(marker)) continue;
    // Only assets whose call was made: a run cut short may leave a price file without one, and that is never recorded.
    const items = Object.entries(LOGS).filter(([asset]) => existsSync(file(dir, asset, s, "decision"))).flatMap(([asset, a]) => ["data", "decision"].map((kind) => ({
      file_hash: sha256(readFileSync(file(dir, asset, s, kind), "utf8")), stream_id: a.stream,
      metadata: { agent_id: "decision-log-demo", action_type: kind === "data" ? "observe" : "decide",
        ...(inTime(s, LABELLED_FROM) >= 0 ? { content_kind: kind === "data" ? "received" : "generated" } : {}) },
    })));
    const batch = await post(s, items); // throws on failure: later slots wait for the next run
    writeFileSync(marker, JSON.stringify(batch.conflict ? { not_recorded: batch.detail ?? "conflict" } : { batch_id: batch.batch_id, size: batch.size }, null, 2));
    log(batch.conflict ? `${s}: NOT recorded, the service already holds other files for this slot` : `${s}: recorded ${items.length} files, batch ${batch.batch_id}`);
  }

}

async function postDocument(hash, item) {
  const res = await fetch(`${API}/timestamp/batch`, {
    method: "POST", signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Bearer ${secret("TIMESTAMPED_API_KEY", "timestamped")}`, "Content-Type": "application/json", "User-Agent": "decision-log-demo",
      "Idempotency-Key": `decision-log-document-${hash}` }, // the same document sent again is the same record
    body: JSON.stringify({ method: "merkle", items: [item] }),
  });
  const body = await res.json().catch(() => null);
  if (res.status !== 202) throw new Error(`recording the document failed (${res.status}): ${JSON.stringify(body?.detail ?? body)}`);
  return body;
}

/**
 * Records a scope or gap document in a log and keeps it under its record number. The document is written, and
 * signed when it is signed, outside this agent, which holds no signing key: `signer` is handed in ready.
 * Run it between two runs of the agent, never during one, and only when this code is the agent that runs: a
 * summary made by code that does not know of documents counts every later call at a wrong number.
 * Running it again with the same document and signer makes no second record. It fetches the receipt again, so
 * run it once more when the record is in a block: the receipt kept beside the document then names its transaction.
 */
export async function recordDocument({ dir, asset, kind, text, signer = null, post = postDocument, log = console.log }) {
  if (!ASSETS[asset]) throw new Error(`${asset} is not a log that still takes records`);
  if (kind !== "scope" && kind !== "gap") throw new Error("the kind is scope or gap");
  const document = JSON.parse(text);
  if (document.format !== `timestamped.io/log-${kind}` || document.stream_id !== ASSETS[asset].stream) {
    throw new Error(`this is not a ${kind} document for the log ${ASSETS[asset].stream}. Nothing was recorded.`);
  }
  if (!slotsOf(dir, asset, "decision").length) throw new Error(`${dir} is not the agent's folder: it holds no calls of this log. Nothing was recorded.`);
  const hash = sha256(text);
  const batch = await post(hash, { file_hash: hash, stream_id: ASSETS[asset].stream,
    metadata: { agent_id: "decision-log-demo", action_type: `log_${kind}` }, ...(signer ? { signer } : {}) });
  const receipt = batch?.records?.[0]?.receipt;
  if (receipt?.record?.file_hash !== hash || receipt.record.stream_id !== ASSETS[asset].stream || !Number.isInteger(receipt.record.sequence)) {
    throw new Error("the service's answer is not a receipt for this document in this log. Send the same document again.");
  }
  const folder = join(dir, asset, "documents");
  const path = join(folder, `${receipt.record.sequence}.${kind}.json`);
  mkdirSync(folder, { recursive: true });
  if (!existsSync(path)) writeOnce(path, text);
  else if (readFileSync(path, "utf8") !== text) throw new Error(`${path} holds another document. Nothing was changed.`);
  writeFileSync(`${path.slice(0, -5)}.receipt.json.tmp`, JSON.stringify(receipt, null, 2));
  renameSync(`${path.slice(0, -5)}.receipt.json.tmp`, `${path.slice(0, -5)}.receipt.json`); // the newest receipt replaces the one from the moment of recording
  log(`${asset}: the ${kind} document is record No. ${receipt.record.sequence}${receipt.anchor?.txid ? "" : ", not sent to a block yet: run this again later for its final receipt"}`);
  return receipt.record.sequence;
}

/** Compare every saved file with the fingerprint in the evidence pack, in stream order. Returns the problems found. */
export function check(dir) {
  const problems = [];
  for (const asset of Object.keys(LOGS)) {
    const packPath = join(dir, `${asset}.pack.json`);
    if (!existsSync(packPath)) { problems.push(`${asset}: no evidence pack yet`); continue; }
    const receipts = JSON.parse(readFileSync(packPath, "utf8")).receipts;
    const recordedSlot = (s) => { const m = join(dir, `${s}.batch.json`); return existsSync(m) && Boolean(JSON.parse(readFileSync(m, "utf8")).batch_id); };
    const files = slotsOf(dir, asset, "decision").filter(recordedSlot).flatMap((s) => ["data", "decision"].map((kind) => file(dir, asset, s, kind)));
    // File n of the calls is record n of the stream, counted without the log's scope and gap documents, which are
    // kept under their own record numbers. A pack holds the last 1,000 records, so match by number, not by position.
    const documents = documentsOf(dir, asset);
    const held = files.length + documents.length;
    const last = receipts.length ? receipts[receipts.length - 1].record.sequence : 0;
    // The newest run's two files are not in the pack yet (it is saved before a run records). More than two runs is a problem.
    if (held < last) problems.push(`${asset}: ${held} files here, but the pack ends at record ${last}`);
    if (held > last + 4) problems.push(`${asset}: the pack ends at record ${last}, but ${held} files are recorded here. Fetch the pack again`);
    for (const { record } of receipts) {
      const document = documents.find((d) => d.sequence === record.sequence);
      const path = document ? document.path : files[record.sequence - 1 - documents.filter((d) => d.sequence < record.sequence).length];
      if (path && sha256(readFileSync(path, "utf8")) !== record.file_hash) problems.push(`${path} does not match record ${record.sequence} of the stream`);
    }
  }
  return problems;
}

/** The log as one object for people to read: every call with its price, the model's stated reason and its record. */
export function summary(dir) {
  const out = { updated: null, assets: {} };
  for (const [asset, a] of Object.entries(LOGS)) {
    const packPath = join(dir, `${asset}.pack.json`);
    const pack = existsSync(packPath) ? JSON.parse(readFileSync(packPath, "utf8")) : { receipts: [], evidence: {} };
    const bySequence = new Map(pack.receipts.map((r) => [r.record.sequence, r]));
    const documents = documentsOf(dir, asset);
    const taken = new Set(documents.map((d) => d.sequence)); // record numbers that hold a scope or gap document, not a call
    let recorded = 0;
    const next = () => { do { recorded += 1; } while (taken.has(recorded)); return recorded; };
    const calls = slotsOf(dir, asset, "decision").map((slot) => {
      const data = JSON.parse(readFileSync(file(dir, asset, slot, "data"), "utf8"));
      const d = JSON.parse(readFileSync(file(dir, asset, slot, "decision"), "utf8"));
      const marker = join(dir, `${slot}.batch.json`);
      const isRecorded = existsSync(marker) && Boolean(JSON.parse(readFileSync(marker, "utf8")).batch_id);
      const sequence = isRecorded ? (next(), next()) : null; // the call is the second of the slot's two records
      const txid = bySequence.get(sequence)?.anchor?.txid ?? null;
      if (!out.updated || data.fetched_at > out.updated) out.updated = data.fetched_at;
      return { slot, at: data.fetched_at, price_usd: data.price_usd, change_24h_percent: data.change_24h_percent ?? null,
        call: d.call, reason: d.reason, model: d.model, instructions: d.instructions ?? null, question: d.question ?? null,
        sequence, txid, in_block: Boolean(txid && pack.evidence?.[txid]) };
    });
    if (a.ended && !calls.length) continue; // a stopped log that never had a call here is not listed
    out.assets[asset] = { name: a.name, stream: a.stream, ...(a.ended ? { ended: a.ended } : {}), calls,
      ...(documents.length ? { documents: documents.map(({ sequence, kind, file }) => ({ sequence, kind, file })) } : {}) };
  }
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const dir = process.env.DECISION_LOG_DIR ?? "log";
  const command = process.argv[2];
  if (command === "run") {
    if (!secret("TIMESTAMPED_API_KEY", "timestamped") || !secret("ANTHROPIC_API_KEY", "model")) {
      console.error("Set TIMESTAMPED_API_KEY and ANTHROPIC_API_KEY first. Nothing was asked or recorded.");
      process.exit(2);
    }
    await run({ dir }).catch((e) => { console.error(String(e?.message ?? e)); process.exit(1); });
  } else if (command === "document") {
    // node agent.mjs document <btc|eth> <scope|gap> <the document> [<its signer object, as JSON>]
    const [asset, kind, path, signerPath] = process.argv.slice(3);
    // The folder is named, never guessed: a document kept in another folder than the agent's own would be a record the agent's counts do not know.
    if (!asset || !kind || !path || !secret("TIMESTAMPED_API_KEY", "timestamped") || !process.env.DECISION_LOG_DIR) {
      console.error("Usage: node agent.mjs document <btc|eth> <scope|gap> <file> [<signer file>], with TIMESTAMPED_API_KEY and DECISION_LOG_DIR set. Nothing was recorded.");
      process.exit(2);
    }
    await recordDocument({ dir, asset, kind, text: readFileSync(path, "utf8"), signer: signerPath ? JSON.parse(readFileSync(signerPath, "utf8")) : null })
      .catch((e) => { console.error(String(e?.message ?? e)); process.exit(1); });
  } else if (command === "check") {
    const problems = check(dir);
    console.log(problems.length ? problems.join("\n") : "Every file matches its record.");
    process.exit(problems.length ? 1 : 0);
  } else {
    console.error("Usage: node agent.mjs run | check | document");
    process.exit(2);
  }
}
