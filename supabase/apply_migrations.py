#!/usr/bin/env python3
"""Apply ordered SQL migrations to the live project and report catalog state.

Setup tooling only; the product daemon never connects to Postgres directly.
Credentials are read by env-var name at runtime (process environment first,
then ``supabase.env`` at the working directory or repo root) and are never
printed or logged. The direct database host may be IPv6-only and unreachable
from IPv4-only hosts, so on direct-connect failure this runner derives the
session-pooler endpoint (``aws-0-<region>.pooler.supabase.com:5432``, user
``postgres.<project-ref>``) from the same connection-string credential.
"""
import argparse
import datetime
import hashlib
import ipaddress
import json
import os
import sys
import urllib.request
from pathlib import Path
from urllib.parse import unquote, urlparse

import psycopg

WORKSPACE_TABLES = [
    "workspaces",
    "agents",
    "plans",
    "tasks",
    "task_dependencies",
    "questions",
    "inbox",
    "events",
]
PROHIBITED_COLUMN_PATTERN = "code|transcript|body|source|raw_text|file_text"


def log(msg: str) -> None:
    ts = datetime.datetime.now(datetime.timezone.utc).isoformat()
    print(f"{ts} {msg}", flush=True)


def load_values() -> dict:
    values = {}
    for path in (Path("supabase.env"), Path(__file__).resolve().parent.parent / "supabase.env"):
        if path.is_file():
            for line in path.read_text(encoding="utf-8").splitlines():
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                if line.startswith("export "):
                    line = line[len("export "):].lstrip()
                key, sep, val = line.partition("=")
                if sep:
                    values.setdefault(key.strip(), val.strip().strip("\"'"))
            break
    for name in ("SUPABASE_CONNECTION_STRING", "SUPABASE_PROJECT_ID"):
        env_value = os.environ.get(name, "").strip()
        if env_value:
            values[name] = env_value
    return values


def derive_region(host: str) -> str:
    """Region whose published AWS IPv6 range contains the host AAAA record."""
    req = urllib.request.Request(
        f"https://dns.google/resolve?name={host}&type=AAAA",
        headers={"Accept": "application/json"},
    )
    data = json.load(urllib.request.urlopen(req, timeout=10))
    addrs = [a["data"] for a in data.get("Answer", []) if a.get("type") == 28]
    if not addrs:
        return ""
    ip = ipaddress.ip_address(addrs[0])
    ranges = json.load(
        urllib.request.urlopen("https://ip-ranges.amazonaws.com/ip-ranges.json", timeout=15)
    )
    for prefix in ranges.get("ipv6_prefixes", []):
        if ip in ipaddress.ip_network(prefix["ipv6_prefix"]):
            return prefix["region"]
    return ""


def connect():
    values = load_values()
    dsn = values.get("SUPABASE_CONNECTION_STRING", "")
    ref = values.get("SUPABASE_PROJECT_ID", "")
    if not dsn or not ref:
        log("connect_result ok=false reason=missing_env_names")
        log("required_env_names SUPABASE_CONNECTION_STRING,SUPABASE_PROJECT_ID")
        sys.exit(2)
    try:
        conn = psycopg.connect(dsn, connect_timeout=10)
        log("direct_connect_ok=true pooler_fallback=false")
        return conn
    except Exception as exc:  # direct host may be IPv6-only from this host
        log(f"direct_connect_ok=false error_type={type(exc).__name__}")
    parsed = urlparse(dsn)
    password = unquote(parsed.password or "")
    region = derive_region(parsed.hostname or "")
    log(f"pooler_region_derived={str(bool(region)).lower()} pooler_fallback=true")
    if not region:
        log("connect_result ok=false reason=pooler_region_not_derived")
        sys.exit(1)
    for idx in (0, 1):
        try:
            conn = psycopg.connect(
                host=f"aws-{idx}-{region}.pooler.supabase.com",
                port=5432,
                user=f"postgres.{ref}",
                password=password,
                dbname="postgres",
                connect_timeout=10,
                sslmode="require",
            )
            log("pooler_connect_ok=true")
            return conn
        except Exception as exc:
            log(f"pooler_attempt_ok=false error_type={type(exc).__name__}")
    log("connect_result ok=false reason=pooler_fallback_failed")
    sys.exit(1)


def err_line(exc: Exception) -> str:
    code = getattr(exc, "sqlstate", None) or getattr(getattr(exc, "diag", None), "sqlstate", None)
    return f"error_type={type(exc).__name__} sqlstate={code}"


def apply_migrations(conn) -> int:
    migration_dir = Path(__file__).resolve().parent / "migrations"
    files = sorted(migration_dir.glob("*.sql"))
    if not files:
        log("migrations_found count=0")
        return 1
    log(f"migrations_found count={len(files)}")
    for path in files:
        sql = path.read_text(encoding="utf-8")
        digest = hashlib.sha256(sql.encode("utf-8")).hexdigest()[:12]
        try:
            with conn.cursor() as cur:
                cur.execute(sql)
            conn.commit()
            log(f"migration_applied file={path.name} sha256_prefix={digest} ok=true")
        except Exception as exc:
            conn.rollback()
            log(f"migration_applied file={path.name} sha256_prefix={digest} ok=false {err_line(exc)}")
            return 1
    return 0


def _fetch_all(cur, sql: str, params=None):
    cur.execute(sql, params or ())
    return cur.fetchall()


def catalog_report(conn) -> int:
    """Print catalog state for the workspace tables; 0 if all expected present."""
    placeholders = ",".join(["%s"] * len(WORKSPACE_TABLES))
    with conn.cursor() as cur:
        log("section tables_columns")
        rows = _fetch_all(
            cur,
            "SELECT table_name, column_name, data_type, is_nullable "
            "FROM information_schema.columns "
            f"WHERE table_schema='public' AND table_name IN ({placeholders}) "
            "ORDER BY table_name, ordinal_position",
            WORKSPACE_TABLES,
        )
        present = sorted({r[0] for r in rows})
        for table_name, column_name, data_type, is_nullable in rows:
            log(f"column table={table_name} name={column_name} type={data_type} nullable={is_nullable}")
        log(f"tables_present count={len(present)} tables={','.join(present)}")
        missing = [t for t in WORKSPACE_TABLES if t not in present]
        log(f"tables_missing count={len(missing)} tables={','.join(missing)}")

        log("section row_level_security")
        rows = _fetch_all(
            cur,
            "SELECT c.relname, c.relrowsecurity, c.relreplident "
            "FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
            f"WHERE n.nspname='public' AND c.relname IN ({placeholders}) ORDER BY c.relname",
            WORKSPACE_TABLES,
        )
        rls_ok = len(rows) == len(WORKSPACE_TABLES) and all(r[1] for r in rows)
        replica_ok = len(rows) == len(WORKSPACE_TABLES) and all(r[2] == "f" for r in rows)
        for relname, relrowsecurity, relreplident in rows:
            log(f"rls table={relname} relrowsecurity={str(relrowsecurity).lower()} relreplident={relreplident}")
        log(f"rls_all_enabled={str(rls_ok).lower()}")
        log(f"replica_identity_full_all={str(replica_ok).lower()}")

        log("section policies")
        rows = _fetch_all(
            cur,
            "SELECT tablename, policyname, cmd, roles, qual, with_check "
            "FROM pg_policies WHERE schemaname='public' "
            f"AND tablename IN ({placeholders}) ORDER BY tablename, policyname",
            WORKSPACE_TABLES,
        )
        # True catalog: per workspace table one daemon isolation policy
        # (ALL) beside one owner-read policy (SELECT), both authenticated.
        expected_policies = set()
        for table_name in WORKSPACE_TABLES:
            expected_policies.add(
                (table_name, f"{table_name}_workspace_isolation", "ALL")
            )
            expected_policies.add((table_name, f"{table_name}_owner_read", "SELECT"))
        claim_policies = 0
        policy_roles_ok = True
        policy_tables = set()
        actual_policies = set()
        for tablename, policyname, cmd, roles, qual, with_check in rows:
            uses_claim = "workspace_id" in (qual or "") or "workspace_id" in (with_check or "")
            claim_policies += int(uses_claim)
            policy_tables.add(tablename)
            actual_policies.add((tablename, policyname, cmd))
            if (
                list(roles) != ["authenticated"]
                or (tablename, policyname, cmd) not in expected_policies
            ):
                policy_roles_ok = False
            log(
                f"policy table={tablename} name={policyname} cmd={cmd} "
                f"roles={','.join(roles)} uses_workspace_claim={str(uses_claim).lower()}"
            )
        # Identity (named set) plus semantics: every expected policy must
        # actually reference the workspace claim, not merely carry the
        # right name/cmd -- a correctly named policy defined with
        # `using (true)` must fail the catalog.
        policy_roles_ok = (
            policy_roles_ok
            and len(rows) == len(expected_policies)
            and actual_policies == expected_policies
            and policy_tables == set(WORKSPACE_TABLES)
            and claim_policies == len(expected_policies)
        )
        log(f"policies_count={len(rows)} policies_using_workspace_claim={claim_policies}")
        log(f"policy_roles_exact_authenticated={str(policy_roles_ok).lower()}")

        log("section publication")
        rows = _fetch_all(
            cur,
            "SELECT schemaname, tablename FROM pg_publication_tables "
            "WHERE pubname='supabase_realtime' ORDER BY schemaname, tablename",
        )
        published = [f"{s}.{t}" for s, t in rows]
        ours = [t for t in WORKSPACE_TABLES if f"public.{t}" in published]
        log(f"publication_tables={','.join(published) if published else '(none)'}")
        log(f"publication_workspace_tables count={len(ours)} tables={','.join(ours)}")

        log("section grants")
        rows = _fetch_all(
            cur,
            "SELECT table_name, grantee, privilege_type "
            "FROM information_schema.role_table_grants "
            f"WHERE table_schema='public' AND table_name IN ({placeholders}) "
            "AND grantee IN ('anon','authenticated') "
            "ORDER BY table_name, grantee, privilege_type",
            WORKSPACE_TABLES,
        )
        anon_grants = [r for r in rows if r[1] == "anon"]
        for table_name, grantee, privilege_type in rows:
            log(f"grant table={table_name} grantee={grantee} privilege={privilege_type}")
        auth_by_table: dict[str, set[str]] = {}
        for table_name, grantee, privilege_type in rows:
            if grantee == "authenticated":
                auth_by_table.setdefault(table_name, set()).add(privilege_type)
        expected_table_privs = {"SELECT", "INSERT", "UPDATE", "DELETE"}
        auth_exact = (
            set(auth_by_table) == set(WORKSPACE_TABLES)
            and all(privs == expected_table_privs for privs in auth_by_table.values())
        )
        log(f"anon_grant_rows={len(anon_grants)} authenticated_grant_rows={len(rows) - len(anon_grants)}")
        log(f"authenticated_privileges_exact={str(auth_exact).lower()}")

        log("section sequence_grants")
        seq_rows = _fetch_all(
            cur,
            "SELECT c.relname, r.rolname, a.privilege_type "
            "FROM pg_class c "
            "JOIN pg_namespace n ON n.oid = c.relnamespace "
            "JOIN aclexplode(c.relacl) a ON TRUE "
            "JOIN pg_roles r ON r.oid = a.grantee "
            "WHERE n.nspname='public' AND c.relkind='S' "
            "AND r.rolname IN ('anon','authenticated') "
            "ORDER BY c.relname, r.rolname, a.privilege_type",
        )
        seq_auth: dict[str, set[str]] = {}
        seq_anon_rows = 0
        for seq_name, grantee, privilege_type in seq_rows:
            if grantee == "anon":
                seq_anon_rows += 1
            else:
                seq_auth.setdefault(seq_name, set()).add(privilege_type)
            log(f"sequence_grant sequence={seq_name} grantee={grantee} privilege={privilege_type}")
        seq_ok = (
            len(seq_auth) >= 1
            and seq_anon_rows == 0
            and all(privs == {"SELECT", "USAGE"} for privs in seq_auth.values())
        )
        log(f"sequence_anon_grant_rows={seq_anon_rows} sequence_authenticated_objects={len(seq_auth)}")
        log(f"sequence_grants_exact={str(seq_ok).lower()}")

        log("section default_acl")
        acl_rows = _fetch_all(
            cur,
            "SELECT d.defaclobjtype, coalesce(r.rolname, 'PUBLIC'), a.privilege_type "
            "FROM pg_default_acl d "
            "JOIN aclexplode(d.defaclacl) a ON TRUE "
            "LEFT JOIN pg_roles r ON r.oid = a.grantee "
            "WHERE d.defaclrole = 'postgres'::regrole "
            "AND d.defaclnamespace = 'public'::regnamespace "
            "AND d.defaclobjtype IN ('r', 'S') "
            "ORDER BY d.defaclobjtype, 2, a.privilege_type",
        )
        acl_bad = [r for r in acl_rows if r[1] in ("anon", "authenticated", "PUBLIC")]
        for objtype, grantee, privilege_type in acl_rows:
            log(f"default_acl objtype={objtype} grantee={grantee} privilege={privilege_type}")
        default_acl_ok = not acl_bad
        log(f"default_acl_bad_rows={len(acl_bad)}")
        log(f"default_acl_revoked_postgres_public={str(default_acl_ok).lower()}")

        log("section prohibited_columns")
        rows = _fetch_all(
            cur,
            "SELECT table_name, column_name FROM information_schema.columns "
            "WHERE table_schema='public' "
            f"AND table_name IN ({placeholders}) "
            "AND column_name ~* %s ORDER BY table_name, column_name",
            [*WORKSPACE_TABLES, PROHIBITED_COLUMN_PATTERN],
        )
        prohibited_rows = rows
        for table_name, column_name in rows:
            log(f"prohibited_column table={table_name} name={column_name}")
        log(f"prohibited_column_count={len(rows)} pattern={PROHIBITED_COLUMN_PATTERN}")

    ok = not missing and rls_ok and replica_ok and len(ours) == len(WORKSPACE_TABLES)
    ok = ok and policy_roles_ok and auth_exact and not anon_grants
    ok = ok and seq_ok and default_acl_ok and not rows_prohibited(prohibited_rows)
    log(f"catalog_complete={str(ok).lower()}")
    return 0 if ok else 1


def rows_prohibited(prohibited_rows) -> bool:
    return bool(prohibited_rows)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--apply", action="store_true", help="apply migrations, then verify catalog")
    group.add_argument("--catalog", action="store_true", help="print catalog state without applying")
    args = parser.parse_args()

    conn = connect()
    try:
        if args.catalog:
            result = catalog_report(conn)
            log(f"catalog_command_exit={result} (0=complete,1=incomplete)")
            return result
        result = apply_migrations(conn)
        if result != 0:
            log(f"apply_command_exit={result}")
            return result
        result = catalog_report(conn)
        log(f"apply_command_exit={result} (0=complete,1=incomplete)")
        return result
    finally:
        conn.close()


if __name__ == "__main__":
    raise SystemExit(main())
