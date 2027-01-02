package com.slopus.happy.ui.chat

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.slopus.happy.chat.ChatMessage
import com.slopus.happy.chat.ChatRow
import com.slopus.happy.chat.ToolCall
import com.slopus.happy.chat.ToolState
import com.slopus.happy.chat.UserDisplay
import com.slopus.happy.ui.PHONE
import com.slopus.happy.ui.setHappyContent

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

/**
 * When the list pages history in by itself. A long run of tool calls folds
 * into one row, so hundreds of messages can leave the screen almost empty:
 * that must not read the whole history, nor start again with each message.
 */
@RunWith(AndroidJUnit4::class)
@Config(qualifiers = PHONE)
class ChatListPagingTest {
    @get:Rule val rule = createComposeRule()

    private val gray = userMessageBubblePalette("gray", dark = false)
    private var oldest by mutableIntStateOf(10_000)
    private var newest by mutableIntStateOf(10_020)
    private var row: (Int) -> ChatRow = ::tool
    private var loads = 0

    private fun tool(at: Int): ChatRow = ChatRow.Tool(
        ChatMessage.ToolCallMessage("m$at", at.toLong(), ToolCall(name = "Bash", state = ToolState.Completed, input = null, createdAt = at.toLong())),
    )

    private fun user(at: Int): ChatRow = ChatMessage.UserText(id = "m$at", localId = null, createdAt = at.toLong(), text = "message $at").let { ChatRow.User(it, UserDisplay.Text(it.text, emptyList())) }

    private val pager = OlderPager {
        loads++
        oldest -= 20
        true
    }

    private fun show() = rule.setHappyContent {
        ChatList(
            rows = (newest downTo oldest).map { row(it) }, hasMoreOlder = true, isLoadingOlder = false, controlledByUser = false,
            bubble = gray, callbacks = MessageCallbacks(), pager = pager, groupToolCalls = true, currentTurnComplete = false,
        )
    }

    /** Past the moment the pager gives each page to show. */
    private fun settle() = repeat(12) {
        rule.mainClock.advanceTimeBy(1_100)
        rule.waitForIdle()
    }

    @Test fun foldedHistoryStopsPagingAndNewMessagesDoNotRestartIt() {
        show()
        settle()
        assertEquals(ChatListSpec.MAX_INVISIBLE_OLDER_PAGES, loads)
        repeat(8) {
            newest++
            rule.waitForIdle()
        }
        settle()
        assertEquals(ChatListSpec.MAX_INVISIBLE_OLDER_PAGES, loads)
        // More is there on demand.
        rule.onNodeWithText("Load more").performClick()
        settle()
        assertEquals(ChatListSpec.MAX_INVISIBLE_OLDER_PAGES * 2, loads)
    }

    @Test fun aShortScreenStillFillsWithWhatShows() {
        row = ::user
        oldest = newest
        show()
        settle()
        assertTrue("loaded $loads", loads in 1..4)
        val before = loads
        newest++
        settle()
        assertEquals(before, loads)
    }
}
