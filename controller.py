"""Run only on the locked controller ref. Never check out requested code."""
import base64
import json
import os
import re
import subprocess
import sys
import time
import urllib.request

ORG = "Town-of-Provincetown"
WORKFLOWS = {
    "design-system": "alpha.yml",
    "macmillan": "deploy-pages.yml",
    "lex": "ci.yml",
    "pierkeeper": "alpha.yml",
    "tools": "pages.yml",
}


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def api(path, method="GET", body=None, app=False):
    url = "repos/" + os.environ["GITHUB_REPOSITORY"] + "/" + path
    cmd = ["gh", "api", "-X", method, url]
    env = os.environ.copy()
    token = env.pop("APP_TOKEN", None)
    if app:
        env["GH_TOKEN"] = token
    if body is not None:
        cmd += ["--input", "-"]
    data = subprocess.check_output(cmd, env=env, input=json.dumps(body).encode() if body else None)
    return json.loads(data)


def tip(branch):
    return api("git/ref/heads/" + branch)["object"]["sha"]


def confirm_update(stage, base, revision):
    # A read may reach a replica showing the previous tip. Never repeat
    # the write or accept a third revision.
    for attempt in range(12):
        observed = tip(stage)
        if observed == revision:
            return
        require(observed == base, "Another update advanced the branch")
        time.sleep(2)
    raise SystemExit("GitHub did not confirm the updated branch")


def site(url):
    with urllib.request.urlopen(url, timeout=15) as response:
        return response.read(4096).decode().strip()


def entries(sha):
    result = api("git/trees/" + sha)
    require(not result["truncated"], "Incomplete top-level tree")
    return {e["path"]: (e["mode"], e["sha"]) for e in result["tree"]}


def verified_base(revision, name, parent, attempts=1):
    # GitHub rewrites the details URL for checks issued by Actions. Use the
    # external ID to bind the exact release run and previous branch tip.
    for attempt in range(attempts):
        if attempt:
            time.sleep(2)
        checks = api("commits/" + revision + "/check-runs?per_page=100")["check_runs"]
        matches = set()
        for check in checks:
            if check["app"]["id"] != 15368 or check["name"] != name:
                continue
            match = re.fullmatch(re.escape(parent) + r":([0-9a-f]{40})", check.get("external_id") or "")
            if match:
                require(check["conclusion"] == "success", "Verification did not pass")
                matches.add(match.group(1))
        require(len(matches) <= 1, "Ambiguous verification")
        if matches:
            return matches.pop()
    raise SystemExit("Expected a verified base from this run")


def verify_tools(stage, parent, candidate, base, revision):
    require(tip("alpha-pending/" + parent + "/" + stage) == revision, "Wrong pending commit")
    parents = api("git/commits/" + revision)["parents"]
    require([p["sha"] for p in parents] == [base], "Unexpected parent")
    before, source = entries(base), entries(candidate)
    staged = entries(tip("staging")) if stage == "production" else source
    for tool in ("bid-manager", "lex-lean", "bigboard"):
        require(staged[tool] == source[tool], "Staging differs for " + tool)
        before[tool] = source[tool]
    require(before == entries(revision), "Unexpected paths in Tools promotion")
    require(verified_base(revision, "Tools verified " + stage, parent, attempts=8) == base,
            "Wrong base for the verified tool update")


def verify_recovery(repo, parent, failed, restored):
    require(repo in ("pierkeeper", "macmillan"), "Only stateful recovery commits are allowed")
    require(tip("recovery-pending/" + parent) == restored, "Wrong recovery commit")
    commit = api("git/commits/" + restored)
    require([p["sha"] for p in commit["parents"]] == [failed], "Unexpected recovery parent")
    # The initial production check records the known previous revision.
    prior = verified_base(failed, "Town verified production", parent)
    original = api("git/commits/" + prior)["tree"]["sha"]
    if repo == "macmillan":
        require(original == commit["tree"]["sha"], "Wrong recovery tree")
    else:
        def tree(sha):
            result = api("git/trees/" + sha + "?recursive=1")
            require(not result["truncated"], "Incomplete recovery tree")
            return {v["path"]: (v["mode"], v["sha"]) for v in result["tree"] if v["type"] != "tree"}
        old, new = tree(original), tree(commit["tree"]["sha"])
        mode = "backend/cmd/migrate/release-mode"
        require(base64.b64decode(api("git/blobs/" + new[mode][1])["content"]) == b"rollback\n",
                "Wrong migration mode")
        require(old[mode][0] == new[mode][0], "Unexpected mode change")
        old[mode] = new[mode]
        require(old == new, "Unexpected recovery change")


def verify_site(repo, stage, candidate, run):
    if repo in ("design-system", "macmillan"):
        root = "https://town-of-provincetown.github.io/" + repo + "/"
        prefix = "staging/" if stage == "staging" else ""
        expected = f'{run["id"]}-{run["run_attempt"]}-{stage}'
        # The release job and controller can hit different Pages edges.
        # A previous publication may still be visible while caches converge.
        for attempt in range(12):
            suffix = f'?verify={os.environ["GITHUB_RUN_ID"]}-{attempt}'
            revision = site(root + prefix + "revision.txt" + suffix)
            marker = site(root + "publication.txt" + suffix)
            if revision == candidate and marker == expected:
                return
            if attempt < 11:
                time.sleep(3)
        raise SystemExit(f"Unverified Pages publication {marker!r} with revision {revision!r}")
    elif repo == "lex":
        host = "lex-staging-staging" if stage == "staging" else "lex-production-c2d88c83"
        health = json.loads(site(f"https://{host}.up.railway.app/readyz"))
        require(health.get("ok") and health.get("revision") == candidate, "Lex is not ready")
    elif repo == "pierkeeper":
        env = "dev" if stage == "staging" else "staging"
        deployments = api("deployments?sha=" + candidate + "&per_page=100")
        ids = [d["id"] for d in deployments if d["environment"] == "pierkeeper / " + env
               and d["creator"]["login"] == "railway-app[bot]"]
        require(ids, "No matching Railway deployment")
        status = api(f"deployments/{max(ids)}/statuses?per_page=1")[0]
        require(status["creator"]["login"] == "railway-app[bot]" and status["state"] == "success",
                "Unverified Railway deployment")


def main():
    repo = os.environ["GITHUB_REPOSITORY"].removeprefix(ORG + "/")
    require(repo in WORKFLOWS and os.environ["GITHUB_REPOSITORY"] == ORG + "/" + repo, "Wrong repo")
    require(os.environ["GITHUB_REF"] == "refs/heads/town-promotion", "Untrusted ref")
    with open(os.environ["GITHUB_EVENT_PATH"]) as stream:
        args = json.load(stream)["inputs"]
    target, parent = args["target"], args["parent"]
    revision, candidate, base = args["revision"], args["candidate"], args["base"]
    require(target in ("staging", "production", "recover", "probe"), "Invalid target")
    require(all(re.fullmatch("[0-9a-f]{40}", s) for s in (revision, candidate, base)), "Bad SHA")
    require(re.fullmatch("[0-9]+", parent), "Bad parent")
    if target == "probe":
        require(revision == candidate == base == tip("production"), "Probe only checks current production")
        if sys.argv[1] == "advance":
            require(api("git/ref/heads/production", app=True)["object"]["sha"] == base, "App read failed")
            print("Verified App access. No branch updates requested.")
        return
    require(os.environ["GITHUB_ACTOR"] == "github-actions[bot]", "Only the release job can request changes")
    stage = "production" if target == "recover" else target
    run = api("actions/runs/" + parent)
    require(run["status"] == "in_progress" and run["path"] == ".github/workflows/" + WORKFLOWS[repo]
            and run["head_repository"]["full_name"] == ORG + "/" + repo, "Wrong source workflow")
    if repo in ("macmillan", "tools"):
        require(run["event"] == "workflow_run" and run["head_branch"] == "production",
                "Expected a successful development build")
    else:
        require(run["head_branch"] == "development" and run["head_sha"] == candidate
                and run["event"] in ("push", "workflow_dispatch"), "Wrong development run")
    if stage == "production":
        require(api("git/ref/tags/production-hold")["object"]["sha"] == candidate, "Wrong hold")
    if target == "recover":
        require(base == candidate, "Failed release has changed")
        verify_recovery(repo, parent, candidate, revision)
    else:
        require(tip("development") == candidate, "Development advanced")
        if repo == "tools":
            verify_tools(stage, parent, candidate, base, revision)
        else:
            require(revision == candidate, "Wrong candidate")
            if stage == "production":
                require(tip("staging") == candidate, "Staging differs")
            verify_site(repo, stage, candidate, run)
    require(tip(stage) == base, "Target advanced")
    require(api("compare/" + base + "..." + revision + "?per_page=1")["status"] == "ahead",
            "Target would not fast-forward")
    if sys.argv[1] == "advance":
        if repo != "tools":
            api("check-runs", "POST", {"name": "Town verified " + stage, "head_sha": revision,
                "status": "completed", "conclusion": "success", "external_id": parent + ":" + base,
                "details_url": run["html_url"]})
            # Rules can lag a successful check creation. Let the status
            # propagate and read it back before the single fast-forward.
            time.sleep(3)
            require(verified_base(revision, "Town verified " + stage, parent, attempts=10) == base,
                    "Published check is for another base")
        if target != "recover":
            require(tip("development") == candidate, "Development changed during verification")
            if stage == "production" and repo != "tools":
                require(tip("staging") == candidate, "Staging changed during verification")
        if stage == "production":
            require(api("git/ref/tags/production-hold")["object"]["sha"] == candidate, "Hold changed")
        require(api("actions/runs/" + parent)["status"] == "in_progress", "Release has stopped")
        require(tip(stage) == base, "Target changed before promotion")
        result = api("git/refs/heads/" + stage, "PATCH", {"sha": revision, "force": False}, app=True)
        require(result["object"]["sha"] == revision, "Unexpected ref update response")
        confirm_update(stage, base, revision)
        print(f"Verified {stage} {revision} for {parent}")


if __name__ == "__main__":
    main()
