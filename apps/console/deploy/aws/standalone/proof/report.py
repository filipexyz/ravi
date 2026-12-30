"""Write result.json and summary.md of an aws-proof round, from its receipts and its meta.json.

    python3 -I report.py <round directory> <machine address or ""> <AWS account or ""> <cleanup failed: 0|1> <executor exit>

Every value written comes from the receipts (tokens of [a-z0-9._-], checked when they were written) or from meta.json
(commit hashes, versions, file hashes). The address and the account are passed only to check that neither file
contains them: when one does, or when a credential pattern shows up, both files are replaced by a refusal.

Exit 0 when the round passed: the executor ended cleanly, every required check passed, the artifacts on the machine are
the ones asked for, the pull request did not move and the machine is gone. Exit 1 otherwise.
"""
import json
import os
import re
import sys

REQUIRED = [
    "aws.identity",
    "release.download",
    "release.anchor",
    "attestation.ravi-bootstrap",
    "attestation.ravi-stage-from-dir",
    "release.manifest",
    "commit.pack",
    "terraform.plan",
    "terraform.apply",
    "terraform.replan",
    "machine.ssh",
    "machine.send",
    "machine.ready",
    "artifacts.console_src",
    "artifacts.bundle",
    "artifacts.release",
    "match.console_src",
    "match.bundle",
    "match.release",
    "docker.present",
    "console.image",
    "ravi.cli",
    "ravi.version",
    "install.exit",
    "console.revision",
    "console.running_image",
    "daemon.status",
    "console.root",
    "console.login",
    "console.signin",
    "idp.openid",
    "idp.admin",
    "idp.issuer",
    "browser.tools",
    "owner.onboarding",
    "ravi.login",
    "ravi.whoami",
    "ravi.project",
    "ravi.bases",
    "machine.destroyed",
]

COVERAGE = "Coverage: fresh install only. An update from an earlier version was not tested."
LIMIT = ("Limit: from install.sh on, the machine runs the commit under test as root; the checks after the install hold "
         "for a commit written in good faith, not against its author.")

NOT_COVERED_TEXT = {
    "update_from_previous": "update from an earlier version (`ravi update`, the predecessor's state)",
    "reboot": "the daemon coming back after a reboot",
    "agent_turn": "a model turn (PROOF.md step 7): no model credential in this round",
    "executor_changed": "this commit changes the executor, the Terraform module or the browser flows, which ran from origin/dev",
    "adversarial_commit": "a commit acting against the proof (it runs as root on the machine from install.sh on)",
}

SECRET_PATTERNS = [
    re.compile(r"sk-ant-[A-Za-z0-9_-]+"),
    re.compile(r"-----BEGIN"),
    re.compile(r"gh[pousr]_[A-Za-z0-9]{20,}"),
    re.compile(r"AKIA[0-9A-Z]{16}"),
    re.compile(r"xox[abpr]-"),
    re.compile(r"(?<![0-9.])\d{1,3}(?:\.\d{1,3}){3}(?![0-9.])"),
]


def write(path: str, text: str) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w") as handle:
        handle.write(text)
    os.replace(tmp, path)


def main() -> int:
    run_dir, host, account, cleanup_failed = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4] == "1"
    executor_exit = sys.argv[5] if len(sys.argv) > 5 else "missing"
    meta = json.load(open(os.path.join(run_dir, "meta.json")))
    receipts = []
    path = os.path.join(run_dir, "receipts.jsonl")
    if os.path.exists(path):
        receipts = [json.loads(line) for line in open(path) if line.strip()]

    last = {}
    for receipt in receipts:
        last[receipt["check"]] = receipt
    failed = [r["check"] for r in receipts if r["result"] in ("fail", "inconclusive")]
    missing = [c for c in REQUIRED if c not in last]

    # What the machine reports it installed, against what the command line asked for.
    requested_sha = meta["requested"]["console"].removeprefix("sha:")
    requested_version = meta["requested"]["ravi"].removeprefix("release:")
    tested = meta["tested"]
    revision = last.get("console.revision", {}).get("code", "")
    version = last.get("ravi.version", {}).get("code", "")
    image = last.get("console.image", {}).get("code", "")
    running = last.get("console.running_image", {}).get("code", "")
    image_shape = re.compile(r"sha256-[0-9a-f]{64}")
    tested["console"]["revision_on_machine"] = revision
    tested["console"]["image"] = image if image_shape.fullmatch(image) else ""
    tested["console"]["running_image"] = running if image_shape.fullmatch(running) else ""
    tested["ravi"]["version_on_machine"] = version
    match = (
        requested_sha == tested["console"]["sha"] == revision  # guard:artifact-console
        and requested_version == tested["ravi"]["version"] == version  # guard:artifact-ravi
        and tested["console"]["image"] != "" and tested["console"]["image"] == tested["console"]["running_image"]  # guard:artifact-image
        and re.fullmatch(r"[0-9a-f]{40}", tested["ravi"].get("sha", "")) is not None
        and re.fullmatch(r"[0-9a-f]{64}", tested["console"].get("archive_sha256", "")) is not None
        and re.fullmatch(r"[0-9a-f]{64}", tested["console"].get("bundle_sha256", "")) is not None
    )

    stale = False
    pr = meta.get("pr")
    if pr:
        stale = not (pr.get("head_at_start") == pr.get("head_at_end") == tested["console"]["sha"])  # guard:stale-head

    if cleanup_failed:
        status = "cleanup_unproven"
    elif executor_exit != "0":  # guard:executor-exit
        status = "fail" if failed else "incomplete"
    elif failed:
        status = "fail"
    elif missing:
        status = "incomplete"
    elif not match:
        status = "artifact_mismatch"
    elif stale:
        status = "stale_head"
    else:
        status = "pass"

    result = dict(meta)
    result["tested"] = tested
    result["status"] = status
    result["artifact_match"] = match
    result["coverage"] = COVERAGE
    result["failed"] = failed
    result["missing"] = missing
    result["executor_exit"] = executor_exit
    result["checks"] = receipts

    lines = [
        COVERAGE,
        LIMIT,  # guard:limit-line
        "",
        f"**aws-proof:** `{status}`",
        "",
        "| What | Value |",
        "|---|---|",
        f"| Console commit asked | `{requested_sha}` |",
        f"| Console commit installed | `{revision or 'not reached'}` |",
        f"| Console image built | `{tested['console']['image'] or 'not reached'}` |",
        f"| Console image running | `{tested['console']['running_image'] or 'not reached'}` |",
        f"| Console archive sha256 | `{tested['console'].get('archive_sha256') or 'not reached'}` |",
        f"| Installer bundle sha256 | `{tested['console'].get('bundle_sha256') or 'not reached'}` |",
        f"| Ravi release asked | `{requested_version}` |",
        f"| Ravi installed | `{version or 'not reached'}` |",
        f"| Ravi release commit (manifest) | `{tested['ravi'].get('sha') or 'not reached'}` |",
        f"| Executor (origin/dev) | `{meta['executor']['sha']}` |",
    ]
    if pr:
        lines.append(f"| Pull request | {pr['ref']}, head `{pr.get('head_at_start', '')}` at start, `{pr.get('head_at_end', '')}` at end |")
    lines += ["", "| Check | Result | Code |", "|---|---|---|"]
    for check, receipt in last.items():
        lines.append(f"| `{check}` | {receipt['result']} | `{receipt['code']}` |")
    for check in missing:
        lines.append(f"| `{check}` | not reached | |")
    lines += ["", "Not covered by this round:", ""]
    lines += [f"- {NOT_COVERED_TEXT.get(item, item)}" for item in meta.get("not_covered", [])]
    summary = "\n".join(lines) + "\n"
    body = json.dumps(result, indent=2) + "\n"

    # Neither file may carry the address of the machine, the account, or anything shaped like a credential.
    leaks = [value for value in (host, account) if value and (value in summary or value in body)]  # guard:leak-values
    leaks += [p.pattern for p in SECRET_PATTERNS if p.search(summary) or p.search(body)]  # guard:leak-patterns
    if leaks:
        refusal = {"schema": 1, "status": "report_refused", "reason": "the report would have carried a private value"}
        write(os.path.join(run_dir, "result.json"), json.dumps(refusal, indent=2) + "\n")
        write(os.path.join(run_dir, "summary.md"), "aws-proof: report refused, see the round's private logs.\n")
        return 1

    write(os.path.join(run_dir, "result.json"), body)
    write(os.path.join(run_dir, "summary.md"), summary)
    return 0 if status == "pass" else 1


if __name__ == "__main__":
    sys.exit(main())
