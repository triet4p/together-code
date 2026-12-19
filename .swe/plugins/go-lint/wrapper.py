"""aw-swe plugin wrapper: run pinned golangci-lint (govet) over offered files.

Host contract: the host writes one JSON context object to stdin with
``repo`` (the tree to lint, also the process cwd under ``plugin test``)
and ``files`` (the offered file set, mapping path -> metadata). The
wrapper lints the offered files that match the declared patterns
(``**/*.go``), reports exactly that intersection as ``covered``, and
emits one JSON result on stdout: [findings, completed_runs]. Findings
are normalized (repo-relative POSIX paths, sorted, deduped) and carry
only the declared rule id local/go-lint/govet. Exits nonzero without
emitting a result when the pinned toolchain is unavailable or the lint
run cannot be trusted; never fabricates a clean bill of health.

golangci-lint rejects named files from more than one directory in a
single run ("named files must all be in one directory"), and, worse,
a named-file run typechecks only the named files: an offered file
that references same-package helpers from unoffered sibling files
fails with "undefined" errors even though the package is complete in
the lint tree. So the wrapper groups offered files by directory and
runs golangci-lint once per directory (sorted, cwd set to that
directory in the lint tree the host provided via ``repo``) with the
package pattern ``.`` — the whole package typechecks, siblings
included. Issue paths from each run are remapped back to
repo-relative POSIX paths, and only issues in offered files are
emitted; findings in unoffered siblings are filtered out, never
reported. A directory run exiting 0
or 1 with parseable JSON contributes its issues; any other exit code
is a hard failure for the whole wrapper, even when stdout happens to
be parseable JSON with no issues (a typecheck failure exits 7 with an
empty Issues list and must never read as a clean bill of health).
"""

import fnmatch
import json
import os
import posixpath
import re
import shutil
import subprocess
import sys
import tempfile

PINNED_GOLANGCI_LINT = "1.64.8"
RULE_ID = "local/go-lint/govet"
LINTER = "govet"
DECLARED_APPLIES = ["**/*.go"]


def fail(code, message):
    print(f"wrapper: {message}", file=sys.stderr)
    sys.exit(code)


def scrub_paths(text, *bases):
    """Replace absolute lint-tree paths in diagnostic text with ``.``.

    golangci-lint error text embeds absolute file paths (the host's
    temporary bundle tree under a protected check). Those paths must
    never reach wrapper stderr or finding messages: scrubbing each
    known base (longest first, either slash direction) leaves
    repo-relative text such as ``./daemon/internal/transport/transport.go``.
    """
    out = str(text or "")
    unique = sorted({b for b in bases if b}, key=len, reverse=True)
    for base in unique:
        for variant in {base, base.replace("\\", "/"), base.replace("/", "\\")}:
            out = out.replace(variant, ".")
    return out


def golangci_version(exe, root=""):
    proc = subprocess.run(
        [exe, "version"], capture_output=True, text=True, timeout=60
    )
    if proc.returncode != 0:
        detail = scrub_paths(proc.stderr.strip()[:200], root)
        fail(3, f"golangci-lint version failed: {detail}")
    match = re.search(r"\d+\.\d+\.\d+", proc.stdout)
    return match.group(0) if match else ""


def normalize_path(path):
    path = str(path).replace("\\", "/")
    while path.startswith("./"):
        path = path[2:]
    return path


def directory_of(path):
    idx = path.rfind("/")
    return path[:idx] if idx > 0 else "."


def group_by_directory(covered):
    groups = {}
    for path in covered:
        groups.setdefault(directory_of(path), []).append(path)
    return [(directory, groups[directory]) for directory in sorted(groups)]


def issue_repo_path(filename, root, directory, covered_set):
    raw = str(filename or "")
    if raw and os.path.isabs(raw):
        return normalize_path(os.path.relpath(raw, root))
    path = normalize_path(raw)
    if path in covered_set:
        return path
    if directory == ".":
        return posixpath.normpath(path)
    return posixpath.normpath(f"{directory}/{path}")


def matches_declared(path):
    for pattern in DECLARED_APPLIES:
        if fnmatch.fnmatchcase(path, pattern):
            return True
        # "**/*.go" also covers files at the tree root.
        if pattern.startswith("**/") and fnmatch.fnmatchcase(path, pattern[3:]):
            return True
    return False


def read_context():
    raw = sys.stdin.buffer.read()
    if not raw.strip():
        fail(4, "no context JSON on stdin; host must send repo and files")
    try:
        context = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        fail(4, f"stdin context is not JSON: {exc}")
    if not isinstance(context, dict) or "files" not in context:
        fail(4, "stdin context missing offered files")
    return context


def offered_files(context):
    files = context.get("files") or {}
    if isinstance(files, dict):
        paths = files.keys()
    elif isinstance(files, list):
        paths = [p.get("path") if isinstance(p, dict) else p for p in files]
    else:
        fail(4, "stdin context files must be an object or list")
    offered = sorted({normalize_path(p) for p in paths if p})
    return [p for p in offered if matches_declared(p)]


def main():
    context = read_context()
    root = os.path.abspath(context.get("repo") or os.getcwd())

    exe = shutil.which("golangci-lint")
    if exe is None:
        fail(3, "golangci-lint not found on PATH; install the pinned version")
    version = golangci_version(exe, root)
    if version != PINNED_GOLANGCI_LINT:
        fail(
            3,
            f"golangci-lint version {version or 'unknown'} != pinned "
            f"{PINNED_GOLANGCI_LINT}; refusing to lint unpinned",
        )

    covered = offered_files(context)
    covered_set = set(covered)
    findings = []
    if covered:
        config = os.path.join(
            os.path.dirname(os.path.abspath(__file__)), "golangci.yml"
        )
        env = dict(os.environ)
        # One cache dir for the whole wrapper run; the per-directory
        # runs below are sequential, so sharing it is safe.
        env["GOLANGCI_LINT_CACHE"] = tempfile.mkdtemp(
            prefix="golangci-lint-cache-"
        )
        env["GOPROXY"] = "off"
        seen = set()
        for directory, _group in group_by_directory(covered):
            if directory == ".":
                cwd_dir = root
            else:
                cwd_dir = os.path.join(root, *directory.split("/"))
            if not os.path.isdir(cwd_dir):
                fail(4, f"offered directory {directory} is not present "
                        "in the lint tree")
            # Package pattern, not the offered filenames: a named-file
            # run typechecks only the listed files, so same-package
            # symbols defined in unoffered siblings read as undefined.
            # "." typechecks the complete package in this directory;
            # findings below are filtered back to the offered set.
            args = ["."]
            proc = subprocess.run(
                [exe, "run", "--config", config, "--out-format", "json",
                 "--timeout", "2m", *args],
                cwd=cwd_dir, env=env, capture_output=True, text=True,
                timeout=300,
            )
            if proc.returncode not in (0, 1):
                detail = scrub_paths(
                    (proc.stderr or proc.stdout).strip(), cwd_dir, root
                )[:300]
                fail(4, f"golangci-lint exited {proc.returncode} for "
                        f"directory {directory}: {detail}")
            try:
                report = json.loads(proc.stdout)
            except json.JSONDecodeError as exc:
                fail(4, f"golangci-lint output for directory {directory} "
                        f"is not JSON: {exc}")

            for issue in report.get("Issues") or []:
                linter = issue.get("FromLinter", "")
                if linter != LINTER:
                    fail(4, f"unexpected linter {linter!r} in output; "
                            "config enables govet only")
                pos = issue.get("Pos") or {}
                path = issue_repo_path(
                    str(pos.get("Filename", "")), root, directory,
                    covered_set,
                )
                if path not in covered_set:
                    # Finding in an unoffered sibling (the package run
                    # typechecks whole packages). Covered-set semantics:
                    # only offered files are ever emitted.
                    continue
                line = int(pos.get("Line") or 1)
                column = int(pos.get("Column") or 1)
                message = scrub_paths(issue.get("Text", ""), cwd_dir, root)
                key = (path, line, column, message)
                if key in seen:
                    continue
                seen.add(key)
                findings.append({
                    "rule": RULE_ID,
                    "severity": "error",
                    "message": message,
                    "locations": [{
                        "role": "primary",
                        "path": path,
                        "span": [line, line],
                    }],
                    "evidence": {
                        "observed": message,
                        "expected": "no govet findings",
                    },
                    "remediation": {
                        "action": (
                            f"Fix the govet finding using the committed "
                            f".golangci.yml (pinned golangci-lint "
                            f"{PINNED_GOLANGCI_LINT})."
                        ),
                        "verify": (
                            "Re-run aw-swe plugin test for the go-lint plugin; "
                            "expect no findings on the green fixture."
                        ),
                    },
                    "_sort": (path, line, column, message),
                })
        findings.sort(key=lambda f: f["_sort"])
        for finding in findings:
            del finding["_sort"]

    runs = [{
        "rule": RULE_ID,
        "status": "completed",
        "covered": covered,
    }]
    sys.stdout.write(json.dumps([findings, runs], sort_keys=True) + "\n")


if __name__ == "__main__":
    main()
