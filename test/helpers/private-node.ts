import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";

/**
 * A node binary at an absolute path with a space in it, the way the desktop
 * app's private runtime lives under "Application Support". It is a symlink to
 * the node running the tests, so it works without a download.
 */
export function privateNode(home: string): string {
  const bin = join(home, "Application Support", "runtime", "node-v0.0.0", "bin");
  mkdirSync(bin, { recursive: true });
  const node = join(bin, "node");
  symlinkSync(process.execPath, node);
  return node;
}

/** A PATH with the basic tools the installers use, but not this test's node. */
export const PATH_WITHOUT_TEST_NODE = "/usr/bin:/bin";
