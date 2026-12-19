# A decision log you can check

An AI agent makes a market call every half hour: buy, hold or sell, for Bitcoin and for Ethereum, with its
reason. Every call is recorded at [timestamped.io](https://timestamped.io) right after it is made, except in the
period named in the note below. Afterwards anyone can check, without asking the agent or its owner:

- that no call was changed after it was recorded,
- that no call was removed from the middle of the log or slipped into it, up to the end of the published pack,
- that each call existed by the time of a block on the BSV blockchain.

A track record that can be quietly edited afterwards is worth little. In this one such an edit shows.

**Note, 14 to 17 December 2026.** From 14 December, 15:50 UTC, to 17 December, 14:50 UTC, the demo's calls to the
service were refused: its key had stopped working. The agent kept making calls, and all 286 of them (143 in each
log) were recorded late, on 17 December at 15:21 UTC. A call recorded late shows only that it existed when it was
recorded, not that it was made at the time it shows. The block time in the pack shows when each call was recorded.

**The calls so far: [LOG.md](LOG.md).** It is updated after every run, with the files in `log/`.

Nothing is traded, no money is involved, and none of this is advice. The calls are a demonstration of record
keeping. Nobody should act on them.

## What one run does

1. It reads the price of both assets from the public CoinGecko API and saves what it saw as a file.
2. It asks a model (Claude) for one call per asset, giving it that price and its own earlier calls, and saves
   the question, the answer and the model's stated reason as a second file. That file also holds the standing
   instructions the agent ran under and the fingerprint of its code, so a change to either shows in the log.
   (The first two calls, of 8 December 2026 06:00 UTC, were made before this was added.)
3. It records the SHA-256 fingerprint of both files at timestamped.io, in one ordered stream per asset
   (`btc-usd-calls`, `eth-usd-calls`). The files themselves are not sent. From the half hour named in
   `LABELLED_FROM` in `agent.mjs`, each record of a call also says what its content is: `received` for the price data as
   the agent got it, `generated` for what the model wrote.

The files are written before anything is recorded, and a file is never written twice. So a second run in the
same half hour does not ask again, and an answer recorded once cannot be replaced by another. If the model fails or declines, that is
written down as the result of that run.

## What the log says about itself

A log that was not changed can still lack the record someone later asks about, and a missing record looks the
same whether nothing happened, the log never records that kind of event, or the recorder was off. So each log
holds two records that are not calls, in `log/<asset>/documents/`, each named by its record number:

- a **scope document**: what the log records, whether every such event gets a record, and what it does not record;
- a **gap document** for the stop of 14 to 17 December 2026 described above.

They are our own statements, in the form of section 10.20 of the
[format](https://timestamped.io/verifier/proof-format.md). They were written and signed outside the agent, with a
key the agent does not hold; the receipt beside each document shows that key. Its public key is
`03b4f4032c5de52f38fb7d5a74e7ce371f73fd64bc8bcb722f4d4b579d80b348f8`. They fix what we said and by
when. Nothing shows that they are true or complete, and a log with no gap document is not shown to have no gap.

## Run it

Needs Node 20 or newer, an API key from your timestamped.io account and an Anthropic API key.

```
npm install
export TIMESTAMPED_API_KEY=ts_...
export ANTHROPIC_API_KEY=sk-ant-...
node agent.mjs run
```

A record is permanent and counts toward your plan's monthly records (four per run, so 192 a day). `systemd/` has the timer
this demo runs on, and `publish.mjs` is the step that copies the log into this repository after each run.

## Check it

Each run first saves an evidence pack per asset, then records its own call. The packs of this demo are on
its website and not in this repository, because they are rewritten every half hour. So a pack ends with
the call before the newest one, which has had half an hour to reach a block. If it has not yet, the check
reads `UNCONFIRMED`: try again after the next run. A pack holds the stream's newest 1,000 records. Take the key id from https://timestamped.io/api/v1/receipt-key.

The log's first call was made at 06:40 UTC on 8 December 2026, when the agent ran every six hours. Since
then it runs every half hour.

Until 8 December 2026 the second asset was Bitcoin SV. That log was stopped the same day and the Ethereum log
began. Nothing was removed: the Bitcoin SV files are still in `log/bsv/`, their records are still in the
stream `bsv-usd-calls`, and `node agent.mjs check` still compares them. A stopped log is listed under `ENDED`
in `agent.mjs`.

```
curl -fo log/btc.pack.json https://timestamped.io/samples/decision-log/btc.pack.json
curl -fo log/eth.pack.json https://timestamped.io/samples/decision-log/eth.pack.json
curl -fo log/bsv.pack.json https://timestamped.io/samples/decision-log/bsv.pack.json
curl -O https://timestamped.io/verifier/timestamped_verify.py
python3 timestamped_verify.py pack --pack log/btc.pack.json --key-id <key id> --offline
node agent.mjs check
```

The first command checks the stream: every record, their order with no gaps, the service's signature and the
blocks. Look up a block hash it prints on any block explorer. The second compares the files in `log/` with
their records, for the records the pack holds (the newest 1,000 per asset). Change one character in such a
file and it names the file.

## What this does not show

- It does not show that the service kept no second version of this log. Here the same party runs the agent
  and the service. The service's signature says it issues one record per place in a log; that is a promise,
  not something the check can prove.

- It does not show that the calls are good, or that the model really reasoned the way it says. The reason is
  the model's own statement.
- It does not show that the price was right. It shows what the agent was given.
- It does not show that the owner asked only once. An owner could ask the model in private first and record
  only the answer they like, or run several logs and show the best one. What is proven is that a call has not
  changed since it was recorded and that its place in the log is fixed. A log is worth more when it was
  announced before it started.
- It does not check by itself that a call was recorded on time. The block time in the pack shows when each
  call was recorded; compare it with the time in the file.
- A run that did not happen leaves no record. It shows as a gap in time, not in the numbering. A gap document
  says so for a stop we know of; it does not show that there was no other.

Price data: [CoinGecko](https://www.coingecko.com).

## Tests

```
npm test
```

The tests fake the price source, the model and the recording. They ask no model and record nothing.
