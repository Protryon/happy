package com.slopus.happy.sync

import com.slopus.happy.testing.cancelAndAwait
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.slopus.happy.chat.StoreChatMessagesSource
import com.slopus.happy.data.HappyDatabase
import com.slopus.happy.data.HappyStore
import com.slopus.happy.data.MessageRecord
import com.slopus.happy.data.OutboxKind
import com.slopus.happy.data.OutboxRecord
import com.slopus.happy.data.OutboxState
import com.slopus.happy.data.StoredJson
import com.slopus.happy.net.HappyHttp
import com.slopus.happy.net.HttpStatusException
import com.slopus.happy.testing.FakeHappyServer
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * sync.history.spec.ts against the real store: a chat opens on its newest
 * page, catches up forward, and pages back on demand within a background
 * budget. Message contents are irrelevant here; what is checked is which
 * pages are requested and what the stored run becomes.
 */
@RunWith(AndroidJUnit4::class)
class MessageSyncTest {
    private lateinit var server: FakeHappyServer
    private lateinit var database: HappyDatabase
    private lateinit var store: HappyStore
    private lateinit var scope: CoroutineScope
    private lateinit var sync: MessageSync

    @Before
    fun setUp() {
        server = FakeHappyServer().start()
        database = HappyDatabase(ApplicationProvider.getApplicationContext(), name = null)
        store = HappyStore(database)
        scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val api = SyncApi(HappyHttp(OkHttpClient(), serverUrl = { server.url }, clientId = "android/test"), server.token)
        sync = MessageSync(api, store, RecordDecoder(server.encryption), scope, Dispatchers.IO, prefetchPauseMs = 0)
    }

    /** The same store and server after the app was killed. */
    private fun freshSync(): MessageSync {
        val api = SyncApi(HappyHttp(OkHttpClient(), serverUrl = { server.url }, clientId = "android/test"), server.token)
        return MessageSync(api, store, RecordDecoder(server.encryption), scope, Dispatchers.IO, prefetchPauseMs = 0)
    }

    @After
    fun tearDown() {
        scope.cancelAndAwait()
        database.close()
        server.close()
    }

    /** A session with [count] messages, synced as a listing would. */
    private fun session(count: Int) = runBlocking {
        server.addSession("s", updatedAt = 100)
        repeat(count) { server.appendMessage("s", buildJsonObject { put("n", it + 1) }) }
        store.upsertSessions(listOfNotNull(RecordDecoder(server.encryption).session(server.sessions.single())))
    }

    private fun messageRequests() = server.requestsTo("/v3/sessions/s/messages").filter { it.method == "GET" }

    private fun seqs() = store.messages("s").map { it.seq }

    @Test
    fun opensOnTheNewestPageAndReachesOlderRows() = runBlocking {
        session(102)
        sync.catchUp("s")
        assertEquals((3L..102L).toList(), seqs())
        assertEquals("2147483647", messageRequests().single().url.queryParameter("before_seq"))
        assertEquals(true, store.messageHistory("s")!!.hasOlder)

        sync.catchUp("s")
        assertEquals("102", messageRequests().last().url.queryParameter("after_seq"))

        assertTrue(sync.loadOlder("s"))
        assertEquals((1L..102L).toList(), seqs())
        assertFalse(store.messageHistory("s")!!.hasOlder)
        val calls = messageRequests().size
        assertFalse(sync.loadOlder("s"))
        assertEquals(calls, messageRequests().size)
    }

    @Test
    fun keepsTheFiveAttemptBackgroundBudgetWhileExplicitDemandGoesFurther() = runBlocking {
        session(702)
        sync.catchUp("s")
        sync.prefetchOlder("s")
        assertEquals(6, messageRequests().size)
        assertEquals(true, store.messageHistory("s")!!.hasOlder)
        sync.prefetchOlder("s")
        assertEquals(6, messageRequests().size)

        // 103..702 are stored; the chat shows the newest 200 and scrolls back over the rest first.
        repeat(4) { assertTrue(sync.loadOlder("s")) }
        assertEquals(6, messageRequests().size)
        assertEquals(103L, store.messageHistory("s")!!.oldestSeq)

        assertTrue(sync.loadOlder("s"))
        assertEquals(3L, store.messageHistory("s")!!.oldestSeq)
        assertTrue(sync.loadOlder("s"))
        assertEquals(1L, store.messageHistory("s")!!.oldestSeq)
        assertFalse(store.messageHistory("s")!!.hasOlder)
        assertFalse(sync.loadOlder("s"))
    }

    /** A relay tool output of megabytes is stored cut to [StoredJson.MAX_BYTES], and the chat reads it. */
    @Test
    fun aHugeMessageIsStoredCutAndTheChatReadsIt() = runBlocking {
        server.addSession("s", updatedAt = 100)
        server.appendMessage("s", buildJsonObject { put("n", 1) })
        server.appendMessage("s", buildJsonObject { put("output", "x".repeat(3 * 1024 * 1024)) })
        store.upsertSessions(listOfNotNull(RecordDecoder(server.encryption).session(server.sessions.single())))
        sync.catchUp("s")

        val messages = withTimeout(5_000) { sync.messages("s").first { it.size == 2 } }
        assertEquals("""{"n":1}""", messages[0].contentJson)
        val cut = messages[1].contentJson!!
        assertTrue(cut.encodeToByteArray().size <= StoredJson.MAX_BYTES)
        assertTrue(cut.endsWith("…\"}"))
    }

    @Test
    fun aFailedOlderPageClearsLoadingKeepsTheCursorAndCanBeRetried() = runBlocking {
        session(102)
        sync.catchUp("s")
        server.failPages += 503
        val error = runCatching { sync.loadOlder("s") }.exceptionOrNull()
        assertEquals(503, (error as HttpStatusException).status)
        assertEquals(emptySet<String>(), sync.loadingOlder.value)
        assertEquals(3L, store.messageHistory("s")!!.oldestSeq)
        assertTrue(sync.loadOlder("s"))
        assertEquals(102, seqs().size)
    }

    @Test
    fun reportsCursorProgressTrueOnlyWhenThePageMovedBack() = runBlocking {
        session(202)
        assertFalse("no initial fetch yet", sync.loadOlder("s"))
        sync.catchUp("s")
        assertTrue(sync.loadOlder("s"))
        assertTrue(sync.loadOlder("s"))
        assertFalse(store.messageHistory("s")!!.hasOlder)
        assertFalse(sync.loadOlder("s"))
    }

    @Test
    fun aMissingSessionKeyFailsInsteadOfSilentlyDoingNothing() = runBlocking {
        session(102)
        sync.catchUp("s")
        store.upsertSessions(listOf(store.session("s")!!.copy(wrappedDataKey = "bm90IGEga2V5")))
        val calls = messageRequests().size
        val error = runCatching { sync.loadOlder("s") }.exceptionOrNull()
        assertTrue("$error", error?.message?.contains("encryption not ready") == true)
        assertEquals(true, store.messageHistory("s")!!.hasOlder)
        assertEquals(emptySet<String>(), sync.loadingOlder.value)
        assertEquals(calls, messageRequests().size)
    }

    @Test
    fun aBackwardPageThatDoesNotMoveTheCursorEndsHistory() = runBlocking {
        session(102)
        sync.catchUp("s")
        // A misbehaving server repeats the newest page for every cursor.
        val newest = server.messages.getValue("s").filter { it.seq == 102L || it.seq == 3L }.sortedByDescending { it.seq }
        server.pageOverride = { request -> if (request.url.queryParameter("before_seq") == "3") ApiMessagePage(newest, hasMore = true) else null }
        assertFalse(sync.loadOlder("s"))
        assertFalse(store.messageHistory("s")!!.hasOlder)
        assertEquals(3L, store.messageHistory("s")!!.oldestSeq)
        val calls = messageRequests().size
        sync.loadOlder("s")
        assertEquals(calls, messageRequests().size)
    }

    @Test
    fun anEmptyBackwardPageEndsHistoryEvenIfItAdvertisesMore() = runBlocking {
        session(102)
        sync.catchUp("s")
        server.pageOverride = { ApiMessagePage(emptyList(), hasMore = true) }
        assertFalse(sync.loadOlder("s"))
        assertFalse(store.messageHistory("s")!!.hasOlder)
        assertEquals(3L, store.messageHistory("s")!!.oldestSeq)
    }

    @Test
    fun aFailedFirstPageLeavesNothingLoadedAndAnEmptySessionLoads() = runBlocking {
        session(0)
        server.failPages += 503
        assertTrue(runCatching { sync.catchUp("s") }.isFailure)
        assertFalse(store.messageHistory("s")!!.isLoaded)

        sync.catchUp("s")
        val history = store.messageHistory("s")!!
        assertTrue(history.isLoaded)
        assertFalse(history.hasOlder)
        assertEquals(emptyList<Long>(), seqs())
    }

    @Test
    fun collectingMessagesOpensTheChatAndFillsInHistory() = runBlocking {
        session(250)
        // The chat stays open throughout, as its screen keeps collecting.
        val open = scope.launch { sync.messages("s").collect {} }
        // The chat opens on its newest page; history fills in behind it, stored but not shown.
        val opened = withTimeout(10_000) { sync.messages("s").first { it.isNotEmpty() } }.map { it.seq }
        // The newest page, or the newest 200 if an older page landed before the start was fixed.
        assertTrue("$opened", opened == (151L..250L).toList() || opened == (51L..250L).toList())
        withTimeout(10_000) { while (store.messageHistory("s")?.hasOlder != false) kotlinx.coroutines.delay(10) }
        assertEquals(250, seqs().size)
        assertEquals(opened, sync.messages("s").first().map { it.seq })

        // Scrolling back shows what is stored, without fetching, then reports the start.
        val paging = MessagePaging(isLoaded = true, hasMoreOlder = true, isLoadingOlder = false)
        assertEquals(paging, withTimeout(5_000) { sync.paging("s").first { it == paging } })
        val calls = messageRequests().size
        while (sync.loadOlder("s")) Unit
        assertEquals(calls, messageRequests().size)
        assertEquals((1L..250L).toList(), sync.messages("s").first().map { it.seq })
        val settled = MessagePaging(isLoaded = true, hasMoreOlder = false, isLoadingOlder = false)
        assertEquals(settled, withTimeout(5_000) { sync.paging("s").first { it == settled } })
        assertFalse(sync.loadOlder("s"))
        open.cancel()
    }

    /** A long session reads its newest [MessageSync.WINDOW_SIZE] messages, not its whole history. */
    @Test
    fun aLongSessionOpensOnItsNewestWindow() = runBlocking {
        session(702)
        sync.catchUp("s")
        sync.prefetchOlder("s")
        assertEquals(600, seqs().size)
        val shown = sync.messages("s").first().map { it.seq }
        assertEquals((503L..702L).toList(), shown)
    }

    @Test
    fun beforeTheAccountIsReadyTheCachedPreviewIsBoundedAndIncludesPendingSends() = runBlocking {
        session(0)
        val source = StoreChatMessagesSource(store)
        val small = (1L..1000L).map { MessageRecord("s", it, "m$it", null, "{}", it, it) }
        store.insertMessages("s", small)
        enqueueEcho()
        val preview = source.messages("s").first()
        assertEquals(small.takeLast(MessageSync.WINDOW_SIZE), preview.records)
        assertEquals("local", preview.outbox.single().localId)

        val text = "x".repeat(300 * 1024)
        store.insertMessages("s", (1001L..1020L).map { MessageRecord("s", it, "m$it", null, text, it, it) })
        assertEquals((1008L..1020L).toList(), source.messages("s").first().records.map { it.seq })
        assertTrue(messageRequests().isEmpty())
    }

    /** A chat of huge messages opens on as many as fit the byte budget, and scrolls back by the same. */
    @Test
    fun aChatOfHugeMessagesOpensOnFewer() = runBlocking {
        session(0)
        // ~300 KB each: 13 fit 4 MB, 6 more fit each 2 MB page.
        val big = "x".repeat(300 * 1024)
        repeat(40) { server.appendMessage("s", buildJsonObject { put("n", it + 1); put("text", big) }) }
        store.upsertSessions(listOfNotNull(RecordDecoder(server.encryption).session(server.sessions.single())))
        sync.catchUp("s")
        // The wire page would exceed 15 MiB. The rest must still be reachable by its exclusive cursor.
        val history = store.messageHistory("s")!!
        assertTrue(history.hasOlder && history.oldestSeq > 1)
        sync.prefetchOlder("s")
        assertEquals((1L..40L).toList(), seqs())
        val open = scope.launch { sync.messages("s").collect {} }
        assertEquals((28L..40L).toList(), sync.messages("s").first().map { it.seq })
        assertTrue(sync.loadOlder("s"))
        assertEquals((22L..40L).toList(), sync.messages("s").first().map { it.seq })
        open.cancel()
    }

    /** Messages arriving while the reader is scrolled back add to the end; none drop off the start. */
    @Test
    fun newMessagesDoNotPushOlderOnesOutOfTheWindow() = runBlocking {
        session(702)
        sync.catchUp("s")
        sync.prefetchOlder("s")
        val open = scope.launch { sync.messages("s").collect {} }
        assertTrue(sync.loadOlder("s"))
        assertEquals(403L, sync.messages("s").first().first().seq)

        repeat(150) { server.appendMessage("s", buildJsonObject { put("n", 703 + it) }) }
        store.upsertSessions(listOfNotNull(RecordDecoder(server.encryption).session(server.sessions.single())))
        sync.catchUp("s")

        val shown = sync.messages("s").first().map { it.seq }
        assertEquals((403L..852L).toList(), shown)
        open.cancel()
    }

    private fun append(count: Int, list: Boolean = true) {
        repeat(count) { server.appendMessage("s", buildJsonObject { put("n", it) }) }
        if (list) store.upsertSessions(listOfNotNull(RecordDecoder(server.encryption).session(server.sessions.single())))
    }

    @Test
    fun largeGapOpensAtTheTailAndPagesAcrossTheGapWithoutDiscardingCachedRows() = runBlocking {
        session(100)
        sync.catchUp("s")
        append(800)
        sync.catchUp("s")

        assertEquals(listOf("2147483647", "2147483647"), messageRequests().map { it.url.queryParameter("before_seq") })
        assertEquals(900L, store.messagesSeq("s"))
        assertEquals(801L, store.messageHistory("s")!!.oldestSeq)
        assertEquals(801L, store.windowStartSeq("s", 200, MessageSync.WINDOW_BYTES))
        assertEquals(100L, store.messagesAt("s", listOf(100L)).single().seq)
        assertTrue(sync.loadOlder("s"))
        assertEquals("801", messageRequests().last().url.queryParameter("before_seq"))
        assertEquals(701L, store.messageHistory("s")!!.oldestSeq)
        repeat(7) { assertTrue(sync.loadOlder("s")) }
        assertFalse(sync.loadOlder("s"))
        assertEquals((1L..900L).toList(), seqs())
    }

    @Test
    fun liveSocketContinuesAfterCatchingUpAtAHighSequence() = runBlocking {
        session(1)
        sync.catchUp("s")
        // Only the newest page needs to exist on the fake server.
        for (seq in 859_995L..860_094L) server.addMessage("s", seq, buildJsonObject { put("n", seq) }, updatedAt = seq)
        store.upsertSessions(listOfNotNull(RecordDecoder(server.encryption).session(server.sessions.single())))
        sync.catchUp("s")
        assertEquals(2, messageRequests().size)
        assertEquals((859_995L..860_094L).toList(), seqs())
        assertFalse(store.hasMessagesBefore("s", 859_995L))

        val live = LiveUpdates(store, RecordDecoder(server.encryption), Presence(), sync, requestSync = { error("unexpected sync") })
        val next = server.appendMessage("s", buildJsonObject { put("n", 860_095) })
        live.handleUpdate(ApiUpdateContainer("update", 1, server.newMessageBody("s", next), 1))
        assertEquals(860_095L, store.messagesSeq("s"))
        assertEquals("""{"n":860095}""", store.messages("s", 1).single().contentJson)
        assertEquals(2, messageRequests().size)
    }

    @Test
    fun byteLimitedForwardPagesFillAShortGapWithoutJumping() = runBlocking {
        session(1)
        sync.catchUp("s")
        val text = "a".repeat(300 * 1024)
        repeat(23) { server.appendMessage("s", buildJsonObject { put("text", text) }) }
        sync.catchUp("s")
        val forward = messageRequests().drop(1)
        assertTrue(forward.size > 1)
        assertTrue(forward.all { it.url.queryParameter("after_seq") != null })
        assertEquals((1L..24L).toList(), seqs())
    }

    @Test
    fun staleListingDiscoversALargeGapAfterOneForwardPage() = runBlocking {
        session(1)
        sync.catchUp("s")
        append(1200, list = false)
        sync.catchUp("s")
        assertEquals(3, messageRequests().size)
        assertEquals("1", messageRequests()[1].url.queryParameter("after_seq"))
        assertEquals(1102L, store.messageHistory("s")!!.oldestSeq)
        assertEquals(1201L, store.messagesSeq("s"))
    }

    @Test
    fun shortWirePagesStillRevealALargeGapInAStaleListing() = runBlocking {
        session(1)
        sync.catchUp("s")
        append(1200, list = false)
        server.pageOverride = { request ->
            if (request.url.queryParameter("after_seq") == "1") {
                ApiMessagePage(server.messages.getValue("s").drop(1).take(20), hasMore = true)
            } else null
        }
        sync.catchUp("s")
        assertEquals(listOf("1", "21"), messageRequests().mapNotNull { it.url.queryParameter("after_seq") })
        assertEquals(1102L, store.messageHistory("s")!!.oldestSeq)
        assertEquals(1201L, store.messagesSeq("s"))
    }

    @Test
    fun aStaleNewestPageCannotAdvanceTheCursorPastMissingMessages() = runBlocking {
        session(1)
        sync.catchUp("s")
        append(600)
        server.pageOverride = { request ->
            if (request.url.queryParameter("before_seq") == null) null
            else ApiMessagePage(server.messages.getValue("s").take(101).drop(1).reversed(), hasMore = true)
        }
        sync.catchUp("s")
        assertEquals((1L..601L).toList(), seqs())
    }

    private fun enqueueEcho() {
        store.enqueueOutbox(listOf(OutboxRecord("local", "s", OutboxKind.USER, "{}", "c", 1, OutboxState.SENT, 1, null, "m", 2)))
    }

    @Test
    fun aSendRacingTheNewestPageStillGetsItsEcho() = runBlocking {
        session(1)
        sync.catchUp("s")
        server.appendMessage("s", buildJsonObject { put("n", 2) }, localId = "local")
        append(600)
        server.pageOverride = { request ->
            if (request.url.queryParameter("before_seq") != null) {
                enqueueEcho()
            }
            null
        }
        sync.catchUp("s")
        assertEquals("1", messageRequests()[2].url.queryParameter("after_seq"))
        assertTrue(store.outbox("s").isEmpty())
        assertEquals((1L..602L).toList(), seqs())
    }

    @Test
    fun aBurstOfMultibyteRowsIsMeasuredBeforeReopeningACachedWindow() = runBlocking {
        session(1)
        sync.catchUp("s")
        assertEquals(1L, sync.messages("s").first().first().seq)
        // Under 4 Mi characters, over 8 MiB. Counting characters after the read misses it.
        val output = "一".repeat(100 * 1024)
        store.insertMessages("s", (2L..31L).map { MessageRecord("s", it, "m$it", null, output, it, it) })
        assertEquals((19L..31L).toList(), sync.messages("s").first().map { it.seq })
    }

    @Test
    fun largeLiveOutputsMoveTheWindowBeforeTheRowLimit() = runBlocking {
        session(1)
        sync.catchUp("s")
        assertEquals(1L, sync.messages("s").first().first().seq)
        val output = "x".repeat(300 * 1024)
        store.insertMessages("s", (2L..41L).map { MessageRecord("s", it, "m$it", null, output, it, it) })
        val shown = sync.messages("s").first()
        assertEquals((29L..41L).toList(), shown.map { it.seq })
        assertTrue(sync.loadOlder("s"))
        assertEquals(23L, sync.messages("s").first().first().seq)
    }

    @Test
    fun aPendingEchoInTheGapStillSettles() = runBlocking {
        session(1)
        sync.catchUp("s")
        enqueueEcho()
        server.appendMessage("s", buildJsonObject { put("n", 2) }, localId = "local")
        append(600)
        sync.catchUp("s")
        assertTrue(store.outbox("s").isEmpty())
        assertEquals((1L..602L).toList(), seqs())
    }

    @Test
    fun scrolledBackKeepsTheRunAndReturningToLiveBoundsTheWindow() = runBlocking {
        session(100)
        sync.catchUp("s")
        val open = scope.launch { sync.messages("s").collect {} }
        withTimeout(5_000) { sync.messages("s").first { it.size == 100 } }
        sync.setFollowingLatest("s", false)
        append(600)
        sync.catchUp("s")
        assertEquals((1L..700L).toList(), sync.messages("s").first().map { it.seq })
        sync.setFollowingLatest("s", true)
        assertEquals((501L..700L).toList(), sync.messages("s").first().map { it.seq })
        assertTrue(sync.loadOlder("s"))
        assertEquals(401L, sync.messages("s").first().first().seq)
        open.cancel()
    }

    /** A busy chat is far behind at every visit: what an earlier visit downloaded is never downloaded again. */
    @Test
    fun messagesStoredBeforeAJumpAreNotDownloadedAgain() = runBlocking {
        session(1_000)
        sync.catchUp("s")
        sync.prefetchOlder("s")
        assertEquals(401L, store.messageHistory("s")!!.oldestSeq)

        repeat(2) { visit ->
            append(700)
            val newest = 1_700L + visit * 700
            // A fresh process: only what is stored is left.
            val fresh = freshSync()
            val before = messageRequests().size
            fresh.catchUp("s")
            assertEquals((newest - 99..newest).toList(), seqs())
            fresh.prefetchOlder("s")
            while (store.messageHistory("s")!!.oldestSeq > 401) assertTrue(fresh.loadOlder("s"))
            assertEquals((401L..newest).toList(), seqs())
            // The 700 new ones, by the hundred, one page overlapping at most.
            val pages = messageRequests().drop(before)
            assertTrue("${pages.size}", pages.size <= 8)
            assertTrue(pages.all { (it.url.queryParameter("before_seq") ?: "9999999").toLong() > newest - 700 })
        }
        // And what was never downloaded still is.
        while (store.messageHistory("s")!!.hasOlder) sync.loadOlder("s")
        assertEquals((1L..2_400L).toList(), seqs())
    }

    @Test
    fun aVisitWithPlentyStoredFetchesNoOlderPagesAhead() = runBlocking {
        session(2_000)
        sync.catchUp("s")
        sync.prefetchOlder("s")
        val requests = messageRequests().size
        freshSync().prefetchOlder("s")
        assertEquals(requests, messageRequests().size)
        assertTrue(store.messageHistory("s")!!.hasOlder)
    }

    /** Huge outputs: the chat opens on its newest few, so what is scrolled back to is most of what is there. */
    @Test
    fun whatWasScrolledBackToStaysAfterReturningToTheNewest() = runBlocking {
        session(1)
        sync.catchUp("s")
        val output = "x".repeat(300 * 1024)
        fun row(seq: Long) = MessageRecord("s", seq, "m$seq", null, output, seq, seq)
        store.insertMessages("s", (2L..61L).map(::row))
        val open = scope.launch { sync.messages("s").collect {} }
        suspend fun first() = sync.messages("s").first().first().seq
        val opened = first()
        assertTrue(opened > 40)

        sync.setFollowingLatest("s", false)
        repeat(3) { assertTrue(sync.loadOlder("s")) }
        val reached = first()
        assertTrue(reached < opened - 15)
        // Down to the newest message, a little up, and down again.
        sync.setFollowingLatest("s", true)
        assertEquals(reached, first())
        sync.setFollowingLatest("s", false)
        sync.setFollowingLatest("s", true)
        assertEquals(reached, first())
        // The agent goes on.
        store.insertLiveMessage("s", MessageRecord("s", 62, "m62", null, "{}", 62, 62))
        assertEquals(reached, first())

        // A long stream may let go of the oldest, but never back to what the chat opened with.
        for (seq in 63L..300L) store.insertLiveMessage("s", MessageRecord("s", seq, "m$seq", null, "{}", seq, seq))
        val later = first()
        assertTrue("$later", later in reached..<opened)
        open.cancel()
    }

    @Test
    fun liveAppendsAdvanceInBatchesAndLeaveHistoryPageable() = runBlocking {
        session(100)
        sync.catchUp("s")
        val open = scope.launch { sync.messages("s").collect {} }
        withTimeout(5_000) { sync.messages("s").first { it.size == 100 } }
        fun live(seq: Long) = store.insertLiveMessage("s", MessageRecord("s", seq, "m$seq", null, "{}", seq, seq))
        for (seq in 101L..400L) live(seq)
        assertEquals(1L, sync.messages("s").first().first().seq)
        live(401)
        assertEquals((202L..401L).toList(), sync.messages("s").first().map { it.seq })
        assertTrue(sync.loadOlder("s"))
        assertEquals(102L, sync.messages("s").first().first().seq)
        open.cancel()
    }

    /** A chat closed and reopened soon (the app was in the background) keeps how far back it was scrolled. */
    @Test
    fun aChatReopenedSoonKeepsItsPlaceAndALaterVisitStartsSmall() = runBlocking {
        val short = MessageSync(
            SyncApi(HappyHttp(OkHttpClient(), serverUrl = { server.url }, clientId = "android/test"), server.token),
            store, RecordDecoder(server.encryption), scope, Dispatchers.IO, prefetchPauseMs = 0, windowKeepMs = 300,
        )
        session(702)
        short.catchUp("s")
        short.prefetchOlder("s")
        assertTrue(short.loadOlder("s"))
        assertEquals(403L, short.messages("s").first().first().seq)
        assertEquals(403L, short.messages("s").first().first().seq)
        kotlinx.coroutines.delay(1_000)
        assertEquals(503L, short.messages("s").first().first().seq)
    }
}
