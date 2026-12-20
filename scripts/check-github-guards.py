"""Read-only check of the release repository. Requires authenticated gh CLI."""
import json
import subprocess
import sys


def api(path):
    return json.loads(subprocess.check_output(["gh", "api", ("repos/Djclark079/stewardess/" + path).rstrip("/")]))


def require(valid):
    if not valid:
        sys.exit("Missing release protection. Check GitHub branch and environment rules.")


def check():
    repository = api("")
    owner = repository["owner"]["id"]
    require(repository.get("allow_squash_merge") is True
            and repository.get("squash_merge_commit_title") == "PR_TITLE"
            and repository.get("squash_merge_commit_message") == "BLANK"
            and repository.get("delete_branch_on_merge") is True)
    for name in ("preview", "stable"):
        path = "environments/" + name
        env = api(path)
        require(env["can_admins_bypass"] is False)
        require(env["deployment_branch_policy"]["custom_branch_policies"])
        require(any(rule["type"] == "required_reviewers" and
                    [item["reviewer"]["id"] for item in rule["reviewers"]] == [owner]
                    for rule in env["protection_rules"]))
        policies = api(path + "/deployment-branch-policies")
        require(policies["total_count"] == 1 and policies["branch_policies"][0]["name"] == "main"
                and policies["branch_policies"][0]["type"] == "branch")
    for branch in ("main", "codex%2Fstewardess-amd64-review"):
        data = api("branches/" + branch + "/protection")
        require(data["enforce_admins"]["enabled"] and not data["allow_force_pushes"]["enabled"]
                and not data["allow_deletions"]["enabled"])
        if branch == "main":
            require(data["required_conversation_resolution"]["enabled"] and data["required_pull_request_reviews"])
            checks = data["required_status_checks"]
            require(checks["strict"] and {"context": "validate", "app_id": 15368} in checks["checks"])
        else:
            require(data["lock_branch"]["enabled"])
    print("Verified PR, CI, release reviewers, main-only deployments and legacy branch lock")


if __name__ == "__main__":
    check()
