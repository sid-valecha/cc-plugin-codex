import assert from "node:assert/strict";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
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

async function makeBaseBin() {
  const binDir = await mkdtemp(path.join(tmpdir(), "claude-companion-bin-"));
  await makeExecutable(
    path.join(binDir, "node"),
    "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo v99.0.0; exit 0; fi\necho unexpected node \"$@\" >&2\nexit 2\n"
  );
  await makeExecutable(
    path.join(binDir, "npm"),
    "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 99.0.0; exit 0; fi\necho unexpected npm \"$@\" >&2\nexit 2\n"
  );
  return binDir;
}

async function addFakeClaude(binDir) {
  await makeExecutable(
    path.join(binDir, "claude"),
    [
      "#!/bin/sh",
      "if [ \"$1\" = \"--version\" ]; then",
      "  echo \"2.1.145\"",
      "  exit 0",
      "fi",
      "if [ \"$1\" = \"auth\" ] && [ \"$2\" = \"status\" ] && [ \"$3\" = \"--text\" ]; then",
      "  if [ -n \"$FAKE_CLAUDE_AUTH_SLEEP\" ]; then /bin/sleep \"$FAKE_CLAUDE_AUTH_SLEEP\"; fi",
      "  if [ -n \"$FAKE_CLAUDE_AUTH_STDERR\" ]; then echo \"$FAKE_CLAUDE_AUTH_STDERR\" >&2; fi",
      "  echo \"${FAKE_CLAUDE_AUTH_TEXT:-Logged in}\"",
      "  exit \"${FAKE_CLAUDE_AUTH_EXIT:-0}\"",
      "fi",
      "echo unexpected claude \"$@\" >&2",
      "exit 2",
      ""
    ].join("\n")
  );
}

function runSetup(binDir, { json = true, env = {} } = {}) {
  const args = [SCRIPT, "setup"];
  if (json) {
    args.push("--json");
  }

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env: {
        ...process.env,
        ANTHROPIC_API_KEY: "",
        CLAUDE_CODE_USE_BEDROCK: "",
        CLAUDE_CODE_USE_VERTEX: "",
        ...env,
        PATH: binDir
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

test("setup reports ready when fake Claude is installed and authenticated", async () => {
  const binDir = await makeBaseBin();
  await addFakeClaude(binDir);

  const result = await runSetup(binDir);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "");

  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.ok(payload.firstRunApproval);
  assert.equal(payload.firstRunApproval.profile.path, "~/.codex/claude-companion.config.toml");
  assert.match(payload.firstRunApproval.profile.contents, /approvals_reviewer = "user"/);
  assert.equal(payload.firstRunApproval.profile.launchCommand, "codex --profile claude-companion");
  assert.equal(
    payload.firstRunApproval.hostApproval.status,
    "unverified_until_first_live_call"
  );
  assert.ok(
    payload.firstRunApproval.commandPrefixes.includes(`node ${SCRIPT} rescue`)
  );
  assert.deepEqual(
    payload.checks.map((check) => [check.name, check.ok, check.status]),
    [
      ["node", true, "ok"],
      ["npm", true, "ok"],
      ["claude", true, "ok"],
      ["claudeAuth", true, "ok"]
    ]
  );
});

test("setup reports install guidance when Claude is missing", async () => {
  const binDir = await makeBaseBin();

  const result = await runSetup(binDir);
  assert.equal(result.exitCode, 1);

  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.checks.find((check) => check.name === "claude").status, "missing");
  assert.equal(payload.checks.find((check) => check.name === "claudeAuth").status, "skipped");
  assert.match(payload.guidance.join("\n"), /npm install -g @anthropic-ai\/claude-code/);
  assert.match(payload.guidance.join("\n"), /claude install stable/);
});

test("setup reports auth guidance when Claude auth is not ready", async () => {
  const binDir = await makeBaseBin();
  await addFakeClaude(binDir);

  const result = await runSetup(binDir, {
    env: {
      FAKE_CLAUDE_AUTH_TEXT: "Not logged in",
      FAKE_CLAUDE_AUTH_EXIT: "0"
    }
  });
  assert.equal(result.exitCode, 1);

  const payload = JSON.parse(result.stdout);
  const auth = payload.checks.find((check) => check.name === "claudeAuth");
  assert.equal(auth.ok, false);
  assert.equal(auth.status, "unauthenticated");
  assert.match(payload.guidance.join("\n"), /claude auth login/);
  assert.match(payload.guidance.join("\n"), /not ready or is not visible to this process/);
  assert.match(payload.guidance.join("\n"), /normal terminal/);
  assert.match(payload.guidance.join("\n"), /sandbox/);
  assert.match(payload.guidance.join("\n"), /token\/API\/provider auth/);
  assert.match(payload.guidance.join("\n"), /ANTHROPIC_API_KEY/);
  assert.match(payload.guidance.join("\n"), /CLAUDE_CODE_USE_BEDROCK=1/);
  assert.match(payload.guidance.join("\n"), /CLAUDE_CODE_USE_VERTEX=1/);
  assert.match(payload.guidance.join("\n"), /apiKeyHelper/);
});

test("setup treats ANTHROPIC_API_KEY as configured auth", async () => {
  const binDir = await makeBaseBin();
  await addFakeClaude(binDir);

  const result = await runSetup(binDir, {
    env: {
      ANTHROPIC_API_KEY: "test-api-key",
      FAKE_CLAUDE_AUTH_TEXT: "Not logged in",
      FAKE_CLAUDE_AUTH_EXIT: "1"
    }
  });
  assert.equal(result.exitCode, 0);

  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.environmentAuth.variable, "ANTHROPIC_API_KEY");
  const auth = payload.checks.find((check) => check.name === "claudeAuth");
  assert.equal(auth.ok, true);
  assert.equal(auth.status, "env_configured");
  assert.equal(auth.authMode, "environment");
  assert.equal(auth.environmentAuth.type, "api_key");
  assert.match(auth.stdout, /ANTHROPIC_API_KEY API-key auth configured/);
});

test("setup treats Claude provider env vars as configured auth", async () => {
  const binDir = await makeBaseBin();
  await addFakeClaude(binDir);

  const result = await runSetup(binDir, {
    env: {
      CLAUDE_CODE_USE_BEDROCK: "1",
      FAKE_CLAUDE_AUTH_TEXT: "Not logged in",
      FAKE_CLAUDE_AUTH_EXIT: "1"
    }
  });
  assert.equal(result.exitCode, 0);

  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.environmentAuth.variable, "CLAUDE_CODE_USE_BEDROCK");
  const auth = payload.checks.find((check) => check.name === "claudeAuth");
  assert.equal(auth.status, "env_configured");
  assert.equal(auth.environmentAuth.type, "bedrock");
  assert.match(auth.stdout, /Amazon Bedrock provider auth configured/);
  assert.match(auth.stdout, /validate provider credentials at runtime/);
});

test("setup preserves auth probe failures that are not auth failures", async () => {
  const binDir = await makeBaseBin();
  await addFakeClaude(binDir);

  const result = await runSetup(binDir, {
    env: {
      FAKE_CLAUDE_AUTH_TEXT: "",
      FAKE_CLAUDE_AUTH_STDERR: "network transport failed",
      FAKE_CLAUDE_AUTH_EXIT: "12"
    }
  });
  assert.equal(result.exitCode, 1);

  const payload = JSON.parse(result.stdout);
  const auth = payload.checks.find((check) => check.name === "claudeAuth");
  assert.equal(auth.ok, false);
  assert.equal(auth.status, "failed");
  assert.match(payload.guidance.join("\n"), /claude auth status --text/);
  assert.doesNotMatch(payload.guidance.join("\n"), /claude auth login/);
});

test("setup preserves auth probe timeouts", async () => {
  const binDir = await makeBaseBin();
  await addFakeClaude(binDir);

  const result = await runSetup(binDir, {
    env: {
      FAKE_CLAUDE_AUTH_SLEEP: "10"
    }
  });
  assert.equal(result.exitCode, 1);

  const payload = JSON.parse(result.stdout);
  const auth = payload.checks.find((check) => check.name === "claudeAuth");
  assert.equal(auth.ok, false);
  assert.equal(auth.status, "timed_out");
  assert.match(payload.guidance.join("\n"), /timed out/);
  assert.doesNotMatch(payload.guidance.join("\n"), /claude auth login/);
});

test("setup emits human-readable diagnostics", async () => {
  const binDir = await makeBaseBin();
  await addFakeClaude(binDir);

  const result = await runSetup(binDir, { json: false });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /Claude Code setup diagnostics/);
  assert.match(result.stdout, /\[OK\] node --version: v99\.0\.0/);
  assert.match(result.stdout, /First-run Claude approval:/);
  assert.match(result.stdout, /approvals_reviewer = "user"/);
  assert.match(result.stdout, /codex --profile claude-companion/);
  assert.match(result.stdout, /Host approval status: unverified_until_first_live_call/);
  assert.match(result.stdout, new RegExp(`node ${SCRIPT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} rescue`));
  assert.match(result.stdout, /Setup looks ready\./);
});

test("setup-profile prints the optional local profile without probing Claude", async () => {
  const binDir = await makeBaseBin();

  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, "setup-profile", "--json"], {
      cwd: ROOT,
      env: {
        ...process.env,
        PATH: binDir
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

  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "");

  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.status, "completed");
  assert.equal(payload.profile.path, "~/.codex/claude-companion.config.toml");
  assert.match(payload.profile.contents, /approval_policy = "on-request"/);
  assert.equal(payload.hostApproval.status, "unverified_until_first_live_call");
  assert.ok(payload.commandPrefixes.includes(`node ${SCRIPT} review`));
});

test("setup-profile emits human-readable profile guidance", async () => {
  const binDir = await makeBaseBin();

  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, "setup-profile"], {
      cwd: ROOT,
      env: {
        ...process.env,
        PATH: binDir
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

  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /Claude Companion local Codex profile/);
  assert.match(result.stdout, /Profile path: ~\/\.codex\/claude-companion\.config\.toml/);
  assert.match(result.stdout, /approvals_reviewer = "user"/);
  assert.match(result.stdout, /Host approval: Setup cannot prove Codex host approval/);
  assert.match(result.stdout, new RegExp(`node ${SCRIPT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} review`));
});

test("setup human output surfaces hidden auth guidance", async () => {
  const binDir = await makeBaseBin();
  await addFakeClaude(binDir);

  const result = await runSetup(binDir, {
    json: false,
    env: {
      FAKE_CLAUDE_AUTH_TEXT: "Not logged in",
      FAKE_CLAUDE_AUTH_EXIT: "0"
    }
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.stdout, /\[FAIL\] claude auth status --text: Claude auth is not ready or not visible to this process \(Not logged in\)/);
  assert.match(result.stdout, /If `claude auth status --text` works in a normal terminal/);
  assert.match(result.stdout, /approve this Claude command outside the sandbox/);
  assert.match(result.stdout, /token\/API\/provider auth/);
  assert.match(result.stdout, /Setup needs attention\./);
});

test("setup human output surfaces environment auth", async () => {
  const binDir = await makeBaseBin();
  await addFakeClaude(binDir);

  const result = await runSetup(binDir, {
    json: false,
    env: {
      CLAUDE_CODE_USE_VERTEX: "true",
      FAKE_CLAUDE_AUTH_TEXT: "Not logged in",
      FAKE_CLAUDE_AUTH_EXIT: "1"
    }
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /\[OK\] environment CLAUDE_CODE_USE_VERTEX: Google Vertex AI provider auth configured/);
  assert.match(result.stdout, /Setup looks ready\./);
});
