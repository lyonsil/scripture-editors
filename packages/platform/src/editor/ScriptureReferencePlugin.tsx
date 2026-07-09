import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { mergeRegister } from "@lexical/utils";
import { SerializedVerseRef } from "@sillsdev/scripture";
import {
  $getRoot,
  $getSelection,
  $isTextNode,
  COMMAND_PRIORITY_LOW,
  LexicalEditor,
  SELECTION_CHANGE_COMMAND,
} from "lexical";
import { useEffect, useRef } from "react";
import {
  $findChapter,
  $findNextChapter,
  $findThisChapter,
  $isBookNode,
  $isParaNode,
  BookNode,
  CURSOR_CHANGE_TAG,
  getSelectionStartNode,
  isVerseInRange,
  isVerseRange,
  removeNodeAndAfter,
  removeNodesBeforeNode,
  VerseNode,
} from "shared";
import {
  $findThisVerse,
  $findVerseOrPara,
  $getEffectiveVerseForBcv,
  $resolveVerseNode,
  ImmutableVerseNode,
} from "shared-react";

// NOTE: Task 8 replaces this line with the full invariants header block.

/** "idle": selection changes are the user's. "navigating": an external scrRef change (or a book
 * correction we emitted) is still being applied; every emission is suppressed until real user
 * input on the editor ends the window or our own echo returns. */
type NavPhase = "idle" | "navigating";

/** All plugin state plus the latest wiring values, one mutable object shared by the handlers. */
interface Machine {
  phase: NavPhase;
  /** Emissions not yet seen back as the `scrRef` prop (FIFO, newest last). A queue, not a slot:
   * two reports can be in flight before the first echo returns. */
  pendingEchoes: SerializedVerseRef[];
  scrRef: SerializedVerseRef;
  onScrRefChange: (scrRef: SerializedVerseRef) => void;
}

const MAX_PENDING_ECHOES = 8;

function refsEqual(a: SerializedVerseRef, b: SerializedVerseRef): boolean {
  return (
    a.book === b.book &&
    a.chapterNum === b.chapterNum &&
    a.verseNum === b.verseNum &&
    (a.verse ?? undefined) === (b.verse ?? undefined)
  );
}

/** Consume `ref` as an echo of an earlier emission. Consuming closes any open window: a returned
 * echo means the host and editor agree. Returns false when `ref` is not ours. */
function consumePendingEcho(machine: Machine, ref: SerializedVerseRef): boolean {
  const index = machine.pendingEchoes.findIndex((echo) => refsEqual(echo, ref));
  if (index < 0) return false;
  machine.pendingEchoes.splice(0, index + 1);
  machine.phase = "idle";
  return true;
}

/** The only caller of `onScrRefChange`. Drops emissions equal to the current prop or to a
 * pending echo. Returns whether an emission actually happened. */
function report(machine: Machine, ref: SerializedVerseRef): boolean {
  if (refsEqual(ref, machine.scrRef)) return false;
  if (machine.pendingEchoes.some((echo) => refsEqual(echo, ref))) return false;
  machine.pendingEchoes.push(ref);
  if (machine.pendingEchoes.length > MAX_PENDING_ECHOES) machine.pendingEchoes.shift();
  machine.onScrRefChange(ref);
  return true;
}

interface ResolvedPosition {
  /** The document's book code (first BookNode of the root); undefined when it has none. */
  book: string | undefined;
  chapterNum: number;
  verseNum: number;
  verse: string | undefined;
}

/** Resolve the selection to a position the document can address, or undefined (no selection, or
 * an empty document). Content before the first chapter of a loaded document addresses as
 * chapter 1 per USFM convention (its verse resolves to 0). */
function $resolvePosition(): ResolvedPosition | undefined {
  const selection = $getSelection();
  const startNode = getSelectionStartNode(selection);
  if (!startNode) return undefined;

  const bookNode = $getRoot().getChildren().find($isBookNode);
  const chapterNode = $findThisChapter(startNode);
  if (!chapterNode && !bookNode) return undefined;
  const chapterNum = chapterNode ? parseInt(chapterNode.getNumber() ?? "1", 10) : 1;

  const verseNode = $resolveVerseNode(startNode, selection);
  const { verseNum, verse } = $getEffectiveVerseForBcv(verseNode ?? undefined, selection);
  return { book: bookNode?.getCode() || undefined, chapterNum, verseNum, verse };
}

/** Whether the resolved position is already what `scrRef` describes (verse-range aware). */
function positionMatchesScrRef(position: ResolvedPosition, scrRef: SerializedVerseRef): boolean {
  if (position.book && position.book !== scrRef.book) return false;
  if (position.chapterNum !== scrRef.chapterNum) return false;
  return position.verse
    ? isVerseInRange(scrRef.verseNum, position.verse)
    : scrRef.verseNum === position.verseNum;
}

function positionToScrRef(position: ResolvedPosition, fallbackBook: string): SerializedVerseRef {
  const ref: SerializedVerseRef = {
    book: position.book || fallbackBook,
    chapterNum: position.chapterNum,
    verseNum: position.verseNum,
  };
  if (position.verse != null && position.verseNum.toString() !== position.verse) {
    ref.verse = position.verse;
  }
  return ref;
}

/** `propChanged`: echo of our own report, or an external navigation. */
function onPropChanged(machine: Machine, editor: LexicalEditor, newRef: SerializedVerseRef) {
  if (consumePendingEcho(machine, newRef)) return; // echoes never move the caret

  machine.phase = "navigating";
  machine.pendingEchoes.length = 0;
  // Prop-driven placement gate: never move the caret inside a different book's (stale) document.
  const contentBook = editor
    .getEditorState()
    .read(() => $getRoot().getChildren().find($isBookNode)?.getCode() || undefined);
  if (!contentBook || contentBook === newRef.book) {
    editor.update(() => $moveCursorToVerseStart(newRef.chapterNum, newRef.verseNum), {
      tag: CURSOR_CHANGE_TAG,
    });
  }
}

/** `documentChanged`: the loaded document's book identity was established or changed. */
function onDocumentChanged(
  machine: Machine,
  editor: LexicalEditor,
  code: string | undefined,
  kind: "created" | "updated",
) {
  if (machine.phase === "navigating") {
    // Silence - except the arrival of the document the navigation is waiting for.
    if (kind === "created" && code && code === machine.scrRef.book) {
      schedulePlacement(machine, editor);
    }
    return;
  }
  // Arrival-driven placement always targets the arriving document (mount, in-editor book jump).
  if (kind === "created") schedulePlacement(machine, editor);
  // Book correction: "keep your position, fix the book". Emitting one opens a navigation window
  // (the swap's own synthetic selection settle fires before the deferred placement and must be
  // silenced); the correction's echo closes it.
  if (code && code !== machine.scrRef.book) {
    if (report(machine, { ...machine.scrRef, book: code })) machine.phase = "navigating";
  }
}

/** Mutation listeners must not call editor.update synchronously (repo rule); defer one
 * microtask, as LoadStatePlugin does. Reads the latest scrRef at execution time. */
function schedulePlacement(machine: Machine, editor: LexicalEditor) {
  queueMicrotask(() => {
    editor.update(
      () => $moveCursorToVerseStart(machine.scrRef.chapterNum, machine.scrRef.verseNum),
      { tag: CURSOR_CHANGE_TAG },
    );
  });
}

/** `selectionSettled`: the caret is somewhere; the phase decides whose action that was.
 * `position` must be resolved by the caller (inline in the SELECTION_CHANGE_COMMAND listener,
 * not re-fetched in here via `editor.getEditorState()`): dispatchCommand always invokes that
 * listener inside an active editor-state context - a fresh implicit update, or, for the native
 * selectionchange path, the surrounding not-yet-committed update's pending state reused in place.
 * Reading `editor.getEditorState()` from a plain helper like this one would instead see the
 * *last committed* state, which on that nested/native path is one selection change stale - the
 * very commit still in flight - so a genuine settle would compare against the old position and be
 * silently dropped. */
function onSelectionSettled(machine: Machine, position: ResolvedPosition | undefined) {
  if (machine.phase === "navigating") return; // settles of an in-flight navigation are noise
  if (!position) return; // never report a position the document cannot address
  if (positionMatchesScrRef(position, machine.scrRef)) return;
  report(machine, positionToScrRef(position, machine.scrRef.book));
}

/** `userInteracted`: real input ends settling; what follows is the user's. */
function onUserInteracted(machine: Machine) {
  machine.phase = "idle";
}

/**
 * A component (plugin) that keeps the Scripture reference updated.
 * @param scrRef - Scripture reference.
 * @param onScrRefChange - Callback function when the Scripture reference has changed.
 * @returns null, i.e. no DOM elements.
 */
export default function ScriptureReferencePlugin({
  scrRef,
  onScrRefChange,
}: {
  scrRef: SerializedVerseRef;
  onScrRefChange: (scrRef: SerializedVerseRef) => void;
}): null {
  const [editor] = useLexicalComposerContext();
  const machineRef = useRef<Machine>({ phase: "idle", pendingEchoes: [], scrRef, onScrRefChange });

  // propChanged + keep wiring values fresh. Declared first so handlers below always see the
  // latest scrRef/onScrRefChange within the same effects flush.
  useEffect(() => {
    const machine = machineRef.current;
    const previous = machine.scrRef;
    machine.scrRef = scrRef;
    machine.onScrRefChange = onScrRefChange;
    if (!refsEqual(previous, scrRef)) onPropChanged(machine, editor, scrRef);
  }, [editor, scrRef, onScrRefChange]);

  // documentChanged: the single BookNode listener, registered once per editor.
  // skipInitialization: false replays the mounted document so mount-time placement and the
  // mount-time book correction work. Reads the FIRST BookNode of the root only - stray extra
  // BookNodes (malformed USJ, cross-editor paste) must not drive contradictory corrections.
  useEffect(
    () =>
      editor.registerMutationListener(
        BookNode,
        (nodeMutations) => {
          const kinds = [...nodeMutations.values()];
          if (!kinds.some((kind) => kind !== "destroyed")) return;
          const code = editor
            .getEditorState()
            .read(() => $getRoot().getChildren().find($isBookNode)?.getCode() || undefined);
          onDocumentChanged(
            machineRef.current,
            editor,
            code,
            kinds.includes("created") ? "created" : "updated",
          );
        },
        { skipInitialization: false },
      ),
    [editor],
  );

  // selectionSettled
  useEffect(
    () =>
      editor.registerCommand(
        SELECTION_CHANGE_COMMAND,
        () => {
          onSelectionSettled(machineRef.current, $resolvePosition());
          return false;
        },
        COMMAND_PRIORITY_LOW,
      ),
    [editor],
  );

  // Verse node destroyed - SELECTION_CHANGE_COMMAND won't fire if the cursor position didn't
  // change (e.g. cursor was at offset 0 of the node after the verse, and stays there after
  // deletion of the non-keyboard-selectable DecoratorNode).
  useEffect(() => {
    const onVerseDestroyed = (nodeMutations: Map<string, "created" | "updated" | "destroyed">) => {
      const hasCreatedOrDestroyedVerse = [...nodeMutations.values()].some(
        (m) => m === "created" || m === "destroyed",
      );
      if (hasCreatedOrDestroyedVerse) editor.dispatchCommand(SELECTION_CHANGE_COMMAND, undefined);
    };
    return mergeRegister(
      editor.registerMutationListener(ImmutableVerseNode, onVerseDestroyed),
      editor.registerMutationListener(VerseNode, onVerseDestroyed),
    );
  }, [editor]);

  // userInteracted: pointer/keyboard on the editor root is the only reliable signal that
  // programmatic settling is over and selection changes are the user's again.
  useEffect(() => {
    const handleUserInput = () => onUserInteracted(machineRef.current);
    return editor.registerRootListener((rootElement, prevRootElement) => {
      prevRootElement?.removeEventListener("pointerdown", handleUserInput);
      prevRootElement?.removeEventListener("keydown", handleUserInput);
      rootElement?.addEventListener("pointerdown", handleUserInput);
      rootElement?.addEventListener("keydown", handleUserInput);
    });
  }, [editor]);

  return null;
}

function $moveCursorToVerseStart(chapterNum: number, verseNum: number) {
  const startNode = getSelectionStartNode($getSelection());
  const selectedVerse = $findThisVerse(startNode)?.getNumber();
  if (isVerseRange(selectedVerse) && isVerseInRange(verseNum, selectedVerse)) return;

  const children = $getRoot().getChildren();
  const chapterNode = $findChapter(children, chapterNum);
  const nodesInChapter = removeNodesBeforeNode(children, chapterNode);
  const nextChapterNode = $findNextChapter(nodesInChapter, !!chapterNode);
  if ((nextChapterNode && !chapterNode) || !chapterNode) return;

  removeNodeAndAfter(nodesInChapter, nextChapterNode);
  const verseOrParaNode = $findVerseOrPara(nodesInChapter, verseNum);
  if (!verseOrParaNode) return;

  if ($isParaNode(verseOrParaNode)) {
    const firstChild = verseOrParaNode.getFirstChild();
    if ($isTextNode(firstChild)) firstChild.select(0, 0);
    else verseOrParaNode.select(0, 0);
  } else verseOrParaNode.selectNext(0, 0);
}
