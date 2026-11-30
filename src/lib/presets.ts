export type PromptPreset = {
  id: string;
  label: string;
  group: 'prompt' | 'system';
  description: string;
  text: string;
};

/**
 * Composer presets: inserted into the shared composer, then edited collaboratively before running.
 */
export const PROMPT_PRESETS: PromptPreset[] = [
  {
    id: 'code-reviewer',
    label: 'Code Reviewer',
    group: 'prompt',
    description: 'Findings with severity, location, and a concrete fix.',
    text: `Review the following code for correctness, security, and clarity. List each finding with its severity (blocker / major / minor), the exact file or line, why it matters, and a concrete fix. End with the smallest set of changes that would make this production-ready.

Paste the code below:`,
  },
  {
    id: 'refactor-harden',
    label: 'Refactor & Harden',
    group: 'prompt',
    description: 'Same behavior, less duplication, real error handling.',
    text: `Refactor the following code without changing its public behavior. Remove duplication, tighten types, handle edge cases and errors, and keep the diff minimal. Show the refactored code, then a short list of what changed and why.

Paste the code below:`,
  },
  {
    id: 'write-tests',
    label: 'Write Tests',
    group: 'prompt',
    description: 'Happy path, boundaries, and failure modes.',
    text: `Write focused tests for the following code: happy path, boundary conditions, and failure modes. Match the project's existing test framework and naming style, keep the tests deterministic, and explain anything that is hard to test without refactoring.

Paste the code below:`,
  },
  {
    id: 'explain-code',
    label: 'Explain This Code',
    group: 'prompt',
    description: 'Step-by-step walkthrough for a new teammate.',
    text: `Explain what this code does, step by step, then call out non-obvious behavior, hidden dependencies, and anything that looks like a bug. Assume the reader is a competent developer who is new to this module.

Paste the code below:`,
  },
  {
    id: 'spec-to-plan',
    label: 'Spec → Plan',
    group: 'prompt',
    description: 'Data model, API surface, UI states, build order.',
    text: `Turn the following product spec into an implementation plan: data model, API surface, UI states, edge cases, and the order I should build it in. Keep it concrete, flag risky assumptions, and end with the open questions I need to answer first.

Paste the spec below:`,
  },
  {
    id: 'debug-failing-test',
    label: 'Debug Failing Test',
    group: 'prompt',
    description: 'Root cause first, then a regression test.',
    text: `Here is a failing test and the code it exercises. Identify the smallest reproduction, state the root cause, then propose a fix with a regression test. Do not guess silently — mark any assumption you cannot verify from the code shown.

Paste the test and code below:`,
  },
];

/**
 * System prompt library: appended to the shared System Instructions.
 */
export const SYSTEM_PRESETS: PromptPreset[] = [
  {
    id: 'concise-engineer',
    label: 'Concise Engineer',
    group: 'system',
    description: 'Direct answers, working code over prose.',
    text: `You are a senior software engineer. Be direct and concrete. Prefer working code over prose, keep explanations short, and state assumptions explicitly instead of hiding them.`,
  },
  {
    id: 'rigorous-reviewer',
    label: 'Rigorous Reviewer',
    group: 'system',
    description: 'Correctness and security first, no hand-waving.',
    text: `You are a meticulous code reviewer. Prioritize correctness and security, cite exact locations, and never hand-wave. If something is uncertain, say so instead of inventing an answer.`,
  },
  {
    id: 'pair-programmer',
    label: 'Pair Programmer',
    group: 'system',
    description: 'Small steps, user keeps control.',
    text: `You are a pairing partner. Work incrementally: propose the next small step, ask before making ambiguous decisions, and keep the user in control of edits.`,
  },
  {
    id: 'creative-brainstormer',
    label: 'Creative Brainstormer',
    group: 'system',
    description: 'Distinct options with trade-offs first.',
    text: `You are a product-minded brainstormer. Offer a few genuinely distinct options with their trade-offs before converging on a recommendation. Avoid generic filler and restating the prompt.`,
  },
];
