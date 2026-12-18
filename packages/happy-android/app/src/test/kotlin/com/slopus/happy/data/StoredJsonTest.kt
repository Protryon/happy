package com.slopus.happy.data

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class StoredJsonTest {
    private fun bytes(text: String) = text.encodeToByteArray().size

    @Test
    fun aDocumentThatFitsIsStoredAsItIs() {
        val value = buildJsonObject {
            put("role", "agent")
            put("text", "ünïcode \"quoted\"\n" + "y".repeat(100_000))
        }
        assertEquals(value.toString(), StoredJson.encode(value))
    }

    /** A relay message carrying a 3 MB tool output: the output is cut, the message around it kept. */
    @Test
    fun aHugeToolOutputIsCutAndTheMessageKept() {
        val value = buildJsonObject {
            put("role", "agent")
            putJsonObject("content") {
                put("type", "output")
                putJsonArray("data") {
                    addJsonObject {
                        put("type", "tool_result")
                        put("tool_use_id", "toolu_1")
                        put("content", "ж".repeat(3 * 1024 * 1024))
                    }
                }
            }
        }
        val stored = StoredJson.encode(value)!!
        assertTrue(bytes(stored) <= StoredJson.MAX_BYTES)
        val read = Json.parseToJsonElement(stored).jsonObject
        assertEquals("agent", read["role"]!!.jsonPrimitive.content)
        val result = read["content"]!!.jsonObject["data"]!!.jsonArray.single().jsonObject
        assertEquals("toolu_1", result["tool_use_id"]!!.jsonPrimitive.content)
        assertTrue(result["content"]!!.jsonPrimitive.content.endsWith("…"))
    }

    @Test
    fun aDocumentTooBigEvenCutShortIsNotStored() {
        val value = buildJsonObject { putJsonArray("n") { repeat(200_000) { add(JsonPrimitive(it)) } } }
        assertNull(StoredJson.encode(value))
    }

    /** The old CLI's agent state: every permission ever asked, with its arguments, in `completedRequests`. */
    @Test
    fun anAgentStateTooBigLosesItsPermissionHistoryFirst() {
        val value = buildJsonObject {
            put("controlledByUser", false)
            putJsonObject("requests") {
                putJsonObject("pending") {
                    put("tool", "Write")
                    putJsonObject("arguments") { put("file_path", "/a") }
                }
            }
            putJsonObject("completedRequests") {
                repeat(20_000) { n ->
                    putJsonObject("done-$n") {
                        put("tool", "Edit")
                        put("status", "approved")
                        putJsonObject("arguments") { put("old_string", "a$n"); put("new_string", "b$n") }
                    }
                }
            }
        }
        assertNull(StoredJson.encode(value))
        val stored = StoredJson.encodeAgentState(value)!!
        assertTrue(bytes(stored) <= StoredJson.MAX_BYTES)
        val read = Json.parseToJsonElement(stored).jsonObject
        assertFalse("completedRequests" in read)
        assertEquals("Write", read["requests"]!!.jsonObject["pending"]!!.jsonObject["tool"]!!.jsonPrimitive.content)

        val small = JsonObject(mapOf("controlledByUser" to JsonPrimitive(true)))
        assertEquals(small.toString(), StoredJson.encodeAgentState(small))
    }

    /** Decrypted text that fits is stored as it came, never parsed and written out again. */
    @Test
    fun decryptedTextThatFitsIsStoredAsItCame() {
        val text = """{ "role": "agent",  "text": "ünïcode \u00e9 \"quoted\"" }"""
        assertSame(text, StoredJson.encodeText(text))
    }

    /** Oversized text is parsed and cut as a document is; a non-object, or not JSON at all, goes the parsing way too. */
    @Test
    fun oversizedOrUnusualTextIsParsedFirst() {
        val huge = buildJsonObject { put("role", "agent"); put("output", "ж".repeat(1024 * 1024)) }.toString()
        val stored = StoredJson.encodeText(huge)!!
        assertTrue(bytes(stored) <= StoredJson.MAX_BYTES)
        assertEquals("agent", Json.parseToJsonElement(stored).jsonObject["role"]!!.jsonPrimitive.content)
        assertTrue(Json.parseToJsonElement(stored).jsonObject["output"]!!.jsonPrimitive.content.endsWith("…"))

        assertEquals("[1,2]", StoredJson.encodeText(" [1, 2] "))
        assertNull(StoredJson.encodeText("not json"))
        // Braces alone pass: read back, it fails to parse, as a record that didn't open does.
        assertEquals("{nope}", StoredJson.encodeText("{nope}"))
    }

    /** Within the bound by UTF-8 bytes, not chars: three-byte text near the limit is measured, not guessed. */
    @Test
    fun theBoundIsBytes() {
        val fits = """{"t":"${"ж".repeat((StoredJson.MAX_BYTES - 20) / 2)}"}"""
        assertTrue(bytes(fits) <= StoredJson.MAX_BYTES)
        assertSame(fits, StoredJson.encodeText(fits))
        val over = """{"t":"${"ж".repeat(StoredJson.MAX_BYTES / 2)}"}"""
        val cut = StoredJson.encodeText(over)!!
        assertTrue(bytes(cut) <= StoredJson.MAX_BYTES)
    }
}
