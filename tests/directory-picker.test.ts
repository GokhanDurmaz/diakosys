import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DirectoryPickerError,
  MacOsDirectoryPicker,
  createDirectoryPicker,
} from "../src/server/directory-picker.ts";
import type {
  OsaScriptCallback,
  OsaScriptExecFile,
  OsaScriptProcessOptions,
} from "../src/server/directory-picker.ts";

function processError(
  message: string,
  overrides: Partial<Error & {
    code?: string | number | null;
    killed?: boolean;
    signal?: NodeJS.Signals | null;
  }> = {},
): Error & {
  code?: string | number | null;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
} {
  return Object.assign(new Error(message), {
    code: 1,
    killed: false,
    signal: null,
    ...overrides,
  });
}

describe("MacOsDirectoryPicker", () => {
  it("returns the selected absolute directory", async () => {
    let capturedFile = "";
    let capturedArgs: readonly string[] = [];
    let capturedOptions: OsaScriptProcessOptions | undefined;

    const execFileImpl: OsaScriptExecFile = (
      file,
      args,
      options,
      callback,
    ) => {
      capturedFile = file;
      capturedArgs = args;
      capturedOptions = options;
      callback(null, "/Users/test/My Project/\n", "");
      return {};
    };

    const picker = new MacOsDirectoryPicker({
      platform: "darwin",
      env: {},
      timeoutMs: 1234,
      execFileImpl,
    });

    const result = await picker.selectDirectory();

    assert.deepEqual(result, {
      status: "selected",
      path: "/Users/test/My Project",
    });
    assert.equal(capturedFile, "/usr/bin/osascript");
    assert.equal(capturedArgs[0], "-e");
    assert.match(capturedArgs[1] ?? "", /choose folder/);
    assert.equal(capturedOptions?.timeout, 1234);
    assert.equal(capturedOptions?.killSignal, "SIGKILL");
    assert.equal("shell" in (capturedOptions ?? {}), false);
  });

  it("treats the AppleScript user-cancelled error as cancellation", async () => {
    const execFileImpl: OsaScriptExecFile = (
      _file,
      _args,
      _options,
      callback,
    ) => {
      callback(
        processError("Command failed: osascript"),
        "",
        "execution error: User canceled. (-128)",
      );
      return {};
    };

    const picker = new MacOsDirectoryPicker({
      platform: "darwin",
      env: {},
      execFileImpl,
    });

    assert.deepEqual(await picker.selectDirectory(), { status: "cancelled" });
  });

  it("maps a non-cancellation process failure to a failed picker error", async () => {
    const execFileImpl: OsaScriptExecFile = (
      _file,
      _args,
      _options,
      callback,
    ) => {
      callback(
        processError("Command failed: osascript"),
        "",
        "execution error: An unexpected AppleScript failure occurred. (-1700)",
      );
      return {};
    };

    const picker = new MacOsDirectoryPicker({
      platform: "darwin",
      env: {},
      execFileImpl,
    });

    await assert.rejects(
      picker.selectDirectory(),
      (error: unknown) =>
        error instanceof DirectoryPickerError && error.code === "failed",
    );
  });

  it("maps a headless AppleScript error to unavailable", async () => {
    const execFileImpl: OsaScriptExecFile = (
      _file,
      _args,
      _options,
      callback,
    ) => {
      callback(
        processError("Command failed: osascript"),
        "",
        "execution error: Application isn't running. (-10810)",
      );
      return {};
    };

    const picker = new MacOsDirectoryPicker({
      platform: "darwin",
      env: {},
      execFileImpl,
    });

    await assert.rejects(
      picker.selectDirectory(),
      (error: unknown) =>
        error instanceof DirectoryPickerError && error.code === "unavailable",
    );
  });

  it("maps a killed process to a timeout error", async () => {
    const execFileImpl: OsaScriptExecFile = (
      _file,
      _args,
      _options,
      callback,
    ) => {
      callback(
        processError("Command timed out", {
          code: null,
          killed: true,
          signal: "SIGKILL",
        }),
        "",
        "",
      );
      return {};
    };

    const picker = new MacOsDirectoryPicker({
      platform: "darwin",
      env: {},
      timeoutMs: 25,
      execFileImpl,
    });

    await assert.rejects(
      picker.selectDirectory(),
      (error: unknown) =>
        error instanceof DirectoryPickerError && error.code === "timeout",
    );
  });

  it("rejects relative output instead of returning a fake absolute path", async () => {
    const execFileImpl: OsaScriptExecFile = (
      _file,
      _args,
      _options,
      callback,
    ) => {
      callback(null, "relative/folder\n", "");
      return {};
    };

    const picker = new MacOsDirectoryPicker({
      platform: "darwin",
      env: {},
      execFileImpl,
    });

    await assert.rejects(
      picker.selectDirectory(),
      (error: unknown) =>
        error instanceof DirectoryPickerError && error.code === "failed",
    );
  });

  it("fails fast on non-macOS platforms", async () => {
    const picker = createDirectoryPicker({ platform: "linux", env: {} });

    await assert.rejects(
      picker.selectDirectory(),
      (error: unknown) =>
        error instanceof DirectoryPickerError && error.code === "unavailable",
    );
  });

  it("fails fast in an SSH session without invoking osascript", async () => {
    let invoked = false;
    const execFileImpl: OsaScriptExecFile = (
      _file,
      _args,
      _options,
      _callback: OsaScriptCallback,
    ) => {
      invoked = true;
      return {};
    };

    const picker = new MacOsDirectoryPicker({
      platform: "darwin",
      env: { SSH_CONNECTION: "10.0.0.1 1234 10.0.0.2 22" },
      execFileImpl,
    });

    await assert.rejects(
      picker.selectDirectory(),
      (error: unknown) =>
        error instanceof DirectoryPickerError && error.code === "unavailable",
    );
    assert.equal(invoked, false);
  });
});
