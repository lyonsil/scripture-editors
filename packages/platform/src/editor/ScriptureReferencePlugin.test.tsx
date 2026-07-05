// Reaching inside only for tests.
// eslint-disable-next-line @nx/enforce-module-boundaries
import {
  $expectSelectionToBe,
  updateSelection,
} from "../../../../libs/shared/src/nodes/usj/test.utils";
import ScriptureReferencePlugin from "./ScriptureReferencePlugin";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { RichTextPlugin } from "@lexical/react/LexicalRichTextPlugin";
import { mergeRegister } from "@lexical/utils";
import type { BookCode } from "@eten-tech-foundation/scripture-utilities";
import { SerializedVerseRef } from "@sillsdev/scripture";
import { act, render } from "@testing-library/react";
import {
  TextNode,
  $getRoot,
  $isElementNode,
  $createPoint,
  $createRangeSelection,
  $setSelection,
  COMMAND_PRIORITY_LOW,
  SELECTION_CHANGE_COMMAND,
  $createTextNode,
  LexicalEditor,
} from "lexical";
import { useEffect, useState } from "react";
import { $createBookNode, $createImmutableChapterNode, $createParaNode } from "shared";
import { $createImmutableVerseNode, usjReactNodes } from "shared-react";

let sectionTextNode: TextNode;
let firstVerseTextNode: TextNode;
let secondVerseTextNode: TextNode;
let thirdVerseTextNode: TextNode;

describe("ScriptureReferencePlugin", () => {
  const scrRef = { book: "GEN", chapterNum: 1, verseNum: 1 };
  const mockOnScrRefChange = vi.fn();

  beforeEach(() => {
    mockOnScrRefChange.mockClear();
  });

  it("should load default initialEditorState (sanity check) and book loaded", async () => {
    const { editor } = await testEnvironment(scrRef, mockOnScrRefChange);

    editor.getEditorState().read(() => {
      expect($getRoot().getTextContent()).toBe(
        "Test Book\n\nSection Text\n\nfirst verse text \n\nsecond verse text \n\nthird verse text ",
      );
      $expectSelectionToBe(firstVerseTextNode, 0);
    });
    expect(mockOnScrRefChange).not.toHaveBeenCalled();
  });

  describe("Book code sync (scrRef.book vs content)", () => {
    it("should call onScrRefChange with content book when scrRef.book mismatches", async () => {
      // Content has EXO, scrRef has GEN - plugin should correct book from BookNode
      const scrRefWithWrongBook = { book: "GEN", chapterNum: 1, verseNum: 1 };

      await testEnvironment(scrRefWithWrongBook, mockOnScrRefChange, () =>
        $appendScrRefPluginFixture("EXO"),
      );

      expect(mockOnScrRefChange).toHaveBeenCalledWith(
        expect.objectContaining({ book: "EXO", chapterNum: 1, verseNum: 1 }),
      );
    });

    it("should not call onScrRefChange for book sync when scrRef.book matches content", async () => {
      // Content has GEN, scrRef has GEN - no book correction needed
      await testEnvironment(scrRef, mockOnScrRefChange);

      expect(mockOnScrRefChange).not.toHaveBeenCalled();
    });

    it("should not call onScrRefChange when BookNode has empty code", async () => {
      const scrRefWithWrongBook = { book: "GEN", chapterNum: 1, verseNum: 1 };

      await testEnvironment(scrRefWithWrongBook, mockOnScrRefChange, () =>
        $appendScrRefPluginFixture(""),
      );

      expect(mockOnScrRefChange).not.toHaveBeenCalled();
    });
  });

  describe("Selection Change", () => {
    it("should move the cursor", async () => {
      const { editor } = await testEnvironment(scrRef, mockOnScrRefChange);

      updateSelection(editor, firstVerseTextNode, 2);

      editor.getEditorState().read(() => {
        $expectSelectionToBe(firstVerseTextNode, 2);
      });
      expect(mockOnScrRefChange).not.toHaveBeenCalled();
    });

    // Regression: when a verse is created/destroyed inside an edit, the reference re-eval
    // (SELECTION_CHANGE_COMMAND) must be dispatched off the mutating commit, not synchronously from
    // the mutation listener. Mutation listeners run mid-commit, before update/history listeners; a
    // synchronous dispatch there lets a follow-up selection-driven commit advance the stock
    // HistoryPlugin's undo baseline to the post-edit state BEFORE the edit's own history push. In
    // Standard view that made a Tier-2 rebuild which creates a verse (pasting `\p …\v 99 …`) push the
    // already-rebuilt state as the baseline, so a single Undo restored the identical rebuilt state
    // (no-op) instead of the pre-paste one. Asserting the dispatch lands after the mutating commit
    // guards the deferral that keeps such an edit a single undo step.
    it("defers the verse-mutation reference re-eval until after the mutating commit", async () => {
      const { editor } = await testEnvironment(scrRef, mockOnScrRefChange);
      const events: string[] = [];
      const cleanup = mergeRegister(
        editor.registerUpdateListener(() => {
          events.push("commit");
        }),
        editor.registerCommand(
          SELECTION_CHANGE_COMMAND,
          () => {
            events.push("selection-change");
            return false;
          },
          COMMAND_PRIORITY_LOW,
        ),
      );

      events.length = 0;
      await act(async () => {
        editor.update(() => {
          $getRoot().append(
            $createParaNode().append(
              $createImmutableVerseNode("5"),
              $createTextNode("fifth verse text "),
            ),
          );
        });
      });
      cleanup();

      const firstCommit = events.indexOf("commit");
      const firstSelectionChange = events.indexOf("selection-change");
      // The verse-creating edit committed, and its reference re-eval fired only afterwards
      // (deferred) — never interleaved before the commit that would corrupt the undo baseline.
      expect(firstCommit).toBeGreaterThanOrEqual(0);
      expect(firstSelectionChange).toBeGreaterThan(firstCommit);
    });
  });

  describe("Incoming scrRef Change", () => {
    it("should move the cursor", async () => {
      const { editor, setScrRef } = await testEnvironment(scrRef, mockOnScrRefChange);
      updateSelection(editor, firstVerseTextNode, 2);

      await setScrRef({ ...scrRef, verseNum: 2 });

      editor.getEditorState().read(() => {
        $expectSelectionToBe(secondVerseTextNode, 0);
      });
      expect(mockOnScrRefChange).not.toHaveBeenCalled();
    });

    it("should not move the cursor if already in verse", async () => {
      const { editor, setScrRef } = await testEnvironment(scrRef, mockOnScrRefChange);
      editor.dispatchCommand(SELECTION_CHANGE_COMMAND, undefined);
      updateSelection(editor, secondVerseTextNode, 2);
      editor.dispatchCommand(SELECTION_CHANGE_COMMAND, undefined);

      await setScrRef({ ...scrRef, verseNum: 2 });

      editor.getEditorState().read(() => {
        $expectSelectionToBe(secondVerseTextNode, 2);
      });
      expect(mockOnScrRefChange).toHaveBeenCalled();
    });

    it("should move the cursor into the start of range", async () => {
      const { editor, setScrRef } = await testEnvironment(scrRef, mockOnScrRefChange);
      updateSelection(editor, firstVerseTextNode, 2);

      await setScrRef({ ...scrRef, verseNum: 3 });

      editor.getEditorState().read(() => {
        $expectSelectionToBe(thirdVerseTextNode, 0);
      });
      expect(mockOnScrRefChange).not.toHaveBeenCalled();
    });

    it("should move the cursor into the end of range", async () => {
      const { editor, setScrRef } = await testEnvironment(scrRef, mockOnScrRefChange);
      updateSelection(editor, firstVerseTextNode, 2);

      await setScrRef({ ...scrRef, verseNum: 4 });

      editor.getEditorState().read(() => {
        $expectSelectionToBe(thirdVerseTextNode, 0);
      });
      expect(mockOnScrRefChange).not.toHaveBeenCalled();
    });

    it("should not move the cursor if already in range", async () => {
      const { editor, setScrRef } = await testEnvironment(scrRef, mockOnScrRefChange);
      updateSelection(editor, thirdVerseTextNode, 2);

      await setScrRef({ ...scrRef, verseNum: 3 });

      editor.getEditorState().read(() => {
        $expectSelectionToBe(thirdVerseTextNode, 2);
      });
      expect(mockOnScrRefChange).not.toHaveBeenCalled();
    });

    // Task 15 cluster A residual: the host echoes back refs this editor itself reported, but the
    // round trip is slow (~100-900ms), and the old single-boolean suppression
    // (`hasSelectionChangedRef`) was OVERWRITTEN by every SELECTION_CHANGE in between — a keystroke
    // that recomputes the same verse as the (not-yet-echoed) prop clobbered the pending `true` back
    // to `false`, so the late echo then yanked the caret to the verse/para start mid-typing (QA
    // items 1-4: caret ejected to the `\s1` glyph ~190ms after typing `\`). The suppression must
    // key on the VALUES this editor emitted, not on a clobber-prone boolean.
    it("does not yank the caret when a late self-echo arrives after an intervening selection change", async () => {
      const { editor, setScrRef } = await testEnvironment(scrRef, mockOnScrRefChange);
      // Consume the initial move-to-verse-start flag so dispatches below run the BCV logic.
      await act(async () => {
        editor.dispatchCommand(SELECTION_CHANGE_COMMAND, undefined);
      });
      mockOnScrRefChange.mockClear();

      // 1. Caret into the heading (verse 0 position): the editor reports {GEN 1:0} to the host.
      updateSelection(editor, sectionTextNode, 2);
      await act(async () => {
        editor.dispatchCommand(SELECTION_CHANGE_COMMAND, undefined);
      });
      expect(mockOnScrRefChange).toHaveBeenCalledWith(
        expect.objectContaining({ book: "GEN", chapterNum: 1, verseNum: 0 }),
      );

      // 2. Before the echo returns, the user types/moves: a SELECTION_CHANGE that computes the
      // same verse as the still-old prop (verse 1) — this clobbered the old boolean to false.
      updateSelection(editor, firstVerseTextNode, 2);
      await act(async () => {
        editor.dispatchCommand(SELECTION_CHANGE_COMMAND, undefined);
      });

      // 3. The step-1 echo finally arrives. It is OUR OWN report — the caret must stay put.
      await setScrRef({ book: "GEN", chapterNum: 1, verseNum: 0 });
      editor.getEditorState().read(() => {
        $expectSelectionToBe(firstVerseTextNode, 2); // NOT yanked to the heading start
      });

      // 4. Control: a genuinely external navigation still moves the caret.
      await setScrRef({ book: "GEN", chapterNum: 1, verseNum: 2 });
      editor.getEditorState().read(() => {
        $expectSelectionToBe(secondVerseTextNode, 0);
      });
    });

    it("should report verse 0 when cursor is on verse 1 number (before verse content)", async () => {
      const { editor } = await testEnvironment(scrRef, mockOnScrRefChange);
      let verse1Key: string | undefined;
      editor.getEditorState().read(() => {
        const root = $getRoot();
        const nodeWithVerse1 = root.getChildAtIndex(3);
        if (nodeWithVerse1 && $isElementNode(nodeWithVerse1)) {
          verse1Key = nodeWithVerse1.getFirstChild()?.getKey();
        }
      });
      // Clear hasCursorMovedRef (set by initial "move cursor to verse start" effect) so our dispatch runs BCV logic.
      await act(async () => {
        editor.dispatchCommand(SELECTION_CHANGE_COMMAND, undefined);
      });
      mockOnScrRefChange.mockClear();
      await act(async () => {
        editor.update(() => {
          if (verse1Key) {
            const selection = $createRangeSelection();
            selection.anchor = $createPoint(verse1Key, 0, "element");
            selection.focus = $createPoint(verse1Key, 0, "element");
            $setSelection(selection);
          }
          editor.dispatchCommand(SELECTION_CHANGE_COMMAND, undefined);
        });
      });

      expect(mockOnScrRefChange).toHaveBeenCalledWith(
        expect.objectContaining({ book: "GEN", chapterNum: 1, verseNum: 0 }),
      );
    });
  });
});

function $defaultInitialEditorState() {
  sectionTextNode = $createTextNode("Section Text");
  firstVerseTextNode = $createTextNode("first verse text ");
  secondVerseTextNode = $createTextNode("second verse text ");
  thirdVerseTextNode = $createTextNode("third verse text ");

  $getRoot().append(
    $createBookNode("GEN").append($createTextNode("Test Book")),
    $createImmutableChapterNode("1"),
    $createParaNode("s1").append(sectionTextNode),
    $createParaNode().append($createImmutableVerseNode("1"), firstVerseTextNode),
    $createParaNode().append($createImmutableVerseNode("2"), secondVerseTextNode),
    $createParaNode().append($createImmutableVerseNode("3-4"), thirdVerseTextNode),
  );
}

/** Same outline as `$defaultInitialEditorState` but with a parameterized book code (for book-sync tests). */
function $appendScrRefPluginFixture(bookCode: BookCode | "") {
  $getRoot().append(
    $createBookNode(bookCode).append($createTextNode("Test Book")),
    $createImmutableChapterNode("1"),
    $createParaNode("s1").append($createTextNode("Section Text")),
    $createParaNode().append($createImmutableVerseNode("1"), $createTextNode("first verse text ")),
    $createParaNode().append($createImmutableVerseNode("2"), $createTextNode("second verse text ")),
    $createParaNode().append(
      $createImmutableVerseNode("3-4"),
      $createTextNode("third verse text "),
    ),
  );
}

async function testEnvironment(
  scrRef: SerializedVerseRef = { book: "GEN", chapterNum: 1, verseNum: 1 },
  onScrRefChange: (scrRef: SerializedVerseRef) => void = () => undefined,
  $initialEditorState: () => void = $defaultInitialEditorState,
) {
  let editor: LexicalEditor | undefined;
  const setScrRefRef: { current: ((scrRef: SerializedVerseRef) => void) | undefined } = {
    current: undefined,
  };

  function GrabEditor() {
    const [composerEditor] = useLexicalComposerContext();

    useEffect(() => {
      editor = composerEditor;
    }, [composerEditor]);

    return null;
  }

  function App() {
    const [internalScrRef, setInternalScrRef] = useState<SerializedVerseRef>(scrRef);

    useEffect(() => {
      setScrRefRef.current = setInternalScrRef;
    }, [setInternalScrRef]);

    return (
      <LexicalComposer
        initialConfig={{
          editorState: $initialEditorState,
          namespace: "TestEditor",
          nodes: usjReactNodes,
          onError: (error) => {
            throw error;
          },
          theme: {},
        }}
      >
        <GrabEditor />
        <RichTextPlugin
          contentEditable={<ContentEditable />}
          placeholder={null}
          ErrorBoundary={LexicalErrorBoundary}
        />
        <ScriptureReferencePlugin scrRef={internalScrRef} onScrRefChange={onScrRefChange} />
      </LexicalComposer>
    );
  }

  async function setScrRef(newScrRef: SerializedVerseRef) {
    await act(async () => {
      setScrRefRef.current?.(newScrRef);
    });
  }

  await act(async () => {
    render(<App />);
  });

  // `editor` is defined on React render.
  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  return { editor: editor!, setScrRef };
}
