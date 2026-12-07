#!/usr/bin/env node
/**
 * Reads/updates the "Bundle size dashboard" issue. The issue body is the state store: a hidden
 * HTML comment holds the JSON history, so no repo files or commits are needed.
 *
 * Usage:
 *   node scripts/bundle-size-issue.mjs --print-state --github-output "$GITHUB_OUTPUT"
 *   node scripts/bundle-size-issue.mjs                     # append the current report and update
 *   node scripts/bundle-size-issue.mjs --dry-run           # print the body, touch nothing
 *   node scripts/bundle-size-issue.mjs --dry-run --state /tmp/state.json
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { distSizeBytes } from "./dist-size.mjs";

const API = "https://api.github.com";
const STATE_START = "<!-- bundle-size:state:start -->";
const STATE_END = "<!-- bundle-size:state:end -->";
const MEGABYTE = 1_000_000;

const { values } = parseArgs({
  options: {
    commit: { type: "string", default: process.env.GITHUB_SHA ?? "" },
    desktop: { type: "string", default: "bundle-size.desktop.json" },
    "dry-run": { type: "boolean", default: false },
    "github-output": { type: "string" },
    history: { type: "string", default: "20" },
    keep: { type: "string", default: "60" },
    label: { type: "string", default: "bundle-size" },
    mobile: { type: "string", default: "bundle-size.mobile.json" },
    "print-state": { type: "boolean", default: false },
    repo: { type: "string", default: process.env.GITHUB_REPOSITORY ?? "" },
    state: { type: "string" },
    body: { type: "string" },
    branch: { type: "string", default: "develop" },
    name: { type: "string" },
    note: { type: "string", default: "" },
    "threshold-mb": { type: "string", default: "0.2" },
    title: { type: "string", default: "Bundle size dashboard" },
    token: { type: "string", default: process.env.GITHUB_TOKEN ?? "" },
  },
});

const SERVER = process.env.GITHUB_SERVER_URL ?? "https://github.com";
const mb = (bytes) => (bytes / MEGABYTE).toFixed(2);
const signed = (bytes) =>
  bytes === 0 ? "±0.00" : `${bytes > 0 ? "+" : "−"}${mb(Math.abs(bytes))}`;

function readJson(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
}

function parseRow(line) {
  const cells = line.split("|").map((cell) => cell.trim());
  // New: | merged | commit | PR | version | desktop | mobile | delta | built |
  // Old: | merged | commit | version | desktop | mobile | delta | built |
  const [, date, ...rest] = cells;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) return null;
  const [commitCell, prCell, version, desktop, mobile, , built] =
    rest.length >= 8
      ? rest
      : [rest[0], "—", rest[1], rest[2], rest[3], rest[4], rest[5]];
  const desktopMb = Number.parseFloat(desktop);
  if (!Number.isFinite(desktopMb)) return null;
  const mobileMb = Number.parseFloat(mobile);
  const builtMb = Number.parseFloat(built);
  const pr = /#(\d+)/.exec(prCell ?? "")?.[1];
  return {
    at: `${date}T00:00:00Z`,
    commit: /[0-9a-f]{7,40}/.exec(commitCell ?? "")?.[0] ?? "",
    pr: pr ? Number(pr) : null,
    desktop: {
      decodedBytes: 0,
      transferBytes: Math.round(desktopMb * MEGABYTE),
    },
    distBytes: Number.isFinite(builtMb) ? Math.round(builtMb * MEGABYTE) : null,
    mobile: Number.isFinite(mobileMb)
      ? { decodedBytes: 0, transferBytes: Math.round(mobileMb * MEGABYTE) }
      : null,
    version,
  };
}

// The visible history table is the state store; the old hidden JSON block is read once so the
// existing dashboard migrates without losing its rows.
function parseState(body) {
  const start = (body ?? "").indexOf(STATE_START);
  const end = (body ?? "").indexOf(STATE_END);
  if (start !== -1 && end !== -1) {
    try {
      return JSON.parse(body.slice(start + STATE_START.length, end).trim());
    } catch {}
  }
  const entries = (body ?? "")
    .split("\n")
    .filter((line) => /^\|\s*\d{4}-\d{2}-\d{2}\s*\|/.test(line))
    .map(parseRow)
    .filter(Boolean)
    .reverse();
  return { entries };
}

async function api(path, init = {}) {
  const response = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${values.token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...init.headers,
    },
  });
  if (!response.ok)
    throw new Error(
      `${init.method ?? "GET"} ${path} -> ${response.status} ${await response.text()}`,
    );
  return response.status === 204 ? null : response.json();
}

async function findIssue() {
  const issues = await api(
    `/repos/${values.repo}/issues?labels=${encodeURIComponent(values.label)}&state=all&per_page=100`,
  );
  return issues.find((issue) => !issue.pull_request) ?? null;
}

async function ensureLabel() {
  try {
    await api(
      `/repos/${values.repo}/labels/${encodeURIComponent(values.label)}`,
    );
  } catch {
    await api(`/repos/${values.repo}/labels`, {
      body: JSON.stringify({
        color: "1f6feb",
        description: "Automated bundle-size reports",
        name: values.label,
      }),
      method: "POST",
    }).catch(() => {});
  }
}

function commitLink(entry) {
  return values.repo
    ? `[\`${entry.commit}\`](${SERVER}/${values.repo}/commit/${entry.commit})`
    : `\`${entry.commit}\``;
}

function prLink(entry) {
  return entry.pr && values.repo
    ? `[#${entry.pr}](${SERVER}/${values.repo}/pull/${entry.pr})`
    : "—";
}

async function resolvePullRequest(sha) {
  if (!values.repo || !values.token || !/^[0-9a-f]{7,40}$/.test(sha))
    return null;
  try {
    const pulls = await api(`/repos/${values.repo}/commits/${sha}/pulls`);
    return pulls?.[0]?.number ?? null;
  } catch {
    return null;
  }
}

function renderBody(state) {
  const entries = state.entries;
  const latest = entries.at(-1);
  const previous = entries.at(-2);
  const delta = previous
    ? latest.desktop.transferBytes - previous.desktop.transferBytes
    : null;
  const runUrl =
    process.env.GITHUB_SERVER_URL &&
    process.env.GITHUB_REPOSITORY &&
    process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
      : null;

  const trendEntries = entries.slice(-12);
  const labels = trendEntries.map(
    (entry) => `"${entry.pr ? `#${entry.pr}` : entry.commit}"`,
  );
  const desktopValues = trendEntries.map((entry) =>
    Number(mb(entry.desktop.transferBytes)),
  );
  const mobileValues = trendEntries.map((entry) =>
    Number(
      mb(
        entry.mobile ? entry.mobile.transferBytes : entry.desktop.transferBytes,
      ),
    ),
  );
  const chartMax = Math.ceil(
    Math.max(...desktopValues, ...mobileValues, 1) * 1.1,
  );
  const chart = `\`\`\`mermaid
---
config:
    xyChart:
        width: 860
        height: 320
        xAxis:
            labelFontSize: 9
            labelPadding: 12
        yAxis:
            titlePadding: 8
    themeVariables:
        xyChart:
            plotColorPalette: "#4493f8, #3fb950"
---
xychart-beta
    title "Transferred MB per merge"
    x-axis [${labels.join(", ")}]
    y-axis "MB" 0 --> ${chartMax}
    line "desktop" [${desktopValues.join(", ")}]
    line "mobile" [${mobileValues.join(", ")}]
\`\`\``;

  const rows = entries
    .slice(-Number(values.history))
    .reverse()
    .map((entry, index, reversed) => {
      const older = reversed[index + 1];
      const rowDelta = older
        ? entry.desktop.transferBytes - older.desktop.transferBytes
        : null;
      return `| ${entry.at.slice(0, 10)} | ${commitLink(entry)} | ${prLink(entry)} | ${entry.version} | ${mb(entry.desktop.transferBytes)} MB | ${entry.mobile ? `${mb(entry.mobile.transferBytes)} MB` : "—"} | ${rowDelta === null ? "—" : `${signed(rowDelta)} MB`} | ${entry.distBytes ? `${mb(entry.distBytes)} MB` : "—"} |`;
    })
    .join("\n");

  return `## ${values.name ?? "Bundle size"}

**Desktop** ${mb(latest.desktop.transferBytes)} MB transferred · ${mb(latest.desktop.decodedBytes)} MB decoded  
**Mobile** ${latest.mobile ? `${mb(latest.mobile.transferBytes)} MB transferred · ${mb(latest.mobile.decodedBytes)} MB decoded` : "n/a"}

\`v${latest.version}\` · ${commitLink(latest)} · ${latest.at.slice(0, 10)}${runUrl ? ` · [workflow run](${runUrl})` : ""}${delta === null ? "" : ` · Δ ${signed(delta)} MB vs previous`}

### Trend

${chart}

### History

| merged | commit | PR | version | desktop | mobile | Δ desktop | built |
|---|---|---|---|---|---|---|---|
${rows}

<details>
<summary>How this is measured</summary>

Cold load of the local production build on desktop (1x assets) and mobile (0.5x), in a real
Chromium. **Transferred** is the gzipped bytes on the wire, **decoded** the uncompressed asset
size. Only the page itself is measured; surrounding shell and analytics are not included.${values.note ? `\n\n${values.note}` : ""}

Updated on merges to \`${values.branch}\` when the built size moves by at least ${values["threshold-mb"]} MB. This issue is
managed by the \`bundle-size\` workflow — manual edits are overwritten on the next run.

</details>
`;
}

function output(key, value) {
  if (values["github-output"])
    appendFileSync(values["github-output"], `${key}=${value ?? ""}\n`);
}

if (values["print-state"]) {
  if (values.body) {
    const state = parseState(readFileSync(values.body, "utf8"));
    const last = state.entries?.at(-1) ?? null;
    console.log(
      JSON.stringify({
        lastCommit: last?.commit ?? null,
        lastDistBytes: last?.distBytes ?? null,
      }),
    );
    process.exit(0);
  }
  if (values.state) {
    const state = readJson(values.state) ?? { entries: [] };
    const last = state.entries?.at(-1) ?? null;
    console.log(
      JSON.stringify({
        lastCommit: last?.commit ?? null,
        lastDistBytes: last?.distBytes ?? null,
      }),
    );
    process.exit(0);
  }
  if (!values.repo || !values.token) {
    console.log(JSON.stringify({ lastCommit: null, lastDistBytes: null }));
    process.exit(0);
  }
  const issue = await findIssue();
  const last = parseState(issue?.body).entries.at(-1) ?? null;
  console.log(
    JSON.stringify({
      lastCommit: last?.commit ?? null,
      lastDistBytes: last?.distBytes ?? null,
    }),
  );
  output("last_commit", last?.commit ?? "");
  output("last_dist_bytes", last?.distBytes ?? "");
  output("issue_number", issue?.number ?? "");
  process.exit(0);
}

const desktop = readJson(values.desktop);
if (!desktop) {
  console.error(
    `No desktop report at ${values.desktop}. Run the measurement first.`,
  );
  process.exit(1);
}
const mobile = readJson(values.mobile);
const version = JSON.parse(readFileSync("package.json", "utf8")).version;
const commit = values.commit.slice(0, 7) || "local";

const issue =
  values["dry-run"] || !values.repo || !values.token ? null : await findIssue();
const state = values.state
  ? (readJson(values.state) ?? { entries: [] })
  : parseState(issue?.body);
state.entries = (state.entries ?? []).filter(
  (entry) => entry.commit !== commit,
);
state.entries.push({
  at: new Date().toISOString(),
  commit,
  desktop: {
    decodedBytes: desktop.totalDecodedBytes,
    transferBytes: desktop.totalTransferBytes,
  },
  distBytes: existsSync("dist") ? distSizeBytes("dist") : null,
  mobile: mobile
    ? {
        decodedBytes: mobile.totalDecodedBytes,
        transferBytes: mobile.totalTransferBytes,
      }
    : null,
  version,
});
state.entries = state.entries.slice(-Number(values.keep));

for (const entry of state.entries) {
  if (entry.pr === undefined) entry.pr = await resolvePullRequest(entry.commit);
}

const body = renderBody(state);

if (values["dry-run"]) {
  console.log(body);
  process.exit(0);
}
if (!values.repo || !values.token) {
  console.error(
    "GITHUB_REPOSITORY and GITHUB_TOKEN are required to update the issue.",
  );
  process.exit(1);
}

await ensureLabel();
if (issue) {
  await api(`/repos/${values.repo}/issues/${issue.number}`, {
    body: JSON.stringify({ body }),
    method: "PATCH",
  });
  console.log(`Updated issue #${issue.number}`);
} else {
  const created = await api(`/repos/${values.repo}/issues`, {
    body: JSON.stringify({ body, labels: [values.label], title: values.title }),
    method: "POST",
  });
  console.log(`Created issue #${created.number}`);
}
