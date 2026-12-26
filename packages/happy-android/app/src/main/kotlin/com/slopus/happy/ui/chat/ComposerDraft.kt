package com.slopus.happy.ui.chat

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import com.slopus.happy.sync.ComposerMirror
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.launch

/**
 * The composer's text (useDraft.ts): typed here at once, written to the
 * session's composer mirror in order behind it, and replaced when the
 * mirror changes for another reason (a Happy Agent draft edited on another
 * device, cleared by a send). The mirror never moves the text back to
 * something typed here earlier: while a write is on its way the mirror is
 * behind it, whatever it says, and once the last one is in it holds the text
 * itself. (It speaks up for more than drafts: a new mode, say, comes with
 * whatever draft it had by then.)
 */
@Stable
class ComposerDraft internal constructor(initial: String = "") {
    var text by mutableStateOf(initial)
        private set

    /** Texts written and not yet seen back from the mirror, oldest first. */
    private val written = ArrayDeque<String>()
    internal val writes = Channel<String>(Channel.UNLIMITED)

    /** Writes sent and not yet in the mirror. */
    private var unwritten = 0

    fun set(value: String) {
        if (value == text) return
        text = value
        written.addLast(value)
        while (written.size > MAX_IN_FLIGHT) written.removeFirst()
        unwritten++
        writes.trySend(value)
    }

    /** One of [writes] is in the mirror. */
    internal fun onWritten() {
        unwritten--
    }

    internal fun onMirror(remote: String) {
        val echo = written.indexOf(remote)
        if (echo >= 0) {
            repeat(echo + 1) { written.removeFirst() }
            return
        }
        if (unwritten > 0) return
        text = remote
    }

    private companion object {
        const val MAX_IN_FLIGHT = 64
    }
}

/**
 * The draft over [mirror] (the account's `composer.mirror(sessionId)`), written through [onWrite];
 * [initial] is what it holds until the mirror first answers.
 */
@Composable
fun rememberComposerDraft(mirror: Flow<ComposerMirror>?, initial: String = "", onWrite: suspend (String) -> Unit): ComposerDraft {
    val write by rememberUpdatedState(onWrite)
    val draft = remember(mirror) { ComposerDraft(initial) }
    LaunchedEffect(draft) {
        for (text in draft.writes) {
            try {
                write(text)
            } finally {
                draft.onWritten()
            }
        }
    }
    com.slopus.happy.ui.components.StartedEffect(draft) {
        mirror?.collect { draft.onMirror(it.draft.orEmpty()) }
    }
    return draft
}
