// OpenStatus "Probe" service for Railway. One process that:
//  1. migrates the libSQL database (upstream's migrate script),
//  2. deploys the Tinybird project into Tinybird Local over its HTTP API,
//  3. runs the ingest server (upstream's private-location server) on localhost,
//  4. every 30 s does the setup a self-hosted install otherwise does by hand:
//     unlocks each workspace's limits, gives it a private location named
//     "Railway", links new monitors to it, points the status page domain at the
//     first status page, and runs one probe per workspace,
//  5. calls the workflows private-location-health cron every 5 min.
// Nothing here exits on a bad variable: it logs what is wrong and retries, so
// the service never crash-loops.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createClient } from "@libsql/client";

const env = process.env;
const log = (...a) => console.log("[railway]", ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const INGEST_PORT = env.INGEST_PORT || "8080";
const LOCATION_NAME = env.PRIVATE_LOCATION_NAME || "Railway";
const autoLink = !/^(0|false|no|off)$/i.test(env.AUTO_LINK_MONITORS || "true");

// Every key upstream's limitsSchema defines; a missing key falls back to the
// free plan, not to unlimited (self-hosting docs, step 9).
const LIMITS = JSON.stringify({
  monitors: 100, "synthetic-checks": 100000, periodicity: ["30s", "1m", "5m", "10m", "30m", "1h"],
  "multi-region": true, "max-regions": 28, "data-retention": "24 months",
  regions: ["ams", "arn", "bom", "cdg", "dfw", "ewr", "fra", "gru", "iad", "jnb", "lax", "lhr", "nrt", "ord", "sjc", "sin", "syd", "yyz",
    "koyeb_fra", "koyeb_was", "koyeb_sin", "koyeb_tyo", "koyeb_par", "koyeb_sfo",
    "railway_europe-west4-drams3a", "railway_us-east4-eqdc4a", "railway_asia-southeast1-eqsg3a", "railway_us-west2"],
  "private-locations": true, screenshots: true, "response-logs": true, otel: true, "status-pages": 20,
  "page-components": 500, maintenance: true, "monitor-values-visibility": true, "uptime-history": 24,
  "status-subscribers": true, "custom-domain": true, i18n: true, "password-protection": true,
  "email-domain-protection": true, "ip-restriction": true, "white-label": true, "no-index": true,
  "custom-theme": true, notifications: true, pagerduty: true, opsgenie: true, "grafana-oncall": true,
  whatsapp: true, sms: true, "sms-limit": 1000, "notification-channels": 50, members: "Unlimited",
  "audit-log": true, sso: true, "slack-agent": true,
});

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: "inherit", ...opts });
    p.on("exit", (code) => resolve(code ?? 1));
    p.on("error", (e) => { log(`${cmd}: ${e.message}`); resolve(1); });
  });
}

// A child that is restarted when it exits, with backoff, until stopped.
function supervise(name, cmd, args, childEnv) {
  let child, stopped = false, delay = 2000;
  const start = () => {
    const t0 = Date.now();
    child = spawn(cmd, args, { stdio: "inherit", env: { ...env, ...childEnv } });
    child.on("exit", (code, sig) => {
      if (stopped) return;
      if (Date.now() - t0 > 60000) delay = 2000;
      log(`${name} exited (${sig || code}), restarting in ${delay / 1000}s`);
      setTimeout(start, delay);
      delay = Math.min(delay * 2, 60000);
    });
  };
  start();
  return { stop: () => { stopped = true; child?.kill("SIGTERM"); } };
}

function checkEnv() {
  const missing = ["DATABASE_URL", "TINYBIRD_URL", "TINYBIRD_TOKEN", "WORKFLOWS_URL", "CRON_SECRET"].filter((k) => !env[k]);
  if (missing.length) log(`missing ${missing.join(", ")}; set them on this service (the template's defaults reference the other services)`);
  return missing.length === 0;
}

async function migrate() {
  for (let i = 0; ; i++) {
    const code = await run("node", ["src/migrate.mts"], { cwd: "/app/packages/db" });
    if (code === 0) return;
    log(`migrations failed (is libSQL up at ${env.DATABASE_URL}?), retrying in 15s`);
    await sleep(15000);
  }
}

async function deployTinybird() {
  for (;;) {
    const code = await run("node", ["/app/packages/db/railway/tb-deploy.mjs", "/opt/tinybird"]);
    if (code === 0) { tinybirdLive = true; return; }
    log(`Tinybird deploy to ${env.TINYBIRD_URL} did not finish; retrying in 30s (Tinybird Local takes a minute or two to start, and needs 2 GB of memory)`);
    await sleep(30000);
  }
}

const db = createClient({ url: env.DATABASE_URL, authToken: env.DATABASE_AUTH_TOKEN || undefined });
const probes = new Map(); // workspace id -> { token, sig, handle }
let tinybirdLive = false; // probes wait for it: results sent earlier are dropped

async function setupOnce() {
  await db.execute(`CREATE TABLE IF NOT EXISTS railway_linked_monitor (monitor_id INTEGER PRIMARY KEY)`);

  // 1. Unlock every workspace: a self-hosted install has no billing.
  const up = await db.execute({
    sql: `UPDATE workspace SET limits = ?, plan = 'team', paid_until = strftime('%s','now') + 315360000, ends_at = NULL
          WHERE limits IS NOT ? OR plan IS NOT 'team' OR ends_at IS NOT NULL OR paid_until IS NULL OR paid_until < strftime('%s','now') + 31536000`,
    args: [LIMITS, LIMITS],
  });
  if (up.rowsAffected) log(`unlocked ${up.rowsAffected} workspace(s): team plan, full limits`);

  const workspaces = (await db.execute(`SELECT id FROM workspace ORDER BY id`)).rows.map((r) => Number(r.id));
  const live = new Set();
  for (const ws of workspaces) {
    // 2. One private location per workspace, kept by name. Its token is the probe's key.
    let loc = (await db.execute({ sql: `SELECT id, token FROM private_location WHERE workspace_id = ? AND name = ? ORDER BY id LIMIT 1`, args: [ws, LOCATION_NAME] })).rows[0];
    if (!loc) {
      await db.execute({ sql: `INSERT INTO private_location (name, token, workspace_id) VALUES (?, ?, ?)`, args: [LOCATION_NAME, randomUUID(), ws] });
      loc = (await db.execute({ sql: `SELECT id, token FROM private_location WHERE workspace_id = ? AND name = ? ORDER BY id LIMIT 1`, args: [ws, LOCATION_NAME] })).rows[0];
      log(`workspace ${ws}: created private location "${LOCATION_NAME}"`);
    }
    // 3. Link each monitor once, when first seen. Unlinking it in the dashboard sticks.
    if (autoLink) {
      const fresh = (await db.execute({
        sql: `SELECT id FROM monitor WHERE workspace_id = ? AND deleted_at IS NULL AND id NOT IN (SELECT monitor_id FROM railway_linked_monitor)`,
        args: [ws],
      })).rows.map((r) => Number(r.id));
      for (const m of fresh) {
        const has = (await db.execute({ sql: `SELECT 1 FROM private_location_to_monitor WHERE monitor_id = ? AND private_location_id = ? AND deleted_at IS NULL`, args: [m, loc.id] })).rows.length;
        if (!has) await db.execute({ sql: `INSERT INTO private_location_to_monitor (private_location_id, monitor_id) VALUES (?, ?)`, args: [loc.id, m] });
        await db.execute({ sql: `INSERT OR IGNORE INTO railway_linked_monitor (monitor_id) VALUES (?)`, args: [m] });
      }
      if (fresh.length) log(`workspace ${ws}: linked monitor(s) ${fresh.join(", ")} to "${LOCATION_NAME}"`);
    }
    // 4. One probe per workspace. The probe reloads its monitors only every 10 min,
    // so restart it when the monitors it serves change.
    const sig = (await db.execute({
      sql: `SELECT group_concat(m.id || ':' || coalesce(m.updated_at, 0) || ':' || coalesce(m.active, 0), ',') AS s
            FROM private_location_to_monitor l JOIN monitor m ON m.id = l.monitor_id
            WHERE l.private_location_id = ? AND l.deleted_at IS NULL AND m.deleted_at IS NULL`,
      args: [loc.id],
    })).rows[0]?.s || "";
    live.add(ws);
    if (!tinybirdLive) continue;
    const cur = probes.get(ws);
    if (cur && cur.token === loc.token && cur.sig === sig) continue;
    if (cur) cur.handle.stop();
    if (!sig) { probes.set(ws, { token: loc.token, sig, handle: { stop() {} } }); continue; }
    log(`workspace ${ws}: ${cur?.sig ? "restarting" : "starting"} probe for "${LOCATION_NAME}"`);
    probes.set(ws, {
      token: loc.token, sig,
      handle: supervise(`probe (workspace ${ws})`, "/opt/bin/probe", [], {
        OPENSTATUS_KEY: String(loc.token), OPENSTATUS_INGEST_URL: `http://127.0.0.1:${INGEST_PORT}`,
      }),
    });
  }
  for (const [ws, p] of probes) if (!live.has(ws)) { p.handle.stop(); probes.delete(ws); }

  // 5. Status pages are served by host name. Map STATUS_PAGE_DOMAINS ("slug=host,...")
  // first, then give this deploy's Status Page domain to the oldest page without one.
  for (const pair of (env.STATUS_PAGE_DOMAINS || "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const [slug, host] = pair.split("=").map((s) => s?.trim().toLowerCase());
    if (!slug || !host) { log(`STATUS_PAGE_DOMAINS: skipping "${pair}", expected slug=host`); continue; }
    const r = await db.execute({ sql: `UPDATE page SET custom_domain = ? WHERE slug = ? AND custom_domain IS NOT ?`, args: [host, slug, host] });
    if (r.rowsAffected) log(`status page "${slug}" now answers on ${host}`);
  }
  const host = (env.STATUS_PAGE_DOMAIN || "").toLowerCase();
  if (host) {
    const taken = (await db.execute({ sql: `SELECT 1 FROM page WHERE lower(custom_domain) = ?`, args: [host] })).rows.length;
    if (!taken) {
      const r = await db.execute({ sql: `UPDATE page SET custom_domain = ? WHERE id = (SELECT min(id) FROM page WHERE coalesce(custom_domain, '') = '')`, args: [host] });
      if (r.rowsAffected) log(`the first status page now answers on https://${host}`);
    }
  }
}

async function cron() {
  try {
    const r = await fetch(`${env.WORKFLOWS_URL.replace(/\/$/, "")}/cron/private-location-health`, {
      headers: { Authorization: env.CRON_SECRET }, signal: AbortSignal.timeout(30000),
    });
    if (!r.ok) log(`private-location-health cron: HTTP ${r.status}`);
  } catch (e) {
    log(`private-location-health cron: ${e.cause?.code || e.message}`);
  }
}

async function main() {
  while (!checkEnv()) await sleep(60000);
  log("migrating the database");
  await migrate();
  supervise("ingest server", "/opt/bin/ingest", [], {
    PORT: INGEST_PORT, GIN_MODE: "release",
    DB_URL: env.DATABASE_URL, DB_AUTH_TOKEN: env.DATABASE_AUTH_TOKEN || "",
    TINYBIRD_URL: env.TINYBIRD_URL, TINYBIRD_TOKEN: env.TINYBIRD_TOKEN,
    WORKFLOWS_URL: env.WORKFLOWS_URL, CRON_SECRET: env.CRON_SECRET,
  });
  deployTinybird(); // in the background: the setup below doesn't need it
  let lastCron = 0, lastErr = "";
  for (;;) {
    try {
      await setupOnce();
      lastErr = "";
    } catch (e) {
      const msg = e.message || String(e);
      if (msg !== lastErr) log(`setup: ${msg}`);
      lastErr = msg;
    }
    if (Date.now() - lastCron > 5 * 60000) { lastCron = Date.now(); cron(); }
    await sleep(30000);
  }
}

for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => { for (const p of probes.values()) p.handle.stop(); process.exit(0); });
main();
