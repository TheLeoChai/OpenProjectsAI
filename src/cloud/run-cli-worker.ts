import { parentPort, workerData } from "node:worker_threads";
import { runCli, type RunOptions } from "./exec.js";

/**
 * Worker entry of runCliOffThread (exec.ts): runs one runCli and posts its result. On Windows `child_process.spawn`
 * calls CreateProcess on the calling thread, and starting `agy.exe` held the daemon's event loop for 1.6 to 3.9 s
 * (measured with a CPU profile of the daemon's cloud poller, audit round 20 item 7); here that wait is this worker's.
 */
const { command, args, opts } = workerData as { command: string; args: string[]; opts: RunOptions };
parentPort!.postMessage(await runCli(command, args, opts));
