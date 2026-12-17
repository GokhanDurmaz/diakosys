/**
 * Deterministic decomposition of a workflow stage's instructions into
 * meaningful Backlog deliverables (Issue #66).
 *
 * The decomposition never calls a model: it parses the author's own structure
 * (headings, list items, paragraphs) so the result is reproducible, auditable,
 * and safe to retry. Only the stage's own instructions are decomposed — the
 * previous-stage output block is untrusted data consumed by the anchor task,
 * never split into deliverables.
 *
 * Rules:
 * - A markdown heading or a list item is always its own deliverable (the
 *   author's explicit structure is preserved, order included).
 * - A run of plain text is a paragraph deliverable; paragraphs shorter than
 *   MIN_MEANINGFUL_CHARS are stray noise and merge into a neighbouring
 *   paragraph, so the backlog never fills with trivial fragments.
 * - If nothing meaningful can be parsed, a single fallback deliverable is
 *   returned with a diagnostic — decomposition never fails silently.
 * - At most MAX_DELIVERABLES units are produced; overflow is consolidated
 *   into one final deliverable and reported via a diagnostic.
 *
 * Dependencies are never inferred: `dependsOnOrdinals` stays empty and the
 * order is preserved through `ordinal`. Explicit dependency recording is a
 * future extension; inventing dependencies would fabricate data.
 */

/** Minimum body length (characters) for a paragraph unit to stand alone. */
const MIN_MEANINGFUL_CHARS = 15;

/** Maximum number of deliverable units one stage may produce. */
const MAX_DELIVERABLES = 20;

/** Title cap; longer titles are cut at a word boundary. */
const TITLE_MAX_CHARS = 100;

const HEADING_PATTERN = /^#{1,6}\s+(.+)$/;
const LIST_ITEM_PATTERN = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/;

export interface DeliverableUnit {
  /** Position in the stage's instruction order, 0-based and gap-free. */
  ordinal: number;
  title: string;
  body: string;
  /** Prerequisite ordinals; never inferred, always empty today. */
  dependsOnOrdinals: number[];
}

export interface DecompositionResult {
  units: DeliverableUnit[];
  /** True when no meaningful unit could be parsed and a fallback was used. */
  fallback: boolean;
  /** Diagnostic text when something unusual happened; undefined when clean. */
  diagnostic: string | undefined;
}

interface RawUnit {
  kind: "heading" | "list" | "paragraph";
  title: string;
  lines: string[];
}

function truncateTitle(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= TITLE_MAX_CHARS) return trimmed;
  const cut = trimmed.slice(0, TITLE_MAX_CHARS);
  const lastSpace = cut.lastIndexOf(" ");
  const base = lastSpace > TITLE_MAX_CHARS / 2 ? cut.slice(0, lastSpace) : cut;
  return `${base}…`;
}

/**
 * Split instruction text into raw structural units using Markdown section
 * semantics: a heading owns its body until the next heading or list item, a
 * list item is its own unit, and blank-line-separated plain text forms
 * paragraph units.
 */
function splitUnits(text: string): RawUnit[] {
  const units: RawUnit[] = [];
  let current: RawUnit | undefined;
  let currentIsParagraph = false;

  for (const line of text.split("\n")) {
    const heading = HEADING_PATTERN.exec(line);
    if (heading !== null) {
      current = { kind: "heading", title: heading[1] ?? "", lines: [line] };
      currentIsParagraph = false;
      units.push(current);
      continue;
    }
    const item = LIST_ITEM_PATTERN.exec(line);
    if (item !== null) {
      current = { kind: "list", title: item[1] ?? "", lines: [line] };
      currentIsParagraph = false;
      units.push(current);
      continue;
    }
    if (line.trim() === "") {
      // Blank lines only end paragraph runs; a heading section stays open
      // until the next heading or list item.
      if (currentIsParagraph) current = undefined;
      continue;
    }
    if (current === undefined || currentIsParagraph) {
      if (current === undefined) {
        current = { kind: "paragraph", title: "", lines: [line] };
        currentIsParagraph = true;
        units.push(current);
      } else {
        current.lines.push(line);
      }
      continue;
    }
    // Plain line inside a heading section: it belongs to that deliverable.
    current.lines.push(line);
  }
  return units;
}

/** Merge stray short paragraphs into their neighbours; keep structured units. */
function mergeTrivialParagraphs(units: RawUnit[]): RawUnit[] {
  const result: RawUnit[] = [];
  let pending: RawUnit[] = [];

  const isTrivialParagraph = (unit: RawUnit) =>
    unit.kind === "paragraph" && unit.lines.join("\n").trim().length < MIN_MEANINGFUL_CHARS;

  const absorbPending = (target: RawUnit) => {
    if (pending.length === 0) return;
    target.lines.unshift(...pending.flatMap((p) => p.lines));
    pending = [];
  };

  for (const unit of units) {
    if (!isTrivialParagraph(unit)) {
      absorbPending(unit);
      result.push(unit);
      continue;
    }
    if (result.length > 0) {
      // Merge into the previous structured unit's neighbourhood: append to the
      // last paragraph unit when it is a paragraph, otherwise keep as pending
      // so the next paragraph absorbs it.
      const last = result[result.length - 1];
      if (last?.kind === "paragraph") {
        last.lines.push(...unit.lines);
      } else {
        pending.push(unit);
      }
    } else {
      pending.push(unit);
    }
  }

  if (pending.length > 0 && result.length > 0) {
    const last = result[result.length - 1];
    if (last !== undefined) last.lines.push(...pending.flatMap((p) => p.lines));
  }
  return result;
}

function unitTitle(unit: RawUnit, fallbackTitle: string): string {
  const candidate = unit.title !== "" ? unit.title : (unit.lines[0] ?? "");
  return truncateTitle(candidate === "" ? fallbackTitle : candidate);
}

/**
 * Decompose one stage's instructions into deliverable units. Never throws and
 * never returns zero units: a fallback with a diagnostic covers empty or
 * unparseable instructions.
 */
export function decomposeStageInstructions(
  instructions: string | undefined,
  stageName: string,
): DecompositionResult {
  const text = (instructions ?? "").trim();
  if (text === "") {
    return {
      units: [
        {
          ordinal: 0,
          title: truncateTitle(stageName),
          body: `Execute stage "${stageName}" — the stage provided no instructions, so the anchor task description is the only guidance.`,
          dependsOnOrdinals: [],
        },
      ],
      fallback: true,
      diagnostic: `stage "${stageName}" provided no instructions; a single fallback deliverable was created`,
    };
  }

  const merged = mergeTrivialParagraphs(splitUnits(text));
  const meaningful = merged.filter((unit) => unit.lines.join("\n").trim() !== "");
  if (meaningful.length === 0) {
    return {
      units: [
        {
          ordinal: 0,
          title: truncateTitle(stageName),
          body: text,
          dependsOnOrdinals: [],
        },
      ],
      fallback: true,
      diagnostic: `stage "${stageName}" instructions produced no meaningful deliverable units; the full instructions became one fallback deliverable`,
    };
  }

  let capped = meaningful;
  let diagnostic: string | undefined;
  if (capped.length > MAX_DELIVERABLES) {
    const kept = capped.slice(0, MAX_DELIVERABLES - 1);
    const overflow = capped.slice(MAX_DELIVERABLES - 1);
    const consolidated: RawUnit = {
      kind: "paragraph",
      title: `Remaining deliverables (${overflow.length})`,
      lines: overflow.flatMap((unit) => unit.lines),
    };
    capped = [...kept, consolidated];
    diagnostic = `stage "${stageName}" decomposed into more than ${MAX_DELIVERABLES} deliverables; ${overflow.length} units were consolidated into one deliverable`;
  }

  const units: DeliverableUnit[] = capped.map((unit, index) => ({
    ordinal: index,
    title: unitTitle(unit, stageName),
    body: unit.lines.join("\n").trim(),
    dependsOnOrdinals: [],
  }));

  return { units, fallback: false, diagnostic };
}