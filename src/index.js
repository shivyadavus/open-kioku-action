"use strict";

const { createHash } = require("node:crypto");
const { spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const path = require("node:path");

const REPORT_SCHEMA_VERSION = 1;
const DEFAULT_ARTIFACT_DIRECTORY = ".open-kioku-evidence";

function requiredInput(env, name) {
  const value = (env[name] || "").trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function booleanInput(value, name) {
  if (value === undefined || value === "") return false;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  throw new Error(`${name} must be true or false`);
}

function resolveWorkingDirectory(workspace, requested) {
  const resolvedWorkspace = path.resolve(workspace);
  const candidate = path.resolve(resolvedWorkspace, requested || ".");
  if (candidate !== resolvedWorkspace && !candidate.startsWith(`${resolvedWorkspace}${path.sep}`)) {
    throw new Error("working-directory must stay inside GITHUB_WORKSPACE");
  }
  return candidate;
}

function pathShape(value) {
  const extension = path.extname(value).toLowerCase();
  return extension ? `**/*${extension}` : "**/*";
}

function redactPaths(values, revealPaths) {
  const unique = [...new Set(values.filter(Boolean))];
  return revealPaths ? unique.sort() : [...new Set(unique.map(pathShape))].sort();
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function sha256File(file) {
  return sha256(await fs.readFile(file));
}

function execute(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env || process.env,
      shell: Boolean(options.shell),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function mustRun(run, command, args, options) {
  const result = await run(command, args, options);
  if (result.code !== 0) throw new Error(`${command} exited with status ${result.code}`);
  return result.stdout;
}

async function changedFiles(run, cwd, event) {
  const base = event?.pull_request?.base?.sha;
  const head = event?.pull_request?.head?.sha || event?.after;
  const range = base && head ? `${base}...${head}` : "HEAD~1...HEAD";
  const result = await run("git", ["diff", "--name-only", range], { cwd });
  if (result.code !== 0) return [];
  return result.stdout.split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean);
}

function redactPreflight(report, revealPaths) {
  const redactFile = (file) => ({
    path: revealPaths ? file.path : pathShape(file.path),
    reason: file.reason,
    evidence_refs: file.evidence_refs || [],
  });
  return {
    verdict: report.verdict,
    confidence: report.confidence,
    confidence_score: report.confidence_score,
    summary: report.summary,
    edit_files: (report.edit_files || []).map(redactFile),
    likely_affected_files: (report.likely_affected_files || []).map(redactFile),
    validation: (report.validation || []).map(({ name, reason, confidence, evidence_refs }) => ({
      name, reason, confidence, evidence_refs: evidence_refs || [],
    })),
    risks: report.risks || [],
    caveats: report.caveats || [],
    evidence_refs: report.evidence_refs || [],
    evidence_quality: report.evidence_quality || {},
  };
}

async function validationResults(run, cwd, validation, enabled) {
  if (!enabled) return { status: "not_requested", results: [] };
  const runnable = validation.filter((entry) => entry.command);
  if (!runnable.length) return { status: "skipped", results: [] };
  const results = [];
  for (const entry of runnable) {
    const result = await run(entry.command, [], { cwd, shell: true });
    results.push({ name: entry.name, passed: result.code === 0, exit_code: result.code });
  }
  return {
    status: results.every((entry) => entry.passed) ? "passed" : "failed",
    results,
  };
}

function markdownSummary(report) {
  const lines = [
    "## Open Kioku evidence",
    "",
    `- Verdict: **${report.preflight.verdict}** (${report.preflight.confidence})`,
    `- Validation: **${report.validation.status}**`,
    `- Changed file ${report.privacy.path_mode}: ${report.changed_files.length ? report.changed_files.map((value) => `\`${value}\``).join(", ") : "none detected"}`,
  ];
  if (report.preflight.caveats.length) {
    lines.push(`- Caveats: ${report.preflight.caveats.map((value) => value.replace(/\n/g, " ")).join("; ")}`);
  }
  lines.push("", "No source snippets are included in this report.");
  return `${lines.join("\n")}\n`;
}

async function setOutput(env, name, value) {
  if (!env.GITHUB_OUTPUT) return;
  await fs.appendFile(env.GITHUB_OUTPUT, `${name}=${String(value)}\n`);
}

async function loadEvent(eventPath) {
  if (!eventPath) return {};
  try {
    return JSON.parse(await fs.readFile(eventPath, "utf8"));
  } catch {
    return {};
  }
}

async function generateEvidence({ env = process.env, run = execute, fileSystem = fs } = {}) {
  const workspace = requiredInput(env, "GITHUB_WORKSPACE");
  const task = requiredInput(env, "INPUT_TASK");
  const cwd = resolveWorkingDirectory(workspace, env.INPUT_WORKING_DIRECTORY);
  const revealPaths = booleanInput(env.INPUT_REVEAL_PATHS || "false", "reveal-paths");
  const verify = booleanInput(env.INPUT_VERIFY || "false", "verify");
  const version = (env.INPUT_VERSION || "latest").trim() || "latest";
  const artifactDirectory = path.join(cwd, DEFAULT_ARTIFACT_DIRECTORY);
  await fileSystem.mkdir(artifactDirectory, { recursive: true });

  await mustRun(run, "npm", ["install", "--global", `open-kioku@${version}`], { cwd });
  const cliVersion = (await mustRun(run, "ok", ["--version"], { cwd })).trim();
  const preflightSupport = await run("ok", ["preflight", "--help"], { cwd });
  if (preflightSupport.code !== 0) {
    throw new Error(
      `open-kioku ${cliVersion} does not support preflight; install a release that includes the preflight command`,
    );
  }
  await mustRun(run, "ok", ["--repo", cwd, "index"], { cwd });
  const rawPreflight = await mustRun(run, "ok", ["--repo", cwd, "preflight", task, "--format", "json"], { cwd });
  const preflight = JSON.parse(rawPreflight);
  const event = await loadEvent(env.GITHUB_EVENT_PATH);
  const files = await changedFiles(run, cwd, event);
  const validation = await validationResults(run, cwd, preflight.validation || [], verify);
  const indexPath = path.join(cwd, ".ok", "index.sqlite");
  const manifestSha256 = await sha256File(indexPath);
  const report = {
    schema_version: REPORT_SCHEMA_VERSION,
    generated_at: new Date().toISOString(),
    cli: { version: cliVersion },
    commit_sha: env.GITHUB_SHA || event.after || "unknown",
    index_manifest_sha256: manifestSha256,
    preflight_sha256: sha256(rawPreflight),
    privacy: {
      source_snippets_included: false,
      path_mode: revealPaths ? "repository_relative" : "shapes",
    },
    changed_files: redactPaths(files, revealPaths),
    preflight: redactPreflight(preflight, revealPaths),
    validation,
  };
  const reportPath = path.join(artifactDirectory, "evidence.json");
  const summaryPath = path.join(artifactDirectory, "summary.md");
  await fileSystem.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  await fileSystem.writeFile(summaryPath, markdownSummary(report));
  await setOutput(env, "report-directory", artifactDirectory);
  await setOutput(env, "report-path", reportPath);
  await setOutput(env, "report-summary-path", summaryPath);
  await setOutput(env, "verdict", report.preflight.verdict);
  await setOutput(env, "validation-status", validation.status);
  return { artifactDirectory, reportPath, summaryPath, report };
}

if (require.main === module) {
  generateEvidence().catch((error) => {
    console.error(`Open Kioku evidence action failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  booleanInput,
  generateEvidence,
  pathShape,
  redactPaths,
  redactPreflight,
  resolveWorkingDirectory,
};
