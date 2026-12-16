import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ContentSourceAdapter, SourceArticle } from "./contract.ts";

/**
 * Fixture adapter for tests and demos: reads one JSON article per file.
 * A site-specific real adapter lives outside this repository and implements
 * the same contract.
 */
export class FixtureContentSourceAdapter implements ContentSourceAdapter {
  readonly id = "fixture";
  private readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
  }

  listArticles(): SourceArticle[] {
    return readdirSync(this.directory)
      .filter((entry) => entry.endsWith(".json"))
      .sort()
      .map((entry) => JSON.parse(readFileSync(join(this.directory, entry), "utf8")) as SourceArticle);
  }
}
