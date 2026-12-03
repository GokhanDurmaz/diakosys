/**
 * Diakosys error types for typed error handling.
 */

export class UnknownAgentError extends Error {
  readonly agentId: string;

  constructor(agentId: string) {
    super(`Unknown agent: ${agentId}`);
    this.name = "UnknownAgentError";
    this.agentId = agentId;
  }
}

export class AgentNotFoundError extends Error {
  readonly agentId: string;

  constructor(agentId: string) {
    super(`Agent not found: "${agentId}"`);
    this.name = "AgentNotFoundError";
    this.agentId = agentId;
  }
}

export class CatalogUnavailableError extends Error {
  constructor(message?: string, options?: ErrorOptions) {
    super(
      message === undefined
        ? "OpenCode agent catalog unavailable"
        : `OpenCode agent catalog unavailable: ${message}`,
      options,
    );
    this.name = "CatalogUnavailableError";
  }
}
