package com.slopus.happy.sync

import com.slopus.happy.net.HappyJson
import com.squareup.moshi.JsonReader
import com.squareup.moshi.JsonWriter
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.json.decodeFromStream
import okio.Buffer
import okio.BufferedSource
import okio.blackholeSink
import java.io.IOException

// The relay limits rows, not bytes. Even one page can be much larger than the
// heap. Budget the uncompressed wire JSON before allocating base64 strings.
internal const val MESSAGE_PAGE_BYTES = 8L * 1024 * 1024

/**
 * Read a prefix in the server's order. Both directions use exclusive seq
 * cursors, so the next request starts with the first row we couldn't fit.
 * Moshi frames one value at a time, leaving the wire schema to HappyJson.
 */
@OptIn(ExperimentalSerializationApi::class)
internal fun readMessagePage(source: BufferedSource, maxBytes: Long = MESSAGE_PAGE_BYTES): ApiMessagePage {
    val reader = JsonReader.of(source)
    val messages = mutableListOf<ApiMessage>()
    var remaining = maxBytes
    var hasMore = false
    var foundMessages = false
    reader.beginObject()
    while (reader.hasNext()) {
        when (reader.nextName()) {
            "messages" -> {
                reader.beginArray()
                foundMessages = true
                while (reader.hasNext()) {
                    if (remaining == 0L) return ApiMessagePage(messages, hasMore = true)
                    val row = reader.nextSource()
                    if (row.request(remaining + 1)) {
                        if (messages.isNotEmpty()) return ApiMessagePage(messages, hasMore = true)
                        // A single enormous output must not wedge the cursor forever.
                        messages.add(readOversizedMessage(row))
                        remaining = 0
                    } else {
                        remaining -= row.buffer.size
                        messages.add(HappyJson.decodeFromStream(ApiMessage.serializer(), row.inputStream()))
                    }
                }
                reader.endArray()
            }
            "hasMore" -> hasMore = reader.nextBoolean()
            else -> reader.discardValue()
        }
    }
    reader.endObject()
    if (!foundMessages || reader.peek() != JsonReader.Token.END_DOCUMENT) throw IOException("Invalid message page")
    return ApiMessagePage(messages, hasMore)
}

// skipValue can buffer an entire unbroken string while looking for its
// closing quote. Drain the raw value in segments, even for a giant blob.
private fun JsonReader.discardValue() {
    nextSource().readAll(blackholeSink())
}

/**
 * Stream past an individually oversized ciphertext. Keep the seq and echo
 * metadata so RecordDecoder can store the same null-content row as for an
 * unreadable message. No change to the original on the relay.
 */
private fun readOversizedMessage(source: BufferedSource): ApiMessage {
    val reader = JsonReader.of(source)
    val envelope = Buffer()
    val writer = JsonWriter.of(envelope)
    reader.beginObject()
    writer.beginObject()
    while (reader.hasNext()) {
        when (val name = reader.nextName()) {
            "id", "seq", "localId", "createdAt", "updatedAt" -> {
                val value = reader.nextSource()
                if (value.request(64 * 1024L)) throw IOException("Oversized message metadata")
                writer.name(name).value(value)
            }
            "content" -> {
                reader.discardValue()
                writer.name(name).beginObject().name("t").value("oversized").name("c").value("").endObject()
            }
            else -> reader.discardValue()
        }
    }
    reader.endObject()
    writer.endObject()
    return HappyJson.decodeFromString(ApiMessage.serializer(), envelope.readUtf8())
}
