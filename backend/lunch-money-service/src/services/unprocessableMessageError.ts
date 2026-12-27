// A message that can never be processed, however often it is retried.
// It is logged and skipped so it does not block its partition.
export default class UnprocessableMessageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnprocessableMessageError';
  }
}
