package com.slopus.happy.sync

import com.slopus.happy.crypto.AccountEncryption
import com.slopus.happy.crypto.PayloadCipher
import com.slopus.happy.data.MachineRecord
import com.slopus.happy.data.MessageRecord
import com.slopus.happy.data.SessionRecord
import com.slopus.happy.data.StoredJson
import com.slopus.happy.model.SessionAvatarDescriptor
import com.slopus.happy.model.parseSessionAvatarRevision

/**
 * Turns the server's encrypted records into stored rows. Data keys arrive
 * wrapped to the account; unwrapping one is a public-key operation, so the
 * ciphers are kept by wrapped key (a live chat would otherwise unwrap once
 * per message).
 *
 * A record this device cannot read decodes to null: one from the retired
 * protocol (no data key), or one whose key or payload does not open. One bad
 * record must not stop the rest.
 */
class RecordDecoder(val encryption: AccountEncryption) {
    private class Unlocked(val dataKey: ByteArray, val cipher: PayloadCipher)

    private val unlocked = object : LinkedHashMap<String, Unlocked>(64, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Unlocked>) = size > MAX_CIPHERS
    }

    private fun unlock(wrappedDataKey: String): Unlocked? {
        synchronized(unlocked) { unlocked[wrappedDataKey]?.let { return it } }
        val dataKey = encryption.decryptDataEncryptionKey(wrappedDataKey) ?: return null
        // The cipher keeps its own copy: the key handed out by dataKey() can't change it.
        val entry = Unlocked(dataKey, encryption.dataKeyCipher(dataKey.copyOf()))
        synchronized(unlocked) { unlocked[wrappedDataKey] = entry }
        return entry
    }

    /** The cipher of a record's data key, or null if it does not unwrap. */
    fun cipher(wrappedDataKey: String): PayloadCipher? = unlock(wrappedDataKey)?.cipher

    /**
     * The unwrapped data key itself (a copy), for the places it must leave:
     * resume fallback (ops.ts) and a session avatar's blob key. Unwrapped
     * once per key, as [cipher] is.
     */
    fun dataKey(wrappedDataKey: String): ByteArray? = unlock(wrappedDataKey)?.dataKey?.copyOf()

    fun session(session: ApiSession): SessionRecord? {
        val wrapped = session.dataEncryptionKey ?: return null
        val cipher = cipher(wrapped) ?: return null
        val metadata = cipher.decryptFromBase64(session.metadata) ?: return null
        val agentState = session.agentState?.let { cipher.decryptFromBase64(it) ?: return null }
        return SessionRecord(
            id = session.id,
            seq = session.seq,
            createdAt = session.createdAt,
            updatedAt = session.updatedAt,
            active = session.active,
            activeAt = session.activeAt,
            metadataJson = metadata.toString(),
            metadataVersion = session.metadataVersion,
            agentStateJson = agentState?.let(StoredJson::encodeAgentState),
            agentStateVersion = session.agentStateVersion,
            wrappedDataKey = wrapped,
            projectId = session.projectId,
            avatarJson = SessionAvatarDescriptor.parse(session.avatar)?.toJson()?.toString(),
            avatarRevision = parseSessionAvatarRevision(session.avatarVersion),
        )
    }

    fun machine(machine: ApiMachine): MachineRecord? {
        val wrapped = machine.dataEncryptionKey ?: return null
        val cipher = cipher(wrapped) ?: return null
        val metadata = cipher.decryptFromBase64(machine.metadata) ?: return null
        val daemonState = machine.daemonState?.let { cipher.decryptFromBase64(it) ?: return null }
        return MachineRecord(
            id = machine.id,
            seq = machine.seq,
            createdAt = machine.createdAt,
            updatedAt = machine.updatedAt,
            active = machine.active,
            activeAt = machine.activeAt,
            metadataJson = metadata.toString(),
            metadataVersion = machine.metadataVersion,
            daemonStateJson = daemonState?.toString(),
            daemonStateVersion = machine.daemonStateVersion,
            wrappedDataKey = wrapped,
        )
    }

    /**
     * A message is stored even if it does not open, or is too big to keep
     * ([StoredJson]): content null, so the seq run stays whole. Its text is
     * stored as decrypted when it fits ([StoredJson.encodeText]); the chat
     * parses it when it reads it.
     */
    fun message(sessionId: String, message: ApiMessage, cipher: PayloadCipher) = MessageRecord(
        sessionId = sessionId,
        seq = message.seq,
        id = message.id,
        localId = message.localId,
        contentJson = message.content
            .takeIf { it.t == "encrypted" }
            ?.let { cipher.decryptTextFromBase64(it.c) }
            ?.let(StoredJson::encodeText),
        createdAt = message.createdAt,
        updatedAt = message.updatedAt,
    )

    private companion object {
        const val MAX_CIPHERS = 256
    }
}
