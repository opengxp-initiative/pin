# Pin release criteria

The [product boundary](docs/architecture/product-boundary.md) describes the scope of this preview. Use synthetic data for demonstrations.

1. **First use.** Test a new workspace without a model, a first successful chat and a denied operation. Confirm that a beginner can see what to do next without administrator access.
2. **Isolation.** Run the workspace, membership, browser-tab and egress tests on the candidate build. Repeat after access is revoked. Confirm that every denial is enforced by the server.
3. **Recovery.** Follow the [runbook](docs/development/runbook.md) on a disposable deployment. Restore the database and artefacts with the separately escrowed key, then verify the independent Trail checkpoint. Record the recovery time and any lost interval.
4. **Distribution.** Review advisories, build each supported desktop target, verify signatures and exercise an update and rollback. Publish the exact dependencies, build inputs, checksums and support policy with the version they cover.

Keep the qualification record and the operating organisation's decision separate from the software release.
