package com.slopus.happy.sync

import com.slopus.happy.crypto.PayloadCipher
import com.slopus.happy.data.HappyStore
import com.slopus.happy.data.MessageHistory
import com.slopus.happy.data.MessageRecord
import com.slopus.happy.data.StoredJson
import com.slopus.happy.net.HttpStatusException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.flow.onCompletion
import kotlinx.coroutines.flow.onStart
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicReference

/**
 * One batch of a session's messages, oldest first, as stored (sync.ts
 * applyMessages' source). A [PRELOAD][StoredSource.PRELOAD] batch was
 * fetched before the chat opened; [OPENED][StoredSource.OPENED] carries no
 * messages and says the chat has since opened and caught up.
 */
data class StoredMessages(
    val sessionId: String,
    val messages: List<MessageRecord>,
    val source: StoredSource = StoredSource.SYNC,
)

enum class StoredSource { SYNC, PRELOAD, OPENED }

/** A chat's paging state (sync.ts sessionMessages: isLoaded, hasMoreOlder, isLoadingOlder). */
data class MessagePaging(val isLoaded: Boolean, val hasMoreOlder: Boolean, val isLoadingOlder: Boolean)

/**
 * A session's messages: the stored run and how it grows (sync.ts
 * fetchMessages, fetchInitialLatestPage, fetchForwardSince,
 * loadOlderMessages, fetchOlderMessagesInBackground).
 *
 * A first load or a large gap starts a run at the newest page. Live
 * messages and short catch-ups extend it forwards, older pages backwards.
 * A per-session lock serializes page requests. Live updates can arrive
 * during a request, so a jump rechecks the cursor in its write transaction.
 */
class MessageSync(
    private val api: SyncApi,
    private val store: HappyStore,
    private val decoder: RecordDecoder,
    private val scope: CoroutineScope,
    private val io: CoroutineDispatcher = Dispatchers.IO,
    private val prefetchPauseMs: Long = 250,
    private val windowKeepMs: Long = WINDOW_KEEP_MS,
    private val onSessionGone: (String) -> Unit = {},
) {
    private val locks = ConcurrentHashMap<String, Mutex>()
    private val syncs = ConcurrentHashMap<String, InvalidateSync>()
    private val prefetchAttempts = ConcurrentHashMap<String, Int>()
    private val prefetching = ConcurrentHashMap.newKeySet<String>()
    private val viewing = ConcurrentHashMap<String, Int>()
    private val preloadSlot = AtomicReference<Preload?>(null)
    private val preloaded = ConcurrentHashMap.newKeySet<String>()

    private val loadingOlderState = MutableStateFlow<Set<String>>(emptySet())

    // Keep a reader's place while scrolled back. At the live end, let a window
    // grow by a batch before advancing it: dropping one row on every append
    // would force ChatReduction to rebuild on every message. A page explicitly
    // loaded (including to fill a short screen) gets the same room to grow,
    // wherever the reader goes meanwhile. A chat scrolled back over once then
    // keeps more: of huge outputs, the opening window is only a few rows.
    private data class Window(val start: Long? = null, val following: Boolean = true, val keepThrough: Long = 0, val widened: Boolean = false) {
        val rows: Int get() = if (widened) WIDENED_SIZE else WINDOW_SIZE
        val bytes: Long get() = if (widened) WIDENED_BYTES else WINDOW_BYTES
    }
    private val windows = ConcurrentHashMap<String, MutableStateFlow<Window>>()

    private fun window(sessionId: String) = windows.computeIfAbsent(sessionId) { MutableStateFlow(Window()) }

    fun setFollowingLatest(sessionId: String, following: Boolean) {
        windows[sessionId]?.update {
            if (it.following == following) it else it.copy(following = following)
        }
    }

    private fun windowStart(
        sessionId: String,
        window: MutableStateFlow<Window>,
        history: MessageHistory? = store.messageHistory(sessionId),
        reader: MessageWindowReader? = null,
    ): Long? {
        if (history == null) return null
        val current = window.value
        val start = current.start
        if (start != null && start >= history.oldestSeq) {
            if (!current.following || history.newestSeq <= current.keepThrough) return start
            if (history.newestSeq - start < current.rows * 2) {
                // An old window can still be current after a burst of hundreds of
                // large outputs. Check lengths before copying them into Kotlin.
                // Normal live appends are small enough to check after the read.
                if (reader == null) return start
                val unread = history.newestSeq - maxOf(start - 1, reader.newestSeq ?: 0)
                if (unread * StoredJson.MAX_READ_BYTES <= current.bytes) return start
                val fits = store.windowStartSeq(sessionId, current.rows * 2, current.bytes * 2, beforeSeq = history.newestSeq + 1)
                if (fits == null || fits <= start) return start
            }
        }
        return moveToLatest(sessionId, window, current, history.newestSeq)
    }

    private fun moveToLatest(sessionId: String, window: MutableStateFlow<Window>, current: Window, through: Long): Long? {
        val newest = store.windowStartSeq(sessionId, current.rows, current.bytes, beforeSeq = through + 1)
        window.compareAndSet(current, current.copy(start = newest, keepThrough = 0))
        return window.value.start
    }

    private val storedEvents = MutableSharedFlow<StoredMessages>(
        extraBufferCapacity = 64,
        onBufferOverflow = BufferOverflow.DROP_OLDEST,
    )

    /**
     * Each batch of new messages as it is stored (sync.ts applyMessages with
     * source 'sync'): the newest page, a forward page, a live message. Older
     * history is not news and is not reported.
     */
    val stored: SharedFlow<StoredMessages> = storedEvents.asSharedFlow()

    /**
     * A batch was stored, here or by LiveUpdates' fast path. Pages arrive
     * newest first; the batch is reported oldest first, since a plan mode
     * entered and then left must not read as entered.
     */
    fun noteStored(sessionId: String, messages: List<MessageRecord>, source: StoredSource = StoredSource.SYNC) {
        if (messages.isNotEmpty()) storedEvents.tryEmit(StoredMessages(sessionId, messages.sortedBy { it.seq }, source))
    }

    /** Sessions loading an older page right now. */
    val loadingOlder: StateFlow<Set<String>> = loadingOlderState.asStateFlow()

    /**
     * A session's stored messages, oldest first, followed as they change:
     * the window is read once, then only the rows written since
     * ([MessageWindowReader]). Collecting it opens the chat: its newest
     * messages are fetched, then a few older pages in the background.
     */
    fun messages(sessionId: String): Flow<List<MessageRecord>> {
        val window = window(sessionId)
        return flow {
            val reader = MessageWindowReader(store, sessionId)
            emitAll(
                combine(store.messageChanges(sessionId), window) { _, _ -> store.messageHistory(sessionId) }
                    .mapNotNull { history ->
                        val start = windowStart(sessionId, window, history, reader)
                        // A page committed during the measurement belongs to the next read.
                        val through = history?.newestSeq ?: 0L
                        val rows = reader.read(start, through) ?: return@mapNotNull null
                        val current = window.value
                        // Large tool outputs can exhaust the budget before the row limit.
                        // String length is a cheap lower bound on the UTF-8 byte count.
                        if (current.following && current.start == start && rows.isNotEmpty() &&
                            rows.last().seq > current.keepThrough &&
                            rows.sumOf { it.contentJson?.length?.toLong() ?: 0L } > current.bytes * 2
                        ) {
                            reader.read(moveToLatest(sessionId, window, current, through), through) ?: rows
                        } else rows
                    },
            )
        }
            .distinctUntilChanged()
            .onStart {
                viewing.merge(sessionId, 1, Int::plus)
                onSessionVisible(sessionId)
            }
            .onCompletion {
                val closed = viewing.compute(sessionId) { _, count -> if (count == null || count <= 1) null else count - 1 } == null
                if (closed) {
                    scope.launch {
                        delay(windowKeepMs)
                        if (!viewing.containsKey(sessionId)) windows.remove(sessionId, window)
                    }
                }
            }
            .flowOn(io)
            // Coalesce snapshots at the dispatcher boundary, never individual writes.
            .conflate()
    }

    fun paging(sessionId: String): Flow<MessagePaging> = combine(
        window(sessionId).let { window ->
            combine(store.messageChanges(sessionId), window) { _, _ ->
                val history = store.messageHistory(sessionId)
                // The server having more already answers hasMoreOlder: no need to look for stored rows.
                val older = history?.hasOlder != true &&
                    windowStart(sessionId, window, history)?.let { store.hasMessagesBefore(sessionId, it) } == true
                history to older
            }.distinctUntilChanged()
        },
        loadingOlderState.map { sessionId in it },
    ) { (history, storedBeyond), loading ->
        MessagePaging(
            isLoaded = history?.isLoaded == true,
            // Older messages already stored count: the window widens over them first.
            hasMoreOlder = storedBeyond || history?.hasOlder == true,
            isLoadingOlder = loading,
        )
    }.distinctUntilChanged().flowOn(io)

    /** The user opened the chat (sync.ts onSessionVisible): catch up, then fill in history. */
    fun onSessionVisible(sessionId: String) {
        // The chat's catch-up now waits on a touch's page: another touch must not cancel it.
        preloadSlot.getAndUpdate { if (it?.sessionId == sessionId) null else it }
        scope.launch {
            invalidateAndAwait(sessionId)
            if (preloaded.remove(sessionId)) storedEvents.tryEmit(StoredMessages(sessionId, emptyList(), StoredSource.OPENED))
            prefetchOlder(sessionId)
        }
    }

    /**
     * A finger landed on the session's row (sync.ts preloadSession,
     * sessionMessagePreloader.ts): its newest page starts loading so the chat
     * opens on messages. One page, one session at a time; a touch on another
     * row cancels it, and nothing happens for a chat already open, already
     * loading or already stored. No retry: the chat's own catch-up covers a
     * failure. Nothing here marks a visit, reads, or fetches older history.
     */
    fun preload(sessionId: String) {
        if (viewing.containsKey(sessionId)) return
        val current = preloadSlot.get()
        if (current?.sessionId == sessionId) return
        val job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                preloadNewestPage(sessionId)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
            }
        }
        val next = Preload(sessionId, job)
        if (!preloadSlot.compareAndSet(current, next)) {
            job.cancel()
            return
        }
        current?.job?.cancel()
        job.invokeOnCompletion { preloadSlot.compareAndSet(next, null) }
        job.start()
    }

    private suspend fun preloadNewestPage(sessionId: String) = lock(sessionId).withLock {
        withContext(io) {
            // Rechecked inside the lock: the chat's catch-up or an earlier touch may have stored it meanwhile.
            val session = store.session(sessionId) ?: return@withContext
            if (store.messageHistory(sessionId)?.isLoaded != false) return@withContext
            val cipher = decoder.cipher(session.wrappedDataKey) ?: return@withContext
            val page = api.messagesBefore(sessionId, SEQ_BACKWARD_INITIAL_SENTINEL, PAGE_SIZE)
            val newest = page.messages.map { decoder.message(sessionId, it, cipher) }
            // A page for a row touched since, or a session deleted while it decrypted, is dropped.
            ensureActive()
            if (store.session(sessionId) == null) return@withContext
            store.applyNewestPage(sessionId, newest, page.hasMore)
            preloaded.add(sessionId)
            noteStored(sessionId, newest, StoredSource.PRELOAD)
        }
    }

    /** Asks for a catch-up of one session; requests made while one runs collapse into one more. */
    fun invalidate(sessionId: String) = sync(sessionId).invalidate()

    suspend fun invalidateAndAwait(sessionId: String) = sync(sessionId).invalidateAndAwait()

    /** Catch-ups for the open chats: after a reconnect or a return to the foreground they missed what was said meanwhile. */
    fun invalidateViewing() = viewing.keys.forEach(::invalidate)

    /**
     * The chats open right now (sync.ts currentViewingSessionId). Iterate:
     * toSet's singleton fast path can race with the last collector closing
     * between reading the map size and asking its iterator for that key.
     */
    fun viewingSessionIds(): Set<String> = viewing.keys.toCollection(LinkedHashSet())

    /** The server deleted what came before [beforeSeq]. Waits for a page being fetched, which may still hold some of it. */
    fun truncated(sessionId: String, beforeSeq: Long) {
        scope.launch { lock(sessionId).withLock { withContext(io) { store.truncateMessages(sessionId, beforeSeq) } } }
    }

    /** The session is gone: drop its in-memory state. */
    fun forget(sessionId: String) {
        preloadSlot.get()?.takeIf { it.sessionId == sessionId }?.let { if (preloadSlot.compareAndSet(it, null)) it.job.cancel() }
        preloaded.remove(sessionId)
        syncs.remove(sessionId)?.cancel()
        prefetchAttempts.remove(sessionId)
        locks.remove(sessionId)
    }

    private fun sync(sessionId: String): InvalidateSync =
        syncs.computeIfAbsent(sessionId) { InvalidateSync(scope) { catchUp(sessionId) } }

    /**
     * Small gaps fill forwards. After a long absence, go straight to the
     * newest page and leave the gap for older paging when possible.
     */
    suspend fun catchUp(sessionId: String) = lock(sessionId).withLock {
        withContext(io) {
            val session = store.session(sessionId) ?: return@withContext
            val cipher = decoder.cipher(session.wrappedDataKey) ?: throw IOException("Session encryption not ready for $sessionId")
            try {
                val history = store.messageHistory(sessionId) ?: return@withContext
                if (!history.isLoaded) {
                    val page = api.messagesBefore(sessionId, SEQ_BACKWARD_INITIAL_SENTINEL, PAGE_SIZE)
                    val newest = page.messages.map { decoder.message(sessionId, it, cipher) }
                    store.applyNewestPage(sessionId, newest, page.hasMore)
                    noteStored(sessionId, newest)
                    if (store.messagesSeq(sessionId) >= session.seq) return@withContext
                }
                var afterSeq = store.messagesSeq(sessionId)
                val largeGap = session.seq - afterSeq > FORWARD_PAGE_SIZE
                if (largeGap && catchUpFromNewest(sessionId, session.seq, cipher)) return@withContext
                val probeAt = afterSeq + FORWARD_PAGE_SIZE
                while (true) {
                    val page = api.messagesAfter(sessionId, afterSeq, FORWARD_PAGE_SIZE)
                    val maxSeq = page.messages.maxOfOrNull { it.seq } ?: afterSeq
                    // Probe a stale listing once, when the gap crosses 500 seqs.
                    // Byte-limited pages can report hasMore much earlier.
                    if (!largeGap && page.hasMore && afterSeq < probeAt && maxSeq >= probeAt &&
                        catchUpFromNewest(sessionId, maxOf(session.seq, maxSeq), cipher)
                    ) return@withContext
                    val forward = page.messages.map { decoder.message(sessionId, it, cipher) }
                    store.insertMessages(sessionId, forward)
                    noteStored(sessionId, forward)
                    // A page that does not move the cursor would be fetched forever.
                    if (!page.hasMore || maxSeq <= afterSeq) break
                    afterSeq = maxSeq
                }
                // Everything up to the seq the listing reported is here now,
                // even if some of those seqs had no message to return.
                store.markMessagesSynced(sessionId, session.seq)
            } catch (e: HttpStatusException) {
                if (e.status != 404) throw e
                store.deleteSessions(listOf(sessionId))
                onSessionGone(sessionId)
            }
        }
    }

    /**
     * Avoid downloading and reducing every missed event before the phone
     * can show live messages. Never skip a possible outbox echo or move a
     * reader who scrolled back. Recheck both after the network round trip.
     */
    private suspend fun catchUpFromNewest(sessionId: String, target: Long, cipher: PayloadCipher): Boolean {
        fun canMove() = windows[sessionId]?.value?.following != false && !store.hasOutbox(sessionId)
        if (!canMove()) return false
        val page = api.messagesBefore(sessionId, SEQ_BACKWARD_INITIAL_SENTINEL, PAGE_SIZE)
        val oldest = page.messages.minOfOrNull { it.seq } ?: return false
        if (!page.hasMore || page.messages.maxOf { it.seq } < target) return false
        val newest = page.messages.map { decoder.message(sessionId, it, cipher) }
        val moved = store.transaction {
            val now = store.messageHistory(sessionId) ?: return@transaction false
            if (oldest <= now.newestSeq + 1 || !canMove()) return@transaction false
            store.applyNewestPage(sessionId, newest, hasOlder = true)
            true
        }
        if (moved) noteStored(sessionId, newest)
        return moved
    }

    /**
     * Shows one page more of the chat's history (scrolling back): stored
     * messages beyond the window first, then a page from the server. True
     * only when the chat gained messages: a caller paging automatically
     * continues on true and stops on false.
     */
    suspend fun loadOlder(sessionId: String): Boolean {
        val window = window(sessionId)
        fun widen(): Boolean {
            val start = windowStart(sessionId, window) ?: return false
            val earlier = store.windowStartSeq(sessionId, PAGE_SIZE, PAGE_BYTES, beforeSeq = start) ?: return false
            val history = store.messageHistory(sessionId) ?: return false
            if (earlier < history.oldestSeq) return false
            window.update { it.copy(start = earlier, keepThrough = history.newestSeq + WINDOW_SIZE, widened = true) }
            return true
        }
        if (withContext(io) { widen() }) return true
        if (fetchOlderPage(sessionId) == 0) return false
        return withContext(io) { widen() }
    }

    /**
     * One page of history before the stored run, stored without widening any
     * window: the count of messages it added (1 for stored ones it reached,
     * without a request). No-op (0) while a load is in flight or when history
     * is complete.
     */
    private suspend fun fetchOlderPage(sessionId: String): Int {
        // What an earlier visit stored is never downloaded again.
        if (withContext(io) { store.joinStoredOlder(sessionId) }) return 1
        val history = withContext(io) { store.messageHistory(sessionId) } ?: return 0
        if (!history.isLoaded || history.oldestSeq <= 1 || !history.hasOlder) return 0
        if (!markLoading(sessionId)) return 0
        try {
            return lock(sessionId).withLock {
                withContext(io) {
                    val session = store.session(sessionId) ?: return@withContext 0
                    // Thrown, not skipped: a silent no-op would leave hasMoreOlder
                    // set with nothing changed, and automatic paging would ask again.
                    val cipher = decoder.cipher(session.wrappedDataKey)
                        ?: throw IOException("Session encryption not ready for $sessionId")
                    val current = store.messageHistory(sessionId) ?: return@withContext 0
                    if (!current.isLoaded || current.oldestSeq <= 1 || !current.hasOlder) return@withContext 0
                    val page = api.messagesBefore(sessionId, current.oldestSeq, PAGE_SIZE)
                    val older = page.messages.map { decoder.message(sessionId, it, cipher) }
                    val moved = store.applyOlderPage(
                        sessionId,
                        beforeSeq = current.oldestSeq,
                        messages = older,
                        hasMore = page.hasMore,
                    )
                    if (moved) older.size.coerceAtLeast(1) else 0
                }
            }
        } finally {
            loadingOlderState.update { it - sessionId }
        }
    }

    /**
     * After a visit, history fills in without the user scrolling: up to
     * [MAX_PREFETCH_ATTEMPTS] pages per session per sign-in, failures
     * included, so repeated visits cannot restart unlimited speculative work,
     * and none once [PREFETCH_ENOUGH] are stored, however often the app starts.
     * Scrolling back still loads further on demand.
     */
    suspend fun prefetchOlder(sessionId: String) {
        if (!prefetching.add(sessionId)) return
        try {
            while ((prefetchAttempts[sessionId] ?: 0) < MAX_PREFETCH_ATTEMPTS) {
                val history = withContext(io) { store.messageHistory(sessionId) }
                if (history?.isLoaded == true && history.newestSeq - history.oldestSeq + 1 >= PREFETCH_ENOUGH) return
                prefetchAttempts.merge(sessionId, 1, Int::plus)
                // Stored, not shown: the open chat's window stays as it is.
                val advanced = try {
                    fetchOlderPage(sessionId) > 0
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    return
                }
                if (!advanced) return
                delay(prefetchPauseMs)
            }
        } finally {
            prefetching.remove(sessionId)
        }
    }

    private fun markLoading(sessionId: String): Boolean {
        while (true) {
            val before = loadingOlderState.value
            if (sessionId in before) return false
            if (loadingOlderState.compareAndSet(before, before + sessionId)) return true
        }
    }

    private fun lock(sessionId: String): Mutex = locks.computeIfAbsent(sessionId) { Mutex() }

    private class Preload(val sessionId: String, val job: Job)

    companion object {
        /** `before_seq` of a first backward fetch: above any seq (the server's seq is a Postgres int4). */
        const val SEQ_BACKWARD_INITIAL_SENTINEL = 2_147_483_647L
        const val PAGE_SIZE = 100
        const val FORWARD_PAGE_SIZE = 500
        const val MAX_PREFETCH_ATTEMPTS = 5
        /** The newest page and [MAX_PREFETCH_ATTEMPTS] older ones. */
        const val PREFETCH_ENOUGH = PAGE_SIZE * (MAX_PREFETCH_ATTEMPTS + 1)
        /** Newest stored messages an open chat shows before the user scrolls back. */
        const val WINDOW_SIZE = 200
        /**
         * The most stored JSON an open chat starts with. A message can be up
         * to StoredJson.MAX_BYTES, so 200 of them could be 100 MB of text
         * before it is parsed; a chat of huge tool outputs opens on fewer.
         */
        const val WINDOW_BYTES = 4L * 1024 * 1024
        /** What a chat keeps of its newest messages once the user has scrolled back in it. */
        const val WIDENED_SIZE = 600
        const val WIDENED_BYTES = 8L * 1024 * 1024
        /** The most stored JSON one scroll back adds to an open chat. */
        const val PAGE_BYTES = 2L * 1024 * 1024
        /** How long a closed chat keeps how far back it was scrolled. */
        const val WINDOW_KEEP_MS = 5 * 60_000L
    }
}

/**
 * One collector's copy of an open chat's window. The first read, and any
 * read after the start moved later or the journal lost track (a deletion,
 * another database), reads the window whole; otherwise only what is new: the
 * rows after the last one held, the rows written in place since the last
 * read ([HappyStore.messageWritesSince]), and, when the start moved earlier
 * (scrolling back), the rows between the new start and the old. Returns the
 * window when it changed, null when it didn't. Not thread-safe: one flow
 * drives it.
 */
internal class MessageWindowReader(private val store: HappyStore, private val sessionId: String) {
    private var start: Long? = null
    private var mark: Long? = null
    private var rows = ArrayList<MessageRecord>()
    private var emitted = false

    val newestSeq: Long? get() = rows.lastOrNull()?.seq

    fun read(windowStart: Long?, throughSeq: Long = Long.MAX_VALUE): List<MessageRecord>? {
        // Before any query: a write committed while this reads is journaled after it.
        val writes = store.messageWritesSince(sessionId, mark)
        mark = writes.mark
        if (windowStart == null) {
            val changed = !emitted || rows.isNotEmpty()
            start = null
            mark = null
            rows = ArrayList()
            emitted = true
            return if (changed) emptyList() else null
        }
        val previous = start
        if (writes.everything || previous == null || windowStart > previous) {
            rows = ArrayList(store.messagesFrom(sessionId, windowStart, throughSeq))
            start = windowStart
            emitted = true
            return rows.toList()
        }
        var changed = !emitted
        emitted = true
        val lastSeq = rows.lastOrNull()?.seq ?: (previous - 1)
        // Rows before the old start are read whole below; only the held ones can have been rewritten.
        val edited = writes.values.filter { it in previous..lastSeq }
        if (windowStart < previous) {
            val older = store.messagesBetween(sessionId, windowStart, previous)
            rows.addAll(0, older)
            start = windowStart
            if (older.isNotEmpty()) changed = true
        }
        if (edited.isNotEmpty()) {
            for (row in store.messagesAt(sessionId, edited)) {
                val at = rows.binarySearch { it.seq.compareTo(row.seq) }
                if (at >= 0) {
                    if (rows[at] != row) {
                        rows[at] = row
                        changed = true
                    }
                } else {
                    rows.add(-(at + 1), row)
                    changed = true
                }
            }
        }
        val newer = store.messagesFrom(sessionId, lastSeq + 1, throughSeq)
        if (newer.isNotEmpty()) {
            rows.addAll(newer)
            changed = true
        }
        return if (changed) rows.toList() else null
    }
}
