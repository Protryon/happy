package com.slopus.happy.ui.home

import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.slopus.happy.data.HappyDatabase
import com.slopus.happy.data.HappyStore
import com.slopus.happy.data.MessageRecord
import com.slopus.happy.data.SessionRecord
import com.slopus.happy.model.Session
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Home re-reads only the sessions written since its last read: a message
 * moves one session's seq and time, and every other session keeps its
 * parsed object without its row being read. The list is always what a
 * whole read gives, newest first.
 */
@RunWith(AndroidJUnit4::class)
class HomeRecordReaderTest {
    private lateinit var database: HappyDatabase
    private lateinit var store: HappyStore

    @Before
    fun setUp() {
        database = HappyDatabase(ApplicationProvider.getApplicationContext(), name = null)
        store = HappyStore(database)
        store.upsertSessions((1..20).map { session("s$it", updatedAt = it.toLong()) })
    }

    @After
    fun tearDown() = database.close()

    private fun session(id: String, updatedAt: Long) =
        SessionRecord(id, 0, 0, updatedAt, false, 0, """{"path":"/repo/$id"}""", 1, null, 0, "key", null)

    private fun whole() = store.sessions().map { it.id }

    private fun read(reader: RecordReader): List<Session> {
        val versions = store.versions.value
        return reader.read(store, versions.sessions, versions.machines).first
    }

    @Test
    fun aMessageReReadsItsSessionOnlyAndMovesItFirst() {
        store.applyNewestPage("s5", emptyList(), hasOlder = false)
        val reader = RecordReader()
        val before = read(reader)
        assertEquals(whole(), before.map { it.id })

        store.insertLiveMessage("s5", MessageRecord("s5", 1, "m1", null, "{}", 100, 100))
        val after = read(reader)
        assertEquals(whole(), after.map { it.id })
        assertEquals("s5", after.first().id)
        assertNotSame(before.single { it.id == "s5" }, after.first())
        // Every other session is the object it was: not read, not parsed again.
        for (session in after.drop(1)) assertSame(before.single { it.id == session.id }, session)
    }

    @Test
    fun newAndDeletedSessionsAndAnotherDatabase() {
        val reader = RecordReader()
        read(reader)
        store.upsertSessions(listOf(session("new", updatedAt = 50)))
        store.deleteSessions(listOf("s3"))
        val read = read(reader)
        assertEquals(whole(), read.map { it.id })
        assertEquals("new", read.first().id)

        val other = HappyDatabase(ApplicationProvider.getApplicationContext(), name = null)
        try {
            store.use(other)
            store.upsertSessions(listOf(session("elsewhere", updatedAt = 1)))
            assertEquals(listOf("elsewhere"), read(reader).map { it.id })
        } finally {
            store.use(database)
            other.close()
        }
    }

    @Test
    fun nothingWrittenReadsNothing() {
        val reader = RecordReader()
        val first = read(reader)
        // A change elsewhere (machines) leaves the sessions as they were.
        val again = reader.read(store, store.versions.value.sessions, store.versions.value.machines + 1).first
        assertEquals(first, again)
        for ((a, b) in first.zip(again)) assertSame(a, b)
    }
}
