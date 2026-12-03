// Deploy the OpenStatus Tinybird project into Tinybird Local over its HTTP API,
// the same request `tb --local deploy` makes, so the image needs no tb CLI.
// usage: node tb-deploy.mjs <project dir>   (env TINYBIRD_URL, TINYBIRD_TOKEN)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
const host = process.env.TINYBIRD_URL.replace(/\/$/, "");
const auth = { Authorization: `Bearer ${process.env.TINYBIRD_TOKEN}` };
const exts = [".datasource", ".pipe", ".connection"];

// The CLI scans the project root and one level of folders below it.
function files() {
  const out = [];
  for (const top of readdirSync(dir).sort()) {
    const p = join(dir, top);
    if (statSync(p).isDirectory()) {
      if (top === "vendor") continue;
      for (const f of readdirSync(p).sort()) if (exts.some((e) => f.endsWith(e))) out.push(`${top}/${f}`);
    } else if (exts.some((e) => top.endsWith(e))) out.push(top);
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const form = new FormData();
form.append("context://", new Blob(["1.0.0"], { type: "text/plain" }), "cli-version");
const list = files();
for (const rel of list) form.append("data_project://", new Blob([readFileSync(join(dir, rel))], { type: "text/plain" }), rel);

const res = await fetch(`${host}/v1/deploy?auto_promote=true&allow_destructive_operations=true`, { method: "POST", headers: auth, body: form });
const body = await res.json().catch(() => ({}));
const dep = body.deployment || {};
for (const e of dep.errors || []) console.log(`tinybird: ${e.filename ? e.filename + ": " : ""}${e.error}`);
for (const f of dep.feedback || []) if (/error|warning/i.test(f.level || "")) console.log(`tinybird ${f.level}: ${f.resource ? f.resource + ": " : ""}${f.message}`);
if (!res.ok) { console.log(`tinybird: deploy HTTP ${res.status} ${JSON.stringify(body).slice(0, 400)}`); process.exit(1); }
if (body.result === "no_changes") { console.log(`tinybird: ${list.length} files, no changes`); process.exit(0); }
if (body.result !== "success") { console.log(`tinybird: deploy ${body.result}`); process.exit(1); }
console.log(`tinybird: deployment ${dep.id} submitted (${list.length} files), waiting for it to go live`);

for (let i = 0; i < 360; i++) {
  await sleep(5000);
  const r = await fetch(`${host}/v1/deployments/${dep.id}`, { headers: auth });
  const d = (await r.json().catch(() => ({}))).deployment || {};
  if (d.status === "failed" || d.status === "deleted") { console.log(`tinybird: deployment ${dep.id} ${d.status} ${JSON.stringify(d.errors || []).slice(0, 400)}`); process.exit(1); }
  if (d.live || d.status === "live") { console.log(`tinybird: deployment ${dep.id} live`); process.exit(0); }
  if (d.status === "data_ready" && i % 6 === 0) console.log(`tinybird: deployment ${dep.id} data_ready, promoting`);
}
console.log(`tinybird: deployment ${dep.id} not live after 30 min`); process.exit(1);
