// The network, the model and the recording are faked: no test asks a model or records anything.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { check, run, sha256, slotOf, summary } from "./agent.mjs";

const at = (iso) => new Date(iso);
function world() {
  const dir = mkdtempSync(join(tmpdir(), "decision-log-"));
  const w = { dir, asked: [], posted: [], failPost: false, call: "hold" };
  w.deps = {
    dir, log: () => {},
    prices: async () => ({ btc: { price_usd: 47000 }, eth: { price_usd: 1400 } }),
    decide: async (asset, data, history) => { w.asked.push({ asset, history }); return { model: "fake", call: w.call, reason: "because" }; },
    post: async (slot, items) => { if (w.failPost) throw new Error("down"); w.posted.push({ slot, items }); return { batch_id: `b-${slot}`, size: items.length }; },
    pack: async (stream) => JSON.stringify({ receipts: w.posted.flatMap((p) => p.items).filter((i) => i.stream_id === stream).map((i, n) => ({ record: { file_hash: i.file_hash, sequence: n + 1 } })) }),
  };
  return w;
}

/** A later run saves the packs again; in the same slot it asks and records nothing. */
const refresh = (w, iso) => run({ ...w.deps, now: at(iso) });

test("a slot is half an hour wide, in UTC", () => {
  assert.equal(slotOf(at("2026-12-08T05:59:59Z")), "2026-12-08T0530Z");
  assert.equal(slotOf(at("2026-12-08T06:00:00Z")), "2026-12-08T0600Z");
  assert.equal(slotOf(at("2026-12-08T23:50:00Z")), "2026-12-08T2330Z");
});

test("the first slots, named by the hour alone, keep their place in time", async () => {
  const w = world();
  for (const asset of ["btc", "eth"]) { // two calls from when a slot was six hours wide
    mkdirSync(join(w.dir, asset));
    for (const [slot, price] of [["2026-12-08T06Z", 1], ["2026-12-08T12Z", 2]]) {
      writeFileSync(join(w.dir, asset, `${slot}.data.json`), JSON.stringify({ price_usd: price, fetched_at: `${slot.slice(0, 13)}:20:00.000Z` }));
      writeFileSync(join(w.dir, asset, `${slot}.decision.json`), JSON.stringify({ call: "hold", reason: "r" }));
    }
  }
  await run({ ...w.deps, now: at("2026-12-08T12:50:00Z") }); // 12:30 slot: its name sorts before "T12Z" as plain text
  assert.deepEqual(w.posted.map((p) => p.slot), ["2026-12-08T06Z", "2026-12-08T12Z", "2026-12-08T1230Z"]);
  assert.deepEqual(w.asked[0].history.map((h) => h.price_usd), [1, 2]);
  assert.match(check(w.dir)[0], /Fetch the pack again/); // three slots recorded since the pack was saved
  await refresh(w, "2026-12-08T12:55:00Z");
  assert.deepEqual(check(w.dir), []);
});

test("one run asks once per asset and records four fingerprints in two streams", async () => {
  const w = world();
  await run({ ...w.deps, now: at("2026-12-08T06:20:00Z") });
  assert.deepEqual(w.asked.map((a) => a.asset), ["btc", "eth"]);
  assert.equal(w.posted.length, 1);
  assert.deepEqual(w.posted[0].items.map((i) => i.stream_id), ["btc-usd-calls", "btc-usd-calls", "eth-usd-calls", "eth-usd-calls"]);
  const decision = readFileSync(join(w.dir, "btc", "2026-12-08T0600Z.decision.json"), "utf8");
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
  await run({ ...w.deps, now: at("2026-12-08T06:29:00Z") });
  assert.equal(w.asked.length, 2);
  assert.equal(w.posted.length, 1);
  assert.equal(JSON.parse(readFileSync(join(w.dir, "btc", "2026-12-08T0600Z.decision.json"), "utf8")).call, "hold");
});

test("a slot that could not be recorded keeps its answer and is recorded first by the next run", async () => {
  const w = world();
  w.failPost = true;
  await assert.rejects(run({ ...w.deps, now: at("2026-12-08T06:20:00Z") }));
  w.failPost = false; w.call = "buy";
  await run({ ...w.deps, now: at("2026-12-08T12:20:00Z") });
  assert.deepEqual(w.posted.map((p) => p.slot), ["2026-12-08T0600Z", "2026-12-08T1200Z"]);
  assert.equal(w.asked.length, 4); // 06Z was not asked again
  assert.deepEqual(w.asked[2].history.map((h) => h.call), ["hold"]); // the model sees its earlier call
  assert.deepEqual(check(w.dir), []);
});

test("a model call that fails is written down as the slot's result", async () => {
  const w = world();
  w.deps.decide = async () => { throw new Error("overloaded"); };
  await run({ ...w.deps, now: at("2026-12-08T06:20:00Z") });
  const d = JSON.parse(readFileSync(join(w.dir, "eth", "2026-12-08T0600Z.decision.json"), "utf8"));
  assert.equal(d.call, null);
  assert.equal(d.error, "overloaded");
  assert.equal(w.posted[0].items.length, 4);
});

test("no price means nothing is written or recorded for that slot", async () => {
  const w = world();
  w.deps.prices = async () => { throw new Error("price source answered 503"); };
  await assert.rejects(run({ ...w.deps, now: at("2026-12-08T06:20:00Z") }));
  assert.deepEqual(readdirSync(w.dir).filter((f) => !f.endsWith(".pack.json")), []);
  assert.equal(w.posted.length, 0);
});

test("check catches a file changed after it was recorded", async () => {
  const w = world();
  await run({ ...w.deps, now: at("2026-12-08T06:20:00Z") });
  await refresh(w, "2026-12-08T06:25:00Z"); // the pack now holds the slot's records
  const path = join(w.dir, "btc", "2026-12-08T0600Z.decision.json");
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
  assert.deepEqual(w.posted.map((p) => [p.slot, p.items.length]), [["2026-12-08T0600Z", 2], ["2026-12-08T1200Z", 4]]);
  assert.deepEqual(check(w.dir), []);
});

test("a slot the service refuses as a conflict is marked and does not block later slots", async () => {
  const w = world();
  const post = w.deps.post;
  w.deps.post = async (slot, items) => (slot === "2026-12-08T0600Z" ? { conflict: true, detail: "other body" } : post(slot, items));
  await run({ ...w.deps, now: at("2026-12-08T06:20:00Z") });
  await run({ ...w.deps, now: at("2026-12-08T12:20:00Z") });
  assert.deepEqual(w.posted.map((p) => p.slot), ["2026-12-08T1200Z"]);
  assert.deepEqual(check(w.dir), []);
});

test("check matches by record number when the pack no longer holds the oldest records", async () => {
  const w = world();
  await run({ ...w.deps, now: at("2026-12-08T06:20:00Z") });
  await run({ ...w.deps, now: at("2026-12-08T12:20:00Z") });
  const full = w.deps.pack;
  for (const asset of ["btc", "eth"]) {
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
  assert.deepEqual(s.assets.btc.calls.map((c) => [c.slot, c.call, c.price_usd, c.sequence]), [["2026-12-08T0600Z", "hold", 47000, 2], ["2026-12-08T1200Z", "hold", 47000, null]]);
  assert.equal(s.updated, "2026-12-08T12:20:00.000Z");
});

test("a stopped log gets no new calls, and its files are still recorded, checked and listed", async () => {
  const w = world();
  // Two calls of the stopped log from before: one recorded, one whose run could not record it.
  mkdirSync(join(w.dir, "bsv"));
  const old = (slot) => {
    writeFileSync(join(w.dir, "bsv", `${slot}.data.json`), JSON.stringify({ asset: "bsv", slot, fetched_at: `2026-12-08T${slot.slice(11, 13)}:${slot.slice(13, 15)}:10.000Z`, price_usd: 14 }));
    writeFileSync(join(w.dir, "bsv", `${slot}.decision.json`), JSON.stringify({ asset: "bsv", slot, call: "hold", reason: "because", model: "fake" }));
  };
  old("2026-12-08T1500Z"); old("2026-12-08T1530Z");
  const item = (slot, kind) => ({ file_hash: sha256(readFileSync(join(w.dir, "bsv", `${slot}.${kind}.json`), "utf8")), stream_id: "bsv-usd-calls" });
  w.posted.push({ slot: "2026-12-08T1500Z", items: [item("2026-12-08T1500Z", "data"), item("2026-12-08T1500Z", "decision")] });
  writeFileSync(join(w.dir, "2026-12-08T1500Z.batch.json"), JSON.stringify({ batch_id: "b-old", size: 2 }));

  await run({ ...w.deps, now: at("2026-12-08T16:20:00Z") });
  assert.deepEqual(w.asked.map((a) => a.asset), ["btc", "eth"]); // nothing is asked for the stopped log
  assert.deepEqual(readdirSync(join(w.dir, "bsv")).filter((f) => f.includes("T16")), []);
  const late = w.posted.find((p) => p.slot === "2026-12-08T1530Z"); // its unrecorded call is recorded now, in its own stream
  assert.deepEqual(late.items.map((i) => i.stream_id), ["bsv-usd-calls", "bsv-usd-calls"]);
  assert.deepEqual(w.posted.at(-1).items.map((i) => i.stream_id), ["btc-usd-calls", "btc-usd-calls", "eth-usd-calls", "eth-usd-calls"]);

  await refresh(w, "2026-12-08T16:25:00Z"); // the packs are saved again, the stopped log's too
  assert.deepEqual(check(w.dir), []);
  const s = summary(w.dir);
  assert.deepEqual(Object.keys(s.assets), ["btc", "eth", "bsv"]);
  assert.equal(s.assets.bsv.ended, "2026-12-08");
  assert.equal(s.assets.bsv.calls.length, 2);
  assert.equal(s.assets.eth.ended, undefined);
  writeFileSync(join(w.dir, "bsv", "2026-12-08T1500Z.decision.json"), "changed");
  assert.equal(check(w.dir).length, 1); // a stopped log is still checked
});

test("a coin added to the agent gets no call in a half hour that is already recorded", async () => {
  const w = world();
  mkdirSync(join(w.dir, "btc"));
  writeFileSync(join(w.dir, "btc", "2026-12-08T1530Z.data.json"), JSON.stringify({ asset: "btc", slot: "2026-12-08T1530Z", fetched_at: "2026-12-08T15:50:10.000Z", price_usd: 47000 }));
  writeFileSync(join(w.dir, "btc", "2026-12-08T1530Z.decision.json"), JSON.stringify({ asset: "btc", slot: "2026-12-08T1530Z", call: "hold", reason: "because", model: "fake" }));
  writeFileSync(join(w.dir, "2026-12-08T1530Z.batch.json"), JSON.stringify({ batch_id: "b-old", size: 4 }));
  await run({ ...w.deps, now: at("2026-12-08T15:55:00Z") }); // the new agent, started by hand in the same half hour
  assert.deepEqual(w.asked, []);
  assert.deepEqual(w.posted, []);
  assert.deepEqual(readdirSync(w.dir).filter((f) => f === "eth"), []);
  await run({ ...w.deps, now: at("2026-12-08T16:20:00Z") }); // the next half hour is its first
  assert.deepEqual(w.asked.map((a) => a.asset), ["btc", "eth"]);
  assert.deepEqual(readdirSync(join(w.dir, "eth")).sort(), ["2026-12-08T1600Z.data.json", "2026-12-08T1600Z.decision.json"]);
});

