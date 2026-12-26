package com.slopus.happy.ui.chat

import org.junit.Assert.assertEquals
import org.junit.Test

/** The composer text against its mirror: own echoes never move the text back, other changes replace it. */
class ComposerDraftTest {
    @Test
    fun ownEchoesAreIgnoredAndRemoteChangesApplied() {
        val draft = ComposerDraft()
        draft.onMirror("from another device")
        assertEquals("from another device", draft.text)
        draft.set("a")
        draft.set("ab")
        draft.set("abc")
        // The mirror catches up one write at a time.
        draft.onMirror("a")
        assertEquals("abc", draft.text)
        draft.onMirror("abc")
        assertEquals("abc", draft.text)
        repeat(3) { draft.onWritten() }
        // A send cleared it elsewhere.
        draft.onMirror("")
        assertEquals("", draft.text)
    }

    /** A mode changed while typing: the mirror says so with the draft it has by then, already seen once. */
    @Test
    fun aMirrorBehindTheTypingNeverCutsTheText() {
        val draft = ComposerDraft()
        draft.set("fix the")
        draft.onWritten()
        draft.onMirror("fix the")
        draft.set("fix the login bug")
        draft.onMirror("fix the")
        assertEquals("fix the login bug", draft.text)
        draft.onWritten()
        draft.onMirror("fix the login bug")
        assertEquals("fix the login bug", draft.text)
    }

    /** Writes slower than the typing: more on their way than are remembered. */
    @Test
    fun typingFarAheadOfTheMirrorNeverCutsTheText() {
        val draft = ComposerDraft()
        val words = "a".repeat(200)
        for (n in 1..words.length) draft.set(words.take(n))
        for (n in 1..words.length) {
            draft.onMirror(words.take(n))
            assertEquals(words, draft.text)
            draft.onWritten()
        }
    }
}
