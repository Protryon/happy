package com.slopus.happy.bench

import com.slopus.happy.HappyApplication
import com.slopus.happy.data.MessageRecord
import com.slopus.happy.data.SessionRecord
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.Base64

/**
 * The bench build's Happy CLI account, for the chat path of the Baseline
 * profile (`BaselineProfileGenerator.cliChat`): a Happy (relay) account on a
 * server nothing answers, with one Claude session, [CHAT_TITLE], whose
 * [MESSAGES] stored messages are a working session's mix of prompts,
 * markdown answers, tool calls and a subagent. Nothing is fetched: the chat
 * draws from disk, as it does offline. [stream] adds messages as a turn
 * arriving live would, through the same store write the socket's uses.
 */
internal object CliFixture {
    const val CHAT_TITLE = "Bench chat"
    private const val SESSION = "bench-cli-session"
    private const val MESSAGES = 400
    private const val STREAMED = 40

    /** A JWT-shaped token whose `sub` names the account; the dead server never checks it. */
    private val TOKEN = listOf("""{"alg":"none"}""", """{"sub":"bench-cli"}""", "sig")
        .joinToString(".") { Base64.getUrlEncoder().withoutPadding().encodeToString(it.toByteArray()) }

    /** A fixed account secret: the same account on every seed. */
    private val SECRET = ByteArray(32) { (it * 7 + 3).toByte() }

    /** Discard (port 9) on the phone itself: refused at once, so sync fails fast and the stored chat stands. */
    private const val DEAD_SERVER = "http://127.0.0.1:9"

    fun seed(app: HappyApplication) {
        val graph = runBlocking { app.graphReady.await() }
        // Signed in on the dead server, never on the real one, from no other open account's server.
        graph.accountStore.select(null)
        graph.serverConfig.set(DEAD_SERVER)
        runBlocking { graph.auth.signIn(TOKEN, SECRET) }
        val deadline = System.currentTimeMillis() + 10_000
        while (graph.account.value == null) {
            check(System.currentTimeMillis() < deadline) { "The Happy CLI account didn't open" }
            Thread.sleep(20)
        }
        val store = graph.store
        val now = System.currentTimeMillis()
        val metadata = buildJsonObject {
            put("path", "/Users/bench/Developer/happy")
            put("host", "bench-mac")
            put("flavor", "claude")
            put("summary", buildJsonObject { put("text", CHAT_TITLE); put("updatedAt", now) })
        }
        store.upsertSessions(
            listOf(
                SessionRecord(
                    id = SESSION, seq = MESSAGES.toLong(), createdAt = now - 3_600_000, updatedAt = now,
                    active = false, activeAt = now, metadataJson = metadata.toString(), metadataVersion = 1,
                    agentStateJson = null, agentStateVersion = 0,
                    // Never opened: nothing here is fetched or decrypted.
                    wrappedDataKey = "AA==", projectId = null,
                ),
            ),
        )
        if (store.messageHistory(SESSION)?.isLoaded != true) {
            store.applyNewestPage(SESSION, (1..MESSAGES).map { record(it.toLong(), now) }, hasOlder = false)
        }
    }

    /** [STREAMED] messages after the newest stored, about ten a second, as a turn coming in. */
    fun stream(app: HappyApplication) {
        val graph = runBlocking { app.graphReady.await() }
        val store = graph.store
        val from = store.messagesSeq(SESSION) + 1
        for (seq in from until from + STREAMED) {
            store.insertLiveMessage(SESSION, record(seq, System.currentTimeMillis()))
            Thread.sleep(100)
        }
    }

    /** One record of a working session (the shapes `perf/LargeSessions` tests with). */
    private fun record(seq: Long, now: Long): MessageRecord {
        val turn = "t${seq / 10}"
        val time = now - (MESSAGES - seq) * 1_000
        val json = when ((seq % 10).toInt()) {
            0 -> """{"role":"user","content":{"type":"text","text":"Please fix item $seq in the parser"}}"""
            1, 5 -> envelope(seq, time, turn, """{"t":"text","text":"Looking at **item $seq**.\n\n- step one\n- step two\n\n```kotlin\nval x = $seq\n```\n\nThen `parse()` reads it as a [link](https://example.com/$seq)."}""")
            2, 6 -> envelope(seq, time, turn, """{"t":"tool-call-start","call":"c$seq","name":"Bash","title":"Run","description":"ls","args":{"command":"ls -la"}}""")
            3, 7 -> envelope(seq, time, turn, """{"t":"tool-call-end","call":"c${seq - 1}","result":"ok $seq"}""")
            8 -> envelope(seq, time, turn, """{"t":"tool-call-start","call":"task$seq","name":"Task","title":"Task","description":"research","args":{"prompt":"look into $seq"}}""")
            else -> envelope(seq, time, turn, """{"t":"text","text":"Subagent notes for ${seq - 1}."}""", subagent = "task${seq - 1}")
        }
        return MessageRecord(SESSION, seq, "bench-m$seq", null, json, time, time)
    }

    private fun envelope(seq: Long, time: Long, turn: String, ev: String, subagent: String? = null) =
        """{"role":"session","content":{"id":"bench-e$seq","time":$time,"role":"agent","turn":"$turn"${subagent?.let { ""","subagent":"$it"""" }.orEmpty()},"ev":$ev}}"""
}
