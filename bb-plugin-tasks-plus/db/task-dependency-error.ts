export class TaskDependencyError extends Error {
  readonly code: "dependency_self" | "dependency_cycle";
  constructor(code: "dependency_self" | "dependency_cycle", message: string) {
    super(message);
    this.code = code;
    this.name = "TaskDependencyError";
  }
}
