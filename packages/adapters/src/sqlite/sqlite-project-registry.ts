import type { DatabaseSync } from "node:sqlite";
import type { Project, ProjectRef, ProjectRegistry } from "@apptoria/core";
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

  async close(): Promise<void> {
    this.db.close();
  }
}
