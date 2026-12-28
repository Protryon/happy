package com.slopus.happy.sync

import com.slopus.happy.net.HappyJson
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

class MessagePageReaderTest {
    private fun message(seq: Long, ciphertext: String = "text") =
        ApiMessage("m$seq", seq, "l$seq", ApiMessageContent("encrypted", ciphertext), 100, 101)

    private fun row(message: ApiMessage) = HappyJson.encodeToString(ApiMessage.serializer(), message)

    @Test
    fun fitsExactBytesInEitherOrderAndStopsBeforeReadingTheRest() {
        for (seqs in listOf(1L..3L, 3L downTo 1L)) {
            val rows = seqs.map { message(it, "一") }
            val two = rows.take(2).sumOf { row(it).encodeToByteArray().size.toLong() }
            val body = Buffer().writeUtf8("""{"hasMore":false,"messages":[""")
            rows.forEach { body.writeUtf8(row(it)).writeUtf8(",") }
            body.writeUtf8(row(message(4, "a".repeat(200_000)))).writeUtf8("]}")
            assertEquals(ApiMessagePage(rows.take(2), true), readMessagePage(body, two))
            assertTrue(body.size > 100_000)
        }
    }

    @Test
    fun leavesTheNextRowWholeWhenItOnlyPartlyFits() {
        val first = message(1)
        val next = message(2, "a".repeat(1000))
        val source = Buffer().writeUtf8("""{"messages":[${row(first)},${row(next)}]}""")
        assertEquals(ApiMessagePage(listOf(first), true), readMessagePage(source, maxBytes = 500))
    }

    @Test
    fun individuallyOversizedOutputKeepsItsIdentityAndDoesNotInventAnotherPage() {
        val big = message(860_095, "a".repeat(300_000))
        val envelope = big.copy(content = ApiMessageContent("oversized", ""))
        val only = Buffer().writeUtf8("""{"messages":[${row(big)}],"hasMore":false}""")
        assertEquals(ApiMessagePage(listOf(envelope), false), readMessagePage(only, maxBytes = 1024))
        val more = Buffer().writeUtf8("""{"messages":[${row(big)},${row(message(860_094))}]}""")
        assertEquals(ApiMessagePage(listOf(envelope), true), readMessagePage(more, maxBytes = 1024))
    }

    @Test
    fun preservesTheWireDefaultsUnknownFieldsAndServerPagingFlag() {
        val input = message(1).copy(localId = null)
        val withExtra = row(input).dropLast(1) + ""","localId":null,"extra":[{"x":"}"}]}"""
        val source = Buffer().writeUtf8("""{"moreInfo":{},"messages":[$withExtra],"hasMore":true}""")
        assertEquals(ApiMessagePage(listOf(input), true), readMessagePage(source))
        assertEquals(ApiMessagePage(emptyList()), readMessagePage(Buffer().writeUtf8("""{"messages":[]}""")))
    }

    @Test
    fun incompleteResponsesAreErrorsRatherThanTheEndOfHistory() {
        assertThrows(IOException::class.java) { readMessagePage(Buffer().writeUtf8("""{"hasMore":false}""")) }
        assertThrows(IOException::class.java) { readMessagePage(Buffer().writeUtf8("""{"messages":[{"id":"m1""")) }
    }
}
