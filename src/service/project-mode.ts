import type { ResolvedProjectRoute, SandboxMode } from "../types.js";

export class ProjectModeStore {
  readonly #overrides = new Map<string, SandboxMode>();

  public get(route: ResolvedProjectRoute): SandboxMode {
    return this.#overrides.get(route.projectId) ?? route.sandbox;
  }

  public set(projectId: string, mode: SandboxMode): void {
    this.#overrides.set(projectId, mode);
  }

  public clear(projectId: string): void {
    this.#overrides.delete(projectId);
  }
}
