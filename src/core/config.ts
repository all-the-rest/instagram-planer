import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export interface AppConfig {
  /** Root of all local app data. Never exposed to agents wholesale. */
  dataDir: string;
  /** Private SQLite database. */
  databasePath: string;
  /** Sanitized allowed copies and large previews. */
  mediaDir: string;
  /** Generated preview images. */
  previewDir: string;
  /** Exported ordered media for manual or API publishing. */
  exportDir: string;
  /** Temporary per-job tunnel exports; cleaned after jobs. */
  stagingDir: string;
}

export function defaultDataDir(): string {
  const xdg = process.env["XDG_DATA_HOME"];
  if (xdg && isAbsolute(xdg)) return join(xdg, "instagram-planer");
  return join(homedir(), "Library", "Application Support", "instagram-planer");
}

/**
 * Resolve the local data layout. `--data-dir` wins over the environment.
 * Directories are created lazily so read-only commands never mutate state.
 */
export function resolveConfig(options: { dataDir?: string; create?: boolean } = {}): AppConfig {
  const dataDir = resolve(options.dataDir ?? defaultDataDir());
  const config: AppConfig = {
    dataDir,
    databasePath: join(dataDir, "planer.sqlite"),
    mediaDir: join(dataDir, "media"),
    previewDir: join(dataDir, "previews"),
    exportDir: join(dataDir, "exports"),
    stagingDir: join(dataDir, "staging"),
  };
  if (options.create) {
    for (const dir of [config.dataDir, config.mediaDir, config.previewDir, config.exportDir, config.stagingDir]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }
  return config;
}
