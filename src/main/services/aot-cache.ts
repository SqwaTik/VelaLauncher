import { createHash } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import { join } from "node:path";
import { clientRuntimeDirectory } from "./client-runtime";

/**
 * Java 25 ahead-of-time cache (JEP 483/514/515). A cache that is already on disk is used: the JVM maps it instead of
 * loading, verifying and linking those classes again, and silently runs without it when it does not fit.
 *
 * The launcher no longer records one by itself. A recording run (-XX:AOTCacheOutput) hung the modded client before
 * its first log line on real setups (26.3: no window, no log, three launches in a row), and on the main install it
 * never produced a cache in three tries either. A start-up speed-up is not worth a game that does not start.
 */
export interface AotPlan {
  args: string[];
  /** Call when the game has exited. */
  finished(): Promise<void>;
}

const noPlan: AotPlan = { args: [], finished: async () => {} };

export async function prepareAotCache(options: {
  root: string;
  javaPath: string;
  javaVersion: string;
  javaMajor: number;
  classpath: string[];
  jvmArgs: string[];
}): Promise<AotPlan> {
  if (options.javaMajor < 25) return noPlan;
  // The player set up a cache (or CDS archive) of their own: theirs wins.
  if (options.jvmArgs.some((arg) => /^-XX:(AOT|SharedArchiveFile|\+AutoCreateSharedArchive|ArchiveClassesAtExit)/.test(arg)))
    return noPlan;
  const directory = join(clientRuntimeDirectory(options.root), "aot");
  const key = createHash("sha1")
    .update(
      JSON.stringify([
        options.javaPath,
        options.javaVersion,
        options.classpath,
        // Options the cache depends on (collector, compressed pointers through the heap size).
        options.jvmArgs.filter((arg) => /^-(XX:|Xm[sx])/.test(arg)),
      ]),
    )
    .digest("hex")
    .slice(0, 16);
  const cache = join(directory, `vela-${key}.aot`);
  try {
    if (existsSync(cache)) return { args: [`-XX:AOTCache=${cache}`], finished: async () => {} };
    // Leftovers of interrupted recordings (a configuration can reach 150 MB) only take space.
    if (existsSync(directory))
      for (const name of await fs.readdir(directory))
        if (/^vela-[0-9a-f]+\.aot(\.config)?$/.test(name)) await fs.rm(join(directory, name), { force: true });
  } catch {
    // The cache is optional.
  }
  return noPlan;
}
