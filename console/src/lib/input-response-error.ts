export class InputResponseRejectedError extends Error {
  constructor() {
    super("Puffle could not accept this answer. Try again.");
    this.name = "InputResponseRejectedError";
  }
}
