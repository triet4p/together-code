// fixture-up: provision one isolated live smoke run.
//
// Creates ONLY harness-owned resources through authorized channels:
//   - two fixture Auth users (phone owner: member of both workspaces;
//     other actor: member of workspace B only, for picker isolation)
//   - two workspaces (UUID ids — the daemon requires UUID-shaped ids)
//     with memberships, plus baseline metadata seeds (plan/tasks)
//   - one scoped daemon credential per workspace, minted by the existing
//     mint tool straight into a run-owned credential store
//   - two real daemon processes (detached), each registering a main
//     session through its own loopback API
// and records everything in the run manifest under .tmp/smoke/<run_id>/.
//
// This command NEVER answers a question, sends an inbox message, or
// writes task progress as an accepted actor. Pre-existing data is
// guarded by before-counts recorded in the manifest; fixture-down
// verifies them unchanged after teardown. On failure the manifest (with
// whatever was created) is left in place for fixture-down.

import { createHash, randomUUID, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  daemonLocalToken,
  freePort,
  mintIntoStore,
  prepareWorkspaceDir,
  registerMainSession,
  resolveDaemonBinary,
  spawnDaemon,
  waitDaemonHealthy,
  writeCredentialSkeleton,
} from "./daemon.js";
import { loadEnv, supabaseOrigin } from "./env.js";
import {
  newRunId,
  runDir,
  saveManifest,
  type GuardCounts,
  type SmokeManifest,
  type WorkspaceKey,
} from "./manifest.js";
import { SetupRest } from "./rest.js";
import { readAgent, seedBaselinePlan, seedBaselineTask } from "./seed.js";

const MINT_DAYS = 7;

async function snapshotGuards(rest: SetupRest): Promise<GuardCounts> {
  const guards: GuardCounts = {
    workspaces: await rest.count("workspaces"),
    workspaceOwners: await rest.count("workspace_owners", "", "user_id"),
    agents: await rest.count("agents"),
    tasks: await rest.count("tasks"),
    questions: await rest.count("questions"),
    inbox: await rest.count("inbox"),
  };
  const unmeasured = (Object.keys(guards) as Array<keyof GuardCounts>).filter(
    (key) => guards[key] === null,
  );
  if (unmeasured.length > 0) {
    throw new Error(
      `guard counts unmeasured for: ${unmeasured.join(", ")} — refusing to provision without a measurable pre-existing-data guard`,
    );
  }
  return guards;
}

function password(): string {
  return `Smoke-${randomBytes(18).toString("base64url")}`;
}

async function main(): Promise<void> {
  const env = loadEnv();
  const rest = new SetupRest(env.supabaseUrl, env.secretKey);
  const runId = newRunId();
  const dir = runDir(env.repoRoot, runId);
  mkdirSync(dir, { recursive: true });
  console.log(`smoke fixture-up run=${runId} supabase=${supabaseOrigin(env.supabaseUrl)}`);

  const guardsBefore = await snapshotGuards(rest);
  console.log(`guards_before=${JSON.stringify(guardsBefore)}`);

  const ownerEmail = `${runId}-owner@example.test`;
  const otherEmail = `${runId}-other@example.test`;
  const ownerPassword = password();
  const otherPassword = password();

  const manifest: SmokeManifest = {
    runId,
    createdAt: new Date().toISOString(),
    phase: "provisioning",
    supabaseOrigin: supabaseOrigin(env.supabaseUrl),
    workspaces: {
      a: {
        id: randomUUID(),
        displayName: `smoke alpha ${runId}`,
        daemon: {
          pid: null,
          port: null,
          baseUrl: null,
          homeDir: path.join(dir, "home-a"),
          workspaceDir: path.join(dir, "ws-a"),
          logPath: path.join(dir, "daemon-a.log"),
        },
        mainSessionId: `${runId}-main-a`,
        mainAgentId: null,
      },
      b: {
        id: randomUUID(),
        displayName: `smoke beta ${runId}`,
        daemon: {
          pid: null,
          port: null,
          baseUrl: null,
          homeDir: path.join(dir, "home-b"),
          workspaceDir: path.join(dir, "ws-b"),
          logPath: path.join(dir, "daemon-b.log"),
        },
        mainSessionId: `${runId}-main-b`,
        mainAgentId: null,
      },
    },
    users: {
      owner: { id: "", email: ownerEmail, password: ownerPassword },
      other: { id: "", email: otherEmail, password: otherPassword },
    },
    seeded: { plans: [], tasks: [] },
    guardsBefore,
    envLocal: { preexisting: false, sha256: null },
    daemonBinaryKind: null,
    daemonBinaryName: null,
    mint: { a: null, b: null },
  };
  saveManifest(env.repoRoot, manifest);

  try {
    // --- fixture users -------------------------------------------------
    manifest.users.owner.id = await rest.createUser(ownerEmail, ownerPassword);
    saveManifest(env.repoRoot, manifest);
    manifest.users.other.id = await rest.createUser(otherEmail, otherPassword);
    saveManifest(env.repoRoot, manifest);
    console.log(
      `users_created owner=${manifest.users.owner.id} other=${manifest.users.other.id} (passwords in manifest only)`,
    );

    // --- workspaces + memberships --------------------------------------
    for (const key of ["a", "b"] as WorkspaceKey[]) {
      const ws = manifest.workspaces[key];
      await rest.insert("workspaces", { id: ws.id, display_name: ws.displayName });
    }
    await rest.insert("workspace_owners", {
      user_id: manifest.users.owner.id,
      workspace_id: manifest.workspaces.a.id,
    });
    await rest.insert("workspace_owners", {
      user_id: manifest.users.owner.id,
      workspace_id: manifest.workspaces.b.id,
    });
    await rest.insert("workspace_owners", {
      user_id: manifest.users.other.id,
      workspace_id: manifest.workspaces.b.id,
    });
    saveManifest(env.repoRoot, manifest);
    console.log(
      `workspaces_created a=${manifest.workspaces.a.id} b=${manifest.workspaces.b.id} memberships=owner:a+b other:b`,
    );

    // --- baseline metadata seeds (fixture-seeded, not accepted writes) --
    const planA = await seedBaselinePlan(
      rest,
      manifest.workspaces.a.id,
      `smoke baseline plan ${runId}`,
    );
    manifest.seeded.plans.push(planA);
    const taskA = await seedBaselineTask(
      rest,
      manifest.workspaces.a.id,
      `smoke baseline task ${runId}`,
      planA,
    );
    manifest.seeded.tasks.push({
      id: taskA,
      workspaceKey: "a",
      kind: "fixture-seeded-baseline",
      title: `smoke baseline task ${runId}`,
    });
    const taskB = await seedBaselineTask(
      rest,
      manifest.workspaces.b.id,
      `smoke beta baseline task ${runId}`,
      null,
    );
    manifest.seeded.tasks.push({
      id: taskB,
      workspaceKey: "b",
      kind: "fixture-seeded-baseline",
      title: `smoke beta baseline task ${runId}`,
    });
    saveManifest(env.repoRoot, manifest);
    console.log(`seeded plan_a=${planA} task_a=${taskA} task_b=${taskB} (fixture-seeded baseline only)`);

    // --- scoped credentials + real daemons ------------------------------
    const binDir = path.join(dir, "bin");
    const resolved = resolveDaemonBinary(env.repoRoot, env.goExe, binDir);
    manifest.daemonBinaryKind = resolved.kind;
    manifest.daemonBinaryName = path.basename(resolved.binary);
    saveManifest(env.repoRoot, manifest);
    console.log(`daemon_binary kind=${resolved.kind} name=${manifest.daemonBinaryName}`);

    for (const key of ["a", "b"] as WorkspaceKey[]) {
      const ws = manifest.workspaces[key];
      const credPath = path.join(ws.daemon.homeDir, "credentials.json");
      writeCredentialSkeleton(credPath, env.supabaseUrl, env.publishableKey);
      const mint = mintIntoStore({
        goExe: env.goExe,
        repoRoot: env.repoRoot,
        signingKeyPath: env.signingKeyPath,
        workspaceId: ws.id,
        credPath,
        days: MINT_DAYS,
      });
      manifest.mint[key] = mint;
      console.log(
        `minted workspace=${key} kid=${mint.kid ?? "(unparsed)"} days=${MINT_DAYS} store=run-owned`,
      );

      prepareWorkspaceDir(ws.daemon.workspaceDir, ws.id);
      const port = await freePort();
      const spawned = spawnDaemon({
        binary: resolved.binary,
        workspaceDir: ws.daemon.workspaceDir,
        homeDir: ws.daemon.homeDir,
        port,
        logPath: ws.daemon.logPath,
      });
      ws.daemon.pid = spawned.pid;
      ws.daemon.port = spawned.port;
      ws.daemon.baseUrl = spawned.baseUrl;
      saveManifest(env.repoRoot, manifest);
      await waitDaemonHealthy({
        workspaceDir: ws.daemon.workspaceDir,
        baseUrl: spawned.baseUrl,
        workspaceId: ws.id,
        timeoutMs: 60_000,
      });
      const token = daemonLocalToken(ws.daemon.workspaceDir);
      const registered = await registerMainSession({
        baseUrl: spawned.baseUrl,
        token,
        sessionId: ws.mainSessionId,
      });
      ws.mainAgentId = registered.agentId;
      saveManifest(env.repoRoot, manifest);
      const readback = await readAgent(rest, ws.id, registered.agentId);
      if (!readback) {
        throw new Error(`agent readback missing for workspace ${key} agent ${registered.agentId}`);
      }
      console.log(
        `daemon_${key}_up pid=${spawned.pid} port=${spawned.port} agent=${registered.agentId} ` +
          `status=${readback.status} heartbeat=${readback.last_heartbeat_at ?? "(null)"}`,
      );
    }

    // --- web/.env.local (public values only; never clobber) -------------
    const envLocalPath = path.join(env.repoRoot, "web", ".env.local");
    if (existsSync(envLocalPath)) {
      const content = readFileSync(envLocalPath);
      manifest.envLocal = {
        preexisting: true,
        sha256: createHash("sha256").update(content).digest("hex"),
      };
      console.log("web_env_local=preexisting (left untouched)");
    } else {
      const content =
        `VITE_SUPABASE_URL=${env.supabaseUrl}\n` +
        `VITE_SUPABASE_PUBLISHABLE_KEY=${env.publishableKey}\n`;
      writeFileSync(envLocalPath, content);
      manifest.envLocal = {
        preexisting: false,
        sha256: createHash("sha256").update(content).digest("hex"),
      };
      console.log("web_env_local=written (public values only; fixture-down removes it)");
    }

    manifest.phase = "complete";
    saveManifest(env.repoRoot, manifest);
    console.log(
      `fixture_up=complete run=${runId} run_dir=${dir} ` +
        `owner_email=${ownerEmail} (sign-in password: read manifest.json in the run dir)`,
    );
    console.log(`teardown_command: npm run smoke:down -- --run ${runId}`);
  } catch (err) {
    manifest.phase = "failed-partial";
    saveManifest(env.repoRoot, manifest);
    const message = err instanceof Error ? err.message : String(err);
    console.error(`fixture_up=failed run=${runId} error=${message}`);
    console.error(`run fixture-down to remove exactly the recorded resources: npm run smoke:down -- --run ${runId}`);
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error(`smoke harness error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
