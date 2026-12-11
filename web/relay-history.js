"use strict";
const { execFileSync } = require("node:child_process");

const schema = `
CREATE TABLE IF NOT EXISTS relay_outages (
  id INTEGER PRIMARY KEY,
  protocol TEXT NOT NULL,
  generation TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  closed_at INTEGER,
  outcome TEXT NOT NULL DEFAULT 'open',
  attempts INTEGER NOT NULL DEFAULT 0,
  successful_reconnects INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS relay_outages_open ON relay_outages(protocol,generation) WHERE outcome='open';
CREATE INDEX IF NOT EXISTS relay_outages_time ON relay_outages(protocol,started_at);
CREATE INDEX IF NOT EXISTS relay_outages_closed ON relay_outages(closed_at);
CREATE TABLE IF NOT EXISTS relay_monitoring (
  protocol TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);`;
const quote = value => "'" + String(value).replace(/'/g, "''") + "'";
function parameters(protocol, now) {
  if (!["wireguard", "amneziawg", "reality"].includes(protocol) || !Number.isSafeInteger(now) || now < 0) throw new Error("Invalid relay history parameters");
}

function recordSql(action, protocol, generation, now) {
  parameters(protocol, now);
  if (!["sync", "open", "attempt", "attempt_ok", "healthy", "interrupt"].includes(action) || typeof generation !== "string" || generation.length > 256) throw new Error("Invalid relay history event");
  const active = generation.startsWith(`enabled:${protocol}:`) && protocol !== "reality";
  const current = `protocol=${quote(protocol)} AND generation=${quote(generation)} AND outcome='open'`;
  let sql = `BEGIN IMMEDIATE;\n${schema}\n`;
  // Stopping/changing a generation ends observation, not a successful recovery.
  sql += `UPDATE relay_outages SET outcome='interrupted',closed_at=MAX(started_at,${now}) WHERE outcome='open' AND (${active ? `protocol<>${quote(protocol)} OR generation<>${quote(generation)}` : "1"});\n`;
  if (active && action !== "interrupt") sql += `INSERT INTO relay_monitoring(protocol,started_at,last_seen) VALUES(${quote(protocol)},${now},${now}) ON CONFLICT(protocol) DO UPDATE SET last_seen=excluded.last_seen WHERE excluded.last_seen>last_seen;\n`;
  if (active && ["open", "attempt"].includes(action)) sql += `INSERT OR IGNORE INTO relay_outages(protocol,generation,started_at) VALUES(${quote(protocol)},${quote(generation)},${now});\n`;
  if (action === "attempt") sql += `UPDATE relay_outages SET attempts=attempts+1 WHERE ${current};\n`;
  if (action === "attempt_ok") sql += `UPDATE relay_outages SET successful_reconnects=successful_reconnects+1 WHERE ${current};\n`;
  if (action === "healthy") sql += `UPDATE relay_outages SET outcome=CASE WHEN successful_reconnects>0 THEN 'auto_recovered' ELSE 'recovered' END,closed_at=MAX(started_at,${now}) WHERE ${current};\n`;
  if (action === "interrupt") sql += `UPDATE relay_outages SET outcome='interrupted',closed_at=MAX(started_at,${now}) WHERE ${current};\n`;
  sql += `DELETE FROM relay_outages WHERE closed_at<${now - 7 * 86400};\nSELECT COUNT(*) FROM relay_outages WHERE ${current};\nCOMMIT;`;
  return sql;
}

function summarySql(protocol, now) {
  parameters(protocol, now);
  const since = now - 86400;
  return `WITH events AS (
    SELECT * FROM relay_outages WHERE protocol=${quote(protocol)} AND started_at<=${now}
      AND COALESCE(closed_at,${now})>=${since}
  ) SELECT
    (SELECT started_at FROM relay_monitoring WHERE protocol=${quote(protocol)}) AS tracking_since,
    (SELECT last_seen FROM relay_monitoring WHERE protocol=${quote(protocol)}) AS last_seen,
    (SELECT COUNT(*) FROM events WHERE started_at>=${since}) AS outages,
    (SELECT COUNT(*) FROM events WHERE outcome='auto_recovered' AND closed_at>=${since} AND closed_at<=${now}) AS auto_recovered,
    (SELECT COUNT(*) FROM events WHERE outcome='open') AS ongoing,
    (SELECT COALESCE(SUM(MAX(0,MIN(COALESCE(closed_at,${now}),${now})-MAX(started_at,${since}))),0) FROM events) AS downtime_seconds,
    (SELECT json_group_array(json_object('id',id,'started_at',started_at,'closed_at',closed_at,'outcome',outcome,'attempts',attempts))
      FROM (SELECT * FROM events ORDER BY started_at DESC,id DESC LIMIT 8)) AS recent;`;
}

module.exports = { schema, recordSql, summarySql };
if (require.main === module) {
  try {
    const [db, action, protocol, generation, timestamp] = process.argv.slice(2);
    const pending = execFileSync("sqlite3", ["-cmd", ".timeout 1000", db, recordSql(action, protocol, generation, Number(timestamp))], { encoding: "utf8", stdio: "pipe", timeout: 2500 });
    process.stdout.write(pending.trim() + "\n");
  } catch {
    console.error("relay_watchdog: failed to persist connection history");
    process.exitCode = 1;
  }
}
