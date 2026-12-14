/**
 * Agent catalog and validation tests.
 *
 * Tests for the new agent discovery, validation, and assignment checking
 * system implemented in src/agent-catalog.ts.
 */

import assert from "node:assert";
import { describe, it, before, after } from "node:test";
import { strict as assertStrict } from "node:assert";

import { MockOpenCodeAdapter } from "../src/opencode.ts";
import { loadAgentCatalog, validateAssignments, assertAgentUsable } from "../src/agent-catalog.ts";
import type { AgentDescriptor } from "../src/agent-catalog.ts";
import { UnknownAgentError } from "../src/errors.ts";

/** Build a typed agent descriptor fixture. */
function agent(
  id: string,
  name: string,
  mode: AgentDescriptor["mode"] = "primary",
): AgentDescriptor {
  return { id, name, mode, hidden: false };
}

void describe("Agent Catalog", () => {
  let adapter: MockOpenCodeAdapter;

  before(() => {
    adapter = new MockOpenCodeAdapter(() => "mock response");
  });

  after(async () => {
    await adapter.close();
  });

  void describe("validateAssignments", () => {
    void it("rejects empty assignments", () => {
      const stages = [
        { name: "Build", agentAssignments: [] },
      ];
      const errors = validateAssignments(stages, new Map());
      assert.strictEqual(errors.length, 1);
      assert.ok(errors[0]?.includes("no valid agent assigned"));
    });

    void it("rejects multiple assignments", () => {
      const stages = [
        { name: "Build", agentAssignments: ["build", "plan"] },
      ];
      const catalog = new Map([["build", agent("build", "Build Agent")]]);
      const errors = validateAssignments(stages, catalog);
      assert.strictEqual(errors.length, 1);
      assert.ok(errors[0]?.includes("multiple agents"));
    });

    void it("accepts single valid assignment", () => {
      const stages = [
        { name: "Build", agentAssignments: ["build"] },
      ];
      const catalog = new Map([["build", agent("build", "Build Agent")]]);
      const errors = validateAssignments(stages, catalog);
      assert.strictEqual(errors.length, 0);
    });

    void it("rejects unknown agent", () => {
      const stages = [
        { name: "Build", agentAssignments: ["unknown-agent"] },
      ];
      const catalog = new Map([["build", agent("build", "Build Agent")]]);
      const errors = validateAssignments(stages, catalog);
      assert.strictEqual(errors.length, 1);
      assert.ok(errors[0]?.includes("unknown agent"));
    });

    void it("rejects subagent-only agent for primary dispatch", () => {
      const stages = [
        { name: "Review", agentAssignments: ["diakosys-reviewer"] },
      ];
      const catalog = new Map([
        ["diakosys-reviewer", agent("diakosys-reviewer", "Reviewer Agent", "subagent")],
      ]);
      const errors = validateAssignments(stages, catalog, "primary");
      assert.strictEqual(errors.length, 1);
      assert.ok(errors[0]?.includes("cannot run as a subagent"));
    });

    void it("accepts primary agent for primary dispatch", () => {
      const stages = [
        { name: "Build", agentAssignments: ["build"] },
      ];
      const catalog = new Map([
        ["build", agent("build", "Build Agent")],
      ]);
      const errors = validateAssignments(stages, catalog, "primary");
      assert.strictEqual(errors.length, 0);
    });

    void it("accepts all-mode agents", () => {
      const stages = [
        { name: "Plan", agentAssignments: ["plan"] },
      ];
      const catalog = new Map([
        ["plan", agent("plan", "Plan Agent", "all")],
      ]);
      const errors = validateAssignments(stages, catalog, "primary");
      assert.strictEqual(errors.length, 0);
    });

    void it("rejects subagent-only agents in general workflow", () => {
      const stages = [
        { name: "Review", agentAssignments: ["diakosys-reviewer"] },
      ];
      const catalog = new Map([
        ["diakosys-reviewer", agent("diakosys-reviewer", "Reviewer Agent", "subagent")],
      ]);
      const errors = validateAssignments(stages, catalog);
      assert.strictEqual(errors.length, 1);
      assert.ok(errors[0]?.includes("cannot run as a subagent"));
    });

    void it("handles whitespace-only IDs", () => {
      const stages = [
        { name: "Build", agentAssignments: ["   "] },
      ];
      const errors = validateAssignments(stages, new Map());
      assert.strictEqual(errors.length, 1);
      assert.ok(errors[0]?.includes("no valid agent assigned"));
    });

    void it("accepts blank assignments array", () => {
      const stages: { name: string; agentAssignments: string[] }[] = [];
      const errors = validateAssignments(stages, new Map());
      assert.strictEqual(errors.length, 0);
    });

    void it("validates multiple stages independently", () => {
      const stages = [
        { name: "Build", agentAssignments: ["build"] },
        { name: "Plan", agentAssignments: ["unknown"] },
        { name: "Review", agentAssignments: ["diakosys-reviewer"] },
      ];
      const catalog = new Map([
        ["build", agent("build", "Build Agent")],
        ["diakosys-reviewer", agent("diakosys-reviewer", "Reviewer Agent", "subagent")],
      ]);
      const errors = validateAssignments(stages, catalog);
      assert.strictEqual(errors.length, 2);
      assert.ok(errors[0]?.includes("unknown agent"));
      assert.ok(errors[1]?.includes("cannot run as a subagent"));
    });
  });

  void describe("assertAgentUsable", () => {
    void it("throws UnknownAgentError for unknown ID", async () => {
      try {
        await assertAgentUsable(adapter, "unknown-agent");
        assert.fail("Should have thrown UnknownAgentError");
      } catch (err) {
        assertStrict(err instanceof UnknownAgentError);
        assert.strictEqual((err).agentId, "unknown-agent");
      }
    });

    void it("returns agent descriptor for known ID", async () => {
      const mockAdapter = new MockOpenCodeAdapter(() => "mock");
      mockAdapter.listAgents = () =>
        Promise.resolve([agent("build", "Build Agent")]);

      const result = await assertAgentUsable(mockAdapter, "build");
      assert.strictEqual(result.id, "build");
      assert.strictEqual(result.name, "Build Agent");
      assert.strictEqual(result.mode, "primary");
      assert.strictEqual(result.hidden, false);
    });

    void it("rejects subagent-only agents for primary dispatch", async () => {
      const mockAdapter = new MockOpenCodeAdapter(() => "mock");
      mockAdapter.listAgents = () =>
        Promise.resolve([agent("diakosys-reviewer", "Reviewer Agent", "subagent")]);

      try {
        await assertAgentUsable(mockAdapter, "diakosys-reviewer", "primary");
        assert.fail("Should have thrown error");
      } catch (err) {
        assertStrict(err instanceof Error);
        assert.ok(err.message.includes("cannot run as a subagent"));
      }
    });
  });

  void describe("loadAgentCatalog", () => {
    void it("returns empty array from mock adapter", async () => {
      const catalog = await loadAgentCatalog(adapter);
      assert.strictEqual(catalog.length, 0);
    });
  });
});

void describe("Validation Edge Cases", () => {
  void it("handles null agentAssignments", () => {
    const stages = [
      { name: "Build", agentAssignments: null as unknown as string[] },
    ];
    const errors = validateAssignments(stages, new Map());
    assert.strictEqual(errors.length, 1);
    const error = errors[0] ?? "";
    assert.ok(
      error.includes("must be an array") || error.includes("no valid agent"),
      `unexpected validation error: ${error}`,
    );
  });

  void it("does not report assignment errors for undefined stage names", () => {
    // Stage-name validation belongs to validateWorkflow(Input); the assignment
    // validator must still evaluate a known agent without crashing.
    const stages = [
      { name: undefined as unknown as string, agentAssignments: ["build"] },
    ];
    const catalog = new Map([["build", agent("build", "Build Agent")]]);
    const errors = validateAssignments(stages, catalog);
    assert.strictEqual(errors.length, 0);
  });

  void it("accepts mixed valid/invalid stages (returns all errors)", () => {
    const stages: { name: string; agentAssignments: string[] }[] = [
      { name: "Valid Stage", agentAssignments: ["build"] },
      { name: "Invalid Stage", agentAssignments: ["nonexistent"] },
    ];
    const catalog = new Map([["build", agent("build", "Build Agent")]]);
    const errors = validateAssignments(stages, catalog);
    assert.strictEqual(errors.length, 1);
    assert.ok(errors[0]?.includes("unknown agent"));
  });
});
