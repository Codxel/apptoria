import { existsSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isLessonPath, type LearnedBrainStore } from "@apptoria/core";

/**
 * `LearnedBrainStore` under `<home>/learned` (milestone 5 design 7.6): factory-scope lessons in
 * `learned/brain/lessons/`, read as part of the factory layer, and removed ones moved to
 * `learned/removed/`. Never the tracked brain of the factory clone.
 */
export class FsLearnedBrain implements LearnedBrainStore {
  private readonly root: string;

  /** @param root `<APPTORIA_HOME>/learned`. */
  constructor(root: string) {
    this.root = resolve(root);
  }

  dir(): string {
    return join(this.root, "brain");
  }

  private relative(path: string): string[] {
    const normalized = path.replaceAll("\\", "/");
    if (!isLessonPath(normalized) || normalized.split("/").some((p) => p === "." || p === "..")) {
      throw new Error(
        `A learned entry must be brain/lessons/<name>.md, got ${JSON.stringify(path)}`,
      );
    }
    return normalized.slice("brain/".length).split("/");
  }

  async put(path: string, text: string): Promise<void> {
    const target = join(this.dir(), ...this.relative(path));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text, "utf8");
  }

  async remove(path: string): Promise<void> {
    const parts = this.relative(path);
    const source = join(this.dir(), ...parts);
    if (!existsSync(source)) return;
    const base = join(this.root, "removed", ...parts);
    let target = base;
    for (let n = 2; existsSync(target); n++) target = base.replace(/\.md$/, `-${n}.md`);
    await mkdir(dirname(target), { recursive: true });
    await rename(source, target);
  }
}
