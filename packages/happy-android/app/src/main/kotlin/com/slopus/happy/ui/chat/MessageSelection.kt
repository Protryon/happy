package com.slopus.happy.ui.chat

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.text.selection.SelectionState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import com.slopus.happy.ui.components.PageBackHandler

/**
 * The one message in a chat with words selected, if any. Each message is a
 * selection of its own ([MessageSelection]); Compose lets go of one only on
 * a tap inside it, so the chat does it for a tap anywhere and for Back.
 */
@Stable
class ChatSelection {
    var active by mutableStateOf<SelectionState?>(null)
        internal set

    fun clear() {
        active?.clear()
    }
}

val LocalChatSelection = staticCompositionLocalOf<ChatSelection?> { null }

/** A message's words, selected as Android selects text: a hold takes the word, handles and the system toolbar do the rest. */
@Composable
fun MessageSelection(content: @Composable () -> Unit) {
    val chat = LocalChatSelection.current
    val state = remember { SelectionState() }
    SelectionContainer(state) { content() }
    if (chat == null) return
    LaunchedEffect(state, chat) {
        snapshotFlow { state.selectedTexts.isNotEmpty() }.collect { selected ->
            if (selected) {
                chat.active?.takeIf { it !== state }?.clear()
                chat.active = state
            } else if (chat.active === state) {
                chat.active = null
            }
        }
    }
    DisposableEffect(state, chat) { onDispose { if (chat.active === state) chat.active = null } }
}

/** A tap anywhere here lets go of what was selected when it began; it still does what it would. */
fun Modifier.tapClearsSelection(chat: ChatSelection): Modifier = pointerInput(chat) {
    awaitEachGesture {
        awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
        val selected = chat.active ?: return@awaitEachGesture
        // The Initial pass: a button's own tap, which takes the event, counts too. A hold or a drag doesn't.
        withTimeoutOrNull(viewConfiguration.longPressTimeoutMillis) {
            val up = waitForUpOrCancellation(PointerEventPass.Initial)
            if (up != null && chat.active === selected) selected.clear()
        }
    }
}

/** Back lets go of the selection before it leaves the chat. */
@Composable
fun SelectionBackHandler(chat: ChatSelection) {
    PageBackHandler(enabled = chat.active != null) { chat.clear() }
}
