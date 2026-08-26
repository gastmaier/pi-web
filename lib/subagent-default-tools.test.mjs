import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });

const MODEL = {
  provider: "probe",
  id: "probe-model",
  name: "Probe model",
  api: "test",
  baseUrl: "http://127.0.0.1:1/v1",
  reasoning: false,
  input: ["text"],
  contextWindow: 8192,
  maxTokens: 1024,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

/**
 * Spawn one real subagent and report the tools it can actually use, plus the
 * tools persisted for a later reopen. A project that sets `defaultTools` must
 * not be bypassable by delegating to a subagent.
 */
async function spawnSubagentTools(projectDefaultTools) {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-web-subagent-tools-agent-"));
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-subagent-tools-project-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const { createSubagentController } = await jiti.import("./subagent-runtime.ts");
    const { trustProject } = await jiti.import("./project-trust.ts");
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");

    if (projectDefaultTools !== undefined) {
      await mkdir(join(cwd, ".pi"), { recursive: true });
      await writeFile(
        join(cwd, ".pi", "settings.json"),
        JSON.stringify({ defaultTools: projectDefaultTools }),
      );
      trustProject(cwd, agentDir);
    }

    const sessionDir = join(agentDir, "sessions");
    await mkdir(sessionDir, { recursive: true });
    const parentManager = SessionManager.create(cwd, sessionDir);
    parentManager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });

    let spawned;
    const controller = createSubagentController({
      getSession: () => ({
        cwd,
        sessionFile: parentManager.getSessionFile(),
        isAlive: () => true,
        isRunning: () => false,
        waitUntilReady: async () => {},
        inner: {
          agent: { state: { thinkingLevel: "off" } },
          model: MODEL,
          sessionManager: parentManager,
          modelRuntime: {
            refresh: async () => {},
            getModel: () => MODEL,
            getModels: () => [MODEL],
            getAvailableSnapshot: () => [MODEL],
            hasConfiguredAuth: () => true,
            registerProvider: () => {},
            registerNativeProvider: () => {},
          },
        },
      }),
      registerSession: (inner) => { spawned = inner; },
      reopenSession: async () => { throw new Error("unused"); },
      resolveSessionPath: async () => null,
      invalidateSessionList: () => {},
      isBuiltInSubagentsEnabled: () => true,
    });

    const { run, completion } = await controller.extensionRuntime.start({
      parentContext: { sessionManager: { getSessionId: () => "probe-parent" } },
      parentToolCallId: "call-1",
      profile: "general-purpose",
      task: "Report which tools you can use.",
      description: "tool audit",
      runInBackground: true,
    });

    // The delegated prompt cannot reach a provider here; only the tools the
    // subagent was constructed with matter.
    const active = [...spawned.getActiveToolNames()].sort();
    await completion.catch(() => {});
    spawned.dispose?.();

    const persisted = SessionManager.open(run.sessionPath).getEntries()
      .filter((entry) => entry.type === "custom" && entry.customType === "pi-web:subagent")
      .map((entry) => [...(entry.data?.resourceSnapshot?.tools ?? [])].sort())
      .pop();

    return { active, persisted };
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(cwd, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
  }
}

test("a spawned subagent cannot exceed the project's defaultTools", async () => {
  const unconstrained = await spawnSubagentTools(undefined);
  assert.deepEqual(unconstrained.active, ["bash", "edit", "find", "grep", "ls", "read", "write"]);

  const noTools = await spawnSubagentTools([]);
  assert.deepEqual(noTools.active, []);

  const readOnly = await spawnSubagentTools(["read"]);
  assert.deepEqual(readOnly.active, ["read"]);

  // A reopened subagent replays its snapshot, so the limit must be persisted.
  for (const result of [unconstrained, noTools, readOnly]) {
    assert.deepEqual(result.persisted, result.active);
  }
});
