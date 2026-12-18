package com.slopus.happy.ui.home

import com.slopus.happy.data.HappyStore
import com.slopus.happy.data.MachineRecord
import com.slopus.happy.data.SessionRecord
import com.slopus.happy.model.GitStatus
import com.slopus.happy.model.Machine
import com.slopus.happy.model.Project
import com.slopus.happy.model.ProjectAvatar
import com.slopus.happy.model.Session
import com.slopus.happy.sync.MachinePresence
import com.slopus.happy.sync.SessionPresence
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map

/** Everything the home list is derived from: storage.ts sessions, machines and projects, presence applied. */
data class HomeSnapshot(
    val sessions: List<Session>,
    val machines: List<Machine>,
    val projects: Map<String, Project> = emptyMap(),
    /** The daemon's working-tree status by checkout ([com.slopus.happy.model.gitStatusKey]). */
    val gitStatuses: Map<String, GitStatus> = emptyMap(),
    /**
     * useIsDataReady: a computer is known, or the first sync has finished.
     * Until then no machines means "not read yet", not "link a computer".
     */
    val ready: Boolean = true,
    /** A sync has finished for this account, so its computers are all in; until then an empty or short list may still grow. */
    val machinesSynced: Boolean = true,
)

/**
 * The stored sessions and machines, re-read only when one of them changed
 * ([HappyStore.versions]), with the in-memory presence on top: online and
 * thinking come from [sessionPresence] and [machinePresence], never from the
 * stored `active` column. A record that didn't change keeps its parsed
 * object, so one chat's update doesn't re-parse every other. [synced] says
 * whether a sync has ever finished for this account.
 */
fun homeSnapshots(
    store: HappyStore,
    sessionPresence: Flow<Map<String, SessionPresence>>,
    machinePresence: Flow<Map<String, MachinePresence>>,
    synced: Flow<Boolean> = flowOf(true),
    projects: Flow<Map<String, Project>> = flowOf(emptyMap()),
    sessionAvatars: Flow<Map<String, ProjectAvatar>> = flowOf(emptyMap()),
    gitStatuses: Flow<Map<String, GitStatus>> = flowOf(emptyMap()),
    /** Each session's composer draft ([com.slopus.happy.sync.SessionComposer.mirrors]), for the rows' draft glyph. */
    drafts: Flow<Map<String, String>> = flowOf(emptyMap()),
    /**
     * Whether anyone can see home (the app in the foreground). While not,
     * the store is read again at most every [idleReadMs]: a chat streaming in
     * the background would otherwise re-derive home on every message.
     */
    visible: Flow<Boolean> = flowOf(true),
    idleReadMs: Long = IDLE_READ_MS,
    io: CoroutineDispatcher = Dispatchers.IO,
): Flow<HomeSnapshot> {
    val records = flow {
        val reader = RecordReader()
        store.versions
            .map { it.sessions to it.machines }
            .distinctUntilChanged()
            .conflate()
            .collect { (sessions, machines) ->
                emit(reader.read(store, sessions, machines))
                // Hidden: wait before reading again, but no longer than until home is seen.
                if (!visible.first()) withTimeoutOrNull(idleReadMs) { visible.first { it } }
            }
    }.flowOn(io)
    val withAvatars = combine(records, sessionAvatars, drafts.distinctUntilChanged()) { (sessions, machines), avatars, texts ->
        sessions.map { session ->
            val avatar = avatars[session.id]
            val draft = texts[session.id]
            if (avatar == null && draft == null) session else session.copy(avatar = avatar ?: session.avatar, draft = draft)
        } to machines
    }
    val catalogs = combine(projects, gitStatuses, ::Pair)
    return combine(withAvatars, sessionPresence, machinePresence, synced.distinctUntilChanged(), catalogs) { (sessions, machines), sessionLive, machineLive, wasSynced, (catalog, git) ->
        HomeSnapshot(
            sessions = sessions.map { session -> sessionLive[session.id]?.let(session::withPresence) ?: session },
            machines = machines.map { machine -> machineLive[machine.id]?.let(machine::withPresence) ?: machine },
            projects = catalog,
            gitStatuses = git,
            ready = wasSynced || machines.isNotEmpty(),
            machinesSynced = wasSynced,
        )
    }
}

fun Session.withPresence(presence: SessionPresence): Session =
    if (active == presence.active && activeAt == presence.activeAt && thinking == presence.thinking && thinkingAt == presence.thinkingAt) this
    else copy(active = presence.active, activeAt = presence.activeAt, thinking = presence.thinking, thinkingAt = presence.thinkingAt)

fun Machine.withPresence(presence: MachinePresence): Machine =
    if (active == presence.active && activeAt == presence.activeAt) this
    else copy(active = presence.active, activeAt = presence.activeAt)

/** While hidden, home re-reads the store at most this often. */
const val IDLE_READ_MS = 5_000L

/**
 * Home's copy of the stored sessions and machines. Sessions are read whole
 * once, then only the ones written since ([HappyStore.sessionWritesSince]):
 * every message moves its session's seq and time, and reading every
 * session's metadata and agent state for that was most of a busy account's
 * disk reads. Machines are read only when they changed.
 */
internal class RecordReader {
    private var sessions = emptyList<Pair<SessionRecord, Session>>()
    private var machines = emptyMap<String, Pair<MachineRecord, Machine>>()
    private var machineList = emptyList<Machine>()
    private var sessionMark: Long? = null
    private var sessionsVersion: Long? = null
    private var machinesVersion: Long? = null

    fun read(store: HappyStore, sessionsVersion: Long? = null, machinesVersion: Long? = null): Pair<List<Session>, List<Machine>> {
        if (sessionsVersion == null || sessionsVersion != this.sessionsVersion) {
            this.sessionsVersion = sessionsVersion
            readSessions(store)
        }
        if (machinesVersion == null || machinesVersion != this.machinesVersion) {
            this.machinesVersion = machinesVersion
            val nextMachines = store.machines().map { record ->
                machines[record.id]?.takeIf { it.first == record } ?: (record to Machine.from(record))
            }
            machines = nextMachines.associateBy { it.first.id }
            machineList = nextMachines.map { it.second }
        }
        return sessions.map { it.second } to machineList
    }

    private fun readSessions(store: HappyStore) {
        // Before the query: a write committed meanwhile is journaled after it and read next time.
        val writes = store.sessionWritesSince(sessionMark)
        sessionMark = writes.mark
        val known = sessions.associateBy { it.first.id }
        if (writes.everything) {
            sessions = store.sessions().map { record -> known[record.id]?.takeIf { it.first == record } ?: (record to Session.from(record)) }
            return
        }
        if (writes.values.isEmpty()) return
        val read = store.sessions(writes.values).associateBy { it.id }
        val merged = ArrayList<Pair<SessionRecord, Session>>(sessions.size + read.size)
        for (entry in sessions) {
            val id = entry.first.id
            if (id !in writes.values) {
                merged += entry
                continue
            }
            val record = read[id] ?: continue
            merged += if (entry.first == record) entry else record to Session.from(record)
        }
        for ((id, record) in read) if (id !in known) merged += record to Session.from(record)
        // As store.sessions() orders them: most recently updated first (stable, so ties keep their order).
        merged.sortByDescending { it.first.updatedAt }
        sessions = merged
    }
}
