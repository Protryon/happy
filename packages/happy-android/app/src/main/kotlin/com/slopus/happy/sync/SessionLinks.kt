package com.slopus.happy.sync

import com.slopus.happy.crypto.RandomSource
import com.slopus.happy.crypto.SecureRandomSource
import com.slopus.happy.crypto.encodeBase64
import com.slopus.happy.data.HappyStore
import com.slopus.happy.model.LinkedAgent
import com.slopus.happy.model.Session
import com.slopus.happy.model.displayName
import com.slopus.happy.net.HappyJson
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.util.UUID

/**
 * Links between agents: which sessions may message which. A link is one entry
 * (an id and a random key) written into both sessions' encrypted metadata;
 * their CLIs read it there and seal what they send each other with that key
 * (happy-cli agentLinks/protocol.ts). A message needs both sides, so taking
 * the entry out of either ends the link.
 */
class SessionLinks internal constructor(
    private val store: HappyStore,
    private val decoder: RecordDecoder,
    private val emitWithAck: suspend (event: String, payload: JsonElement) -> JsonElement,
    private val io: CoroutineDispatcher = Dispatchers.IO,
    private val random: RandomSource = SecureRandomSource,
) {
    /** What to do to one session's list: drop the links to [remove], then add [add]. */
    private class Change(val remove: MutableSet<String> = mutableSetOf(), val add: MutableList<JsonObject> = mutableListOf())

    private val writing = Mutex()

    /**
     * Links [sessionId] and [peers] all to one another. A session it was
     * linked to and that is not in [peers] is unlinked from the whole group.
     * Links to sessions outside the group stay. Never throws.
     */
    suspend fun setLinked(sessionId: String, peers: Set<String>): OpResult = withContext(io) {
        writing.withLock {
            try {
                apply(sessionId, peers - sessionId)
                OpResult(true)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                OpResult(false, e.message)
            }
        }
    }

    private suspend fun apply(sessionId: String, peers: Set<String>) {
        val self = session(sessionId) ?: throw RpcException("The session is gone")
        val leaving = self.linkedAgents().map { it.sessionId }.toSet() - peers
        val group = listOf(self) + peers.mapNotNull(::session)

        // Unlinking first, each side on its own: one side is enough to end a link.
        for (member in group) {
            val dropped = member.linkedAgents().map { it.sessionId }.filter { it in leaving }
            if (dropped.isNotEmpty()) write(member.id, Change(remove = dropped.toMutableSet()))
        }
        val groupIds = group.map { it.id }.toSet()
        for (left in leaving.mapNotNull(::session)) {
            val dropped = left.linkedAgents().map { it.sessionId }.filter { it in groupIds }
            if (dropped.isNotEmpty()) write(left.id, Change(remove = dropped.toMutableSet()))
        }

        val changes = LinkedHashMap<String, Change>()
        for ((index, a) in group.withIndex()) for (b in group.drop(index + 1)) {
            if (areLinked(a, b)) continue
            val id = UUID.randomUUID().toString()
            val key = encodeBase64(random.nextBytes(32))
            for ((one, other) in listOf(a to b, b to a)) {
                // A link only one side has is dead: replaced.
                changes.getOrPut(one.id) { Change() }.apply { remove += other.id; add += entry(id, key, other) }
            }
        }
        val written = mutableListOf<String>()
        try {
            for ((id, change) in changes) {
                written += id
                write(id, change)
            }
        } catch (e: Exception) {
            // Half a link does nothing, but would look like one.
            withContext(NonCancellable) {
                for (id in written) {
                    try {
                        write(id, Change(remove = changes.getValue(id).remove))
                    } catch (_: Exception) {
                        // Saving the links again replaces it.
                    }
                }
            }
            throw e
        }
    }

    private fun session(id: String): Session? = store.session(id)?.let(Session::from)

    private fun Session.linkedAgents() = metadata?.linkedAgents.orEmpty()

    private fun areLinked(a: Session, b: Session): Boolean {
        val there = b.linkedAgents().filter { it.sessionId == a.id }.map { it.id }
        return a.linkedAgents().any { it.sessionId == b.id && it.id in there }
    }

    private fun entry(id: String, key: String, other: Session) = buildJsonObject {
        put("id", id)
        put("key", key)
        put("sessionId", other.id)
        other.displayName()?.ifEmpty { null }?.let { put("name", it) }
        put("flavor", other.metadata?.flavor ?: "claude")
        other.metadata?.host?.ifEmpty { null }?.let { put("host", it) }
    }

    /** Compare-and-set on the session's metadata, on whatever document the server has by then. */
    private suspend fun write(sessionId: String, change: Change) {
        val session = store.session(sessionId)
        val cipher = session?.let { decoder.cipher(it.wrappedDataKey) }
        var current = session?.metadataJson?.let { HappyJson.parseToJsonElement(it) as? JsonObject }
        if (session == null || cipher == null || current == null) throw RpcException("Session $sessionId is not ready for metadata updates")
        var version = session.metadataVersion
        repeat(MAX_ATTEMPTS) {
            val next = current!!.changed(change)
            val answer = emitWithAck("update-metadata", buildJsonObject {
                put("sid", sessionId)
                put("metadata", cipher.encryptToBase64(next))
                put("expectedVersion", version)
            }) as? JsonObject
            val answered = (answer?.get("version") as? JsonPrimitive)?.longOrNull
            when (answer?.string("result")) {
                "success" -> {
                    // The broadcast follows; stored now, the list shows it at once.
                    store.session(sessionId)?.let {
                        store.upsertSessions(listOf(it.copy(metadataJson = next.toString(), metadataVersion = answered ?: (version + 1))))
                    }
                    return
                }
                "version-mismatch" -> {
                    version = answered ?: throw RpcException(FAILED)
                    current = answer.string("metadata")?.let { cipher.decryptFromBase64(it) } as? JsonObject ?: throw RpcException(FAILED)
                }
                else -> throw RpcException(FAILED)
            }
        }
        throw RpcException(FAILED)
    }

    private fun JsonObject.changed(change: Change): JsonObject {
        val kept = (this[KEY] as? JsonArray).orEmpty().filter { (it as? JsonObject)?.string("sessionId") !in change.remove }
        return JsonObject(this + (KEY to JsonArray(kept + change.add)))
    }

    private companion object {
        const val KEY = LinkedAgent.METADATA_KEY
        const val MAX_ATTEMPTS = 5
        const val FAILED = "Failed to update session metadata"
    }
}
