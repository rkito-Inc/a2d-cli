export class SignInError extends Error {
  constructor(
    message: string,
    /** The sign-in server's error code, when it gave one. */
    readonly code?: string,
  ) {
    super(message);
  }
}
