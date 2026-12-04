---
name: diakosys-test
description: Diagnose, execute, and verify tests in the Diakosys project without modifying implementation or weakening tests.
---

# Diakosys Test Workflow

## Purpose

Use this skill when investigating test failures, validating implementation changes, checking regression coverage, or running the Diakosys test suite.

## Project Scope

- Work only within the Diakosys repository.
- Inspect the project structure and package scripts before selecting test commands.
- Identify the relevant test files before running tests.
- Use the existing test framework and project conventions.

## Rules

1. This is a diagnostic and verification workflow.
2. Do not modify source files, test files, configuration files, or fixtures.
3. Never weaken, delete, skip, or rewrite tests to make them pass.
4. Do not change assertions or expected results merely to accommodate broken implementation.
5. Do not install dependencies unless explicitly requested.
6. Do not stage, commit, push, reset, restore, clean, or stash Git changes.
7. Preserve all existing user changes and untracked files.

## Workflow

### 1. Inspect

- Identify the relevant implementation and test files.
- Read the complete relevant test cases and their setup.
- Inspect package scripts and test configuration.
- Check the current Git status without modifying it.

### 2. Diagnose

- Run the narrowest relevant test first.
- Capture the exact command, exit code, and failure output.
- Distinguish implementation defects, test defects, environment problems, and missing dependencies.
- Trace failures to their actual cause.
- Do not assume that a test failure proves the implementation is wrong.

### 3. Verify

- Run related tests after diagnosis.
- Run the broader test suite when appropriate.
- Report tests that were not executed.
- Do not claim success without actual test output.

## Reporting

Provide:

- Tests executed and exact commands.
- Passed and failed test counts, when available.
- Failure details and evidence.
- Root cause, if established.
- Tests not executed and why.
- A clear distinction between verified facts and hypotheses.

Do not make implementation changes. Report recommended fixes separately.
