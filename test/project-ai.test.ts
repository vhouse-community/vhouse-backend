import assert from "node:assert/strict";
import { test } from "node:test";
import { aiStack, projectInput } from "../src/validation";

const project = { name: "Example", tagline: "Example project", description: "An example project", stage: "idea", tags: [] };
const model = { id: "openai/gpt", name: "GPT", kind: "model" };
const skill = { id: "skill/review", name: "Review", kind: "skill", notes: "Check accessibility" };

test("project setup preserves omission, clearing, legacy tools and explicit choices", () => {
  assert.equal(projectInput.parse(project).aiStack, undefined);
  for (const items of [[], [model], [{ ...model, primary: true }, skill, { id: "cli", name: "CLI", kind: "harness" }]]) {
    assert.deepEqual(projectInput.parse({ ...project, aiStack: items }).aiStack, items);
  }
  assert.equal(aiStack.safeParse([skill]).success, false);
  assert.deepEqual(aiStack.parse([{ ...model, primary: true }]), [model]);
});

test("project setup validates roles and limits", () => {
  for (const items of [
    [{ ...model, primary: true }, { ...model, id: "other", primary: true }],
    [{ ...skill, primary: true }], [{ ...model, notes: "invalid" }],
    [{ ...skill, notes: "x".repeat(601) }], [{ ...skill, name: " " }],
    Array.from({ length: 13 }, (_, i) => ({ ...skill, id: String(i) })),
  ]) assert.equal(projectInput.safeParse({ ...project, aiStack: items }).success, false);
});
