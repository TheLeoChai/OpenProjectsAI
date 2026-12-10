// Child process for test/memory-store.test.mjs.
//   node memory-writer.mjs add <dir> <tag> <count>   append <count> mid entries one by one, retrying a stale version
//   node memory-writer.mjs die <dir>                 start an update and exit between writing the temp files and renaming them
import { applyUpdate, readDoc } from "../../dist/memory/store.js";

const [mode, dir, tag, count] = process.argv.slice(2);
if (mode === "add") {
  for (let i = 0; i < Number(count); i++) {
    for (;;) {
      const r = await applyUpdate(dir, { add: [{ id: `${tag}-${i}`, text: `note ${tag} ${i}`, source: "agent", turn: i }], drop: [] }, readDoc(dir).version);
      if (r.ok) break;
      if (r.error !== "stale") {
        console.error(JSON.stringify(r));
        process.exit(1);
      }
    }
  }
} else if (mode === "die") {
  await applyUpdate(dir, { add: [{ id: "dying", text: "never committed", source: "agent", turn: 9 }], drop: [] }, readDoc(dir).version, {
    beforeCommit: () => process.exit(3),
  });
}
