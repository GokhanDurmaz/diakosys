/**
 * Shared project directory validation for project registration and updates.
 *
 * Absolute paths are allowed because the local native folder picker selects
 * directories anywhere the user has access to. Relative paths stay constrained
 * to the database directory so the existing traversal protection is preserved.
 */

import fs from "node:fs";
import path from "node:path";

export interface ProjectDirectoryValidationSuccess {
  ok: true;
  path: string;
}

export interface ProjectDirectoryValidationFailure {
  ok: false;
  statusCode: 400 | 403;
  message: string;
}

export type ProjectDirectoryValidation =
  | ProjectDirectoryValidationSuccess
  | ProjectDirectoryValidationFailure;

function isPathInside(baseDirectory: string, targetPath: string): boolean {
  const relative = path.relative(baseDirectory, targetPath);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}

export function validateProjectDirectory(
  projectDirPath: string,
  dbPath: string,
): ProjectDirectoryValidation {
  if (typeof projectDirPath !== "string" || projectDirPath.length === 0) {
    return {
      ok: false,
      statusCode: 400,
      message: "Project directory path is required",
    };
  }

  const baseDirectory = path.resolve(path.dirname(dbPath));
  const isAbsolute = path.isAbsolute(projectDirPath);
  const resolvedPath = isAbsolute
    ? path.resolve(projectDirPath)
    : path.resolve(baseDirectory, projectDirPath);

  if (!isAbsolute && !isPathInside(baseDirectory, resolvedPath)) {
    return {
      ok: false,
      statusCode: 403,
      message: "Invalid path - potential path traversal detected",
    };
  }

  try {
    if (!fs.statSync(resolvedPath).isDirectory()) {
      return {
        ok: false,
        statusCode: 400,
        message: `Path "${projectDirPath}" is not a valid directory`,
      };
    }
  } catch {
    return {
      ok: false,
      statusCode: 400,
      message: `Path "${projectDirPath}" is not a valid directory`,
    };
  }

  return { ok: true, path: resolvedPath };
}
