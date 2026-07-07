import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { mergeRegister } from "@lexical/utils";
import { SerializedVerseRef } from "@sillsdev/scripture";
import {
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $isTextNode,
  COMMAND_PRIORITY_LOW,
  SELECTION_CHANGE_COMMAND,
} from "lexical";
import { MutableRefObject, useEffect, useRef } from "react";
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
  /** Prevents the cursor being moved again after a selection has changed. */
  const hasSelectionChangedRef = useRef(false);
  /** Prevents the `scrRef` updating again after the cursor has moved. */
  const hasCursorMovedRef = useRef(false);
  /**
   * Chapter of an incoming `scrRef` whose content hasn't loaded into the editor yet. While set,
   * the selection settling at the start of the newly loaded chapter must not be reported as a
   * user move (it would clobber the target verse to 0). Cleared when the BookNode "created"
   * cursor move resolves the navigation or the user moves the cursor elsewhere.
   */
  const pendingChapterNumRef = useRef<number | undefined>(undefined);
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
          (nodeMutations) => {
            editor.update(
              () => {
                for (const [nodeKey, mutation] of nodeMutations) {
                  const bookNode = $getNodeByKey<BookNode>(nodeKey);
                  if (bookNode && $isBookNode(bookNode) && mutation === "created") {
                    const result = $moveCursorToVerseStart(chapterNum, verseNum, hasCursorMovedRef);
                    // The navigation is resolved unless the chapter still hasn't loaded.
                    if (result !== "chapterNotFound") pendingChapterNumRef.current = undefined;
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
    if (hasSelectionChangedRef.current) hasSelectionChangedRef.current = false;
    else {
      editor.update(
        () => {
          const result = $moveCursorToVerseStart(chapterNum, verseNum, hasCursorMovedRef);
          pendingChapterNumRef.current = result === "chapterNotFound" ? chapterNum : undefined;
        },
        { tag: CURSOR_CHANGE_TAG },
      );
    }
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
              hasSelectionChangedRef,
              pendingChapterNumRef,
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
      if (hasCreatedOrDestroyedVerse) editor.dispatchCommand(SELECTION_CHANGE_COMMAND, undefined);
    };
    return mergeRegister(
      editor.registerMutationListener(ImmutableVerseNode, onVerseDestroyed),
      editor.registerMutationListener(VerseNode, onVerseDestroyed),
    );
  }, [editor]);

  return null;
}

function $moveCursorToVerseStart(
  chapterNum: number,
  verseNum: number,
  hasCursorMovedRef: MutableRefObject<boolean>,
): "moved" | "alreadyInRange" | "chapterNotFound" | "verseNotFound" {
  const startNode = getSelectionStartNode($getSelection());
  const selectedVerse = $findThisVerse(startNode)?.getNumber();
  if (isVerseRange(selectedVerse) && isVerseInRange(verseNum, selectedVerse))
    return "alreadyInRange";

  const children = $getRoot().getChildren();
  const chapterNode = $findChapter(children, chapterNum);
  const nodesInChapter = removeNodesBeforeNode(children, chapterNode);
  const nextChapterNode = $findNextChapter(nodesInChapter, !!chapterNode);
  if ((nextChapterNode && !chapterNode) || !chapterNode) return "chapterNotFound";

  removeNodeAndAfter(nodesInChapter, nextChapterNode);
  const verseOrParaNode = $findVerseOrPara(nodesInChapter, verseNum);
  if (!verseOrParaNode) return "verseNotFound";

  if ($isParaNode(verseOrParaNode)) {
    const firstChild = verseOrParaNode.getFirstChild();
    if ($isTextNode(firstChild)) firstChild.select(0, 0);
    else verseOrParaNode.select(0, 0);
  } else verseOrParaNode.selectNext(0, 0);
  hasCursorMovedRef.current = true;
  return "moved";
}

function $findAndSetChapterAndVerse(
  book: string,
  chapterNum: number,
  verseNum: number,
  onScrRefChange: (scrRef: SerializedVerseRef) => void,
  hasSelectionChangedRef: MutableRefObject<boolean>,
  pendingChapterNumRef: MutableRefObject<number | undefined>,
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

  const pendingChapterNum = pendingChapterNumRef.current;
  if (pendingChapterNum !== undefined) {
    // A navigation to a chapter that hadn't loaded is in flight. The selection settling at the
    // start of the newly loaded chapter (or before any chapter) is not a user move - don't
    // report it; the BookNode "created" cursor move completes the navigation. Any other
    // position is a genuine user move that abandons the pending navigation.
    const isNavigationSettle =
      !chapterNode || (selectedChapterNum === pendingChapterNum && effectiveVerseNum === 0);
    if (isNavigationSettle) return;
    pendingChapterNumRef.current = undefined;
  }
  const isVerseInCurrentRange = effectiveVerse
    ? isVerseInRange(verseNum, effectiveVerse)
    : verseNum === effectiveVerseNum;

  const hasChapterChanged = chapterNode && selectedChapterNum !== chapterNum;
  const hasVerseChanged = !isVerseInCurrentRange;
  hasSelectionChangedRef.current = !!(hasChapterChanged || hasVerseChanged);

  if (hasSelectionChangedRef.current) {
    const scrRef: SerializedVerseRef = {
      book,
      chapterNum: selectedChapterNum,
      verseNum: effectiveVerseNum,
    };
    if (effectiveVerse != null && effectiveVerseNum.toString() !== effectiveVerse) {
      scrRef.verse = effectiveVerse;
    }
    onScrRefChange(scrRef);
  }
}
