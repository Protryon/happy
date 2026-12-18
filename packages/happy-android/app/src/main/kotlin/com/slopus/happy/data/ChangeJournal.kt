package com.slopus.happy.data

/**
 * What changed under [key] since a reader's [mark]: the [values] written
 * (message seqs, session ids), or [everything] when the journal can't say
 * (a reader's first read, a reset, or a reader so far behind that the
 * entries it needs were dropped). Read again from [mark] next time.
 */
data class StoreChanges<V>(val mark: Long, val values: Set<V>, val everything: Boolean)

/**
 * A short memory of which rows each committed transaction wrote, so a reader
 * of a big result (an open chat's window, home's sessions) re-reads only
 * those rows instead of the whole result on every change.
 *
 * [HappyStore] records a transaction's writes after it commits and before
 * its [HappyStore.versions] bump, so a reader that takes its changes before
 * querying never misses one: a write it can't see yet is journaled under a
 * later mark and wakes it again. Bounded per key ([keepEntries] transactions,
 * [keepValues] values); a reader behind that gets [StoreChanges.everything].
 */
internal class ChangeJournal<K, V>(
    private val keepEntries: Int = 32,
    private val keepValues: Int = 512,
) {
    private class Entry<V>(val mark: Long, val values: Set<V>)

    private class Log<V> {
        val entries = ArrayDeque<Entry<V>>()
        var values = 0
        /** Readers at or before this mark have missed something: they read everything. */
        var droppedThrough = 0L
    }

    private var mark = 0L
    /** Readers from before the last [resetAll] read everything. */
    private var epoch = 0L
    private val logs = HashMap<K, Log<V>>()

    /** One committed transaction: the values written per key; null for a key means "everything" (rows deleted). */
    @Synchronized
    fun record(changes: Map<K, Set<V>?>) {
        if (changes.isEmpty()) return
        mark++
        for ((key, values) in changes) {
            val log = logs.getOrPut(key) { Log() }
            if (values == null) {
                log.entries.clear()
                log.values = 0
                log.droppedThrough = mark
                continue
            }
            if (values.isEmpty()) continue
            log.entries.addLast(Entry(mark, values))
            log.values += values.size
            while (log.entries.size > keepEntries || (log.values > keepValues && log.entries.size > 1)) {
                val dropped = log.entries.removeFirst()
                log.values -= dropped.values.size
                log.droppedThrough = dropped.mark
            }
            if (log.values > keepValues) {
                // One transaction wrote more than a reader should merge: it reads everything.
                log.entries.clear()
                log.values = 0
                log.droppedThrough = mark
            }
        }
    }

    /** Every key changed in ways the journal can't list (another database, everything deleted). */
    @Synchronized
    fun resetAll() {
        mark++
        epoch = mark
        logs.clear()
    }

    /** What changed under [key] after [from]; everything when [from] is null. */
    @Synchronized
    fun since(key: K, from: Long?): StoreChanges<V> {
        if (from == null || from < epoch) return StoreChanges(mark, emptySet(), everything = true)
        val log = logs[key] ?: return StoreChanges(mark, emptySet(), everything = false)
        if (from < log.droppedThrough) return StoreChanges(mark, emptySet(), everything = true)
        val values = HashSet<V>()
        for (entry in log.entries) if (entry.mark > from) values += entry.values
        return StoreChanges(mark, values, everything = false)
    }
}
