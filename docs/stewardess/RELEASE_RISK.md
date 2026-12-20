# Stewardess release risk policy

The release objective is zero unresolved unacceptable risks. Package counts measure review workload. They do not measure the likelihood of compromise.

## Release channels

| Channel | Required evidence |
| --- | --- |
| Development | CI builds the Linux AMD64 image, runs regression tests, inventories it and checks a current Grype report and CISA catalog. Report open decisions. Never publish from this job. |
| Preview | Build once from approved inputs on main and rescan the verified image after approval. Require current decisions for critical, high, unknown and known-exploited advisories. Isolate deployment, use synthetic targets and disposable credentials. |
| Stable | Require preview checks, no preview-only exceptions and a fresh, explicit release review covering security tests, sensitive evidence, representative recovery and any inventory gaps. Review actual deployment privileges and both capture modes. |

An unresolved authentication bypass, unauthorized secret or cross-site access, unauthorized tool execution, reachable control-plane code execution, failed extension isolation, unacceptable data loss or unmitigated known exploitation blocks release regardless of score. Record application blockers in the private review and withhold approval. A green package check alone cannot establish safe operation. Signatures and attestation checks must succeed before a digest is eligible for deployment.

## How to decide

1. Confirm the package, version, distribution backports and advisory applicability. Check aliases against the [CISA catalog](https://www.cisa.gov/known-exploited-vulnerabilities-catalog) and consult [Ubuntu security notices](https://ubuntu.com/security/notices) for Ubuntu 26.04. For the separately built capture tools, follow the [TShark update procedure](TSHARK.md) and verify the upstream version against each advisory.
2. Identify the affected operation, trust boundary, reachable inputs and consequences. Evaluate default and capture-enabled settings separately. Disabled capture reduces exposure. A library shared with another network tool may still be used.
3. Patch where available and retest. Otherwise record a tested mitigation, bounded exposure, or evidence of non-applicability. A missing vendor fix is never an automatic exception.
4. Keep the detailed register private. Assign an owner, reference supporting evidence, record both deployment assessments and set a review deadline. Reopen when privileges, deployment assumptions or applicability change. Withdraw the register immediately if a control stops working.

| Decision | Meaning |
| --- | --- |
| `block` | Unacceptable. No publication. |
| `mitigated` | Significant exposure constrained by documented and verified controls. |
| `managed` | Bounded residual risk with an explicit rationale. Insufficient for known exploitation. |
| `unaffected` | Documented absence of the affected component, vendor fix, or other verified non-applicability. |
| `preview-only` | Temporary exception for isolated testing. Never valid for stable or known exploitation. |

Assess active exploitation immediately and contain within 24–72 hours. Assess critical findings within 24 hours and contain before shipping. Review highs within seven days and address within 30. Review medium within 30 days and address within 90. Track lows in normal maintenance. The maximum decision lifetime is three days for known exploitation, seven for critical or unknown, 30 for high and 90 for other risks or verified non-applicability. Expiration is exclusive at midnight UTC. Lower severity items without decisions count as routine unless known exploited. Escalate any lower-rated material risk explicitly.

## Private review procedure

Use fresh, unfiltered Grype JSON created directly from the candidate SPDX JSON. Obtain the [CISA JSON feed](https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json) over HTTPS. Keep all inputs and outputs outside the checkout. From the exact candidate tree run the following command with paths set to your private files.

```sh
python3 scripts/release-risk.py "$scan" "$spdx" "$kev" "$(git rev-parse 'HEAD^{tree}')" \
  --runtime "$runtime" --bundles "$bundles" --template "$private_template"
```

After a clean `npm ci --ignore-scripts`, run `node scripts/review-bundles.mjs "$private_details" > "$bundles"`. Use a fresh private path for the optional candidate list. The script submits only public version references to npm and reports aggregate counts and a digest. Treat any possible matches as leads. Inspect the affected functionality in the actual runtime and document the result in the stable inventory review. Changes to these advisory matches invalidate existing decisions.

Generate the runtime supplement from the same clean candidate with `sh scripts/runtime-inventory.sh "$image" "$dir"`. The directory must contain `packages.json` from the candidate and the script writes `runtime.json`. Set the shell variable `runtime` to that file. The CI gate binds its content to each release decision and the signed build record includes the supplement.

The runtime check records the Node, Chromium, SQLite and PowerShell versions and fingerprints bundled framework directories even where individual manifests lack versions. [Next build references](../../scripts/next-bundles.json) map compiled directory names to the upstream lockfile's Next or workspace dependencies, including aliases. These are leads for review. A bundled file can contain changes or only part of an upstream package. Three entries have parent-level provenance only. Keep unknown SPDX versions visible. When Next changes, recheck the source revision, integrity, upstream resolutions and installed paths before updating this mapping.

The new file lists the scope and fingerprints for review. Group only findings supported by the same evidence. Copy the scope and selected ID-to-fingerprint pairs into a separate private JSON register. Never pass the template as approval. The following example illustrates the structure. Replace every placeholder and date. Omit `baseline` if the previous release's full advisory ID list is unavailable. An empty list denotes a verified clean baseline. The summary counts added and absent IDs, which can change with scanner coverage.

```json
{
  "scope": "<scope from template>",
  "baseline": ["<previous advisory ID>"],
  "reviews": [{
    "decision": "mitigated",
    "owner": "<accountable reviewer>",
    "reviewed": "2026-01-01",
    "expires": "2026-01-03",
    "evidence": "<private reference to mitigation tests and follow-up>",
    "default": "<reachability and controls>",
    "capture": "<reachability and controls with capture enabled>",
    "findings": {"<advisory ID>": "<fingerprint from template>"}
  }],
  "stableApproval": {
    "owner": "<release approver>",
    "reviewed": "2026-01-01",
    "securityTests": "<review of application blockers and test evidence>",
    "recovery": "<representative restore evidence>",
    "evidenceHandling": "<sensitive data review>",
    "inventoryGaps": "<independent coverage of missing versions and bundled software>"
  }
}
```

A stable approval lasts seven days. Omit it for preview. Verify locally with the same command replacing `--template "$private_template"` with `--channel stable --register "$private_register"` or the corresponding preview options. A nonzero exit blocks release. Scanner errors, stale reports, missing coverage and inconsistent decisions fail closed. The reviewer must verify the evidence itself. Automated checks cannot establish whether a written justification is true.

For GitHub Actions, restrict the `preview` and `stable` environments to protected `main`, configure required reviewers, and store only the compact approved register in the appropriate environment secret `RELEASE_RISK_REGISTER`. Use opaque evidence references. The secret is for CI review only and never enters the product, build context or image. Never include private reviews in commits, public logs, artifacts or PRs.

The scope binds the Git tree and package inventory, excluding the image's own tag. A new source tree or package change requires a refreshed review. Each decision also binds all matching package versions, severity, known exploitation and fix data. Recheck after every rebuild. Use the release marker in the protected PR merge subject and verify the resulting tree. A fresh register is required if the tree differs. Wait for the new digest to pass signature checks before changing deployment pins. See the [operator guide](../operator-guide.md#public-amd64-review-images) for publication and verification. A previous release remains subject to reassessment when new advisories appear.

## Repository safeguards

The sole maintainer can merge a pull request after the GitHub Actions `validate` check passes on an up-to-date branch and conversations are resolved. Direct pushes, force pushes and deletion of main are blocked for administrators too. Require independent review when a second maintainer is available. The legacy AMD64 review branch is locked. Generated CodeFlow statistics use a separate card-only branch.

Both release environments require maintainer approval, disallow administrator bypass and accept only the main branch. In a single-maintainer project, the person who triggered the run may approve deployment. Check branch restrictions and reviewers periodically with `python3 scripts/check-github-guards.py` from an authenticated administrative checkout. A reviewer should examine the private register before approving. Keep release markers out of ordinary commits.
