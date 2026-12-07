// Seams every context uses: time, randomness, rendering, hashing.

export interface Clock {
  now(): Date;
}

export interface Renderer {
  render(template: string, context: Record<string, unknown>): string;
}

export interface Random {
  bytes(n: number): Uint8Array;
  choice<T>(seq: readonly T[]): T;
}

export interface SessionIds {
  next(): Promise<string>;
}

export interface Transactions {
  sync<T>(fn: () => T): T;
}

export interface Hasher {
  sha256Hex(text: string): Promise<string>;
}

/** A port's methods with the RPC promise removed: the cell-local adapter shape. */
export type Sync<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => Promise<infer R> ? (...args: A) => R : T[K];
};
