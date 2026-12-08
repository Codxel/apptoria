import type { DatabaseSync } from "node:sqlite";
import type { Project, ProjectRef, ProjectRegistry, Publication } from "@apptoria/core";
import { inTransaction, openDatabase, schemaVersionOf } from "./open.js";
import type { SqliteOptions } from "./sqlite-task-store.js";

type ProjectRow = { tenant_id: string; project_id: string; location: string; created_at: string };

function toProject(row: ProjectRow): Project {
  return {
    tenantId: row.tenant_id,
    projectId: row.project_id,
    location: row.location,
    createdAt: row.created_at,
  };
}

/** `ProjectRegistry` on the same SQLite file as `SqliteTaskStore` (phase 1). */
export class SqliteProjectRegistry implements ProjectRegistry {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(options: SqliteOptions) {
    this.db = openDatabase(options.path);
    this.now = options.now ?? (() => new Date());
  }

  /** Schema version after migrations. */
  get schemaVersion(): number {
    return schemaVersionOf(this.db);
  }

  private select(ref: ProjectRef): ProjectRow | undefined {
    return this.db
      .prepare(
        "SELECT tenant_id, project_id, location, created_at FROM projects WHERE tenant_id = ? AND project_id = ?",
      )
      .get(ref.tenantId, ref.projectId) as ProjectRow | undefined;
  }

  async upsert(project: Omit<Project, "createdAt">): Promise<Project> {
    return inTransaction(this.db, () => {
      const existing = this.select(project);
      if (existing) {
        if (existing.location !== project.location) {
          throw new Error(
            `Project ${project.tenantId}/${project.projectId} is already registered at ${existing.location}, not ${project.location}`,
          );
        }
        return toProject(existing);
      }
      const createdAt = this.now().toISOString();
      this.db
        .prepare(
          "INSERT INTO projects (tenant_id, project_id, location, created_at) VALUES (?, ?, ?, ?)",
        )
        .run(project.tenantId, project.projectId, project.location, createdAt);
      return {
        tenantId: project.tenantId,
        projectId: project.projectId,
        location: project.location,
        createdAt,
      };
    });
  }

  async get(ref: ProjectRef): Promise<Project | undefined> {
    const row = this.select(ref);
    return row ? toProject(row) : undefined;
  }

  async list(tenantId: string): Promise<Project[]> {
    const rows = this.db
      .prepare(
        "SELECT tenant_id, project_id, location, created_at FROM projects WHERE tenant_id = ? ORDER BY project_id",
      )
      .all(tenantId) as ProjectRow[];
    return rows.map(toProject);
  }

  /** Records one push attempt of `apptoria publish` (design 10, step 7). */
  async recordPublication(p: Publication): Promise<void> {
    this.db
      .prepare(
        "INSERT INTO publications (tenant_id, project_id, remote_name, remote_url, ref, sha, at, by, result) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(p.tenantId, p.projectId, p.remoteName, p.remoteUrl, p.ref, p.sha, p.at, p.by, p.result);
  }

  /** The publications of a product, newest first. */
  async publications(ref: ProjectRef, limit = 20): Promise<Publication[]> {
    const rows = this.db
      .prepare(
        "SELECT tenant_id, project_id, remote_name, remote_url, ref, sha, at, by, result FROM publications WHERE tenant_id = ? AND project_id = ? ORDER BY seq DESC LIMIT ?",
      )
      .all(ref.tenantId, ref.projectId, limit) as {
      tenant_id: string;
      project_id: string;
      remote_name: string;
      remote_url: string;
      ref: string;
      sha: string;
      at: string;
      by: string;
      result: string;
    }[];
    return rows.map((r) => ({
      tenantId: r.tenant_id,
      projectId: r.project_id,
      remoteName: r.remote_name,
      remoteUrl: r.remote_url,
      ref: r.ref,
      sha: r.sha,
      at: r.at,
      by: r.by,
      result: r.result as Publication["result"],
    }));
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
