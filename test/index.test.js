"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  booleanInput,
  generateEvidence,
  pathShape,
  redactPaths,
  resolveWorkingDirectory,
} = require("../src/index.js");

test("input and path helpers reject unsafe values", () => {
  assert.equal(booleanInput("true", "verify"), true);
  assert.equal(booleanInput("false", "verify"), false);
  assert.throws(() => booleanInput("yes", "verify"), /must be true or false/);
  assert.equal(pathShape("src/auth/session.rs"), "**/*.rs");
  assert.deepEqual(redactPaths(["src/a.rs", "tests/a.rs", "README"], false), ["**/*", "**/*.rs"]);
  assert.throws(() => resolveWorkingDirectory("/workspace", "../outside"), /inside GITHUB_WORKSPACE/);
});

test("generated evidence is redacted and records validation exit status", async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "open-kioku-action-"));
  const output = path.join(workspace, "outputs");
  const eventPath = path.join(workspace, "event.json");
  await fs.mkdir(path.join(workspace, ".ok"), { recursive: true });
  await fs.writeFile(path.join(workspace, ".ok", "index.sqlite"), "local-index");
  await fs.writeFile(output, "");
  await fs.writeFile(eventPath, JSON.stringify({ pull_request: { base: { sha: "base" }, head: { sha: "head" } } }));
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, options });
    if (command === "ok" && args.includes("--version")) return { code: 0, stdout: "ok 2.3.0\n", stderr: "" };
    if (command === "ok" && args.includes("--help")) return { code: 0, stdout: "", stderr: "" };
    if (command === "ok" && args.includes("preflight")) {
      return {
        code: 0,
        stdout: JSON.stringify({
          verdict: "safe_to_start",
          confidence: "medium",
          confidence_score: 0.7,
          summary: "bounded change",
          edit_files: [{ path: "src/private/auth.rs", reason: "match", evidence_refs: ["ev:1"] }],
          likely_affected_files: [{ path: "tests/private_auth.rs", reason: "impact", evidence_refs: [] }],
          validation: [{ name: "unit", command: "npm test", reason: "selected", confidence: "high", evidence_refs: ["ev:2"] }],
          risks: [], caveats: ["exact references unavailable"], evidence_refs: ["ev:1", "ev:2"], evidence_quality: {},
        }),
        stderr: "",
      };
    }
    if (command === "git") return { code: 0, stdout: "src/private/auth.rs\ntests/private_auth.rs\n", stderr: "" };
    if (command === "npm" && args.length === 0) return { code: 0, stdout: "", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await generateEvidence({
    env: {
      GITHUB_WORKSPACE: workspace,
      GITHUB_OUTPUT: output,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_SHA: "commit-sha",
      INPUT_TASK: "adjust token lifetime",
      INPUT_WORKING_DIRECTORY: ".",
      INPUT_VERSION: "2.3.0",
      INPUT_VERIFY: "true",
      INPUT_REVEAL_PATHS: "false",
    },
    run,
  });
  const report = JSON.parse(await fs.readFile(result.reportPath, "utf8"));
  const summary = await fs.readFile(result.summaryPath, "utf8");
  assert.equal(report.privacy.source_snippets_included, false);
  assert.equal(report.privacy.path_mode, "shapes");
  assert.deepEqual(report.changed_files, ["**/*.rs"]);
  assert.equal(report.preflight.edit_files[0].path, "**/*.rs");
  assert.equal(report.validation.status, "passed");
  assert.match(summary, /No source snippets/);
  assert.doesNotMatch(JSON.stringify(report), /private\/auth/);
  assert.ok(calls.some((call) => call.command === "npm" && call.args[0] === "install"));
  assert.ok(calls.some((call) => call.command === "npm test" && call.options.shell));
});

test("validation commands are not run unless explicitly enabled", async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "open-kioku-action-"));
  const output = path.join(workspace, "outputs");
  await fs.mkdir(path.join(workspace, ".ok"), { recursive: true });
  await fs.writeFile(path.join(workspace, ".ok", "index.sqlite"), "local-index");
  await fs.writeFile(output, "");
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, options });
    if (command === "ok" && args.includes("--version")) return { code: 0, stdout: "ok 2.3.0\n", stderr: "" };
    if (command === "ok" && args.includes("--help")) return { code: 0, stdout: "", stderr: "" };
    if (command === "ok" && args.includes("preflight")) {
      return { code: 0, stdout: JSON.stringify({
        verdict: "safe_to_start", confidence: "medium", confidence_score: 0.7, summary: "bounded",
        edit_files: [], likely_affected_files: [],
        validation: [{ name: "unit", command: "npm test", reason: "selected", confidence: "high" }],
        risks: [], caveats: [], evidence_refs: [], evidence_quality: {},
      }), stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await generateEvidence({
    env: {
      GITHUB_WORKSPACE: workspace, GITHUB_OUTPUT: output, GITHUB_SHA: "commit-sha",
      INPUT_TASK: "adjust token lifetime", INPUT_WORKING_DIRECTORY: ".", INPUT_VERSION: "2.3.0",
      INPUT_REVEAL_PATHS: "false",
    },
    run,
  });
  assert.equal(result.report.validation.status, "not_requested");
  assert.equal(calls.some((call) => call.command === "npm test"), false);
});

test("an incompatible CLI fails before indexing", async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "open-kioku-action-"));
  const run = async (command, args) => {
    if (command === "ok" && args.includes("--version")) return { code: 0, stdout: "ok 2.3.0\n", stderr: "" };
    if (command === "ok" && args.includes("--help")) return { code: 2, stdout: "", stderr: "unknown command" };
    return { code: 0, stdout: "", stderr: "" };
  };
  await assert.rejects(
    generateEvidence({
      env: { GITHUB_WORKSPACE: workspace, INPUT_TASK: "adjust token lifetime", INPUT_WORKING_DIRECTORY: "." },
      run,
    }),
    /does not support preflight/,
  );
});
