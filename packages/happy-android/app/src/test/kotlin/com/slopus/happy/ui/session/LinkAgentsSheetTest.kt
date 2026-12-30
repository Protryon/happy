package com.slopus.happy.ui.session

import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.slopus.happy.model.LinkCandidate
import com.slopus.happy.model.Session
import com.slopus.happy.model.HomeModelFixtures.metadata
import com.slopus.happy.model.HomeModelFixtures.session
import com.slopus.happy.sync.OpResult
import com.slopus.happy.ui.PHONE
import com.slopus.happy.ui.setHappyContent
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

/** The link sheet: linked agents ticked, those that can't be linked greyed, and what Save sends. */
@RunWith(AndroidJUnit4::class)
@Config(qualifiers = PHONE)
class LinkAgentsSheetTest {
    @get:Rule val rule = createComposeRule()

    private class Fake(var result: OpResult = OpResult(true)) : AgentLinker {
        val saved = mutableListOf<Set<String>>()
        override fun candidates(session: Session) = listOf(
            LinkCandidate("one", "Linked one", "Codex", "desktop", linked = true),
            LinkCandidate("two", "Free one", "Claude", "laptop", linked = false),
            LinkCandidate("old", "Old one", "Claude", "laptop", linked = false, outdated = true),
        )
        override suspend fun setLinked(session: Session, peers: Set<String>) = result.also { saved += peers }
    }

    private var dismissed = 0
    private fun show(linker: Fake, accepts: Boolean = true) = rule.setHappyContent {
        LinkAgentsSheet(session("s", metadata = metadata { put("acceptsAgentLinks", accepts) }), linker, onDismiss = { dismissed++ })
    }
    private fun row(index: Int) = rule.onAllNodesWithTag(LinkAgentsTags.ROW)[index]

    @Test fun ticksBecomeTheGroup() {
        val linker = Fake()
        show(linker)
        rule.onNodeWithText("Codex · desktop").assertExists()
        row(0).assertIsOn()
        row(1).assertIsOff().performClick()
        row(2).assertIsNotEnabled()
        row(0).performClick()
        rule.onNodeWithTag(LinkAgentsTags.SAVE).performClick()
        rule.waitForIdle()
        assertEquals(listOf(setOf("two")), linker.saved)
        assertEquals(1, dismissed)
    }

    @Test fun aFailureStaysOpenAndAnOldCliCanOnlyUnlink() {
        val linker = Fake(OpResult(false, "x"))
        show(linker, accepts = false)
        rule.onNodeWithText("older Happy CLI", substring = true).assertExists()
        row(1).assertIsNotEnabled()
        row(0).assertIsEnabled().performClick()
        rule.onNodeWithTag(LinkAgentsTags.SAVE).performClick()
        rule.onNodeWithText("Couldn't update the links").assertExists()
        assertEquals(0, dismissed)
    }
}
