/**
 * Deterministic decomposition of a workflow stage's instructions into
 * meaningful Backlog deliverables (Issue #66, hierarchy-aware since #75).
 *
 * The decomposition never calls a model: it parses the author's own structure
 * so the result is reproducible, auditable, and safe to retry. Only the stage's
 * own instructions are decomposed — the previous-stage output block is untrusted
 * data consumed by the anchor task, never split into deliverables.
 *
 * Two parsing modes, chosen deterministically by the instructions' own
 * structure:
 *
 * 1. Hierarchical mode — when the instructions contain a top-level numbered
 *    list (column-0 `1.` / `2)` items), that list is the author's explicit
 *    enumeration of deliverables:
 *    - Each top-level numbered item becomes exactly one deliverable; its order
 *      is preserved.
 *    - Indented lines (nested bullets, nested numbered lists, paragraphs,
 *      headings, code fences) belong to the preceding deliverable and stay
 *      inside its body — they never become tasks of their own.
 *    - Any other top-level line (introductory/concluding prose, unordered
 *      bullets, headings) is surrounding context: it is NOT a deliverable. The
 *      full instructions remain in the stage task (anchor) description, so no
 *      content is lost; a diagnostic records the extraction.
 *    - A leading bold label (`**Title:**`) is used as the deliverable title
 *      when present.
 * 2. Flat mode — when there is no top-level numbered list, the legacy
 *    behaviour is unchanged: headings and list items are deliverables, short
 *    stray paragraphs merge into neighbours (Issue #66 formats and the
 *    explicitly authored task lists keep working).
 *
 * Shared guarantees:
 * - If nothing meaningful can be parsed, a single fallback deliverable is
 *   returned with a diagnostic — decomposition never fails silently.
 * - At most MAX_DELIVERABLES units are produced; overflow is consolidated
 *   into one final deliverable and reported via a diagnostic.
 * - The number of deliverables always follows the actual top-level
 *   deliverable count — never a hardcoded limit.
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
/** A top-level (column-0) numbered item — the explicit deliverable enumeration. */
const TOP_LEVEL_ORDERED_ITEM = /^\d+[.)]\s+(.+)$/;
/** An indented non-blank line — nested content of the preceding deliverable. */
const INDENTED_LINE = /^[ \t]+\S/;
/** A leading bold label such as `**Project Structure Analysis:**` or `**Title**`. */
const LEADING_BOLD_LABEL = /^\*\*([^*:]+):?\*\*\s*/;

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

interface HierarchicalParse {
  /** One raw unit per top-level numbered deliverable, with its nested lines. */
  deliverables: RawUnit[];
  /** Top-level prose/bullet lines that are surrounding context, not tasks. */
  contextLines: string[];
}

/**
 * Parse hierarchical instructions: the top-level numbered list is the
 * deliverable enumeration. Returns undefined when the instructions contain no
 * top-level numbered item (flat mode applies instead).
 *
 * Deterministic rules:
 * - A column-0 numbered item (`1.`, `2)`, ...) opens a new deliverable.
 * - Indented non-blank lines (and everything inside a code fence) belong to
 *   the preceding deliverable — nested bullets, nested lists, paragraphs,
 *   headings, and acceptance criteria stay inside their parent's body.
 * - Any other top-level line (prose, unordered bullets, headings) closes the
 *   current deliverable's attachment and becomes surrounding context. The
 *   full instructions stay in the stage task description, so context is
 *   preserved, never discarded and never split into tasks.
 * - Blank lines are neutral.
 */
function parseHierarchical(text: string): HierarchicalParse | undefined {
  const lines = text.split("\n");
  if (!lines.some((line) => TOP_LEVEL_ORDERED_ITEM.test(line))) return undefined;

  const deliverables: RawUnit[] = [];
  const contextLines: string[] = [];
  let current: RawUnit | undefined;
  let inFence = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      if (current !== undefined) current.lines.push(line);
      else contextLines.push(line);
      continue;
    }
    if (inFence) {
      if (current !== undefined) current.lines.push(line);
      else contextLines.push(line);
      continue;
    }
    const ordered = TOP_LEVEL_ORDERED_ITEM.exec(line);
    if (ordered !== null) {
      current = { kind: "list", title: ordered[1] ?? "", lines: [line] };
      deliverables.push(current);
      continue;
    }
    if (INDENTED_LINE.test(line)) {
      // Nested content belongs to the preceding deliverable; before the first
      // deliverable it is introductory context.
      if (current !== undefined) current.lines.push(line);
      else contextLines.push(line);
      continue;
    }
    if (line.trim() === "") continue;
    // Any other top-level line ends the current deliverable's attachment:
    // surrounding context, never a task of its own.
    current = undefined;
    contextLines.push(line);
  }
  return { deliverables, contextLines };
}

/** Title for a hierarchical deliverable: leading bold label when present. */
function orderedUnitTitle(itemText: string, fallbackTitle: string): string {
  const bold = LEADING_BOLD_LABEL.exec(itemText);
  const candidate = bold !== null ? (bold[1] ?? "") : itemText;
  const trimmed = candidate.trim();
  return truncateTitle(trimmed === "" ? fallbackTitle : trimmed);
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

  const hierarchical = parseHierarchical(text);
  if (hierarchical !== undefined) {
    const meaningful = hierarchical.deliverables.filter(
      (unit) => unit.lines.join("\n").trim() !== "",
    );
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

    const contextPresent = hierarchical.contextLines.some((line) => line.trim() !== "");
    if (contextPresent) {
      const note = `surrounding prose and list lines were preserved in the stage task description, not turned into deliverables`;
      diagnostic = diagnostic === undefined ? note : `${diagnostic}; ${note}`;
    }

    const units: DeliverableUnit[] = capped.map((unit, index) => ({
      ordinal: index,
      title: orderedUnitTitle(unit.title, stageName),
      body: unit.lines.join("\n").trim(),
      dependsOnOrdinals: [],
    }));

    return { units, fallback: false, diagnostic };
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