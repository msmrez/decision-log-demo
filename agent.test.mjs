// The network, the model and the recording are faked: no test asks a model or records anything.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { check, run, sha256, slotOf } from "./agent.mjs";

const at = (iso) => new Date(iso);
function world() {
  const dir = mkdtempSync(join(tmpdir(), "decision-log-"));
  const w = { dir, asked: [], posted: [], failPost: false, call: "hold" };
  w.deps = {
    dir, log: () => {},
    prices: async () => ({ btc: { price_usd: 47000 }, bsv: { price_usd: 14 } }),
    decide: async (asset, data, history) => { w.asked.push({ asset, history }); return { model: "fake", call: w.call, reason: "because" }; },
    post: async (slot, items) => { if (w.failPost) throw new Error("down"); w.posted.push({ slot, items }); return { batch_id: `b-${slot}`, size: items.length }; },
    pack: async (stream) => JSON.stringify({ receipts: w.posted.flatMap((p) => p.items).filter((i) => i.stream_id === stream).map((i, n) => ({ record: { file_hash: i.file_hash, sequence: n + 1 } })) }),
  };
  return w;
}

test("a slot is six hours wide, in UTC", () => {
  assert.equal(slotOf(at("2026-12-08T05:59:59Z")), "2026-12-08T00Z");
  assert.equal(slotOf(at("2026-12-08T06:00:00Z")), "2026-12-08T06Z");
  assert.equal(slotOf(at("2026-12-08T23:10:00Z")), "2026-12-08T18Z");
});

test("one run asks once per asset and records four fingerprints in two streams", async () => {
  const w = world();
  await run({ ...w.deps, now: at("2026-12-08T06:20:00Z") });
  assert.deepEqual(w.asked.map((a) => a.asset), ["btc", "bsv"]);
  assert.equal(w.posted.length, 1);
  assert.deepEqual(w.posted[0].items.map((i) => i.stream_id), ["btc-usd-calls", "btc-usd-calls", "bsv-usd-calls", "bsv-usd-calls"]);
  const decision = readFileSync(join(w.dir, "btc", "2026-12-08T06Z.decision.json"), "utf8");
  assert.equal(w.posted[0].items[1].file_hash, sha256(decision));
  assert.equal(JSON.parse(decision).data_sha256, w.posted[0].items[0].file_hash);
  assert.match(JSON.parse(decision).instructions, /not advice/); // the commands are in the log, with the code that ran
  assert.equal(JSON.parse(decision).code_sha256, sha256(readFileSync(new URL("./agent.mjs", import.meta.url), "utf8")));
  assert.deepEqual(check(w.dir), []);
});

test("a second run in the same slot never asks the model again and never records twice", async () => {
  const w = world();
  await run({ ...w.deps, now: at("2026-12-08T06:20:00Z") });
  w.call = "sell"; // a different answer would be on offer now
  await run({ ...w.deps, now: at("2026-12-08T09:00:00Z") });
  assert.equal(w.asked.length, 2);
  assert.equal(w.posted.length, 1);
  assert.equal(JSON.parse(readFileSync(join(w.dir, "btc", "2026-12-08T06Z.decision.json"), "utf8")).call, "hold");
});

test("a slot that could not be recorded keeps its answer and is recorded first by the next run", async () => {
  const w = world();
  w.failPost = true;
  await assert.rejects(run({ ...w.deps, now: at("2026-12-08T06:20:00Z") }));
  w.failPost = false; w.call = "buy";
  await run({ ...w.deps, now: at("2026-12-08T12:20:00Z") });
  assert.deepEqual(w.posted.map((p) => p.slot), ["2026-12-08T06Z", "2026-12-08T12Z"]);
  assert.equal(w.asked.length, 4); // 06Z was not asked again
  assert.deepEqual(w.asked[2].history.map((h) => h.call), ["hold"]); // the model sees its earlier call
  assert.deepEqual(check(w.dir), []);
});

test("a model call that fails is written down as the slot's result", async () => {
  const w = world();
  w.deps.decide = async () => { throw new Error("overloaded"); };
  await run({ ...w.deps, now: at("2026-12-08T06:20:00Z") });
  const d = JSON.parse(readFileSync(join(w.dir, "bsv", "2026-12-08T06Z.decision.json"), "utf8"));
  assert.equal(d.call, null);
  assert.equal(d.error, "overloaded");
  assert.equal(w.posted[0].items.length, 4);
});

test("no price means nothing is written or recorded for that slot", async () => {
  const w = world();
  w.deps.prices = async () => { throw new Error("price source answered 503"); };
  await assert.rejects(run({ ...w.deps, now: at("2026-12-08T06:20:00Z") }));
  assert.deepEqual(readdirSync(w.dir), []);
  assert.equal(w.posted.length, 0);
});

test("check catches a file changed after it was recorded", async () => {
  const w = world();
  await run({ ...w.deps, now: at("2026-12-08T06:20:00Z") });
  const path = join(w.dir, "btc", "2026-12-08T06Z.decision.json");
  writeFileSync(path, readFileSync(path, "utf8").replace('"hold"', '"buy"'));
  assert.equal(check(w.dir).length, 1);
  assert.match(check(w.dir)[0], /does not match record 2/);
});

test("a run cut short after one asset records only the finished asset, and check stays clean", async () => {
  const w = world();
  let n = 0;
  w.deps.decide = async () => { if (++n === 2) await new Promise(() => {}); return { model: "fake", call: "hold", reason: "r" }; };
  const cut = run({ ...w.deps, now: at("2026-12-08T06:20:00Z") }); // never ends: stands for a killed job
  await new Promise((r) => setTimeout(r, 50));
  void cut;
  w.deps.decide = async () => ({ model: "fake", call: "buy", reason: "r" });
  await run({ ...w.deps, now: at("2026-12-08T12:20:00Z") });
  assert.deepEqual(w.posted.map((p) => [p.slot, p.items.length]), [["2026-12-08T06Z", 2], ["2026-12-08T12Z", 4]]);
  assert.deepEqual(check(w.dir), []);
});

test("a slot the service refuses as a conflict is marked and does not block later slots", async () => {
  const w = world();
  const post = w.deps.post;
  w.deps.post = async (slot, items) => (slot === "2026-12-08T06Z" ? { conflict: true, detail: "other body" } : post(slot, items));
  await run({ ...w.deps, now: at("2026-12-08T06:20:00Z") });
  await run({ ...w.deps, now: at("2026-12-08T12:20:00Z") });
  assert.deepEqual(w.posted.map((p) => p.slot), ["2026-12-08T12Z"]);
  assert.deepEqual(check(w.dir), []);
});

test("check matches by record number when the pack no longer holds the oldest records", async () => {
  const w = world();
  await run({ ...w.deps, now: at("2026-12-08T06:20:00Z") });
  await run({ ...w.deps, now: at("2026-12-08T12:20:00Z") });
  const full = w.deps.pack;
  for (const asset of ["btc", "bsv"]) {
    const p = JSON.parse(await full(`${asset}-usd-calls`));
    writeFileSync(join(w.dir, `${asset}.pack.json`), JSON.stringify({ receipts: p.receipts.slice(2) }));
  }
  assert.deepEqual(check(w.dir), []);
});

test("the summary lists each call with its record number, and marks a slot that was not recorded", async () => {
  const { summary } = await import("./agent.mjs");
  const w = world();
  await run({ ...w.deps, now: at("2026-12-08T06:20:00Z") });
  w.failPost = true;
  await assert.rejects(run({ ...w.deps, now: at("2026-12-08T12:20:00Z") }));
  const s = summary(w.dir);
  assert.deepEqual(s.assets.btc.calls.map((c) => [c.slot, c.call, c.price_usd, c.sequence]), [["2026-12-08T06Z", "hold", 47000, 2], ["2026-12-08T12Z", "hold", 47000, null]]);
  assert.equal(s.updated, "2026-12-08T12:20:00.000Z");
});
