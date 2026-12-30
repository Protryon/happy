package com.slopus.happy.model

import androidx.compose.runtime.Immutable

/** One of a session's links (`metadata.agentLinks`): another session whose agent it may message. */
@Immutable
data class LinkedAgent(
    val id: String,
    val sessionId: String,
    /** What the other session was when it was linked, for when it isn't here. */
    val name: String? = null,
    val flavor: String? = null,
    val host: String? = null,
) {
    companion object {
        const val METADATA_KEY = "agentLinks"

        private val read: FieldReader<LinkedAgent> = Read.objectOf { f ->
            LinkedAgent(
                id = f.required("id", Read.string),
                sessionId = f.required("sessionId", Read.string),
                name = f.caught("name", Read.string),
                flavor = f.caught("flavor", Read.string),
                host = f.caught("host", Read.string),
            )
        }

        /** Entries that don't read are skipped, not the list. */
        val readList: FieldReader<List<LinkedAgent>> = { element ->
            (element as? kotlinx.serialization.json.JsonArray ?: Read.fail("array")).mapNotNull {
                try {
                    read(it)
                } catch (_: SchemaException) {
                    null
                }
            }
        }
    }
}

/** "Codex", "Claude": how a linked agent is told apart beside its name. */
fun linkedAgentKind(flavor: String?): String? = when (flavor) {
    null, "claude" -> "Claude"
    "codex" -> "Codex"
    else -> null
}

/** Links are for a Happy CLI's Claude and Codex sessions: not a task, a bot or a Happy Agent's own. */
val Session.linksAgents: Boolean
    get() = metadata != null && !metadata.isRig() && metadata.bot == null && !isTask && linkedAgentKind(metadata.flavor) != null

/** A session offered in the link sheet. */
@Immutable
data class LinkCandidate(
    val sessionId: String,
    val name: String?,
    val kind: String?,
    val host: String?,
    val linked: Boolean,
    /** Its CLI predates links: it has to be stopped and resumed first. */
    val outdated: Boolean = false,
)

/**
 * What [session] can be linked to: the agents running now, and those it is
 * linked to already, running or not. Those that can't yet come last.
 */
fun linkCandidates(session: Session, sessions: List<Session>, machineName: (String?) -> String?): List<LinkCandidate> {
    val links = session.metadata?.linkedAgents.orEmpty().distinctBy { it.sessionId }
    val linkedIds = links.map { it.sessionId }.toSet()
    val shown = sessions.filter { it.id != session.id && (it.id in linkedIds || (it.active && it.linksAgents)) }
    val candidates = shown.map {
        LinkCandidate(
            sessionId = it.id,
            name = it.displayName(),
            kind = linkedAgentKind(it.metadata?.flavor),
            host = machineName(it.metadata?.machineId) ?: it.metadata?.host?.ifEmpty { null },
            linked = it.id in linkedIds,
            outdated = it.id !in linkedIds && it.metadata?.acceptsAgentLinks != true,
        )
    }
    val here = shown.map { it.id }.toSet()
    val gone = links.filter { it.sessionId !in here }.map { LinkCandidate(it.sessionId, it.name, linkedAgentKind(it.flavor), it.host, linked = true) }
    return (candidates + gone).sortedBy { if (it.linked) 0 else if (it.outdated) 2 else 1 }
}
