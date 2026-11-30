#!/usr/bin/env node
/**
 * Measures what a cold page load of the production build downloads — the local equivalent of
 * the browser devtools Network tab, in both forms:
 *
 *  - `transferred`: bytes on the wire (response body + headers, gzip like a CDN)
 *  - `decoded`: bytes after decompression, i.e. the asset sizes the game actually loads
 *
 * The PRD dashboard's "traffic loaded" figure (16.6 MB) matches the decoded column, not the
 * transferred one.
 *
 * It builds `dist/`, serves it with `vite preview` and loads it in Chromium, then sums the
 * per-response sizes reported by the browser for every request the page made. No launch token
 * is needed: assets are still fetched without one.
 *
 * Usage:
 *   npm run size                      # desktop profile -> bundle-size.desktop.json
 *   npm run size:mobile               # mobile (0.5x assets) -> bundle-size.mobile.json
 *   node scripts/measure-bundle-size.mjs --url https://host/PATH/latest/index.html
 *   node scripts/measure-bundle-size.mjs --skip-build --device mobile --port 4173
 *   node scripts/measure-bundle-size.mjs --json /tmp/size.json
 *
 * With `--url` it skips the build and measures that page instead of the local `dist/`
 * (decoded sizes are then fetched over the network). The report goes to
 * `bundle-size.<device>.remote.json` unless `--json` says otherwise.
 *
 * The JSON file is committed, so `npm run size` prints the delta against the previous run and
 * `git diff bundle-size.*.json` is the size history.
 */
import { chromium } from "@playwright/test";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const MEGABYTE = 1_000_000;
const DIST_DIRECTORY = "dist";

const DESKTOP_PROFILE = {
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 1,
};
const MOBILE_PROFILE = {
  deviceScaleFactor: 3,
  hasTouch: true,
  isMobile: true,
  userAgent:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  viewport: { width: 390, height: 844 },
};

const { values } = parseArgs({
  options: {
    device: { type: "string", default: "desktop" },
    json: { type: "string" },
    port: { type: "string", default: "4173" },
    baseline: { type: "string" },
    "skip-build": { type: "boolean", default: false },
    url: { type: "string" },
  },
});

const device = values.device === "mobile" ? "mobile" : "desktop";
const remoteUrl = values.url;
const reportPath =
  values.json ??
  (remoteUrl
    ? `bundle-size.${device}.remote.json`
    : `bundle-size.${device}.json`);

function megabytes(bytes) {
  return `${(bytes / MEGABYTE).toFixed(2)} MB`;
}

function signedMegabytes(bytes) {
  if (Math.abs(bytes) < 512) return "±0.00 MB";
  const sign = bytes > 0 ? "+" : "";
  return `${sign}${(bytes / MEGABYTE).toFixed(2)} MB`;
}

function groupOf(url) {
  const { pathname } = new URL(url);
  if (pathname.startsWith("/assets/")) return "js + css";
  const segment = pathname.split("/")[1];
  return segment && !segment.includes(".") ? segment : "root files";
}

function run(command, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: { ...process.env, ...env },
      shell: process.platform === "win32",
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`${command} exited with code ${code}`)),
    );
  });
}

function stopPreview(preview) {
  if (!preview) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-preview.pid, "SIGKILL");
    } catch {}
  }
  try {
    preview.kill("SIGKILL");
  } catch {}
  preview.stdout?.destroy();
  preview.stderr?.destroy();
}

function startPreview(port) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "npx",
      ["vite", "preview", "--port", port, "--strictPort"],
      {
        // Own process group so cleanup can kill npx *and* the vite child it spawns; otherwise the
        // orphan keeps the stdout pipe open and a CI step never exits.
        detached: process.platform !== "win32",
        shell: process.platform === "win32",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const timeout = setTimeout(
      () => reject(new Error("vite preview did not start within 20s")),
      20000,
    );

    child.stdout.on("data", (data) => {
      const output = data.toString().replace(/\x1B\[[0-9;]*m/g, "");
      const url = /https?:\/\/localhost:\d+\//.exec(output)?.[0];
      if (!url) return;
      clearTimeout(timeout);
      resolve({ child, url });
    });
    child.stderr.on("data", (data) => process.stderr.write(data));
    child.on("error", reject);
    child.on("exit", (code) =>
      reject(new Error(`vite preview exited with code ${code}`)),
    );
  });
}

/** Size the browser holds after decompression, read from the file that was served. */
function decodedBytesOf(url) {
  const pathname = decodeURIComponent(new URL(url).pathname);
  const file = join(DIST_DIRECTORY, pathname === "/" ? "index.html" : pathname);
  return existsSync(file) ? statSync(file).size : 0;
}

/** Sums every response until the request tally stops growing. */
async function measure(page, url) {
  const origin = new URL(url).origin;
  const requests = new WeakSet();
  const pending = [];
  const rows = [];

  page.on("response", (response) => {
    const request = response.request();
    if (requests.has(request)) return;
    requests.add(request);
    if (!/^https?:/.test(response.url())) return;
    if (response.status() >= 400) return;
    const external = new URL(response.url()).origin !== origin;

    pending.push(
      request
        .sizes()
        .then((sizes) =>
          rows.push({
            decodedBytes: external ? 0 : decodedBytesOf(response.url()),
            external,
            method: request.method(),
            url: response.url(),
            bodyBytes: sizes.responseBodySize,
            transferBytes: sizes.responseBodySize + sizes.responseHeadersSize,
          }),
        )
        .catch(() => {}),
    );
  });

  await page.goto(url, { waitUntil: "commit", timeout: 30000 });

  // Loading is bursty (a slow asset can pause the next batch for >10s), so require a quiet
  // stretch *and* a minimum runtime before accepting the tally as final.
  const startTime = Date.now();
  const deadline = startTime + 240000;
  let previousSnapshot = "";
  let stablePolls = 0;
  while (Date.now() < deadline) {
    await page.waitForTimeout(1000);
    const snapshot = `${rows.length}:${rows.reduce((sum, row) => sum + row.transferBytes, 0)}`;
    stablePolls = snapshot === previousSnapshot ? stablePolls + 1 : 0;
    previousSnapshot = snapshot;
    if (stablePolls >= 15 && Date.now() - startTime >= 30000) break;
  }

  await Promise.all(pending);
  return rows;
}

/**
 * A page served from `dist/` gets its decoded sizes from disk; a remote page (`--url`) has no
 * dist/, so fetch each same-origin asset once more without compression to size it.
 */
async function decodeRemote(rows) {
  const targets = rows.filter((row) => !row.external && row.method === "GET");
  let cursor = 0;
  let failures = 0;

  async function worker() {
    while (cursor < targets.length) {
      const row = targets[cursor++];
      try {
        const response = await fetch(row.url, {
          headers: { "Accept-Encoding": "identity" },
        });
        if (response.ok)
          row.decodedBytes = (await response.arrayBuffer()).byteLength;
        else failures += 1;
      } catch {
        failures += 1;
      }
    }
  }

  await Promise.all(Array.from({ length: 12 }, worker));
  if (failures)
    console.log(
      `• ${failures} response(s) could not be re-fetched for decoded size`,
    );
}

function summarize(rows) {
  // Only same-origin responses are part of the bundle we ship; i18n/API responses are
  // accounted separately and stay out of the tracked report so it stays byte-stable.
  const externalRows = rows.filter((row) => row.external);
  const bundleRows = rows.filter((row) => !row.external);

  const groups = new Map();
  for (const row of bundleRows) {
    const group = groupOf(row.url);
    const totals = groups.get(group) ?? {
      bodyBytes: 0,
      decodedBytes: 0,
      requests: 0,
      transferBytes: 0,
    };
    totals.requests += 1;
    totals.bodyBytes += row.bodyBytes;
    totals.decodedBytes += row.decodedBytes;
    totals.transferBytes += row.transferBytes;
    groups.set(group, totals);
  }

  const sortedGroups = [...groups.entries()].sort(
    (a, b) => b[1].decodedBytes - a[1].decodedBytes,
  );
  const largest = [...bundleRows]
    .sort((a, b) => b.decodedBytes - a.decodedBytes)
    .slice(0, 20);

  return {
    external: {
      requests: externalRows.length,
      transferBytes: externalRows.reduce(
        (sum, row) => sum + row.transferBytes,
        0,
      ),
    },
    groups: Object.fromEntries(sortedGroups),
    largest: largest.map((row) => ({
      decodedBytes: row.decodedBytes,
      path: new URL(row.url).pathname,
      transferBytes: row.transferBytes,
    })),
    requestCount: bundleRows.length,
    totalBodyBytes: bundleRows.reduce((sum, row) => sum + row.bodyBytes, 0),
    totalDecodedBytes: bundleRows.reduce(
      (sum, row) => sum + row.decodedBytes,
      0,
    ),
    totalTransferBytes: bundleRows.reduce(
      (sum, row) => sum + row.transferBytes,
      0,
    ),
  };
}

function readBaseline() {
  const baselinePath = values.baseline ?? reportPath;
  if (!existsSync(baselinePath)) return null;
  try {
    const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
    return baseline.device === device &&
      typeof baseline.totalDecodedBytes === "number"
      ? baseline
      : null;
  } catch {
    return null;
  }
}

let url = remoteUrl;
let preview = null;

if (remoteUrl) {
  console.log(`• measuring ${device} page load of ${remoteUrl}…`);
} else {
  if (!values["skip-build"]) {
    console.log("• building production bundle…\n");
    await run("npm", ["run", "build"], {
      VITE_CHEAT_TOOL_ENABLE: "false",
      VITE_DEPLOY_ENV: "prd",
      VITE_ENABLE_CONTROL_PANELS: "false",
      VITE_UMAMI_WEBSITE_ID: "local-bundle-measurement",
    });
  }

  console.log(`• measuring ${device} page load…`);
  const started = await startPreview(values.port);
  preview = started.child;
  url = started.url;
}

const browser = await chromium.launch();

let summary;
try {
  const context = await browser.newContext(
    device === "mobile" ? MOBILE_PROFILE : DESKTOP_PROFILE,
  );
  const page = await context.newPage();
  const rows = await measure(page, url);
  if (remoteUrl) await decodeRemote(rows);
  summary = summarize(rows);
} finally {
  await browser.close();
  stopPreview(preview);
}

const baseline = readBaseline();
const appVersion = JSON.parse(readFileSync("package.json", "utf8")).version;
const { external, ...bundle } = summary;
const report = { appVersion, device, ...bundle };

console.log(`\nPage load traffic — ${device}, cold cache, ${url}\n`);
console.log("group            requests   transferred       decoded");
for (const [group, totals] of Object.entries(summary.groups)) {
  console.log(
    `${group.padEnd(18)}${String(totals.requests).padStart(6)}   ${megabytes(totals.transferBytes).padStart(13)}   ${megabytes(totals.decodedBytes).padStart(11)}`,
  );
}
console.log(
  `${"TOTAL".padEnd(18)}${String(summary.requestCount).padStart(6)}   ${megabytes(summary.totalTransferBytes).padStart(13)}   ${megabytes(summary.totalDecodedBytes).padStart(11)}`,
);

if (external.requests) {
  console.log(
    `\n+ ${external.requests} external request(s) (i18n / API) not counted: ${megabytes(external.transferBytes)}`,
  );
}

if (baseline) {
  const transferDelta =
    summary.totalTransferBytes - baseline.totalTransferBytes;
  const decodedDelta = summary.totalDecodedBytes - baseline.totalDecodedBytes;
  console.log(
    `\nvs ${reportPath} (v${baseline.appVersion}): ${signedMegabytes(transferDelta)} transferred, ${signedMegabytes(decodedDelta)} decoded`,
  );
  for (const [group, totals] of Object.entries(summary.groups)) {
    const groupDelta =
      totals.decodedBytes - (baseline.groups[group]?.decodedBytes ?? 0);
    if (Math.abs(groupDelta) >= 512)
      console.log(
        `  ${group.padEnd(18)}${signedMegabytes(groupDelta).padStart(10)}`,
      );
  }
}

console.log("\nLargest responses (decoded):");
for (const row of summary.largest.slice(0, 10)) {
  console.log(`  ${megabytes(row.decodedBytes).padStart(9)}  ${row.path}`);
}

writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(`\nWrote ${reportPath}`);

// Flush stdout, then exit explicitly so a lingering child handle can never keep the CI step alive.
await new Promise((resolve) => process.stdout.write("", resolve));
process.exit(0);
