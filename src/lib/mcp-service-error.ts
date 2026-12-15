export class McpServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpServiceError";
  }
}
