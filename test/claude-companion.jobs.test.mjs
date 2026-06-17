import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SCRIPT = path.join(ROOT, "scripts", "claude-companion.mjs");

async function makeExecutable(filePath, contents) {
  await writeFile(filePath, contents, "utf8");
  await chmod(filePath, 0o755);
}

async function makeFakeClaudeBin() {
  const binDir = await mkdtemp(path.join(tmpdir(), "claude-jobs-bin-"));
  await makeExecutable(
    path.join(binDir, "claude"),
    [
      "#!/bin/sh",
      "trap 'echo \"interrupted\" >&2; exit 130' INT TERM",
      "/bin/cat > /dev/null",
      "if [ \"$FAKE_CLAUDE_STREAM\" = \"slow\" ]; then",
      "  /bin/sleep 10",
      "fi",
      "if [ \"$FAKE_CLAUDE_STREAM\" = \"crash\" ]; then",
      "  echo 'simulated Claude crash' >&2",
      "  exit 17",
      "fi",
      "if [ \"$FAKE_CLAUDE_STREAM\" = \"permission-block\" ]; then",
      "  printf '%s\\n' '{\"type\":\"result\",\"result\":\"This command requires approval. Once approved, the command to run is:\\n\\n```bash\\npython3 -m unittest discover -s .\\n```\"}'",
      "  exit 0",
      "fi",
      "echo '{\"type\":\"stream_event\",\"stream_event\":{\"delta\":{\"text\":\"Background \"}}}'",
      "if [ \"$FAKE_CLAUDE_USAGE\" = \"1\" ]; then",
      "  echo '{\"type\":\"result\",\"result\":\"Background done\",\"modelUsage\":{\"model\":\"claude-test\",\"inputTokens\":12,\"outputTokens\":34}}'",
      "else",
      "  echo '{\"type\":\"result\",\"result\":\"Background done\"}'",
      "fi",
      "exit 0",
      ""
    ].join("\n")
  );
  return binDir;
}

function runCli(args, { binDir, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      cwd: ROOT,
      env: {
        ...process.env,
        ...env,
        PATH: binDir ? `${binDir}${path.delimiter}${process.env.PATH}` : process.env.PATH
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (exitCode) => {
      resolve({ exitCode, stdout, stderr });
    });
  });
}

async function waitForJob(stateDir, jobId, predicate) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = await runCli(["status", "--state-dir", stateDir, "--json"]);
    assert.equal(result.exitCode, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    const job = payload.jobs.find((candidate) => candidate.id === jobId);
    if (job && predicate(job)) {
      return job;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

test("background rescue completes and writes status, result, and logs", async () => {
  const binDir = await makeFakeClaudeBin();
  const stateDir = await mkdtemp(path.join(tmpdir(), "claude-jobs-state-"));

  const start = await runCli(
    [
      "rescue",
      "--prompt",
      "Do this in the background",
      "--background",
      "--state-dir",
      stateDir,
      "--json"
    ],
    { binDir }
  );
  assert.equal(start.exitCode, 0, start.stderr);
  const startPayload = JSON.parse(start.stdout);
  const jobId = startPayload.job.id;
  assert.equal(startPayload.job.status, "running");
  assert.equal(startPayload.job.prompt, undefined);

  const job = await waitForJob(stateDir, jobId, (candidate) => candidate.status === "completed");
  assert.equal(job.summary, "Background done");

  const result = await runCli(["result", "--job-id", jobId, "--state-dir", stateDir, "--json"]);
  assert.equal(result.exitCode, 0, result.stderr);
  const resultPayload = JSON.parse(result.stdout);
  assert.equal(resultPayload.result, "Background done");

  assert.match(await readFile(job.logPath, "utf8"), /Background/);
  assert.equal(await readFile(job.stderrPath, "utf8"), "");
});

test("concurrent background starts preserve every job record", async () => {
  const binDir = await makeFakeClaudeBin();
  const stateDir = await mkdtemp(path.join(tmpdir(), "claude-jobs-state-"));
  const starts = await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      runCli(
        [
          "rescue",
          "--prompt",
          `Concurrent job ${index}`,
          "--background",
          "--state-dir",
          stateDir,
          "--json"
        ],
        {
          binDir,
          env: {
            FAKE_CLAUDE_STREAM: "slow"
          }
        }
      )
    )
  );

  for (const start of starts) {
    assert.equal(start.exitCode, 0, start.stderr);
  }
  const startedIds = starts.map((start) => JSON.parse(start.stdout).job.id);
  const status = await runCli(["status", "--state-dir", stateDir, "--limit", "20", "--json"]);
  assert.equal(status.exitCode, 0, status.stderr);
  const payload = JSON.parse(status.stdout);
  for (const jobId of startedIds) {
    assert.ok(payload.jobs.some((job) => job.id === jobId), `missing job ${jobId}`);
  }
});

test("status and result render rich completed job metadata and model usage", async () => {
  const binDir = await makeFakeClaudeBin();
  const stateDir = await mkdtemp(path.join(tmpdir(), "claude-jobs-state-"));

  const start = await runCli(
    [
      "rescue",
      "--prompt",
      "Do this in the background",
      "--background",
      "--model",
      "haiku",
      "--effort",
      "low",
      "--session-id",
      "session-rich",
      "--state-dir",
      stateDir,
      "--json"
    ],
    {
      binDir,
      env: {
        FAKE_CLAUDE_USAGE: "1"
      }
    }
  );
  assert.equal(start.exitCode, 0, start.stderr);
  const jobId = JSON.parse(start.stdout).job.id;
  await waitForJob(stateDir, jobId, (candidate) => candidate.status === "completed");

  const status = await runCli(["status", "--state-dir", stateDir, "--limit", "1"], { binDir });
  assert.equal(status.exitCode, 0, status.stderr);
  assert.match(status.stdout, new RegExp(`\\[completed\\] ${jobId} \\(rescue\\)`));
  assert.match(status.stdout, /Session: session-rich/);
  assert.match(
    status.stdout,
    /Model: haiku \| Effort: low \| Permission: acceptEdits \| Isolation: standard/
  );
  assert.match(status.stdout, /Model usage: inputTokens=12, model=claude-test, outputTokens=34/);
  assert.match(
    status.stdout,
    new RegExp(`Result: node scripts/claude-companion\\.mjs result --job-id ${jobId}`)
  );

  const result = await runCli(["result", "--job-id", jobId, "--state-dir", stateDir], { binDir });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`Job: ${jobId}`));
  assert.match(result.stdout, /Status: completed/);
  assert.match(result.stdout, /Session: session-rich/);
  assert.match(
    result.stdout,
    /Model: haiku \| Effort: low \| Permission: acceptEdits \| Isolation: standard/
  );
  assert.match(result.stdout, /Exit: 0/);
  assert.match(result.stdout, /Model usage: inputTokens=12, model=claude-test, outputTokens=34/);
  assert.match(
    result.stdout,
    new RegExp(`Result command: node scripts/claude-companion\\.mjs result --job-id ${jobId}`)
  );
  assert.match(result.stdout, /Background done/);

  const jsonResult = await runCli(
    ["result", "--job-id", jobId, "--state-dir", stateDir, "--json"],
    { binDir }
  );
  assert.equal(jsonResult.exitCode, 0, jsonResult.stderr);
  const payload = JSON.parse(jsonResult.stdout);
  assert.deepEqual(payload.job.modelUsage, {
    model: "claude-test",
    inputTokens: 12,
    outputTokens: 34
  });
  assert.equal(
    payload.job.nextCommands.result,
    `node scripts/claude-companion.mjs result --job-id ${jobId}`
  );
});

test("background rescue --wait returns the completed job and result", async () => {
  const binDir = await makeFakeClaudeBin();
  const stateDir = await mkdtemp(path.join(tmpdir(), "claude-jobs-state-"));

  const result = await runCli(
    [
      "rescue",
      "--prompt",
      "Do this in the background",
      "--background",
      "--wait",
      "--state-dir",
      stateDir,
      "--json"
    ],
    { binDir }
  );

  assert.equal(result.exitCode, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.status, "completed");
  assert.equal(payload.job.status, "completed");
  assert.equal(payload.result, "Background done");
  assert.equal(payload.wait.timedOut, false);
});

test("background rescue --wait reports timeout without discarding the running job", async () => {
  const binDir = await makeFakeClaudeBin();
  const stateDir = await mkdtemp(path.join(tmpdir(), "claude-jobs-state-"));

  const result = await runCli(
    [
      "rescue",
      "--prompt",
      "Keep running",
      "--background",
      "--wait",
      "--wait-timeout-ms",
      "100",
      "--state-dir",
      stateDir,
      "--json"
    ],
    {
      binDir,
      env: {
        FAKE_CLAUDE_STREAM: "slow"
      }
    }
  );

  assert.equal(result.exitCode, 1);
  assert.equal(result.stderr, "");
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.status, "timed_out");
  assert.equal(payload.job.status, "running");
  assert.equal(payload.wait.timedOut, true);

  const cancel = await runCli([
    "cancel",
    "--job-id",
    payload.job.id,
    "--state-dir",
    stateDir,
    "--json"
  ]);
  assert.equal(cancel.exitCode, 0, cancel.stderr);
});

test("background rescue --wait returns failed job details", async () => {
  const binDir = await makeFakeClaudeBin();
  const stateDir = await mkdtemp(path.join(tmpdir(), "claude-jobs-state-"));

  const result = await runCli(
    [
      "rescue",
      "--prompt",
      "Crash in the background",
      "--background",
      "--wait",
      "--state-dir",
      stateDir,
      "--json"
    ],
    {
      binDir,
      env: {
        FAKE_CLAUDE_STREAM: "crash"
      }
    }
  );

  assert.equal(result.exitCode, 1);
  assert.equal(result.stderr, "");
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.status, "failed");
  assert.equal(payload.job.status, "failed");
  assert.match(payload.job.summary, /simulated Claude crash/);
  assert.match(payload.result, /Claude rescue failed/);
  assert.match(payload.result, /Exit code: 17/);
  assert.equal(payload.wait.timedOut, false);
});

test("background rescue --wait reports Claude permission blocks", async () => {
  const binDir = await makeFakeClaudeBin();
  const stateDir = await mkdtemp(path.join(tmpdir(), "claude-jobs-state-"));

  const result = await runCli(
    [
      "rescue",
      "--prompt",
      "Fix and run tests",
      "--background",
      "--wait",
      "--state-dir",
      stateDir,
      "--json"
    ],
    {
      binDir,
      env: {
        FAKE_CLAUDE_STREAM: "permission-block"
      }
    }
  );

  assert.equal(result.exitCode, 1, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.status, "permission_blocked");
  assert.equal(payload.job.status, "permission_blocked");
  assert.equal(payload.job.permissionBlock.blockedTool, "Bash(python3 -m unittest discover -s .)");
  assert.match(payload.result, /Claude stopped because it requested tool approval/);
  assert.match(payload.result, /--trust-local-dev/);
});

test("cancel stops a running background rescue job", async () => {
  const binDir = await makeFakeClaudeBin();
  const stateDir = await mkdtemp(path.join(tmpdir(), "claude-jobs-state-"));

  const start = await runCli(
    [
      "rescue",
      "--prompt",
      "Keep running",
      "--background",
      "--state-dir",
      stateDir,
      "--json"
    ],
    {
      binDir,
      env: {
        FAKE_CLAUDE_STREAM: "slow"
      }
    }
  );
  assert.equal(start.exitCode, 0, start.stderr);
  const jobId = JSON.parse(start.stdout).job.id;
  await waitForJob(stateDir, jobId, (candidate) => Boolean(candidate.childPid));

  const cancel = await runCli(["cancel", "--job-id", jobId, "--state-dir", stateDir, "--json"]);
  assert.equal(cancel.exitCode, 0, cancel.stderr);
  const cancelPayload = JSON.parse(cancel.stdout);
  assert.match(cancelPayload.status, /^(cancelling|cancelled)$/);

  const job = await waitForJob(stateDir, jobId, (candidate) => candidate.status === "cancelled");
  assert.equal(job.summary, "Cancelled by user");
});

test("status renders next commands for running jobs", async () => {
  const binDir = await makeFakeClaudeBin();
  const stateDir = await mkdtemp(path.join(tmpdir(), "claude-jobs-state-"));

  const start = await runCli(
    [
      "rescue",
      "--prompt",
      "Keep running",
      "--background",
      "--session-id",
      "session-running",
      "--state-dir",
      stateDir,
      "--json"
    ],
    {
      binDir,
      env: {
        FAKE_CLAUDE_STREAM: "slow"
      }
    }
  );
  assert.equal(start.exitCode, 0, start.stderr);
  const jobId = JSON.parse(start.stdout).job.id;
  await waitForJob(stateDir, jobId, (candidate) => Boolean(candidate.childPid));

  const status = await runCli(["status", "--state-dir", stateDir], { binDir });
  assert.equal(status.exitCode, 0, status.stderr);
  assert.match(status.stdout, new RegExp(`\\[running\\] ${jobId} \\(rescue\\)`));
  assert.match(status.stdout, /Session: session-running/);
  assert.match(
    status.stdout,
    new RegExp(`Result: node scripts/claude-companion\\.mjs result --job-id ${jobId}`)
  );
  assert.match(
    status.stdout,
    new RegExp(`Cancel: node scripts/claude-companion\\.mjs cancel --job-id ${jobId}`)
  );

  const cancel = await runCli(["cancel", "--job-id", jobId, "--state-dir", stateDir, "--json"]);
  assert.equal(cancel.exitCode, 0, cancel.stderr);
});

test("failed background rescue writes an actionable result", async () => {
  const binDir = await makeFakeClaudeBin();
  const stateDir = await mkdtemp(path.join(tmpdir(), "claude-jobs-state-"));

  const start = await runCli(
    [
      "rescue",
      "--prompt",
      "Crash in the background",
      "--background",
      "--state-dir",
      stateDir,
      "--json"
    ],
    {
      binDir,
      env: {
        FAKE_CLAUDE_STREAM: "crash"
      }
    }
  );
  assert.equal(start.exitCode, 0, start.stderr);
  const jobId = JSON.parse(start.stdout).job.id;

  const job = await waitForJob(stateDir, jobId, (candidate) => candidate.status === "failed");
  assert.match(job.summary, /simulated Claude crash/);

  const result = await runCli(["result", "--job-id", jobId, "--state-dir", stateDir, "--json"]);
  assert.equal(result.exitCode, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.match(payload.result, /Claude rescue failed/);
  assert.match(payload.result, /simulated Claude crash/);
  assert.match(payload.result, /Exit code: 17/);

  const humanResult = await runCli(["result", "--job-id", jobId, "--state-dir", stateDir], {
    binDir
  });
  assert.equal(humanResult.exitCode, 0, humanResult.stderr);
  assert.match(humanResult.stdout, /Status: failed/);
  assert.match(humanResult.stdout, /Exit: 17/);
  assert.match(humanResult.stdout, /Claude rescue failed/);
});

test("status marks stale running jobs as failed", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "claude-jobs-state-"));
  await mkdir(stateDir, { recursive: true });
  const staleJob = {
    id: "rescue-stale",
    kind: "rescue",
    status: "running",
    runnerPid: 99999999,
    updatedAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    summary: ""
  };
  await writeFile(
    path.join(stateDir, "jobs.json"),
    `${JSON.stringify({ version: 1, jobs: [staleJob] }, null, 2)}\n`,
    "utf8"
  );

  const result = await runCli(["status", "--state-dir", stateDir, "--json"]);
  assert.equal(result.exitCode, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.jobs[0].id, "rescue-stale");
  assert.equal(payload.jobs[0].status, "failed");
  assert.match(payload.jobs[0].summary, /Runner process/);
});

async function writePermissionJob(stateDir, job) {
  await mkdir(path.join(stateDir, "logs"), { recursive: true });
  await mkdir(path.join(stateDir, "results"), { recursive: true });
  await mkdir(path.join(stateDir, "sessions"), { recursive: true });
  const fullJob = {
    kind: "rescue",
    status: "completed",
    cwd: ROOT,
    workspaceRoot: ROOT,
    claudeSessionId: `session-${job.id}`,
    model: "sonnet",
    permissionMode: "acceptEdits",
    isolation: "standard",
    createdAt: "2026-06-10T00:00:00.000Z",
    updatedAt: "2026-06-10T00:00:00.000Z",
    logPath: path.join(stateDir, "logs", `${job.id}.ndjson`),
    resultPath: path.join(stateDir, "results", `${job.id}.md`),
    sessionPath: path.join(stateDir, "sessions", `${job.id}.json`),
    ...job
  };
  const existingJobsPath = path.join(stateDir, "jobs.json");
  let jobs = [];
  try {
    jobs = JSON.parse(await readFile(existingJobsPath, "utf8")).jobs;
  } catch {
    jobs = [];
  }
  jobs.push(fullJob);
  await writeFile(existingJobsPath, `${JSON.stringify({ version: 1, jobs }, null, 2)}\n`, "utf8");
  await writeFile(fullJob.logPath, job.logText, "utf8");
  await writeFile(fullJob.resultPath, "done\n", "utf8");
}

test("permissions analyze writes reviewable proposal from plugin-owned logs", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "claude-permissions-state-"));
  await writePermissionJob(stateDir, {
    id: "rescue-perms",
    logText: [
      JSON.stringify({
        type: "permission_request",
        message: "Claude requires permission before using this tool.",
        toolName: "Bash",
        command: "npm test"
      }),
      "Permission denied for Bash(rm -rf build)"
    ].join("\n")
  });

  const result = await runCli([
    "permissions",
    "analyze",
    "--job-id",
    "rescue-perms",
    "--state-dir",
    stateDir,
    "--json"
  ]);
  assert.equal(result.exitCode, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.proposal.approved, false);
  assert.equal(payload.proposal.approvalRequired, true);
  assert.equal(payload.proposal.sourceJobs[0], "rescue-perms");
  assert.equal(payload.proposal.candidateCount, 2);
  assert.equal(payload.proposal.candidates[0].pattern, "Bash(npm test)");
  assert.equal(payload.proposal.candidates[0].risk, "low");
  assert.equal(payload.proposal.candidates[1].pattern, "Bash(rm -rf build)");
  assert.equal(payload.proposal.candidates[1].risk, "high");
  assert.match(payload.nextCommands.show, /permissions show/);
  assert.match(payload.nextCommands.export, /permissions export/);

  const proposalFile = JSON.parse(await readFile(payload.proposalPath, "utf8"));
  assert.equal(proposalFile.id, payload.proposal.id);

  const human = await runCli([
    "permissions",
    "show",
    "--proposal-id",
    payload.proposal.id,
    "--state-dir",
    stateDir
  ]);
  assert.equal(human.exitCode, 0, human.stderr);
  assert.match(human.stdout, /Permission proposal:/);
  assert.match(human.stdout, /\[low\] Bash\(npm test\)/);
  assert.match(human.stdout, /\[high\] Bash\(rm -rf build\)/);
});

test("permissions analyze writes empty proposal for unrelated logs", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "claude-permissions-state-"));
  await writePermissionJob(stateDir, {
    id: "rescue-no-perms",
    logText: JSON.stringify({ type: "result", result: "No permission prompt here." })
  });

  const result = await runCli([
    "permissions",
    "analyze",
    "--job-id",
    "rescue-no-perms",
    "--state-dir",
    stateDir,
    "--json"
  ]);
  assert.equal(result.exitCode, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.proposal.candidateCount, 0);
  assert.deepEqual(payload.proposal.candidates, []);
});

test("permissions analyze merges duplicate candidates across workspace jobs", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "claude-permissions-state-"));
  await writePermissionJob(stateDir, {
    id: "rescue-perms-a",
    logText: "Permission requested for Bash(npm test)"
  });
  await writePermissionJob(stateDir, {
    id: "rescue-perms-b",
    logText: "Approval needed for Bash(npm test)"
  });

  const result = await runCli(["permissions", "analyze", "--state-dir", stateDir, "--json"]);
  assert.equal(result.exitCode, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.proposal.candidateCount, 1);
  assert.deepEqual(payload.proposal.candidates[0].sourceJobIds, [
    "rescue-perms-a",
    "rescue-perms-b"
  ]);
  assert.equal(payload.proposal.candidates[0].sources.length, 2);
});

test("permissions export refuses unapproved proposals and exports approved allowed tools", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "claude-permissions-state-"));
  await writePermissionJob(stateDir, {
    id: "rescue-export",
    logText: "Permission requested for Bash(npm test)"
  });
  const analyze = await runCli([
    "permissions",
    "analyze",
    "--job-id",
    "rescue-export",
    "--state-dir",
    stateDir,
    "--json"
  ]);
  assert.equal(analyze.exitCode, 0, analyze.stderr);
  const proposal = JSON.parse(analyze.stdout).proposal;

  const refused = await runCli([
    "permissions",
    "export",
    "--proposal-id",
    proposal.id,
    "--state-dir",
    stateDir,
    "--json"
  ]);
  assert.equal(refused.exitCode, 1);
  assert.match(refused.stderr, /not approved/);

  const proposalPath = path.join(stateDir, "permissions", `${proposal.id}.json`);
  const approved = JSON.parse(await readFile(proposalPath, "utf8"));
  approved.approved = true;
  await writeFile(proposalPath, `${JSON.stringify(approved, null, 2)}\n`, "utf8");

  const exported = await runCli([
    "permissions",
    "export",
    "--proposal-id",
    proposal.id,
    "--state-dir",
    stateDir,
    "--json"
  ]);
  assert.equal(exported.exitCode, 0, exported.stderr);
  const payload = JSON.parse(exported.stdout);
  assert.deepEqual(payload.allowedTools, ["Bash(npm test)"]);
  assert.deepEqual(payload.argv, ["--allowedTools", "Bash(npm test)"]);

  const human = await runCli([
    "permissions",
    "export",
    "--proposal-id",
    proposal.id,
    "--state-dir",
    stateDir
  ]);
  assert.equal(human.exitCode, 0, human.stderr);
  assert.match(human.stdout, /Allowed tools:/);
  assert.match(human.stdout, /"Bash\(npm test\)"/);
});

test("permissions apply writes an approved auditable allowed-tools file", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "claude-permissions-state-"));
  const outputPath = path.join(stateDir, "project-allowed-tools.json");
  await writePermissionJob(stateDir, {
    id: "rescue-apply",
    logText: "Permission requested for Bash(npm test)"
  });
  const analyze = await runCli([
    "permissions",
    "analyze",
    "--job-id",
    "rescue-apply",
    "--state-dir",
    stateDir,
    "--json"
  ]);
  assert.equal(analyze.exitCode, 0, analyze.stderr);
  const proposal = JSON.parse(analyze.stdout).proposal;

  const refused = await runCli([
    "permissions",
    "apply",
    "--proposal-id",
    proposal.id,
    "--output",
    outputPath,
    "--state-dir",
    stateDir,
    "--json"
  ]);
  assert.equal(refused.exitCode, 1);
  assert.match(refused.stderr, /not approved/);

  const proposalPath = path.join(stateDir, "permissions", `${proposal.id}.json`);
  const approved = JSON.parse(await readFile(proposalPath, "utf8"));
  approved.approved = true;
  await writeFile(proposalPath, `${JSON.stringify(approved, null, 2)}\n`, "utf8");

  const applied = await runCli([
    "permissions",
    "apply",
    "--proposal-id",
    proposal.id,
    "--output",
    outputPath,
    "--state-dir",
    stateDir,
    "--json"
  ]);
  assert.equal(applied.exitCode, 0, applied.stderr);
  const payload = JSON.parse(applied.stdout);
  assert.equal(payload.outputPath, outputPath);
  assert.deepEqual(payload.allowedTools, ["Bash(npm test)"]);
  assert.match(payload.nextCommands.rescue, /--allowed-tools-file/);

  const allowlist = JSON.parse(await readFile(outputPath, "utf8"));
  assert.equal(allowlist.version, 1);
  assert.equal(allowlist.kind, "claude_allowed_tools");
  assert.equal(allowlist.approved, true);
  assert.equal(allowlist.proposalId, proposal.id);
  assert.deepEqual(allowlist.sourceJobs, ["rescue-apply"]);
  assert.deepEqual(allowlist.allowedTools, ["Bash(npm test)"]);
});
