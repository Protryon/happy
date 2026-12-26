package com.slopus.happy.ui.chat

import android.content.ClipboardManager
import android.content.Context
import android.widget.Magnifier
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.withKeyDown
import androidx.navigationevent.NavigationEventDispatcher
import androidx.navigationevent.NavigationEventInput
import androidx.navigationevent.compose.LocalNavigationEventDispatcherOwner
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.slopus.happy.chat.ChatMessage
import com.slopus.happy.chat.ChatReduction
import com.slopus.happy.chat.ChatRow
import com.slopus.happy.chat.ChatSessionInfo
import com.slopus.happy.chat.ChatSnapshot
import com.slopus.happy.chat.ChatState
import com.slopus.happy.data.SessionRecord
import com.slopus.happy.ui.PHONE
import com.slopus.happy.ui.node
import com.slopus.happy.ui.setHappyContent
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements

/** The system's text magnifier, shown while a finger selects, has no surface to draw on here. */
@Implements(Magnifier::class)
class NoMagnifier {
    @Implementation fun show(x: Float, y: Float) = Unit
    @Implementation fun show(x: Float, y: Float, magnifierX: Float, magnifierY: Float) = Unit
    @Implementation fun update() = Unit
    @Implementation fun dismiss() = Unit
}

/** Holding a message's words selects the word in place, as Android does; nothing lifts and no menu of the app's opens. */
@RunWith(AndroidJUnit4::class)
@Config(qualifiers = PHONE, shadows = [NoMagnifier::class])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class MessageSelectionTest {
    @get:Rule
    val rule = createComposeRule()

    private val selection = ChatSelection()
    private lateinit var events: NavigationEventDispatcher

    private class BackInput : NavigationEventInput() {
        fun press() = dispatchOnBackCompleted()
    }

    private val selected get() = selection.active?.selectedTexts.orEmpty().joinToString("") { it.text }

    private fun show() {
        val user = ChatReduction.buildRow(ChatMessage.UserText("u", "l", 0, "Hello there"), isClaudeFlavor = false)!!
        val answer = ChatReduction.buildRow(ChatMessage.AgentText("a", 2, "Redirect loops here.\n\nSecond paragraph."), true)!!
        val bubble = userMessageBubblePalette("gray", dark = false)
        rule.setHappyContent {
            CompositionLocalProvider(LocalChatSelection provides selection) {
                events = checkNotNull(LocalNavigationEventDispatcherOwner.current).navigationEventDispatcher
                SelectionBackHandler(selection)
                Column(Modifier.fillMaxSize().testTag("chat").tapClearsSelection(selection)) {
                    for (row in listOf<ChatRow>(user, answer)) MessageView(row, bubble, MessageCallbacks())
                }
            }
        }
        rule.waitForIdle()
    }

    private fun hold(text: String) {
        rule.onNodeWithText(text, useUnmergedTree = true).performTouchInput { longClick(Offset(12f, height / 2f)) }
        rule.waitForIdle()
    }

    @Test
    fun aHoldSelectsTheWordUnderIt() {
        show()
        hold("Hello there")
        assertEquals("Hello", selected)
        rule.node(CopyMenuTags.MENU).assertDoesNotExist()
        rule.node(MessageLiftTags.MESSAGE).assertDoesNotExist()
    }

    @Test
    fun anotherMessagesSelectionTakesItsPlace() {
        show()
        hold("Hello there")
        val first = selection.active!!
        hold("Redirect loops here.")
        assertEquals("Redirect", selected)
        assertEquals(emptyList<Any>(), first.selectedTexts)
    }

    @Test
    fun aTapElsewhereLetsGo() {
        show()
        hold("Hello there")
        rule.node("chat").performTouchInput { click(Offset(width / 2f, height - 20f)) }
        rule.waitForIdle()
        assertEquals("", selected)
    }

    @Test
    fun backLetsGoFirst() {
        show()
        hold("Hello there")
        rule.runOnIdle { BackInput().also(events::addInput).press() }
        rule.waitForIdle()
        assertEquals("", selected)
        assertEquals(null, selection.active)
    }

    private fun copied(): String? {
        rule.onNodeWithText("Redirect loops here.", useUnmergedTree = true).performKeyInput { withKeyDown(Key.CtrlLeft) { pressKey(Key.C) } }
        rule.waitForIdle()
        val clipboard = RuntimeEnvironment.getApplication().getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        return clipboard.primaryClip?.getItemAt(0)?.text?.toString()
    }

    @Test
    fun allOfAnAnswerCopiesWithItsParagraphsApart() {
        show()
        hold("Redirect loops here.")
        rule.runOnIdle { selection.active!!.selectAll() }
        rule.waitForIdle()
        assertEquals("Redirect loops here.\nSecond paragraph.", copied())
    }

    /** The chat itself. */
    @Test
    fun aHoldInTheChatSelectsInPlace() {
        val session = ChatSessionInfo.from(SessionRecord("s", 0, 0, 1, true, 0, """{"path":"/p","host":"h"}""", 1, null, 1, "", null))
        val answer = ChatReduction.buildRow(ChatMessage.AgentText("a", 2, "Redirect loops here."), true)!!
        rule.setHappyContent {
            ChatScreen(
                state = ChatState(ChatSnapshot(listOf(answer), loaded = true), session, sessionLoaded = true, online = true),
                draft = "",
                bubbleColor = "gray",
                actions = ChatScreenActions(),
            )
        }
        rule.waitForIdle()
        hold("Redirect loops here.")
        rule.node(MessageLiftTags.MENU).assertDoesNotExist()
        assertEquals("Redirect", copied())
    }
}
