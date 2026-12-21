// fixture-down: remove EXACTLY one run's recorded resources.
//
// Deletes, in order: the two daemons (pid-verified against their lock
// files), push subscriptions / memberships / workspaces / auth users for
// the ids in the manifest (workspace delete cascades children; user
// delete cascades memberships and subscriptions). Then verifies
// run-scoped absence through authorized readback and proves pre-existing
// data untouched by comparing whole-table guard counts with the
// before-counts recorded at fixture-up. Anything not in the manifest is
// refused by construction. The run dir is removed only on full success;
// on residue the command exits nonzero and keeps the dir for inspection.
//
// Usage: node fixture-down.js --run <run_id> [--dry-run]

import { existsSync, readFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { portAccepts, stopDaemon } from "./daemon.js";
import { loadEnv } from "./env.js";
import { loadManifest, runDir, saveManifest, type GuardCounts } from "./manifest.js";
import { eq, SetupRest } from "./rest.js";

interface Args {
  runId: string | null;
  dryRun: boolean;
}

function parseArgs(argv: string[]): Args {
  let runId: string | null = process.env["SMOKE_RUN_ID"]?.trim() || null;
  let dryRun = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--run") {
      runId = argv[i + 1] ?? null;
      i += 1;
    } else if (arg === "--dry-run") {
      dryRun = true;
    }
  }
  return { runId, dryRun };
}

async function snapshotGuards(rest: SetupRest): Promise<GuardCounts> {
  return {
    workspaces: await rest.count("workspaces"),
    workspaceOwners: await rest.count("workspace_owners", "", "user_id"),
    agents: await rest.count("agents"),
    tasks: await rest.count("tasks"),
    questions: await rest.count("questions"),
    inbox: await rest.count("inbox"),
  };
}

/**
 * Guard comparison is LOUD: a null count on either side is an
 * unmeasured guard (a problem), never a skipped comparison. Only fully
 * measured, equal counts may support a `guards_unchanged=true` claim.
 */
function guardProblems(before: GuardCounts, after: GuardCounts): string[] {
  const problems: string[] = [];
  (Object.keys(before) as Array<keyof GuardCounts>).forEach((key) => {
    const b = before[key];
    const a = after[key];
    if (b === null || a === null) {
      problems.push(`guards_unmeasured: ${key} before=${String(b)} after=${String(a)}`);
    } else if (b !== a) {
      problems.push(`guard drift ${key}: before=${b} after=${a}`);
    }
  });
  return problems;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.runId) {
    console.error(
      "fixture-down requires --run <run_id> (or SMOKE_RUN_ID); refusing to guess a run to delete",
    );
    process.exitCode = 2;
    return;
  }
  const env = loadEnv();
  const manifest = loadManifest(env.repoRoot, args.runId);
  const dir = runDir(env.repoRoot, args.runId);
  const rest = new SetupRest(env.supabaseUrl, env.secretKey);
  const wsIds = [manifest.workspaces.a.id, manifest.workspaces.b.id];
  const userIds = [manifest.users.owner.id, manifest.users.other.id].filter(Boolean);

  console.log(
    `fixture_down run=${args.runId} phase=${manifest.phase}${args.dryRun ? " dry_run=true" : ""} ` +
      `workspaces=${wsIds.join(",")} users=${userIds.length}`,
  );
  if (args.dryRun) {
    for (const key of ["a", "b"] as const) {
      const ws = manifest.workspaces[key];
      console.log(
        `would_stop daemon_${key} pid=${String(ws.daemon.pid)} port=${String(ws.daemon.port)}`,
      );
    }
    console.log(`would_delete workspaces=${wsIds.join(",")} users=${userIds.join(",")}`);
    console.log("dry_run=done (nothing deleted)");
    return;
  }

  const problems: string[] = [];

  // --- stop daemons (pid-verified) --------------------------------------
  for (const key of ["a", "b"] as const) {
    const ws = manifest.workspaces[key];
    const outcome = await stopDaemon({
      pid: ws.daemon.pid,
      port: ws.daemon.port,
      workspaceDir: ws.daemon.workspaceDir,
    });
    console.log(`daemon_${key}_stop=${outcome}`);
    if (outcome.startsWith("refused") || outcome.includes("still accepting")) {
      problems.push(`daemon_${key}: ${outcome}`);
    }
    if (ws.daemon.port !== null && (await portAccepts(ws.daemon.port))) {
      problems.push(`daemon_${key}: port ${ws.daemon.port} still accepting`);
    }
  }

  // --- delete run-owned rows (manifest ids only) -------------------------
  for (const uid of userIds) {
    const st = await rest.deleteWhere("push_subscriptions", eq("user_id", uid));
    console.log(`push_subscriptions_delete user=${uid} http=${st}`);
    const st2 = await rest.deleteWhere("workspace_owners", eq("user_id", uid));
    console.log(`workspace_owners_delete user=${uid} http=${st2}`);
  }
  for (const wsId of wsIds) {
    const st = await rest.deleteWhere("workspaces", eq("id", wsId));
    console.log(`workspace_delete id=${wsId} http=${st}`);
    if (st < 200 || st >= 300) problems.push(`workspace delete HTTP ${st} for ${wsId}`);
  }
  for (const uid of userIds) {
    const st = await rest.deleteUser(uid);
    console.log(`auth_user_delete id=${uid} http=${st}`);
    // 404 = already gone (idempotent re-run after a loud guard failure).
    if ((st < 200 || st >= 300) && st !== 404) {
      problems.push(`auth user delete HTTP ${st} for ${uid}`);
    }
  }

  // --- verify run-scoped absence -----------------------------------------
  for (const wsId of wsIds) {
    const rows = await rest.select("workspaces", `${eq("id", wsId)}&limit=1`);
    if (rows.length > 0) problems.push(`residue: workspace ${wsId} still present`);
    const agents = await rest.count("agents", eq("workspace_id", wsId));
    if (agents === null) {
      problems.push(`residue_unmeasured: agents count unavailable for deleted workspace ${wsId}`);
    } else if (agents > 0) {
      problems.push(`residue: ${agents} agent row(s) in deleted workspace ${wsId}`);
    }
  }
  for (const uid of userIds) {
    const ownerRows = await rest.count("workspace_owners", eq("user_id", uid), "user_id");
    if (ownerRows === null) {
      problems.push(`residue_unmeasured: membership count unavailable for user ${uid}`);
    } else if (ownerRows > 0) {
      problems.push(`residue: ${ownerRows} membership(s) for deleted user ${uid}`);
    }
    const subs = await rest.count("push_subscriptions", eq("user_id", uid));
    if (subs === null) {
      problems.push(`residue_unmeasured: push subscription count unavailable for user ${uid}`);
    } else if (subs > 0) {
      problems.push(`residue: ${subs} push subscription(s) for deleted user ${uid}`);
    }
    const status = await rest.userStatus(uid);
    if (status !== 404) problems.push(`residue: auth user ${uid} lookup HTTP ${status} (want 404)`);
  }

  // --- prove pre-existing data untouched ----------------------------------
  const guardsAfter = await snapshotGuards(rest);
  const gProblems = guardProblems(manifest.guardsBefore, guardsAfter);
  const guardsMeasured = gProblems.every((p) => !p.startsWith("guards_unmeasured"));
  console.log(`guards_after=${JSON.stringify(guardsAfter)} guards_measured=${guardsMeasured}`);
  problems.push(...gProblems);

  // --- web/.env.local restore ----------------------------------------------
  const envLocalPath = path.join(env.repoRoot, "web", ".env.local");
  if (!manifest.envLocal.preexisting && existsSync(envLocalPath)) {
    const current = createHash("sha256").update(readFileSync(envLocalPath)).digest("hex");
    if (manifest.envLocal.sha256 && current === manifest.envLocal.sha256) {
      rmSync(envLocalPath);
      console.log("web_env_local=removed (fixture-created, unmodified)");
    } else {
      console.log("web_env_local=kept (contents changed since fixture-up; operator file now)");
    }
  }

  if (problems.length > 0) {
    console.error(`fixture_down=incomplete run=${args.runId}`);
    for (const p of problems) console.error(`  - ${p}`);
    console.error(`run dir kept for inspection: ${dir}`);
    process.exitCode = 1;
    return;
  }

  try {
    // Windows can transiently EBUSY a just-killed daemon's state dir.
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  } catch (err) {
    // Restore the manifest so a retry can re-run teardown idempotently.
    saveManifest(env.repoRoot, manifest);
    const message = err instanceof Error ? err.message : String(err);
    console.error(`fixture_down=incomplete run=${args.runId} run_dir_removal_failed=${message}`);
    console.error(`manifest restored for retry; run dir kept: ${dir}`);
    process.exitCode = 1;
    return;
  }
  console.log(`fixture_down=complete run=${args.runId} residue=0 guards_measured=true guards_unchanged=true run_dir_removed=true`);
}

main().catch((err: unknown) => {
  console.error(`smoke harness error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
