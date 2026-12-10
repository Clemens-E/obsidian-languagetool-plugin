import {
  Annotation,
  Compartment,
  Extension,
  StateEffect,
  Text as DocText
} from "@codemirror/state";
import {
  EditorView,
  tooltips,
  ViewPlugin,
  ViewUpdate
} from "@codemirror/view";
import { getIssueTypeClassName } from "../helpers";
import { MatchesEntity } from "../LanguageToolTypings";
import {
  addUnderline,
  clearUnderlines,
  clearUnderlinesInRange,
  ignoredUnderlineField,
  ignoreUnderline,
  underlineField
} from "./underlineStateField";

// Marks transactions dispatched to mirror underlines between the outer
// document editor and embedded Live Preview table cell editors (#136)
const fromTableSync = Annotation.define<boolean>();

interface CellRange {
  from: number;
  to: number;
}

interface LocalUnderline {
  localFrom: number;
  localTo: number;
  match: MatchesEntity;
}

interface CachedCellUnderlines {
  text: string;
  underlines: LocalUnderline[];
}

export function makeTooltipsExtension(parent?: HTMLElement): Extension {
  return tooltips({
    position: "absolute",
    ...(parent ? { parent } : {}),
    tooltipSpace: view => {
      const host =
        view.dom.parentElement?.closest<HTMLElement>(".cm-editor") ?? view.dom;
      const rect = host.getBoundingClientRect();
      return {
        top: rect.top,
        left: rect.left,
        bottom: rect.bottom,
        right: rect.right
      };
    }
  });
}

export function getOuterEditorDom(view: EditorView): HTMLElement | null {
  if (!view.dom.closest(".cm-table-widget")) {
    return null;
  }
  return view.dom.parentElement?.closest<HTMLElement>(".cm-editor") ?? null;
}

export function getFocusedCellEditor(outerView: EditorView): EditorView | null {
  const focusedEl = outerView.dom.querySelector<HTMLElement>(
    ".cm-table-widget .cm-editor.cm-focused"
  );
  return focusedEl ? EditorView.findFromDOM(focusedEl) : null;
}

function isTableLine(text: string): boolean {
  return text.trim().length > 0 && text.includes("|");
}

function parseRowCells(
  lineFrom: number,
  lineText: string
): { from: number; to: number; raw: string }[] {
  const pipes: number[] = [];
  for (let i = 0; i < lineText.length; i++) {
    if (lineText[i] === "|") {
      let backslashes = 0;
      for (let j = i - 1; j >= 0 && lineText[j] === "\\"; j--) {
        backslashes++;
      }
      if (backslashes % 2 === 0) {
        pipes.push(i);
      }
    }
  }
  if (pipes.length === 0) {
    return [];
  }

  const segments: { start: number; end: number }[] = [];
  if (lineText.slice(0, pipes[0]).trim().length > 0) {
    segments.push({ start: 0, end: pipes[0] });
  }
  for (let p = 0; p < pipes.length - 1; p++) {
    segments.push({ start: pipes[p] + 1, end: pipes[p + 1] });
  }
  if (lineText.slice(pipes[pipes.length - 1] + 1).trim().length > 0) {
    segments.push({
      start: pipes[pipes.length - 1] + 1,
      end: lineText.length
    });
  }

  return segments.map(({ start, end }) => {
    const raw = lineText.slice(start, end);
    const leading = raw.length - raw.trimStart().length;
    const trailing = raw.length - raw.trimEnd().length;
    const contentStart = start + leading;
    const contentEnd = Math.max(contentStart, end - trailing);
    return {
      from: lineFrom + contentStart,
      to: lineFrom + contentEnd,
      raw: raw.trim()
    };
  });
}

function isDelimiterRow(cells: { raw: string }[]): boolean {
  return (
    cells.length > 0 && cells.every(cell => /^:?-+:?$/.test(cell.raw))
  );
}

// Whether `offset` lies inside a GFM markdown table in `doc`. Used by the
// outer editor's tooltip field in Live Preview to avoid showing a second
// popover alongside the embedded table cell editor's own popover (#136).
export function isOffsetInMarkdownTable(doc: DocText, offset: number): boolean {
  const clamped = Math.max(0, Math.min(offset, doc.length));
  const curLineNo = doc.lineAt(clamped).number;
  if (!isTableLine(doc.line(curLineNo).text)) {
    return false;
  }
  let startLineNo = curLineNo;
  while (startLineNo > 1 && isTableLine(doc.line(startLineNo - 1).text)) {
    startLineNo--;
  }
  if (startLineNo + 1 > doc.lines) {
    return false;
  }
  const delimiterLine = doc.line(startLineNo + 1);
  if (!isTableLine(delimiterLine.text)) {
    return false;
  }
  return isDelimiterRow(parseRowCells(delimiterLine.from, delimiterLine.text));
}

// Resolve every rendered row and cell of a Live Preview `.cm-table-widget` to
// its trimmed [from, to] content range in the outer markdown document (#136)
function parseTableCellsAtWidget(
  outerView: EditorView,
  widgetEl: HTMLElement
): CellRange[][] | null {
  let pos: number;
  try {
    pos = outerView.posAtDOM(widgetEl);
  } catch {
    return null;
  }

  const { doc } = outerView.state;
  let startLineNo = doc.lineAt(pos).number;
  if (
    !isTableLine(doc.line(startLineNo).text) &&
    startLineNo < doc.lines &&
    isTableLine(doc.line(startLineNo + 1).text)
  ) {
    startLineNo++;
  }
  if (!isTableLine(doc.line(startLineNo).text)) {
    return null;
  }
  while (startLineNo > 1 && isTableLine(doc.line(startLineNo - 1).text)) {
    startLineNo--;
  }

  const parsedLines: { from: number; to: number; raw: string }[][] = [];
  for (let lineNo = startLineNo; lineNo <= doc.lines; lineNo++) {
    const line = doc.line(lineNo);
    if (!isTableLine(line.text)) {
      break;
    }
    parsedLines.push(parseRowCells(line.from, line.text));
  }

  if (parsedLines.length < 2 || !isDelimiterRow(parsedLines[1])) {
    return null;
  }

  return [
    parsedLines[0].map(({ from, to }) => ({ from, to })),
    ...parsedLines
      .slice(2)
      .map(row => row.map(({ from, to }) => ({ from, to })))
  ];
}

function findCellCoordsInOuter(
  outerView: EditorView,
  cellView: EditorView
): { key: string; range: CellRange } | null {
  const cellEl = cellView.dom.closest("th, td");
  const rowEl = cellEl?.closest("tr");
  const widgetEl = rowEl?.closest<HTMLElement>(".cm-table-widget");
  if (!cellEl || !rowEl || !widgetEl) {
    return null;
  }
  const widgets = Array.from(
    outerView.dom.querySelectorAll<HTMLElement>(".cm-table-widget")
  );
  const tableIndex = widgets.indexOf(widgetEl);
  const rows = Array.from(widgetEl.querySelectorAll("tr"));
  const rowIndex = rows.indexOf(rowEl);
  const cols = Array.from(rowEl.querySelectorAll("th, td"));
  const colIndex = cols.indexOf(cellEl);
  if (tableIndex < 0 || rowIndex < 0 || colIndex < 0) {
    return null;
  }
  const table = parseTableCellsAtWidget(outerView, widgetEl);
  const range = table?.[rowIndex]?.[colIndex];
  if (!range) {
    return null;
  }
  return {
    key: `${tableIndex}:${rowIndex}:${colIndex}`,
    range
  };
}

function readEditorUnderlines(view: EditorView): LocalUnderline[] {
  const result: LocalUnderline[] = [];
  view.state
    .field(underlineField)
    .between(0, view.state.doc.length, (from, to, value) => {
      const spec = value.spec as { match?: MatchesEntity };
      if (spec.match) {
        result.push({ localFrom: from, localTo: to, match: spec.match });
      }
    });
  return result;
}

function sameUnderlines(a: LocalUnderline[], b: LocalUnderline[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].localFrom !== b[i].localFrom ||
      a[i].localTo !== b[i].localTo ||
      a[i].match.rule.id !== b[i].match.rule.id
    ) {
      return false;
    }
  }
  return true;
}

function shouldSkipRenderedNode(node: Node): boolean {
  const el = node.parentElement;
  return Boolean(
    el?.closest("code, pre, mjx-container, .math, [data-lt-table-underline]")
  );
}

// Highlight matches inside an unfocused Live Preview table cell's static HTML
// wrapper without touching markdown links, code, or drag handles (#136)
function decorateUnfocusedCell(
  wrapper: HTMLElement,
  outerView: EditorView,
  cellRange: CellRange,
  underlines: LocalUnderline[]
): void {
  const sig = underlines
    .map(u => `${u.localFrom}:${u.localTo}:${u.match.rule.id}`)
    .join(",");
  const existing = wrapper.querySelectorAll("span[data-lt-table-underline]");
  if (
    wrapper.getAttribute("data-lt-sig") === sig &&
    existing.length === underlines.length
  ) {
    return;
  }

  if (existing.length > 0) {
    existing.forEach(span => {
      const parent = span.parentNode;
      if (parent) {
        while (span.firstChild) {
          parent.insertBefore(span.firstChild, span);
        }
        parent.removeChild(span);
      }
    });
    wrapper.normalize();
  }

  if (underlines.length === 0) {
    wrapper.removeAttribute("data-lt-sig");
    return;
  }
  wrapper.setAttribute("data-lt-sig", sig);

  const doc = wrapper.ownerDocument;
  const sorted = [...underlines].sort((a, b) => b.localFrom - a.localFrom);

  for (const item of sorted) {
    const rawSlice = outerView.state
      .sliceDoc(cellRange.from + item.localFrom, cellRange.from + item.localTo)
      .replace(/\\\|/g, "|");
    if (!rawSlice) {
      continue;
    }

    const walker = doc.createTreeWalker(wrapper, NodeFilter.SHOW_TEXT);
    const segments: { node: Text; start: number; end: number }[] = [];
    let flat = "";
    let current = walker.nextNode();
    while (current) {
      if (!shouldSkipRenderedNode(current)) {
        const textNode = current as Text;
        const start = flat.length;
        flat += textNode.data;
        segments.push({ node: textNode, start, end: flat.length });
      }
      current = walker.nextNode();
    }

    let bestIndex = -1;
    let bestDistance = Infinity;
    let searchFrom = 0;
    while (searchFrom <= flat.length - rawSlice.length) {
      const found = flat.indexOf(rawSlice, searchFrom);
      if (found < 0) {
        break;
      }
      const distance = Math.abs(found - item.localFrom);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIndex = found;
      }
      searchFrom = found + 1;
    }

    if (bestIndex < 0) {
      continue;
    }

    const matchEnd = bestIndex + rawSlice.length;
    const seg = segments.find(
      s => bestIndex >= s.start && matchEnd <= s.end
    );
    if (!seg) {
      continue;
    }

    const range = doc.createRange();
    range.setStart(seg.node, bestIndex - seg.start);
    range.setEnd(seg.node, matchEnd - seg.start);
    const span = doc.createElement("span");
    span.className = `lt-underline ${getIssueTypeClassName(
      item.match.rule.category.id
    )}`;
    span.setAttribute("data-lt-table-underline", "true");
    range.surroundContents(span);
  }
}

const outerCellCaches = new WeakMap<
  EditorView,
  Map<string, CachedCellUnderlines>
>();

function getOuterCellCache(
  outerView: EditorView
): Map<string, CachedCellUnderlines> {
  let cache = outerCellCaches.get(outerView);
  if (!cache) {
    cache = new Map();
    outerCellCaches.set(outerView, cache);
  }
  return cache;
}

function syncOuterToTables(outerView: EditorView): void {
  const widgets = outerView.dom.querySelectorAll<HTMLElement>(
    ".cm-table-widget"
  );
  if (widgets.length === 0) {
    return;
  }

  const outerUnderlines = outerView.state.field(underlineField);
  const { ignoredRanges } = outerView.state.field(ignoredUnderlineField);
  const cellCache = getOuterCellCache(outerView);
  const restoreEffects: StateEffect<unknown>[] = [];

  widgets.forEach((widgetEl, tableIndex) => {
    const tableCells = parseTableCellsAtWidget(outerView, widgetEl);
    if (!tableCells) {
      return;
    }

    const rowEls = widgetEl.querySelectorAll("tr");
    rowEls.forEach((rowEl, rowIndex) => {
      const rowRanges = tableCells[rowIndex];
      if (!rowRanges) {
        return;
      }

      const cellEls = rowEl.querySelectorAll<HTMLElement>("th, td");
      cellEls.forEach((cellEl, colIndex) => {
        const cellRange = rowRanges[colIndex];
        if (!cellRange) {
          return;
        }

        const key = `${tableIndex}:${rowIndex}:${colIndex}`;
        const cellText = outerView.state.sliceDoc(
          cellRange.from,
          cellRange.to
        );

        let localUnderlines: LocalUnderline[] = [];
        outerUnderlines.between(
          cellRange.from,
          cellRange.to,
          (from, to, value) => {
            if (from < cellRange.from || to > cellRange.to) {
              return;
            }
            const spec = value.spec as { match?: MatchesEntity };
            if (spec.match) {
              localUnderlines.push({
                localFrom: from - cellRange.from,
                localTo: to - cellRange.from,
                match: spec.match
              });
            }
          }
        );

        if (localUnderlines.length > 0) {
          cellCache.set(key, { text: cellText, underlines: localUnderlines });
        } else {
          // Clicking a Live Preview table for the first time causes Obsidian
          // to reformat and replace the whole table block in the outer doc,
          // collapsing outer mark decorations even though each cell's trimmed
          // text is unchanged. Restore cached underlines whose cell text still
          // matches (#136).
          const cached = cellCache.get(key);
          if (cached && cached.text === cellText) {
            localUnderlines = cached.underlines.filter(
              u =>
                !ignoredRanges.has(
                  `${cellRange.from + u.localFrom},${cellRange.from +
                    u.localTo}`
                )
            );
            for (const u of localUnderlines) {
              restoreEffects.push(
                addUnderline.of({
                  from: cellRange.from + u.localFrom,
                  to: cellRange.from + u.localTo,
                  match: u.match
                })
              );
            }
          } else if (cached) {
            cellCache.delete(key);
          }
        }

        const cmEl = cellEl.querySelector<HTMLElement>(".cm-editor");
        const cellCm = cmEl ? EditorView.findFromDOM(cmEl) : null;
        if (cellCm) {
          const current = readEditorUnderlines(cellCm);
          if (!sameUnderlines(current, localUnderlines)) {
            const effects: StateEffect<unknown>[] = [
              clearUnderlines.of(null),
              ...localUnderlines.map(u =>
                addUnderline.of({
                  from: u.localFrom,
                  to: u.localTo,
                  match: u.match
                })
              )
            ];
            cellCm.dispatch({
              effects,
              annotations: fromTableSync.of(true)
            });
          }
          return;
        }

        const wrapper = cellEl.querySelector<HTMLElement>(
          ".table-cell-wrapper"
        );
        if (wrapper) {
          decorateUnfocusedCell(wrapper, outerView, cellRange, localUnderlines);
        }
      });
    });
  });

  if (restoreEffects.length > 0) {
    outerView.dispatch({
      effects: restoreEffects,
      annotations: fromTableSync.of(true)
    });
  }
}

function syncCellToOuter(cellView: EditorView, outerView: EditorView): void {
  const found = findCellCoordsInOuter(outerView, cellView);
  if (!found) {
    return;
  }
  const { key, range: cellRange } = found;
  const cellCache = getOuterCellCache(outerView);
  const currentCellUnderlines = readEditorUnderlines(cellView);
  if (currentCellUnderlines.length > 0) {
    cellCache.set(key, {
      text: cellView.state.doc.toString(),
      underlines: currentCellUnderlines
    });
  } else {
    cellCache.delete(key);
  }

  const effects: StateEffect<unknown>[] = [
    clearUnderlinesInRange.of({
      from: cellRange.from,
      to: cellRange.to
    })
  ];
  for (const u of currentCellUnderlines) {
    const from = cellRange.from + u.localFrom;
    const to = cellRange.from + u.localTo;
    if (to <= cellRange.to) {
      effects.push(addUnderline.of({ from, to, match: u.match }));
    }
  }
  outerView.dispatch({
    effects,
    annotations: fromTableSync.of(true)
  });
}

export function buildTableExtension(
  tooltipCompartment: Compartment
): Extension {
  return ViewPlugin.define(view => {
    let isMutatingDom = false;
    let syncFrame = -1;
    let cellSyncTimer = -1;
    let configuredParent = false;
    let observer: MutationObserver | null = null;

    const scheduleOuterSync = () => {
      if (syncFrame !== -1) {
        return;
      }
      syncFrame = window.requestAnimationFrame(() => {
        syncFrame = -1;
        if (getOuterEditorDom(view)) {
          return;
        }
        isMutatingDom = true;
        try {
          syncOuterToTables(view);
          // Drain mutations we just made synchronously before clearing the
          // guard, since MutationObserver otherwise delivers them later in a
          // microtask
          observer?.takeRecords();
        } finally {
          isMutatingDom = false;
        }
      });
    };

    const ensureSetup = () => {
      const outerDom = getOuterEditorDom(view);
      if (outerDom) {
        if (!configuredParent) {
          configuredParent = true;
          window.setTimeout(() => {
            view.dispatch({
              effects: tooltipCompartment.reconfigure(
                makeTooltipsExtension(outerDom)
              ),
              annotations: fromTableSync.of(true)
            });
          }, 0);
        }
        return;
      }

      if (!observer) {
        observer = new MutationObserver(mutations => {
          if (isMutatingDom) {
            return;
          }
          const touchesTable = mutations.some(m => {
            const target =
              m.target.nodeType === Node.ELEMENT_NODE
                ? (m.target as Element)
                : m.target.parentElement;
            return Boolean(target?.closest(".cm-table-widget"));
          });
          if (touchesTable) {
            scheduleOuterSync();
          }
        });
        observer.observe(view.contentDOM, {
          childList: true,
          subtree: true
        });
        scheduleOuterSync();
      }
    };

    window.setTimeout(ensureSetup, 0);

    return {
      update(update: ViewUpdate) {
        ensureSetup();

        const outerDom = getOuterEditorDom(view);
        if (outerDom) {
          if (update.transactions.every(tr => Boolean(tr.annotation(fromTableSync)))) {
            return;
          }
          const outerView = EditorView.findFromDOM(outerDom);
          if (!outerView) {
            return;
          }

          for (const tr of update.transactions) {
            if (tr.annotation(fromTableSync)) {
              continue;
            }
            for (const e of tr.effects) {
              if (e.is(ignoreUnderline)) {
                const found = findCellCoordsInOuter(outerView, view);
                if (found) {
                  outerView.dispatch({
                    effects: [
                      ignoreUnderline.of({
                        from: found.range.from + e.value.from,
                        to: found.range.from + e.value.to
                      })
                    ],
                    annotations: fromTableSync.of(true)
                  });
                }
              }
            }
          }

          const underlineChanged =
            update.docChanged ||
            update.startState.field(underlineField) !==
              update.state.field(underlineField);
          if (underlineChanged) {
            window.clearTimeout(cellSyncTimer);
            cellSyncTimer = window.setTimeout(() => {
              syncCellToOuter(view, outerView);
            }, 0);
          }
          return;
        }

        for (const tr of update.transactions) {
          if (tr.annotation(fromTableSync)) {
            continue;
          }
          for (const e of tr.effects) {
            if (e.is(clearUnderlines)) {
              getOuterCellCache(view).clear();
            }
          }
        }

        if (
          update.viewportChanged ||
          update.docChanged ||
          update.startState.field(underlineField) !==
            update.state.field(underlineField)
        ) {
          scheduleOuterSync();
        }
      },
      destroy() {
        observer?.disconnect();
        if (syncFrame !== -1) {
          window.cancelAnimationFrame(syncFrame);
        }
        window.clearTimeout(cellSyncTimer);
      }
    };
  });
}
