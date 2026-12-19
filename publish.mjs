// Publishes the log after a run: copies it into this repository, writes LOG.md, commits and pushes.
// If the folder in WEB_DIR exists, the same data is also written there for the results page.
// A call that is already published is never replaced: if a saved file differs from the published one, nothing is pushed.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LOGS, sha256, summary } from "./agent.mjs";

const repo = dirname(fileURLToPath(import.meta.url));
const state = process.env.DECISION_LOG_DIR ?? "/var/lib/private/decision-log";
const web = process.env.WEB_DIR ?? "/var/www/v2.timestamped.io/samples/decision-log";
const log = join(repo, "log");
const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
const cell = (text) => String(text ?? "").replace(/https?:\/\//g, "").replace(/[\r\n|<>`\[\]*_]/g, " ").slice(0, 400); // model text is not trusted in a table
// The agent's folder belongs to another user. Only its own kinds of file are taken, and only real files:
// a link planted there must never make this job copy something else into a public repository.
const OURS = /^((btc|eth|bsv)\/[0-9T-]+Z\.(data|decision)\.json|(btc|eth|bsv)\/documents\/[0-9]+\.(scope|gap)(\.receipt)?\.json|[0-9T-]+Z\.batch\.json|(btc|eth|bsv)\.pack\.json)$/;

if (git("rev-parse", "--abbrev-ref", "HEAD").trim() !== "main") {
  console.error("This checkout is not on main. Nothing was published.");
  process.exit(1);
}
git("pull", "-q", "--ff-only", "origin", "main"); // stops here, loudly, if the two have grown apart


for (const name of readdirSync(state, { recursive: true })) {
  const from = join(state, name), to = join(log, name);
  if (!OURS.test(name) || !lstatSync(from).isFile()) continue;
  const fixed = /\.(data|decision)\.json$/.test(name) || /\/documents\/[0-9]+\.(scope|gap)\.json$/.test(name); // a log's scope and gap documents never change either
  if (fixed && existsSync(to) && readFileSync(to, "utf8") !== readFileSync(from, "utf8")) {
    console.error(`${name} differs from the published copy. Nothing was published.`);
    process.exit(1);
  }
  if (fixed && existsSync(to)) continue;
  // A scope or gap document is published only as the file its own receipt names: the same fingerprint, at the record number in its name.
  const document = /^(.+\/documents\/([0-9]+)\.(scope|gap))\.json$/.exec(name);
  if (document) {
    let record = null;
    try { record = JSON.parse(readFileSync(join(state, `${document[1]}.receipt.json`), "utf8")).record; } catch { /* no receipt: not published */ }
    if (record?.sequence !== Number(document[2]) || record.file_hash !== sha256(readFileSync(from, "utf8"))) continue;
  }
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
}

const data = summary(log);
const rows = Object.entries(data.assets).map(([asset, a]) => {
  const lines = a.calls.slice(-48).reverse().map((c, i, all) => {
    const next = all[i - 1]; // the call after this one, since the list is newest first
    const later = next ? `${(((next.price_usd - c.price_usd) / c.price_usd) * 100).toFixed(1)}%` : "";
    return `| ${c.slot} | $${c.price_usd.toLocaleString("en-US")} | ${c.call ?? "no call"} | ${cell(c.reason)} | ${later} | ${c.sequence ?? "not recorded"} |`;
  });
  return `## ${a.name}\n\n${a.ended ? `This log was stopped on ${a.ended}. Its records stay and can still be checked. ` : ""}Stream \`${a.stream}\`, ${a.calls.length} calls${a.ended ? "" : " so far"}. Evidence pack: https://timestamped.io/samples/decision-log/${asset}.pack.json\n\n` +
    `| Time (UTC) | Price | Call | The model's stated reason | Price by the next call | Record |\n|---|---|---|---|---|---|\n${lines.join("\n")}\n`;
});
writeFileSync(join(repo, "LOG.md"), `# The log so far\n\nThe 48 newest calls per asset (one day), newest first; every call is in \`log/\`. Nothing is traded and none of this is advice. ` +
  `Price data: [CoinGecko](https://www.coingecko.com). How to check it: [README](README.md#check-it).\n\n${rows.join("\n")}`);

if (existsSync(web)) {
  // The page shows the newest calls only, so it gets a short summary: those calls, the count of all calls, and
  // the last week (336 half hours) as bare points for its price chart.
  const short = { ...data, assets: Object.fromEntries(Object.entries(data.assets).map(([k, a]) => [k, { ...a, total: a.calls.length, series: a.calls.slice(-336).map((c) => [c.at, c.price_usd, c.call]), calls: a.calls.slice(-21) }])) };
  writeFileSync(join(web, ".summary.json.tmp"), JSON.stringify(short));
  renameSync(join(web, ".summary.json.tmp"), join(web, "summary.json")); // a reader never sees half a file
  for (const name of Object.keys(LOGS).map((a) => `${a}.pack.json`)) {
    if (!existsSync(join(log, name))) continue;
    copyFileSync(join(log, name), join(web, `.${name}.tmp`));
    renameSync(join(web, `.${name}.tmp`), join(web, name));
  }
  // A log's scope and gap documents, and the receipts that show who signed them, for the page to link to.
  for (const a of Object.values(data.assets)) {
    for (const d of a.documents ?? []) {
      const receipt = d.file.replace(/\.json$/, ".receipt.json");
      if (!existsSync(join(log, d.file)) || !existsSync(join(log, receipt))) continue;
      mkdirSync(dirname(join(web, d.file)), { recursive: true });
      if (!existsSync(join(web, d.file))) copyFileSync(join(log, d.file), join(web, d.file)); // the document never changes
      copyFileSync(join(log, receipt), join(web, `.${d.sequence}.receipt.tmp`));               // its receipt is replaced by a newer one
      renameSync(join(web, `.${d.sequence}.receipt.tmp`), join(web, receipt));
    }
  }
}

git("add", "--", "log", "LOG.md");
if (git("diff", "--cached", "--name-only").trim()) {
  git("commit", "-q", "-m", `Log up to ${data.updated ?? "now"}`, "--", "log", "LOG.md"); // these paths only, whatever else is staged
  git("push", "-q", "origin", "HEAD:main"); // one fixed place, never forced
  console.log(`published the log up to ${data.updated}`);
} else {
  console.log("nothing new to publish");
}
