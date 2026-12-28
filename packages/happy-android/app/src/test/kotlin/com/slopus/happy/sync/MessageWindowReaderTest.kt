package com.slopus.happy.sync

import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.slopus.happy.data.HappyDatabase
import com.slopus.happy.data.HappyStore
import com.slopus.happy.data.MessageRecord
import com.slopus.happy.data.SessionRecord
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * An open chat follows its window by reading only what changed: new rows
 * after the last held, rows rewritten in place, rows a scroll back
 * uncovers. A deletion or another database reads it whole again. Whatever
 * the path, what it holds is what a whole read would return.
 */
@RunWith(AndroidJUnit4::class)
class MessageWindowReaderTest {
    private lateinit var database: HappyDatabase
    private lateinit var store: HappyStore

    @Before
    fun setUp() {
        database = HappyDatabase(ApplicationProvider.getApplicationContext(), name = null)
        store = HappyStore(database)
        store.upsertSessions(listOf(SessionRecord("s", 0, 0, 0, false, 0, "{}", 1, null, 0, "key", null)))
        store.applyNewestPage("s", (1L..50L).map(::message), hasOlder = false)
    }

    @After
    fun tearDown() = database.close()

    private fun message(seq: Long, text: String = "m$seq") =
        MessageRecord("s", seq, "id$seq", null, """{"text":"$text"}""", seq, seq)

    private fun whole(from: Long) = store.messagesFrom("s", from)

    @Test
    fun anAppendAfterTheWindowWasMeasuredWaitsForTheNextRead() {
        val reader = MessageWindowReader(store, "s")
        assertEquals((41L..48L).toList(), reader.read(41, throughSeq = 48)!!.map { it.seq })
        store.insertLiveMessage("s", message(51))
        assertEquals((41L..50L).toList(), reader.read(41, throughSeq = 50)!!.map { it.seq })
        assertEquals(whole(41), reader.read(41, throughSeq = 51))
    }

    @Test
    fun readsTheWindowOnceThenOnlyWhatChanged() {
        val reader = MessageWindowReader(store, "s")
        assertEquals(whole(31), reader.read(31))
        assertNull("nothing changed", reader.read(31))

        store.insertLiveMessage("s", message(51))
        val appended = reader.read(31)!!
        assertEquals(whole(31), appended)
        assertEquals(51L, appended.last().seq)

        // A row rewritten in place (a replayed message with new content).
        store.insertLiveMessage("s", message(40, "edited"))
        val edited = reader.read(31)!!
        assertEquals(whole(31), edited)
        assertEquals("""{"text":"edited"}""", edited.single { it.seq == 40L }.contentJson)
        // Rows that didn't change are the same objects: nothing re-read them.
        assertSame(appended.first(), edited.first())

        // A row rewritten before the window doesn't change it.
        store.insertLiveMessage("s", message(10, "outside"))
        assertNull(reader.read(31))
    }

    @Test
    fun scrollingBackAddsTheUncoveredRowsAndAWholeReadFollowsADeletion() {
        val reader = MessageWindowReader(store, "s")
        val newest = reader.read(41)!!
        val wider = reader.read(21)!!
        assertEquals(whole(21), wider)
        assertSame(newest.first(), wider.single { it.seq == 41L })

        store.deleteSessions(listOf("s"))
        assertEquals(emptyList<MessageRecord>(), reader.read(21))
    }

    @Test
    fun anotherDatabaseIsReadWhole() {
        val reader = MessageWindowReader(store, "s")
        reader.read(1)
        val other = HappyDatabase(ApplicationProvider.getApplicationContext(), name = null)
        try {
            store.use(other)
            store.upsertSessions(listOf(SessionRecord("s", 0, 0, 0, false, 0, "{}", 1, null, 0, "key", null)))
            store.applyNewestPage("s", listOf(message(1, "other")), hasOlder = false)
            val read = reader.read(1)!!
            assertEquals(listOf("""{"text":"other"}"""), read.map { it.contentJson })
        } finally {
            store.use(database)
            other.close()
        }
    }

    /** Many readers, many writers: whatever interleaving, the reader ends on what a whole read returns. */
    @Test
    fun endsOnAWholeReadWhileWritesRace() {
        val reader = MessageWindowReader(store, "s")
        reader.read(1)
        val writer = Thread {
            for (seq in 51L..150L) {
                store.insertLiveMessage("s", message(seq))
                if (seq % 3 == 0L) store.insertLiveMessage("s", message(seq - 1, "again$seq"))
            }
        }
        writer.start()
        var last: List<MessageRecord>? = null
        while (writer.isAlive) reader.read(1)?.let { last = it }
        writer.join()
        reader.read(1)?.let { last = it }
        assertEquals(whole(1), last)
        assertTrue(last!!.size == 150)
    }
}
