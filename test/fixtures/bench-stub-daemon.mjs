// Stand-in for the hub's detached session daemon: answers /v1/health with its pid and database path, and (started with
// its working directory inside a run folder) keeps that folder locked on Windows, as the real daemon did.
import http from "node:http";

const [port, db] = process.argv.slice(2);
http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ ok: true, pid: process.pid, db }));
}).listen(Number(port), "127.0.0.1", () => process.stdout.write("ready\n"));
