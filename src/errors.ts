export class BridgeError extends Error {
  public constructor(
    public readonly code: string,
    message: string,
    public readonly causeValue?: unknown,
  ) {
    super(
      message,
      causeValue === undefined ? undefined : { cause: causeValue },
    );
    this.name = "BridgeError";
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
