import assert from "node:assert/strict";
import test from "node:test";
import { assistantTaskTitle } from "../../packages/core/dist/assistant-tasks.js";
import { assistantProjectTitle } from "../../apps/server/dist/assistant-result-delivery.js";

test("Task and Chat labels preserve the distinguishing end of a long outcome", () => {
  const prefix = "Reconcile the independently reviewed worksheets for the named project and confirm the exported total for";
  const amber = prefix + " AMBER";
  const indigo = prefix + " INDIGO";
  assert.match(assistantTaskTitle(amber), /^Reconcile .*….*AMBER$/u);
  assert.match(assistantTaskTitle(indigo), /^Reconcile .*….*INDIGO$/u);
  assert.equal(assistantProjectTitle(amber), assistantTaskTitle(amber));
  assert.equal(assistantProjectTitle(indigo), assistantTaskTitle(indigo));
  assert.equal(assistantTaskTitle("# User-specified title\n\nAuthored detail"), "User-specified title");
});

test("Task labels respect the length boundary, numeric tokens, graphemes, and RTL endings", () => {
  for (const length of [95, 96]) {
    const outcome = "x".repeat(length - 1) + "Z";
    assert.equal(assistantTaskTitle(outcome), outcome);
  }
  assert.equal(assistantTaskTitle("x".repeat(96) + "Z"), "x".repeat(58) + "…" + "x".repeat(34) + "Z");
  assert.match(assistantTaskTitle("x".repeat(100) + " 123456789.10 final"), /123456789\.10 final$/u);
  assert.match(assistantTaskTitle("x".repeat(55) + " 123456789.10 " + "ending ".repeat(9)), /^x{55}…ending/u);

  const emoji = "👩🏽‍💻";
  assert.equal(assistantTaskTitle(emoji.repeat(97)), emoji.repeat(58) + "…" + emoji.repeat(35));
  assert.match(assistantTaskTitle("תיאום התוצאות הסופיות ".repeat(8) + "ירח"), /^תיאום .*….*ירח$/u);
});
