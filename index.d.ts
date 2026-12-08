/**
 * memex — zero-copy memory exchange.
 *
 * `alloc` / `get` return an ArrayBuffer whose backing store is the pool
 * memory itself. Keep the Space alive while using any buffer it returned.
 */
export interface Space {
  /** Allocate `bytes` under `name`; returns a zero-copy writable ArrayBuffer. */
  alloc(name: string, bytes: number): ArrayBuffer;
  /** Zero-copy ArrayBuffer view of a region created by `alloc`. */
  get(name: string): ArrayBuffer;
  /** Remove the name. Heap bytes are reclaimed at `close()`. */
  drop(name: string): void;
  /** All live names, sorted. */
  keys(): string[];
  /** Release the pool; all previously returned buffers become invalid. */
  close(): void;
}

/** Anonymous in-process pool. */
export function open(size?: number): Space;
/** File-backed shared memory, visible across processes. */
export function open(path: string, size?: number): Space;
