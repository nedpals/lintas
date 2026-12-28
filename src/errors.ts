export class BridgeError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 500,
  ) {
    super(message);
    this.name = 'BridgeError';
  }
}

export function asBridgeError(
  error: unknown,
  fallbackCode: string,
  fallbackStatus = 500,
): BridgeError {
  if (error instanceof BridgeError) return error;
  if (error instanceof Error) return new BridgeError(fallbackCode, error.message, fallbackStatus);
  return new BridgeError(fallbackCode, String(error), fallbackStatus);
}
