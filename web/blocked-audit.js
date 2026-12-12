"use strict";
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { StringDecoder } = require("node:string_decoder");
const { spawn, execFile, execFileSync } = require("node:child_process");

const schema = `CREATE TABLE IF NOT EXISTS blocked_access (
 id INTEGER PRIMARY KEY, recorded_at INTEGER NOT NULL, source_ip TEXT NOT NULL,
 client_name TEXT NOT NULL, client_key TEXT NOT NULL, destination_ip TEXT NOT NULL,
 protocol INTEGER NOT NULL, destination_port INTEGER
);
CREATE INDEX IF NOT EXISTS blocked_access_time ON blocked_access(recorded_at);
CREATE INDEX IF NOT EXISTS blocked_access_source ON blocked_access(source_ip,id);`;
const quote = value => "'" + String(value).replace(/'/g, "''") + "'";

function parseEvent(value, now = Math.floor(Date.now() / 1000)) {
  if (!value || typeof value !== "object" || value["oob.prefix"] !== "WG_BLOCKED_DST" ||
      net.isIP(value.src_ip) !== 4 || net.isIP(value.dest_ip) !== 4) return null;
  const protocol = Number(value["ip.protocol"]);
  if (!Number.isInteger(protocol) || protocol < 0 || protocol > 255) return null;
  const port = Number(value.dest_port);
  let time = Number(value["oob.time.sec"]);
  if (!Number.isSafeInteger(time) || Math.abs(time - now) > 300) time = now;
  return { recorded_at: time, source_ip: value.src_ip, destination_ip: value.dest_ip, protocol,
    destination_port: value.dest_port !== undefined && Number.isInteger(port) && port >= 0 && port <= 65535 ? port : null };
}

function insertSql(events, now) {
  let sql = `BEGIN IMMEDIATE;\n${schema}\n`;
  for (const event of events) {
    const source = quote(event.source_ip);
    sql += `INSERT INTO blocked_access(recorded_at,source_ip,client_name,client_key,destination_ip,protocol,destination_port)
      VALUES(${event.recorded_at},${source},COALESCE((SELECT substr(name,1,256) FROM client_state WHERE ip=${source} AND source_present=1),'Unknown client'),
      COALESCE((SELECT substr(public_key,1,128) FROM client_state WHERE ip=${source} AND source_present=1),''),${quote(event.destination_ip)},${event.protocol},${event.destination_port === null ? "NULL" : event.destination_port});\n`;
  }
  return sql + `DELETE FROM blocked_access WHERE recorded_at<${now - 7 * 86400};
    DELETE FROM blocked_access WHERE id<=(SELECT MAX(id)-50000 FROM blocked_access); COMMIT;`;
}

function ulogdConfig(plugins, group, output) {
  if (!Number.isInteger(group) || group < 1 || group > 65535) throw new Error("Invalid NFLOG group");
  if (plugins.length !== 5 || plugins.some(file => !path.isAbsolute(file) || /["\r\n]/.test(file))) throw new Error("Invalid ulogd plugins");
  if (!path.isAbsolute(output || "") || /["\r\n]/.test(output)) throw new Error("Invalid audit FIFO");
  // Use ulogd's stdout keyword: systemd/Node may supply a socket as fd 2,
  // which cannot be reopened through /dev/stderr.
  return `[global]\nlogfile="stdout"\nloglevel=7\n` + plugins.map(file => `plugin="${file}"\n`).join("") +
    `stack=blocked:NFLOG,base:BASE,ifi:IFINDEX,ips:IP2STR,json:JSON
[blocked]
group=${group}
unbind=0
netlink_socket_buffer_size=262144
netlink_socket_buffer_maxsize=1048576
netlink_qthreshold=1
netlink_qtimeout=10
[json]
file="${output}"
sync=1
timestamp=0
`;
}

async function collect(db, namespace, container, group, directory, readyFile) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const statusFile = path.join(directory, "status.json");
  const status = { phase: "starting", observed_at: 0, saved: 0, dropped: 0 };
  function publish(phase) {
    status.phase = phase; status.observed_at = Math.floor(Date.now() / 1000);
    fs.writeFileSync(statusFile + ".tmp", JSON.stringify(status), { mode: 0o600 });
    fs.renameSync(statusFile + ".tmp", statusFile);
  }
  publish("starting");
  const names = ["ulogd_inppkt_NFLOG.so", "ulogd_raw2packet_BASE.so", "ulogd_filter_IFINDEX.so", "ulogd_filter_IP2STR.so", "ulogd_output_JSON.so"];
  const files = execFileSync("dpkg-query", ["-L", "ulogd2", "ulogd2-json"], { encoding: "utf8", timeout: 3000 }).split(/\r?\n/);
  const plugins = names.map(name => files.find(file => path.basename(file) === name && fs.existsSync(file)));
  if (plugins.some(file => !file)) throw new Error("Install ulogd2 and ulogd2-json first");
  const configFile = path.join(directory, "ulogd.conf");
  const fifo = path.join(directory, "events.pipe");
  if (fs.existsSync(fifo)) {
    if (!fs.lstatSync(fifo).isFIFO()) throw new Error("Audit input is not a FIFO");
  } else execFileSync("mkfifo", ["-m", "0600", fifo]);
  const descriptor = fs.openSync(fifo, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
  fs.writeFileSync(configFile, ulogdConfig(plugins, group, fifo), { mode: 0o600 });
  const binary = process.env.ULOGD_BIN || "/usr/sbin/ulogd";
  const args = ["-c", configFile, "-p", path.join(directory, "ulogd.pid")];
  const child = namespace === "host" ? spawn(binary, args, { stdio: ["ignore", "inherit", "inherit"] }) :
    spawn("nsenter", ["-t", namespace, "-n", binary, ...args], { stdio: ["ignore", "inherit", "inherit"] });
  let stopping = false, failed = false, buffer = "", overflow = false, checking = false;
  const queue = new Map();
  function flush() {
    if (!queue.size) return;
    const events = [...queue.values()];
    try {
      execFileSync("sqlite3", ["-cmd", ".timeout 1000", db], { input: insertSql(events, Math.floor(Date.now() / 1000)), timeout: 2500 });
      status.saved += events.length; queue.clear(); publish("active");
    } catch { publish("storage_error"); }
  }
  const consume = chunk => {
    for (const part of chunk.split(/(?<=\n)/)) {
      if (!overflow) buffer += part;
      if (buffer.length > 65536) { overflow = true; buffer = ""; status.dropped++; }
      if (!part.endsWith("\n")) continue;
      if (!overflow) {
        try {
          const event = parseEvent(JSON.parse(buffer));
          if (event) {
            const key = [Math.floor(event.recorded_at / 60), event.source_ip, event.destination_ip, event.protocol, event.destination_port].join("/");
            if (queue.has(key) || queue.size < 500) queue.set(key, event); else status.dropped++;
          }
        } catch { status.dropped++; }
      }
      buffer = ""; overflow = false;
    }
  };
  const bytes = Buffer.alloc(65536), decoder = new StringDecoder("utf8");
  const readPending = () => {
    for (let n = 0; n < 16; n++) {
      let count;
      try { count = fs.readSync(descriptor, bytes, 0, bytes.length, null); }
      catch (error) { if (error.code === "EAGAIN") break; throw error; }
      if (!count) break;
      consume(decoder.write(bytes.subarray(0, count)));
    }
  };
  const stop = (error = false) => {
    if (stopping) return;
    stopping = true; failed = error;
    child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 1000); force.unref();
  };
  process.once("SIGTERM", () => stop()); process.once("SIGINT", () => stop());
  const batch = setInterval(flush, 2000);
  const reader = setInterval(() => { try { readPending(); } catch { stop(true); } }, 100);
  const monitor = setInterval(() => {
    if (!fs.existsSync(readyFile)) return stop();
    if (status.phase !== "storage_error") publish("active");
    if (namespace === "host" || checking) return;
    checking = true;
    execFile("docker", ["inspect", "-f", "{{.State.Pid}}", container], { encoding: "utf8", timeout: 2000 }, (error, stdout) => {
      checking = false;
      if (error || stdout.trim() !== namespace) stop(true);
    });
  }, 5000);
  await new Promise(resolve => {
    child.once("error", () => { failed = true; resolve(); });
    child.once("close", () => { if (!stopping) failed = true; resolve(); });
  });
  clearInterval(batch); clearInterval(monitor); clearInterval(reader);
  readPending(); fs.closeSync(descriptor); flush();
  if (queue.size) failed = true;
  publish(failed ? "error" : "stopped");
  if (failed) throw new Error("Blocked access collector stopped; inspect service logs");
}

module.exports = { schema, parseEvent, insertSql, ulogdConfig };
if (require.main === module) {
  const [db, namespace, container, group, directory, readyFile] = process.argv.slice(2);
  if ((namespace !== "host" && !/^[1-9]\d*$/.test(namespace || "")) || !db || !directory || !readyFile) process.exitCode = 1;
  else collect(db, namespace, container, Number(group), directory, readyFile).catch(error => { console.error(error.message); process.exitCode = 1; });
}
