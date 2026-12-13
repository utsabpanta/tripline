// Programmatic API: everything the CLI uses.
export * from "@tripline/core";
export { generateMutants, applyMutant, describeMutant, importMutationReport, type Mutant, type MutatorName } from "@tripline/mutate";
export { ClaudeCliRunner, AgentSdkRunner, ScriptedRunner, type AgentRunner, type AgentTask, type AgentResult } from "@tripline/agent";
export { summary } from "./format.js";
