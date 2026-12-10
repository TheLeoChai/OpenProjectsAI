import { cloudDoctor } from "./doctor.js";

/**
 * `node dist/cloud/cli.js doctor`. Summoning is the `cloud_summon` tool of the cloud layer; there is no summon command here.
 */
const [command, ...rest] = process.argv.slice(2);
const flags: Record<string, string> = {};
for (let i = 0; i < rest.length; i++) if (rest[i].startsWith("--")) flags[rest[i].slice(2)] = rest[i + 1]?.startsWith("--") || rest[i + 1] === undefined ? "true" : rest[++i];

function usage(code: number): never {
  console.error(
    "usage:\n" +
      "  cloud/cli.js doctor [--read-only]   (--read-only: starts no CLI and writes no file; the install runs it this way)\n" +
      "summon a cloud session with the cloud_summon tool (enable the layer: npx openprojects enable cloud, or node dist/setup.js enable cloud from a checkout)",
  );
  process.exit(code);
}

if (command === "doctor") {
  const lines = await cloudDoctor(process.env, { readOnly: flags["read-only"] === "true" });
  for (const l of lines) console.log(`${l.status.padEnd(10)} ${l.name}: ${l.detail}`);
  process.exit(lines.some((l) => l.status === "FAIL") ? 1 : 0);
}

usage(command ? 2 : 0);
