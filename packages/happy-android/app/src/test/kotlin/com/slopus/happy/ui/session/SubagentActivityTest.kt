package com.slopus.happy.ui.session

import com.slopus.happy.chat.AgentState
import com.slopus.happy.chat.ChatMessage
import com.slopus.happy.chat.ChatRow
import com.slopus.happy.chat.ToolCall
import com.slopus.happy.chat.ToolState
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test

class SubagentActivityTest {
    private fun call(id: String, callId: String?, sessionSubagent: String? = null, type: String? = null) = ChatMessage.ToolCallMessage(
        id = id,
        createdAt = 1,
        tool = ToolCall(
            callId = callId,
            name = "Task",
            state = ToolState.Running,
            input = buildJsonObject {
                put("description", "Find auth code")
                sessionSubagent?.let { put("sessionSubagent", it) }
                type?.let { put("subagent_type", it) }
            },
            createdAt = 1,
        ),
    )

    @Test
    fun parsesTheRunningListAndSkipsMalformedEntries() {
        val state = AgentState.parse(
            """{"subagents":[{"id":"a","title":"Explore auth","startedAt":10},{"id":"b","startedAt":20},{"title":"no id","startedAt":1},{"id":"c"}]}""",
        )
        assertEquals(
            listOf(AgentState.RunningSubagent("a", "Explore auth", 10), AgentState.RunningSubagent("b", null, 20)),
            state?.subagents,
        )
        assertEquals(emptyList<AgentState.RunningSubagent>(), AgentState.parse("{}")?.subagents)
    }

    @Test
    fun matchesEachSubagentToItsCallByCallIdOrSessionSubagent() {
        val byCallId = call("m1", callId = "a", type = "Explore")
        val bySessionSubagent = call("m2", callId = "toolu_1", sessionSubagent = "b")
        val rows = listOf(ChatRow.Tool(byCallId), ChatRow.Tool(bySessionSubagent))
        val entries = subagentEntries(
            listOf(AgentState.RunningSubagent("a", null, 1), AgentState.RunningSubagent("b", null, 2), AgentState.RunningSubagent("c", null, 3)),
            rows,
        )
        assertSame(byCallId, entries[0].call)
        assertEquals("Explore", entries[0].type)
        assertSame(bySessionSubagent, entries[1].call)
        // Not loaded in the chat window: listed, but with nothing to open.
        assertNull(entries[2].call)
    }

    @Test
    fun formatsElapsedTime() {
        assertEquals("0s", formatSubagentElapsed(-5))
        assertEquals("42s", formatSubagentElapsed(42_000))
        assertEquals("3m 05s", formatSubagentElapsed(185_000))
        assertEquals("1h 02m", formatSubagentElapsed(3_720_000))
    }
}
