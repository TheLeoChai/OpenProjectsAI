export const SOURCES = ["agent", "rule", "worker", "user"] as const;
export type Source = (typeof SOURCES)[number];

export type Tier = "high" | "mid";

export interface Entry {
  /** 1 to 64 characters of `A-Z a-z 0-9 _ . -`. */
  id: string;
  /** One line. */
  text: string;
  source: Source;
  turn: number;
}

/** What `applyUpdate` accepts for an addition: an entry and the tier it goes to (mid when absent). */
export type AddEntry = Entry & { tier?: Tier };

export interface MemoryDoc {
  version: number;
  high: Entry[];
  mid: Entry[];
  compactedThrough: number;
}

/** Bytes of the entry lines a tier may hold (the lines as written to its file, front matter not counted). */
export const CAPS: Record<Tier, number> = { high: 2048, mid: 8192 };
