import type { DatabaseSync } from "node:sqlite";
import { UnknownAgentError } from "../src/errors.ts";
import type { CoordinatorAuthority } from "../src/locks.ts";
import type { AgentDescriptor } from "../src/opencode.ts";
import type { Proposal } from "../src/proposal.ts";

/**
 * `fetch(...).json()` is typed as `Promise<any>`, so a test that casts a
 * response body reads every field as `any` and a shape change becomes a silent
 * `undefined` comparison. The helpers below return `unknown` and narrow one
 * field at a time: a response that no longer matches what the test asserts
 * throws with the endpoint and field name instead of passing quietly.
 */
export type JsonObject = Record<string, unknown>;

export function asJsonObject(value: unknown, context = "response"): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(
      `${context}: expected a JSON object, received ${value === null ? "null" : typeof value}`,
    );
  }
  // The guard above proves `value` is a non-array object; JSON objects are
  // keyed by string, so this is the boundary between `unknown` and a record.
  return value as JsonObject;
}

export function asJsonArray(value: unknown, context = "response"): unknown[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`${context}: expected a JSON array, received ${typeof value}`);
  }
  return value;
}

export async function readJsonObject(response: Response, context = "response"): Promise<JsonObject> {
  return asJsonObject(await response.json(), context);
}

export async function readJsonArray(response: Response, context = "response"): Promise<unknown[]> {
  return asJsonArray(await response.json(), context);
}

export function stringField(object: JsonObject, field: string, context = "response"): string {
  const value = object[field];
  if (typeof value !== "string") {
    throw new TypeError(`${context}: field "${field}" is ${typeof value}, expected string`);
  }
  return value;
}

export function numberField(object: JsonObject, field: string, context = "response"): number {
  const value = object[field];
  if (typeof value !== "number") {
    throw new TypeError(`${context}: field "${field}" is ${typeof value}, expected number`);
  }
  return value;
}

/** A field that the API may legitimately omit or send as null. */
export function optionalNumberField(object: JsonObject, field: string, context = "response"): number | undefined {
  const value = object[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number") {
    throw new TypeError(`${context}: field "${field}" is ${typeof value}, expected number or null`);
  }
  return value;
}

export function optionalStringField(object: JsonObject, field: string, context = "response"): string | undefined {
  const value = object[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new TypeError(`${context}: field "${field}" is ${typeof value}, expected string or null`);
  }
  return value;
}

/** A field the API may send as `null` (read state, optional links). */
export function nullableNumberField(object: JsonObject, field: string, context = "response"): number | null {
  const value = object[field];
  if (value === null) return null;
  if (typeof value !== "number") {
    throw new TypeError(`${context}: field "${field}" is ${typeof value}, expected number or null`);
  }
  return value;
}

export function booleanField(object: JsonObject, field: string, context = "response"): boolean {
  const value = object[field];
  if (typeof value !== "boolean") {
    throw new TypeError(`${context}: field "${field}" is ${typeof value}, expected boolean`);
  }
  return value;
}

export function objectField(object: JsonObject, field: string, context = "response"): JsonObject {
  return asJsonObject(object[field], `${context}: field "${field}"`);
}

export function arrayField(object: JsonObject, field: string, context = "response"): unknown[] {
  return asJsonArray(object[field], `${context}: field "${field}"`);
}

/**
 * Restore the listed environment variables to how they were before a test
 * overrode them. A variable that was originally absent is deleted rather than
 * assigned `undefined`, which Node would otherwise store as the literal string
 * "undefined" and leak into later tests.
 */
export function restoreEnv(vars: Readonly<Record<string, string | undefined>>): void {
  for (const key of Object.keys(vars)) {
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
}

/** Test coordinator: stamps the instance lock row as the test's authority. */
export function coordinatorAuth(db: DatabaseSync): CoordinatorAuthority {
  const owner = "orchestrator-test";
  const row = db.prepare("SELECT owner, generation FROM instance_locks WHERE id = 1").get() as
    | { owner: string; generation: number }
    | undefined;
  if (row?.owner !== owner) {
    db.prepare(
      "UPDATE instance_locks SET owner = ?, generation = generation + 1, expires_at = ? WHERE id = 1",
    ).run(owner, Date.now() + 600_000);
  }
  const refreshed = db.prepare("SELECT generation FROM instance_locks WHERE id = 1").get() as { generation: number };
  return { owner, generation: refreshed.generation, lockTtlMs: 120_000 };
}

/**
 * Deterministic agent catalog shared by adapter test doubles.
 *
 * These fixtures mirror the public agents that appear in test workflows.
 * Stubs delegate to `listStubAgents`/`getStubAgent` so every adapter exposes
 * the same catalog contract without reaching a live OpenCode server.
 */
export const STUB_AGENTS: readonly AgentDescriptor[] = [
  { id: "agent-a", name: "Agent A", description: "Default workflow agent", mode: "all", hidden: false },
  { id: "build", name: "Build", description: "Build agent", mode: "primary", hidden: false },
  { id: "plan", name: "Plan", description: "Plan agent", mode: "primary", hidden: false },
  { id: "diakosys-reviewer", name: "Diakosys Reviewer", description: "Review agent", mode: "subagent", hidden: false },
];

/** Return the shared stub catalog as a fresh array. */
export function listStubAgents(): Promise<AgentDescriptor[]> {
  return Promise.resolve([...STUB_AGENTS]);
}

/** Look up a stub agent by ID; unknown IDs raise the typed project error. */
export function getStubAgent(agentId: string): Promise<AgentDescriptor> {
  const agent = STUB_AGENTS.find((candidate) => candidate.id === agentId);
  if (agent === undefined) return Promise.reject(new UnknownAgentError(agentId));
  return Promise.resolve(agent);
}

/** Fully valid proposal used as the base for test payloads. Evidence file
 *  resolves in the tmp repos every affected test creates. */
export function makeProposal(overrides: Partial<Proposal> = {}): Proposal {
  return {
    title: "Guard evaluator against NaN samples",
    problem: "Non-finite samples reach the health evaluator and corrupt the score",
    rationale: "The evaluator must reject non-finite sampled values",
    evidence: [
      { file: "src/main/java/io/diakosys/HealthEvaluator.java", observation: "sampled value is not finite" },
    ],
    approach: "Pin the sample before scoring and reject NaN/Infinity",
    outcome: "The health score stays finite for every sample",
    priority: 6,
    complexity: "low",
    verification: ["run the health evaluator tests"],
    ...overrides,
  };
}
