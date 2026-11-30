# Migration version reservations

`storage/migrations` versions are global. A database records each applied migration's version, name, filename and
checksum. A release that ships a different migration under a recorded version fails with
`migration metadata mismatch` and the gateway reports `/readyz` 503. Moreover, `database-health.ts` requires any
forward-compatible unshipped migration row in `schema_migrations` to sit strictly above `highestShipped`. Unmerged
lineages therefore reserve globally monotonic version numbers here before touching a shared database.

The machine-readable table is `RESERVED_MIGRATION_VERSIONS` in `packages/shared/src/migration.ts`. Tests in
`packages/shared/src/migration.test.ts` fail when a registered migration takes a reserved version under another
name, or when a reserved version's SQL file ships without being registered.

## Current reservations (inventory of 2026-11-29)

Shipped on `origin/main` (`688ad225`): `001–074`, `076–078` (max shipped = `078`).

| Version | Name                              | Lineage / PR                                                                       | Status of the claim                                                         |
| ------- | --------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| 075     | (held, name set by the lineage)   | ARES / JC context-pack (`feat/jc-dc-exec` #400, `feat/ares-worker-integration`)    | Gap held since before 076                                                   |
| 079     | `device_auth_refresh_recovery`    | JCA2 device auth (`chore/jace-auth-preset-on-main` #459, #469)                     | Claimed across JCA2 branches                                                |
| 080     | `device_auth_dpop`                | JCA2 device auth (`chore/jace-auth-preset-on-main` #459, #469)                     | Claimed across JCA2 branches                                                |
| 081     | `black_box_durable`               | JC kernel witness (`feat/jc-kernel-witness-*`, #465)                               | Reserved (renumbered from 079)                                              |
| 082     | `black_box_transactional_worm_v2` | JC kernel witness (`feat/jc-kernel-witness-*`, #465)                               | Reserved (renumbered from 080)                                              |
| 083     | (retired / held empty)            | Superseded draft retry-fence slot (#465 / #467); moved to `088` above `084–087`    | Held retired so no branch reuses 083 below 084–087                          |
| 084     | `jc_herdr_readonly_tools`         | JC Herdr read-only tools (`feat/jc-herdr-readonly-20261127` #471)                  | Active open PR #471                                                         |
| 085     | `jc_herdr_agent_tools`            | JC Herdr agent tools (`feat/jc-herdr-readonly-20261127` #471)                      | Active open PR #471                                                         |
| 086     | `jc_herdr_approval_issuances`     | JC Herdr approval issuances (`feat/jc-herdr-readonly-20261127` #471)               | Active open PR #471                                                         |
| 087     | `jc_herdr_control_tools`          | JC Herdr control tools (`feat/jc-herdr-orchestration-20261128`)                    | Active orchestration branch                                                 |
| 088     | `retry_fence_cleanup_evidence`    | ACS Rust migration (`088_retry_fence_cleanup_evidence.sql`, ADR-0032 retry fence)  | **Reserved for ACS Rust retry-fence / cleanup-evidence migration (above 087)** |

Ordering rationale: PR #471 (`084–086`) and `feat/jc-herdr-orchestration-20261128` (`087`) claimed `084–087` after
the earlier `083` draft reservation (#465 / #467). Because `database-health.ts` rejects any unshipped forward-compatible
migration whose version is `<= highestShipped` if `084–087` land first, the ACS Rust retry-fence / cleanup-evidence
migration moves cleanly to **`088`** (`088_retry_fence_cleanup_evidence.sql`) and holds `083` retired. No shipped
migration (`001–078`) or historical checksum changes.

## Procedure

1. Add the reservation to `RESERVED_MIGRATION_VERSIONS` and to the table above in a dedicated reservation PR against `main`.
2. Name the SQL file `<version>_<name>.sql` exactly as reserved (`088_retry_fence_cleanup_evidence.sql`).
3. When the migration lands, add it to `migrationFiles` and delete its reservation entry in the same change.
