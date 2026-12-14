/**
 * Native directory selection for the local Diakosys API server.
 *
 * Browsers cannot expose the absolute filesystem path of a folder selected
 * with `showDirectoryPicker()`. Because project registration validates and
 * stores absolute server-side paths, the local backend opens the operating
 * system's folder dialog instead.
 *
 * macOS is implemented with a fixed AppleScript invoked through
 * `child_process.execFile`. No request data is ever interpolated into the
 * script or the command line.
 */

import { execFile } from "node:child_process";
import path from "node:path";

export type DirectoryPickerResult =
  | { status: "selected"; path: string }
  | { status: "cancelled" };

export interface DirectoryPicker {
  selectDirectory(): Promise<DirectoryPickerResult>;
}

export type DirectoryPickerErrorCode = "unavailable" | "failed" | "timeout";

export class DirectoryPickerError extends Error {
  readonly code: DirectoryPickerErrorCode;

  constructor(code: DirectoryPickerErrorCode, message: string) {
    super(message);
    this.name = "DirectoryPickerError";
    this.code = code;
  }
}

export class DirectoryPickerBusyError extends Error {
  constructor(message = "A folder picker is already open.") {
    super(message);
    this.name = "DirectoryPickerBusyError";
  }
}

/** Fixed script: never build this from HTTP input. */
const OSA_SCRIPT =
  'POSIX path of (choose folder with prompt "Select a project directory for Diakosys")';

const OSA_EXECUTABLE = "/usr/bin/osascript";
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_BUFFER_BYTES = 64 * 1024;

export interface OsaScriptProcessOptions {
  timeout: number;
  killSignal: NodeJS.Signals;
  maxBuffer: number;
  encoding: BufferEncoding;
}

type OsaScriptProcessError = Error & {
  code?: string | number | null;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
};

export type OsaScriptCallback = (
  error: OsaScriptProcessError | null,
  stdout: string,
  stderr: string,
) => void;

export type OsaScriptExecFile = (
  file: string,
  args: readonly string[],
  options: OsaScriptProcessOptions,
  callback: OsaScriptCallback,
) => unknown;

const defaultExecFile: OsaScriptExecFile = (file, args, options, callback) => {
  execFile(file, [...args], options, (error, stdout, stderr) => {
    callback(error, stdout, stderr);
  });
};

export interface MacOsDirectoryPickerOptions {
  /** Injectable for tests; production uses `process.platform`. */
  platform?: NodeJS.Platform;
  /** Injectable for tests; production uses `process.env`. */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Injectable for tests; production uses `child_process.execFile`. */
  execFileImpl?: OsaScriptExecFile;
}

type OsaRunResult =
  | { kind: "success"; stdout: string }
  | { kind: "cancelled" };

function isCancellation(error: OsaScriptProcessError, stderr: string): boolean {
  const detail = `${error.message}\n${stderr}`;
  return /User cancel+ed/i.test(detail) || detail.includes('(-128)');
}

function isTimeout(error: OsaScriptProcessError): boolean {
  return (
    error.killed === true ||
    error.code === "ETIMEDOUT" ||
    error.signal === "SIGKILL"
  );
}

function isUnavailable(
  error: OsaScriptProcessError,
  stderr: string,
): boolean {
  const detail = `${error.message}\n${stderr}`;
  return (
    error.code === "ENOENT" ||
    error.code === "EACCES" ||
    /No user interaction allowed|not allowed to send Apple events|not authorized to send Apple events|Application isn.t running|-10810|-1743|-600/i.test(
      detail,
    )
  );
}

/**
 * `choose folder` returns a POSIX path with a trailing slash. Strip only the
 * trailing newline(s) so folder names that legitimately end in spaces survive.
 */
function parseSelectedPath(stdout: string): string | null {
  const raw = stdout.replace(/(?:\r?\n)+$/, "");
  if (raw.length === 0 || !path.isAbsolute(raw)) return null;
  return path.resolve(raw);
}

export class MacOsDirectoryPicker implements DirectoryPicker {
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly execFileImpl: OsaScriptExecFile;

  constructor(options: MacOsDirectoryPickerOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.execFileImpl = options.execFileImpl ?? defaultExecFile;
  }

  async selectDirectory(): Promise<DirectoryPickerResult> {
    if (this.platform !== "darwin") {
      throw new DirectoryPickerError(
        "unavailable",
        `Native folder selection is not supported on ${this.platform}.`,
      );
    }

    if (this.env.SSH_CONNECTION !== undefined || this.env.SSH_TTY !== undefined) {
      throw new DirectoryPickerError(
        "unavailable",
        "Native folder selection requires a local macOS desktop session.",
      );
    }

    const result = await this.runOsaScript();
    if (result.kind === "cancelled") {
      return { status: "cancelled" };
    }

    const selectedPath = parseSelectedPath(result.stdout);
    if (selectedPath === null) {
      throw new DirectoryPickerError(
        "failed",
        "The folder picker returned an invalid directory path.",
      );
    }

    return { status: "selected", path: selectedPath };
  }

  private runOsaScript(): Promise<OsaRunResult> {
    return new Promise((resolve, reject) => {
      const fail = (error: OsaScriptProcessError, stderr: string): void => {
        if (isCancellation(error, stderr)) {
          resolve({ kind: "cancelled" });
          return;
        }
        if (isTimeout(error)) {
          reject(
            new DirectoryPickerError(
              "timeout",
              "The folder picker timed out. Please try again.",
            ),
          );
          return;
        }
        if (isUnavailable(error, stderr)) {
          reject(
            new DirectoryPickerError(
              "unavailable",
              "The native folder picker is unavailable on this system.",
            ),
          );
          return;
        }
        reject(
          new DirectoryPickerError(
            "failed",
            "The folder picker could not be opened.",
          ),
        );
      };

      try {
        this.execFileImpl(
          OSA_EXECUTABLE,
          ["-e", OSA_SCRIPT],
          {
            timeout: this.timeoutMs,
            killSignal: "SIGKILL",
            maxBuffer: MAX_BUFFER_BYTES,
            encoding: "utf8",
          },
          (error, stdout, stderr) => {
            if (error !== null) {
              fail(error, stderr);
              return;
            }
            resolve({ kind: "success", stdout });
          },
        );
      } catch (error) {
        fail(error as OsaScriptProcessError, "");
      }
    });
  }
}

class UnsupportedDirectoryPicker implements DirectoryPicker {
  private readonly platform: NodeJS.Platform;

  constructor(platform: NodeJS.Platform) {
    this.platform = platform;
  }

  selectDirectory(): Promise<DirectoryPickerResult> {
    return Promise.reject(
      new DirectoryPickerError(
        "unavailable",
        `Native folder selection is not supported on ${this.platform}.`,
      ),
    );
  }
}

export function createDirectoryPicker(
  options: MacOsDirectoryPickerOptions = {},
): DirectoryPicker {
  const platform = options.platform ?? process.platform;
  if (platform === "darwin") {
    return new MacOsDirectoryPicker(options);
  }
  return new UnsupportedDirectoryPicker(platform);
}

/**
 * Serializes picker invocations. The native dialog must never be opened more
 * than once at a time, and a second HTTP request must fail fast instead of
 * queueing behind an invisible dialog.
 */
export class DirectoryPickerService {
  private inFlight = false;
  private readonly picker: DirectoryPicker;

  constructor(picker: DirectoryPicker) {
    this.picker = picker;
  }

  get selecting(): boolean {
    return this.inFlight;
  }

  async selectDirectory(): Promise<DirectoryPickerResult> {
    if (this.inFlight) {
      throw new DirectoryPickerBusyError();
    }

    this.inFlight = true;
    try {
      return await this.picker.selectDirectory();
    } finally {
      this.inFlight = false;
    }
  }
}
