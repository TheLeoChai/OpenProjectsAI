import { processSetup } from "../setup-state.js";
import { memoryDir } from "./dir.js";
import { renderMemoryBlock } from "./render.js";
import { readDoc } from "./store.js";

export interface Delivery {
  /** The text to put in the prompt prefix. Never empty. */
  block: string;
  injected_bytes: number;
  /** The store version the block was rendered from. */
  version: number;
}

/** What agent_status reports for an agent that was given memory: when, how much, from which version. */
export interface DeliveryNote {
  injected_bytes: number;
  version: number;
  at: "create" | "resume";
}

/**
 * The memory block for an agent about to start in `cwd`, or null: the layer is off (nothing is read, nothing written), the
 * project has no notes, or the store cannot be read. Delivery must never stop an agent from starting, so a failure is null.
 */
export function memoryDelivery(cwd: string, stateDir: string, enabled: boolean = processSetup().memory.on): Delivery | null {
  if (!enabled) return null;
  try {
    const doc = readDoc(memoryDir(cwd, stateDir));
    const block = renderMemoryBlock(doc);
    return block ? { block, injected_bytes: Buffer.byteLength(block, "utf8"), version: doc.version } : null;
  } catch {
    return null;
  }
}

export function deliveryNote(d: Delivery, at: DeliveryNote["at"]): DeliveryNote {
  return { injected_bytes: d.injected_bytes, version: d.version, at };
}
