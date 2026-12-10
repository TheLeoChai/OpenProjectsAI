// Claude Code writes a transcript for every session into <config dir>/projects/<project>/<session id>.jsonl, and a hub
// agent does the same. The benchmark runs in the owner's real login (a separate CLAUDE_CONFIG_DIR would lose it), so the
// runs' transcripts land next to the owner's own. The harness records the session ids a run produced and removes exactly
// those files afterwards: matched by id and nothing else.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/; // a bare file stem: never a path, never a glob

export const transcriptRoot = (env = process.env) => path.join(env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"), "projects");

/** Remove `<root>/<project>/<id>.jsonl` for each given session id. Returns the files removed. Ids that are not plain ids are ignored. */
export function deleteTranscripts(ids, root = transcriptRoot()) {
  const wanted = [...new Set([...ids].filter((id) => typeof id === "string" && SAFE_ID.test(id)))];
  const removed = [];
  if (!wanted.length || !fs.existsSync(root)) return removed;
  for (const d of fs.readdirSync(root, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    for (const id of wanted) {
      const file = path.join(root, d.name, `${id}.jsonl`);
      try { if (fs.statSync(file).isFile()) { fs.rmSync(file); removed.push(file); } } catch { /* not in this project folder, or already gone */ }
    }
  }
  return removed;
}
