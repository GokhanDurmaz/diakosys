---
name: diakosys-migration
description: Implement and verify safe database migrations in the Diakosys project, preserving existing data and migration compatibility.
---

# Diakosys Migration Workflow

## Purpose

Use this skill when creating, modifying, reviewing, or validating database migrations in the Diakosys project.

## Project Scope

- Work only within the Diakosys repository.
- Identify the actual database implementation and migration mechanism before making changes.
- Inspect the complete migration registry and relevant schema definitions.
- Follow existing naming, ordering, and coding conventions.

## Safety Rules

1. Preserve existing user data.
2. Never delete or reset a database to make a migration pass.
3. Never rewrite migration history that may already have been applied.
4. Do not weaken tests or remove existing assertions.
5. Do not introduce unrelated refactoring.
6. Do not install dependencies unless explicitly requested.
7. Do not stage, commit, push, reset, restore, clean, or stash Git changes.
8. Preserve unrelated modifications and untracked files.
9. Never claim a migration is verified unless the relevant checks actually ran.

## Workflow

### 1. Inspect

- Read the migration registry and migration runner.
- Inspect the current schema and relevant database access code.
- Identify the latest applied migration and migration ordering.
- Inspect related tests and fixtures.
- Check the Git status before editing.

### 2. Design

- Define the smallest migration that satisfies the requirement.
- Consider existing installations and fresh database creation separately.
- Consider data preservation and backward compatibility.
- Identify whether the migration must be safe to run more than once.
- Identify rollback implications where the project supports rollback.

### 3. Implement

- Follow the existing migration format and conventions.
- Register the migration in the correct order.
- Use safe schema and data transformations.
- Avoid destructive operations unless explicitly required and approved.
- Keep changes limited to migration-related files and necessary tests.
- Do not modify unrelated application behavior.

### 4. Test

Validate the relevant scenarios:

- Fresh database migration.
- Upgrade from the previous schema.
- Existing data preservation.
- Expected schema and indexes.
- Migration ordering.
- Idempotency, if supported by the migration system.
- Related application and regression tests.

Use realistic pre-migration fixtures where possible. Verify the resulting database state rather than relying only on successful command completion.

### 5. Review

- Inspect the complete diff.
- Check for unintended schema or data changes.
- Confirm migration registration and ordering.
- Confirm tests were not weakened.
- Report any unverified scenario.

## Reporting

Provide:

- Migration identifier and purpose.
- Files changed.
- Schema and data changes.
- Tests and commands executed.
- Actual results and exit codes.
- Data-preservation evidence.
- Remaining risks and unverified scenarios.

Do not claim production safety based only on local unit tests.
