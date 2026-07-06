import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { mergeRegister } from "@lexical/utils";
import { SerializedVerseRef } from "@sillsdev/scripture";
import {
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $isTextNode,
  COMMAND_PRIORITY_LOW,
  EditorState,
  SELECTION_CHANGE_COMMAND,
} from "lexical";
import { MutableRefObject, useEffect, useRef } from "react";
import {
  $findChapter,
  $findNextChapter,
  $findThisChapter,
  $isBookNode,
  $isParaNode,
  $isSomeChapterNode,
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
  /**
   * Chapter/verse pairs this editor itself reported via `onScrRefChange` whose host round-trip
   * echo has not yet come back as a `scrRef` prop change. The host echo is asynchronous (a papi
   * settings round trip, observed ~100-900ms in Platform.Bible), so a single "selection changed"
   * boolean is not a safe suppression: every intervening SELECTION_CHANGE overwrote it, and a
   * keystroke that recomputed the same verse as the still-old prop reset it to `false` — the late
   * echo then yanked the caret to the verse/para start mid-typing (Task 15 QA items 1-4: caret
   * ejected to the `\s1` glyph ~190ms after typing `\`). Keying the suppression on the emitted
   * VALUES is clobber-proof: an incoming ref matching an in-flight emission is our own echo (skip
   * the move, consume it and any staler in-flight entries); anything else is genuine external
   * navigation (clear the list and move). Only chapter/verse are compared — the incoming-scrRef
   * effect itself only keys on them; book navigation flows through the BookNode listeners instead.
   * Bounded so a host that never echoes can't grow it.
   */
  const emittedScrRefsRef = useRef<{ chapterNum: number; verseNum: number }[]>([]);
  /** Prevents the `scrRef` updating again after the cursor has moved. */
  const hasCursorMovedRef = useRef(false);
  const { book, chapterNum, verseNum } = scrRef;
  /** Latest scrRef for book sync (avoids re-registering listeners when chapter/verse changes). */
  const scrRefRef = useRef(scrRef);
  const onScrRefChangeRef = useRef(onScrRefChange);
  useEffect(() => {
    scrRefRef.current = scrRef;
    onScrRefChangeRef.current = onScrRefChange;
  }, [scrRef, onScrRefChange]);

  // Book node: move cursor when a new BookNode appears after load; sync scrRef.book when the
  // book code changes (initial tree + updates). Uses a second listener with skipInitialization:
  // false so existing BookNodes from initial editor state are included (updateListener ran on
  // every keystroke; this only runs when BookNodes are created/updated).
  useEffect(
    () =>
      mergeRegister(
        editor.registerMutationListener(
          BookNode,
          (nodeMutations, { prevEditorState }) => {
            // Task 15 (runtime falsification #2): a whole-state external replace — LoadStatePlugin
            // applying the PDP echo of this editor's own edit, ~150-250ms after a keystroke —
            // recreates every node, so "created" fires here on EVERY echo, not just genuine loads.
            // Pre-fix that repositioned the caret to the verse start mid-typing (QA items 1-4's
            // observed `\s1`@0 yank; live commit-tag tracing pinned it to this listener, not the
            // incoming-scrRef effect) and dragged DOM focus out of the footnote popover (item 7
            // tail). Positioning belongs to genuine DOCUMENT changes only — initial load (previous
            // state has no book) and book/chapter navigation — so skip when the previous state
            // already held this same book + chapter.
            const prevIdentity = getBookChapterIdentity(prevEditorState);
            const nextIdentity = getBookChapterIdentity(editor.getEditorState());
            if (prevIdentity === nextIdentity) return;
            editor.update(
              () => {
                for (const [nodeKey, mutation] of nodeMutations) {
                  const bookNode = $getNodeByKey<BookNode>(nodeKey);
                  if (bookNode && $isBookNode(bookNode) && mutation === "created") {
                    $moveCursorToVerseStart(chapterNum, verseNum, hasCursorMovedRef);
                  }
                }
              },
              { tag: CURSOR_CHANGE_TAG },
            );
          },
          { skipInitialization: true },
        ),
        editor.registerMutationListener(
          BookNode,
          (nodeMutations) => {
            editor.update(
              () => {
                for (const [nodeKey, mutation] of nodeMutations) {
                  if (mutation === "destroyed") continue;
                  const bookNode = $getNodeByKey<BookNode>(nodeKey);
                  if (!bookNode || !$isBookNode(bookNode)) continue;
                  const code = bookNode.getCode();
                  const current = scrRefRef.current;
                  if (code && code !== current.book) {
                    onScrRefChangeRef.current({ ...current, book: code });
                  }
                }
              },
              { tag: CURSOR_CHANGE_TAG },
            );
          },
          { skipInitialization: false },
        ),
      ),
    [editor, chapterNum, verseNum],
  );

  // Scripture Reference changed
  useEffect(() => {
    const emitted = emittedScrRefsRef.current;
    const matchIndex = emitted.findIndex(
      (ref) => ref.chapterNum === chapterNum && ref.verseNum === verseNum,
    );
    if (matchIndex >= 0) {
      // Our own report echoed back by the host: consume it — and any staler in-flight
      // emissions before it — without moving the caret (see emittedScrRefsRef above).
      emitted.splice(0, matchIndex + 1);
      return;
    }
    emitted.length = 0; // genuine external navigation supersedes any in-flight echoes
    editor.update(() => $moveCursorToVerseStart(chapterNum, verseNum, hasCursorMovedRef), {
      tag: CURSOR_CHANGE_TAG,
    });
  }, [editor, chapterNum, verseNum]);

  // Selection changed
  useEffect(
    () =>
      editor.registerCommand(
        SELECTION_CHANGE_COMMAND,
        () => {
          if (hasCursorMovedRef.current) hasCursorMovedRef.current = false;
          else {
            $findAndSetChapterAndVerse(
              book,
              chapterNum,
              verseNum,
              onScrRefChange,
              emittedScrRefsRef,
            );
          }
          return false;
        },
        COMMAND_PRIORITY_LOW,
      ),
    [editor, book, chapterNum, verseNum, onScrRefChange],
  );

  // Verse node destroyed - SELECTION_CHANGE_COMMAND won't fire if the cursor position didn't
  // change (e.g. cursor was at offset 0 of the node after the verse, and stays there after
  // deletion of the non-keyboard-selectable DecoratorNode).
  useEffect(() => {
    const onVerseDestroyed = (nodeMutations: Map<string, "created" | "updated" | "destroyed">) => {
      const hasCreatedOrDestroyedVerse = [...nodeMutations.values()].some(
        (m) => m === "created" || m === "destroyed",
      );
      // Defer to a microtask so this lands as a fresh top-level update instead of a nested commit
      // inside the current update's mutation-listener phase. Mutation listeners run mid-commit
      // (before update/history listeners); a synchronous SELECTION_CHANGE_COMMAND here spawns a
      // no-dirty selection commit whose stock-HistoryPlugin entry advances the undo baseline to the
      // post-mutation state *before* the triggering update's own history push runs. A Standard-view
      // Tier-2 rebuild that creates/destroys a verse (e.g. pasting `\p …\v 99 …`) would then push the
      // already-rebuilt state as the baseline, so a single Undo restores the identical-looking
      // rebuilt state instead of the pre-edit one. Deferring keeps the triggering edit one undo step
      // while still re-evaluating the reference.
      if (hasCreatedOrDestroyedVerse)
        queueMicrotask(() => editor.dispatchCommand(SELECTION_CHANGE_COMMAND, undefined));
    };
    return mergeRegister(
      editor.registerMutationListener(ImmutableVerseNode, onVerseDestroyed),
      editor.registerMutationListener(VerseNode, onVerseDestroyed),
    );
  }, [editor]);

  return null;
}

/** `book|chapter` identity of a state's document, for detecting same-document reloads. */
function getBookChapterIdentity(editorState: EditorState): string {
  return editorState.read(() => {
    const children = $getRoot().getChildren();
    const book = children.find($isBookNode);
    const chapter = children.find($isSomeChapterNode);
    return `${book?.getCode() ?? ""}|${chapter?.getNumber() ?? ""}`;
  });
}

function $moveCursorToVerseStart(
  chapterNum: number,
  verseNum: number,
  hasCursorMovedRef: MutableRefObject<boolean>,
) {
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
  hasCursorMovedRef.current = true;
}

function $findAndSetChapterAndVerse(
  book: string,
  chapterNum: number,
  verseNum: number,
  onScrRefChange: (scrRef: SerializedVerseRef) => void,
  emittedScrRefsRef: MutableRefObject<{ chapterNum: number; verseNum: number }[]>,
) {
  const selection = $getSelection();
  const startNode = getSelectionStartNode(selection);
  if (!startNode) return;

  const chapterNode = $findThisChapter(startNode);
  const selectedChapterNum = parseInt(chapterNode?.getNumber() ?? "1", 10);
  const verseNode = $resolveVerseNode(startNode, selection);

  const { verseNum: effectiveVerseNum, verse: effectiveVerse } = $getEffectiveVerseForBcv(
    verseNode ?? undefined,
    selection,
  );
  const isVerseInCurrentRange = effectiveVerse
    ? isVerseInRange(verseNum, effectiveVerse)
    : verseNum === effectiveVerseNum;

  const hasChapterChanged = chapterNode && selectedChapterNum !== chapterNum;
  const hasVerseChanged = !isVerseInCurrentRange;

  if (hasChapterChanged || hasVerseChanged) {
    const scrRef: SerializedVerseRef = {
      book,
      chapterNum: selectedChapterNum,
      verseNum: effectiveVerseNum,
    };
    if (effectiveVerse != null && effectiveVerseNum.toString() !== effectiveVerse) {
      scrRef.verse = effectiveVerse;
    }
    // Record what we emitted BEFORE handing it to the host, so the eventual prop echo is
    // recognized as our own no matter what selection changes happen during the round trip.
    const emitted = emittedScrRefsRef.current;
    emitted.push({ chapterNum: selectedChapterNum, verseNum: effectiveVerseNum });
    if (emitted.length > 8) emitted.shift();
    onScrRefChange(scrRef);
  }
}
