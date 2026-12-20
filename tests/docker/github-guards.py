"""Verify the repository requirements with synthetic GitHub responses."""
import runpy
from unittest.mock import patch

check = runpy.run_path("scripts/check-github-guards.py")["check"]


def fixture(path):
    if path == "":
        return {"owner": {"id": 1}, "allow_squash_merge": True, "delete_branch_on_merge": True,
                "squash_merge_commit_title": "PR_TITLE", "squash_merge_commit_message": "BLANK"}
    if path.endswith("deployment-branch-policies"):
        return {"total_count": 1, "branch_policies": [{"name": "main", "type": "branch"}]}
    if path.startswith("environments/"):
        return {"can_admins_bypass": False, "deployment_branch_policy": {"custom_branch_policies": True},
                "protection_rules": [{"type": "required_reviewers", "reviewers": [{"reviewer": {"id": 1}}]}]}
    return {"enforce_admins": {"enabled": True}, "allow_deletions": {"enabled": False},
            "allow_force_pushes": {"enabled": False}, "required_conversation_resolution": {"enabled": True},
            "required_pull_request_reviews": {"required_approving_review_count": 0},
            "required_status_checks": {"strict": True, "checks": [{"context": "validate", "app_id": 15368}]},
            "lock_branch": {"enabled": True}}


with patch.dict(check.__globals__, api=fixture):
    check()
for endpoint, change in [
    ("", {"allow_squash_merge": False}),
    ("", {"squash_merge_commit_title": "COMMIT_OR_PR_TITLE"}),
    ("", {"squash_merge_commit_message": "COMMIT_MESSAGES"}),
    ("", {"delete_branch_on_merge": False}),
    ("environments/stable", {"can_admins_bypass": True}),
    ("environments/preview", {"protection_rules": []}),
    ("environments/stable/deployment-branch-policies", {"total_count": 2}),
    ("branches/main/protection", {"required_status_checks": {"strict": True, "checks": []}}),
    ("branches/main/protection", {"required_pull_request_reviews": None}),
    ("branches/codex%2Fstewardess-amd64-review/protection", {"lock_branch": {"enabled": False}}),
]:
    def altered(path):
        return {**fixture(path), **(change if path == endpoint else {})}

    with patch.dict(check.__globals__, api=altered):
        try:
            check()
        except SystemExit:
            continue
        raise AssertionError("Accepted changed repository protection")
print("Verified rejection of missing or weakened protections")
