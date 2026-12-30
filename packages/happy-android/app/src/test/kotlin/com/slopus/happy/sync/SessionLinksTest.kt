package com.slopus.happy.sync

import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.slopus.happy.crypto.encodeBase64
import com.slopus.happy.data.HappyDatabase
import com.slopus.happy.data.HappyStore
import com.slopus.happy.data.SessionRecord
import com.slopus.happy.model.LinkCandidate
import com.slopus.happy.model.Session
import com.slopus.happy.model.linkCandidates
import com.slopus.happy.testing.FakeHappyServer
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** Links written into the metadata of every session of a group, against a server that compares versions. */
@RunWith(AndroidJUnit4::class)
class SessionLinksTest {
    private val server = FakeHappyServer()
    private lateinit var database: HappyDatabase
    private lateinit var store: HappyStore
    private lateinit var links: SessionLinks

    /** What the server holds: each session's document and version. */
    private val held = mutableMapOf<String, Pair<JsonObject, Long>>()
    private val refused = mutableSetOf<String>()

    @Before
    fun setUp() {
        database = HappyDatabase(ApplicationProvider.getApplicationContext(), name = null)
        store = HappyStore(database)
        links = SessionLinks(store, RecordDecoder(server.encryption), emitWithAck = { _, payload -> write(payload.jsonObject) })
        for (id in listOf("a", "b", "c", "d")) add(id)
    }

    @After
    fun tearDown() = database.close()

    private fun add(id: String, active: Boolean = true, accepts: Boolean = true) {
        val metadata = buildJsonObject {
            put("path", "/repo"); put("host", "host-$id"); put("flavor", if (id == "b") "codex" else "claude")
            putJsonObject("summary") { put("text", "Chat $id"); put("updatedAt", 1) }
            if (accepts) put("acceptsAgentLinks", true)
            put("unknownField", "kept")
        }
        held[id] = metadata to 1
        store.upsertSessions(listOf(SessionRecord(
            id = id, seq = 1, createdAt = 1, updatedAt = 1, active = active, activeAt = 1,
            metadataJson = metadata.toString(), metadataVersion = 1, agentStateJson = null, agentStateVersion = 0,
            wrappedDataKey = encodeBase64(server.encryption.encryptDataEncryptionKey(server.dataKey(id))), projectId = null,
        )))
    }

    private fun write(payload: JsonObject): JsonObject {
        val id = payload["sid"]!!.jsonPrimitive.content
        if (id in refused) return buildJsonObject { put("result", "error") }
        val (document, version) = held.getValue(id)
        if (payload["expectedVersion"]!!.jsonPrimitive.long != version) {
            return buildJsonObject { put("result", "version-mismatch"); put("version", version); put("metadata", server.seal(id, document)) }
        }
        val next = server.encryption.dataKeyCipher(server.dataKey(id)).decryptFromBase64(payload["metadata"]!!.jsonPrimitive.content)!!.jsonObject
        held[id] = next to version + 1
        return buildJsonObject { put("result", "success"); put("version", version + 1) }
    }

    private fun entries(id: String) = (held.getValue(id).first["agentLinks"] as? JsonArray).orEmpty().map { it.jsonObject }
    private fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.contentOrNull
    private fun peers(id: String) = entries(id).map { it.text("sessionId") }.toSet()
    private fun set(id: String, vararg to: String) = runBlocking { links.setLinked(id, to.toSet()) }

    @Test
    fun everyoneInTheGroupIsLinkedToEveryoneElse() {
        assertEquals(OpResult(true), set("a", "b", "c"))
        assertEquals(setOf("b", "c"), peers("a"))
        assertEquals(setOf("a", "c"), peers("b"))
        assertEquals(setOf("a", "b"), peers("c"))
        assertEquals(emptySet<String>(), peers("d"))

        // Both sides hold the same link, a key of its own for each pair, and who the other is.
        val ab = entries("a").single { it.text("sessionId") == "b" }
        val ba = entries("b").single { it.text("sessionId") == "a" }
        assertEquals(ab.text("id"), ba.text("id"))
        assertEquals(ab.text("key"), ba.text("key"))
        assertEquals(44, ab.text("key")!!.length)
        assertEquals(3, (entries("a") + entries("b") + entries("c")).map { it.text("key") }.toSet().size)
        assertEquals(listOf("Chat b", "codex", "host-b"), listOf("name", "flavor", "host").map { ab.text(it) })
        assertEquals("kept", held.getValue("a").first.text("unknownField"))
        assertEquals(2, Session.from(store.session("a")!!).metadata!!.linkedAgents!!.size)
    }

    @Test
    fun savingAgainKeepsTheKeysAndLeavingEndsEveryLinkOfTheGroup() {
        set("a", "b", "c")
        val before = entries("a").toSet()
        set("a", "b", "c")
        assertEquals(before, entries("a").toSet())

        set("d", "c")
        // c leaves a and b, and stays with d, which is not of this group.
        assertEquals(OpResult(true), set("a", "b"))
        assertEquals(setOf("b"), peers("a"))
        assertEquals(setOf("a"), peers("b"))
        assertEquals(setOf("d"), peers("c"))
        set("a")
        assertEquals(emptySet<String>(), peers("a") + peers("b"))
    }

    @Test
    fun aDocumentThatMovedOnKeepsWhatElseChanged() {
        val (document, version) = held.getValue("b")
        held["b"] = JsonObject(document + ("title" to JsonPrimitive("newer"))) to version + 4
        assertTrue(set("a", "b").success)
        assertEquals("newer", held.getValue("b").first.text("title"))
        assertEquals(setOf("a"), peers("b"))
    }

    @Test
    fun aRefusedSideLeavesNoHalfLinkAndHalfALinkIsReplaced() {
        refused += "b"
        assertFalse(set("a", "b").success)
        assertEquals(emptySet<String>(), peers("a"))

        refused.clear()
        set("a", "b")
        val (document, version) = held.getValue("b")
        // Only one side left, as when the other session was cleared elsewhere.
        val cleared = JsonObject(document - "agentLinks")
        held["b"] = cleared to version
        store.upsertSessions(listOf(store.session("b")!!.copy(metadataJson = cleared.toString(), metadataVersion = version + 1)))
        held["b"] = cleared to version + 1
        assertTrue(set("a", "b").success)
        assertEquals(entries("a").single().text("id"), entries("b").single().text("id"))
    }

    @Test
    fun aDeletedSessionCanStillBeUnlinked() {
        set("a", "b")
        store.deleteSessions(listOf("b"))
        assertTrue(set("a").success)
        assertEquals(emptySet<String>(), peers("a"))
    }

    @Test
    fun theSheetOffersRunningAgentsAndTheOnesAlreadyLinked() {
        add("old", accepts = false)
        add("ended", active = false)
        set("a", "b")
        store.upsertSessions(listOf(store.session("b")!!.copy(active = false)))
        val sessions = store.sessions().map(Session::from)
        val a = sessions.single { it.id == "a" }
        val offered = linkCandidates(a, sessions) { null }
        assertEquals(LinkCandidate("b", "Chat b", "Codex", "host-b", linked = true), offered.first())
        assertEquals(setOf("c", "d"), offered.drop(1).dropLast(1).map { it.sessionId }.toSet())
        assertEquals("old" to true, offered.last().let { it.sessionId to it.outdated })
        // Gone from this device: known by what the link says.
        assertEquals("Chat b", linkCandidates(a, emptyList()) { null }.single().name)
    }
}
