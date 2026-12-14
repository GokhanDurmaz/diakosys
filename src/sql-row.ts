/**
 * The values `node:sqlite` can put in a row: TEXT, INTEGER, REAL and NULL.
 *
 * `DatabaseSync.prepare().all()` and `.get()` are typed as
 * `Record<string, unknown>`, which makes every `String(row.column)` in a mapper
 * a possible `[object Object]`. Typing rows with the values the driver can
 * actually return turns those conversions from an assumption into something the
 * compiler checks.
 */
export type SqlValue = string | number | bigint | null;
export type SqlRow = Record<string, SqlValue>;
