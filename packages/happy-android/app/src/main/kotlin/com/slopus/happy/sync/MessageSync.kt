package com.slopus.happy.sync

import com.slopus.happy.data.HappyStore
import com.slopus.happy.data.MessageRecord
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
 * A session with nothing stored starts from its newest page; from then on
 * the run grows forwards (live messages, catch-up after a gap or reconnect)
 * and backwards on demand. One lock per session orders all of it, so a
 * page and a live message never interleave their writes.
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

    /**
     * Where each open chat's messages start (a seq; null until something is
     * stored). Reading, and re-reading on every change, a long session's
     * whole history made it slower to open and to follow the longer it ran.
     * The start is fixed while the chat is open, so new messages add to the
     * end without pushing older ones out under a reader; scrolling back
     * moves it earlier, over stored messages before anything is fetched.
     * Kept [WINDOW_KEEP_MS] after the last screen on the session closes (the
     * app going to the background stops its collection too, and a reader
     * coming back keeps their place), then dropped, so a later visit starts
     * from the newest [WINDOW_SIZE] (at most [WINDOW_BYTES]) again.
     */
    private val windows = ConcurrentHashMap<String, MutableStateFlow<Long?>>()

    private fun window(sessionId: String): MutableStateFlow<Long?> =
        windows.computeIfAbsent(sessionId) { MutableStateFlow(null) }

    /** The chat's start, fixed now from the newest [WINDOW_SIZE] when nothing set it yet. */
    private fun windowStart(sessionId: String, window: MutableStateFlow<Long?> = window(sessionId)): Long? {
        window.value?.let { return it }
        val start = store.windowStartSeq(sessionId, WINDOW_SIZE, WINDOW_BYTES) ?: return null
        window.compareAndSet(null, start)
        return window.value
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
                combine(store.messageChanges(sessionId), window) { _, _ -> windowStart(sessionId, window) }
                    .mapNotNull(reader::read),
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
    }

    fun paging(sessionId: String): Flow<MessagePaging> = combine(
        window(sessionId).let { window ->
            combine(store.messageChanges(sessionId), window) { _, _ ->
                val history = store.messageHistory(sessionId)
                // The server having more already answers hasMoreOlder: no need to look for stored rows.
                history to (history?.hasOlder != true && windowStart(sessionId, window)?.let { store.hasMessagesBefore(sessionId, it) } == true)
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
     * Brings the stored run up to the server's newest message: the newest
     * page if nothing is stored, then everything after the run's end.
     */
    suspend fun catchUp(sessionId: String) = lock(sessionId).withLock {
        withContext(io) {
            val session = store.session(sessionId) ?: return@withContext
            val cipher = decoder.cipher(session.wrappedDataKey) ?: throw IOException("Session encryption not ready for $sessionId")
            try {
                if (store.messageHistory(sessionId)?.isLoaded == false) {
                    val page = api.messagesBefore(sessionId, SEQ_BACKWARD_INITIAL_SENTINEL, PAGE_SIZE)
                    val newest = page.messages.map { decoder.message(sessionId, it, cipher) }
                    store.applyNewestPage(sessionId, newest, page.hasMore)
                    noteStored(sessionId, newest)
                    if (store.messagesSeq(sessionId) >= session.seq) return@withContext
                }
                var afterSeq = store.messagesSeq(sessionId)
                while (true) {
                    val page = api.messagesAfter(sessionId, afterSeq, FORWARD_PAGE_SIZE)
                    val forward = page.messages.map { decoder.message(sessionId, it, cipher) }
                    store.insertMessages(sessionId, forward)
                    noteStored(sessionId, forward)
                    val maxSeq = page.messages.maxOfOrNull { it.seq } ?: afterSeq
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
     * Shows one page more of the chat's history (scrolling back): stored
     * messages beyond the window first, then a page from the server. True
     * only when the chat gained messages: a caller paging automatically
     * continues on true and stops on false.
     */
    suspend fun loadOlder(sessionId: String): Boolean {
        val window = window(sessionId)
        val earlier = withContext(io) {
            windowStart(sessionId, window)?.let { start -> store.windowStartSeq(sessionId, PAGE_SIZE, PAGE_BYTES, beforeSeq = start) }
        }
        if (earlier != null) {
            window.value = earlier
            return true
        }
        if (fetchOlderPage(sessionId) == 0) return false
        // The page just stored is the oldest there is: the chat now starts at it.
        withContext(io) { store.messageHistory(sessionId) }?.let { window.value = it.oldestSeq }
        return true
    }

    /**
     * One page of history before the stored run, stored without widening any
     * window: the count of messages it added. No-op (0) while a load is in
     * flight or when history is complete.
     */
    private suspend fun fetchOlderPage(sessionId: String): Int {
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
     * included, so repeated visits cannot restart unlimited speculative work.
     * Scrolling back still loads further on demand.
     */
    suspend fun prefetchOlder(sessionId: String) {
        if (!prefetching.add(sessionId)) return
        try {
            while ((prefetchAttempts[sessionId] ?: 0) < MAX_PREFETCH_ATTEMPTS) {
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
        /** Newest stored messages an open chat shows before the user scrolls back. */
        const val WINDOW_SIZE = 200
        /**
         * The most stored JSON an open chat starts with. A message can be up
         * to StoredJson.MAX_BYTES, so 200 of them could be 100 MB of text
         * before it is parsed; a chat of huge tool outputs opens on fewer.
         */
        const val WINDOW_BYTES = 4L * 1024 * 1024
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

    fun read(windowStart: Long?): List<MessageRecord>? {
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
            rows = ArrayList(store.messagesFrom(sessionId, windowStart))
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
        val newer = store.messagesFrom(sessionId, lastSeq + 1)
        if (newer.isNotEmpty()) {
            rows.addAll(newer)
            changed = true
        }
        return if (changed) rows.toList() else null
    }
}
