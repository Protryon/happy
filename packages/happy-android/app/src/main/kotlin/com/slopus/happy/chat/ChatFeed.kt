package com.slopus.happy.chat

import androidx.compose.runtime.Immutable
import com.slopus.happy.data.MessageRecord
import com.slopus.happy.data.OutboxKind
import com.slopus.happy.data.OutboxState
import com.slopus.happy.model.SessionState
import com.slopus.happy.sync.MessageSender
import com.slopus.happy.sync.SendFailure
import com.slopus.happy.chat.markdown.MarkdownBlock
import com.slopus.happy.chat.markdown.parseMessageMarkdown
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onStart

/**
 * What a person's own message shows at its foot (iOS's `MessageDelivery`,
 * 3c24acf5c): the clock while it is on this phone, one check when the
 * computer has it, two when the agent took it into its turn, a red mark
 * when it was refused.
 */
enum class MessageDelivery { Sending, Received, Accepted, Failed }

/**
 * One visible chat row: the reducer's message and what its renderer needs,
 * derived off the main thread (markdown parsed, slash-command wrappers
 * collapsed). Rows the chat never shows (thinking, the SDK's command caveat,
 * the user's own echoed slash command) are not rows at all.
 */
@Immutable
sealed interface ChatRow {
    val message: ChatMessage
    val key: String get() = message.id

    /**
     * A user bubble. [display] is what the wrapper parsing left to show;
     * [failedLocalId] names a send that failed, for retry and discard, and
     * [failure] why, where that is known.
     */
    data class User(
        override val message: ChatMessage.UserText,
        val display: UserDisplay,
        val failedLocalId: String? = null,
        val failure: SendFailure? = null,
        /** An own message's mark; null for another participant's. */
        val delivery: MessageDelivery? = null,
        /** The time the bubble shows: the first it showed, so an echo's later stamp never narrows it. */
        val time: Long? = null,
    ) : ChatRow

    data class AgentText(override val message: ChatMessage.AgentText, val blocks: List<MarkdownBlock>) : ChatRow

    data class Tool(override val message: ChatMessage.ToolCallMessage) : ChatRow

    data class Event(override val message: ChatMessage.Event) : ChatRow
}

/** How a user message renders (MessageView.tsx `UserTextBlock`). */
@Immutable
sealed interface UserDisplay {
    data class Text(val text: String, val blocks: List<MarkdownBlock>) : UserDisplay
    /** `/goal`: the goal in a bubble, "Sent as goal" under it. */
    data class Goal(val goal: String, val blocks: List<MarkdownBlock>) : UserDisplay
    /** A slash command: its args in a bubble (if any), the command as a chip. */
    data class Command(val commandName: String, val args: String?, val argBlocks: List<MarkdownBlock>) : UserDisplay
}

/** Everything the chat screen draws from the store, newest row first. */
@Immutable
data class ChatSnapshot(
    val rows: List<ChatRow> = emptyList(),
    val loaded: Boolean = false,
    val hasMoreOlder: Boolean = false,
    val isLoadingOlder: Boolean = false,
    val todos: List<TodoItem>? = null,
    val usage: ContextUsage? = null,
    /** The turns that ended in an error. */
    val failedTurns: Set<String> = emptySet(),
)

/**
 * The reducer driven over a session's stored records: feeds each record once,
 * re-runs Phase 0 when the agent state changes, and keeps row objects stable
 * while their message is unchanged so Compose skips them. Not thread-safe;
 * [ChatFeed] runs it on one coroutine.
 */
class ChatReduction(private val now: () -> Long = System::currentTimeMillis) {
    private var reducer = ReducerState(now)
    private val fed = HashSet<String>()
    private val messages = LinkedHashMap<String, ChatMessage>()
    /** The row last built for each message id, with the message it was built from. */
    private val rows = HashMap<String, Pair<ChatMessage, ChatRow?>>()
    private var lastAgentState: AgentState? = null
    private var lastClaude = true
    private var snapshot = ChatSnapshot()
    private var lastDelivery: Map<String, Pair<OutboxState, String?>> = emptyMap()
    /** Each own message's time as first shown, by message id. */
    private val times = HashMap<String, Long>()

    fun apply(page: ChatPage, session: ChatSessionInfo?): ChatSnapshot {
        // This device's sends stand in for their echo until it is stored
        // (sync.ts enqueues the local copy under its localId).
        val echoed = page.records.mapNotNullTo(HashSet()) { it.localId }
        val sends = page.outbox.filter { it.localId !in echoed }
            .map { MessageRecord(it.sessionId, seq = -1, id = it.localId, localId = it.localId, contentJson = it.recordJson, createdAt = it.createdAt, updatedAt = it.createdAt) }
        val records = page.records + sends
        val present = records.mapTo(HashSet()) { it.id }
        // A send whose echo arrived is the same message under its server id.
        fed.removeAll { it !in present && it in echoed }
        if (fed.isNotEmpty() && !present.containsAll(fed)) {
            // The live window advanced, a record was deleted or a send was discarded.
            reducer = reducer.freshWindow()
            fed.clear()
            messages.clear()
            rows.clear()
            times.clear()
            snapshot = ChatSnapshot()
            lastAgentState = null
        }
        val agentState = session?.agentState
        val claude = session?.isClaudeFlavor ?: true
        if (claude != lastClaude) {
            rows.clear()
            lastClaude = claude
        }
        val incoming = records.filter { fed.add(it.id) }.mapNotNull(ChatNormalizer::normalize)
        var changed = false
        if (incoming.isNotEmpty() || agentState != lastAgentState || !snapshot.loaded) {
            lastAgentState = agentState
            val result = reducer.reduce(
                incoming,
                agentState,
                ReducerOptions(holdUserMessagesUntilAccepted = session?.sendsMessageReceipts == true),
            )
            for (message in result.messages) messages[message.id] = message
            changed = result.messages.isNotEmpty() || !snapshot.loaded
        }
        val delivery = page.outbox.filter { it.kind == OutboxKind.USER }.associate { it.localId to (it.state to it.error) }
        if (delivery != lastDelivery) {
            lastDelivery = delivery
            changed = true
        }
        if (!changed && snapshot.hasMoreOlder == page.hasMoreOlder && snapshot.isLoadingOlder == page.isLoadingOlder &&
            snapshot.loaded == page.loaded && snapshot.failedTurns.size == reducer.failedTurns.size
        ) {
            return snapshot
        }
        val visible = if (changed || rows.isEmpty()) {
            val before = snapshot.rows.associateBy { it.key }
            val receipts = session?.sendsMessageReceipts == true
            // Newest first: without receipts, the agent answering after a message says it took it.
            var answered = false
            messages.values.sortedByDescending { it.sortKey }.mapNotNull { message ->
                val shown = withDelivery(message, delivery)
                val row = row(shown)
                if (row is ChatRow.AgentText || row is ChatRow.Tool) answered = true
                if (row !is ChatRow.User) return@mapNotNull row
                val user = row.message
                val failed = user.localId?.takeIf { delivery[it]?.first == OutboxState.FAILED }
                val failure = failed?.let { MessageSender.failure(delivery[it]?.second) }
                val mark = outgoing(user, user.localId?.let(delivery::get)?.first, receipts, answered)
                val time = times.getOrPut(user.id) { user.createdAt }
                val shownRow = if (failed == row.failedLocalId && failure == row.failure && mark == row.delivery && time == row.time) row
                    else row.copy(failedLocalId = failed, failure = failure, delivery = mark, time = time)
                // The same row as last time stays the same instance, so its item doesn't recompose.
                before[shownRow.key]?.takeIf { it == shownRow } ?: shownRow
            }
        } else {
            snapshot.rows
        }
        snapshot = ChatSnapshot(
            rows = visible,
            loaded = page.loaded,
            hasMoreOlder = page.hasMoreOlder,
            isLoadingOlder = page.isLoadingOlder,
            todos = reducer.todos,
            usage = reducer.usage,
            failedTurns = reducer.failedTurns.toSet(),
        )
        return snapshot
    }

    /**
     * An own message's mark (iOS `ChatRowRenderer.outgoing`): in the outbox
     * the clock, refused the red mark, held for its receipt one check, taken
     * two. Without receipts, one check until the agent answers after it.
     */
    private fun outgoing(message: ChatMessage.UserText, state: OutboxState?, receipts: Boolean, answered: Boolean): MessageDelivery? {
        if (message.isOtherParticipant) return null
        if (message.sendError != null || state == OutboxState.FAILED) return MessageDelivery.Failed
        if (state == OutboxState.QUEUED || state == OutboxState.SENDING) return MessageDelivery.Sending
        return if (message.pending || !receipts && !answered) MessageDelivery.Received else MessageDelivery.Accepted
    }

    /** A send still in the outbox reads as pending; a failed one carries its error. */
    private fun withDelivery(message: ChatMessage, delivery: Map<String, Pair<OutboxState, String?>>): ChatMessage {
        if (message !is ChatMessage.UserText) return message
        val (state, error) = message.localId?.let(delivery::get) ?: return message
        return when (state) {
            OutboxState.QUEUED, OutboxState.SENDING -> message.copy(pending = true)
            OutboxState.FAILED -> message.copy(pending = false, sendError = error.orEmpty())
            OutboxState.SENT -> message
        }
    }

    private fun row(message: ChatMessage): ChatRow? {
        rows[message.id]?.let { (built, row) -> if (built == message) return row }
        val row = buildRow(message, lastClaude)
        rows[message.id] = message to row
        return row
    }

    companion object {
        /** A failed send without a reason of its own. */

        fun buildRow(message: ChatMessage, isClaudeFlavor: Boolean): ChatRow? = when (message) {
            is ChatMessage.UserText -> userRow(message, isClaudeFlavor)
            is ChatMessage.AgentText -> if (message.isThinking) null else ChatRow.AgentText(message, parseMessageMarkdown(message.text))
            is ChatMessage.ToolCallMessage -> ChatRow.Tool(message)
            is ChatMessage.Event -> ChatRow.Event(message)
            // A retired or unknown record: happy-app's normalizer drops it, so nothing is drawn.
            is ChatMessage.Unsupported -> null
        }

        private fun userRow(message: ChatMessage.UserText, isClaudeFlavor: Boolean): ChatRow? {
            // The user's own slash command comes back as the SDK's wrapper
            // chip; hide the raw echo (Claude only: others don't re-emit it).
            if (isClaudeFlavor && isUserSlashCommandEcho(message.text, message.localId != null)) return null
            val display = when (val parsed = parseLocalCommandMessage(message.displayText ?: message.text)) {
                LocalCommandMessage.Caveat, is LocalCommandMessage.GoalConfirmation -> return null
                is LocalCommandMessage.GoalRun -> UserDisplay.Goal(parsed.goal, parseMessageMarkdown(parsed.goal))
                is LocalCommandMessage.CommandRun ->
                    UserDisplay.Command(parsed.commandName, parsed.args, parsed.args?.let { parseMessageMarkdown(it) }.orEmpty())
                is LocalCommandMessage.Text -> UserDisplay.Text(parsed.text, parseMessageMarkdown(parsed.text))
            }
            return ChatRow.User(message, display)
        }
    }
}

/** Everything the chat screen shows about a session. */
@Immutable
data class ChatState(
    val snapshot: ChatSnapshot = ChatSnapshot(),
    /** Null once loaded means the session is not on this device. */
    val session: ChatSessionInfo? = null,
    val sessionLoaded: Boolean = false,
    val online: Boolean = false,
    val thinking: Boolean = false,
    val activeAt: Long = 0,
    /** [snapshot]'s rows grouped for display, worked out off the main thread ([ChatDisplay]). */
    val display: ChatDisplay? = null,
) {
    val sessionState: SessionState get() = resolveSessionState(session?.agentState, thinking, online)
    val pendingCommunications: List<PendingAgentCommunication> get() = selectPendingCommunications(session?.agentState)
}

/**
 * A chat's rows grouped for display ([groupChatRowsForDisplay]) by the feed,
 * off the main thread, for the [rows] list instance and the setting and turn
 * state it was grouped with. ChatList uses [items] when all three match what
 * it draws, and groups in composition otherwise. Equal by identity: the feed
 * reuses one while its inputs stay the same.
 */
@Immutable
class ChatDisplay(
    val rows: List<ChatRow>,
    val grouped: Boolean,
    val turnComplete: Boolean,
    val items: List<ChatDisplayItem>,
) {
    fun itemsFor(rows: List<ChatRow>, grouped: Boolean, turnComplete: Boolean): List<ChatDisplayItem>? =
        items.takeIf { rows === this.rows && grouped == this.grouped && turnComplete == this.turnComplete }
}

/**
 * The chat's state for one session, reduced on [Dispatchers.Default].
 * [groupToolCalls] is the setting ChatList groups rows by, so the grouping
 * is done here rather than in composition.
 */
class ChatFeed(
    private val messages: ChatMessagesSource,
    private val sessions: ChatSessionSource,
    private val presence: ChatPresenceSource,
    private val groupToolCalls: Flow<Boolean> = flowOf(false),
) {
    fun state(sessionId: String): Flow<ChatState> = flow {
        // One reduction per collector: it holds the reducer's state for this view.
        val reduction = ChatReduction()
        val session = sessions.session(sessionId).map { it?.let(ChatSessionInfo::from) }.distinctUntilChanged()
        var display: ChatDisplay? = null
        var current: ChatSessionInfo? = null
        val combined = combine(
            messages.messages(sessionId),
            session.map { true to it }.onStart { emit(false to null) },
            presence.presence(sessionId).onStart { emit(null) },
            groupToolCalls.distinctUntilChanged(),
        ) { page, (sessionLoaded, info), live, grouped -> ChatInputs(page, sessionLoaded, info, live, grouped) }
            .conflate()
            .map { (page, sessionLoaded, info, live, grouped) ->
                val snapshot = reduction.apply(page, info)
                val thinking = live?.thinking ?: false
                val turnComplete = isCurrentTurnComplete(thinking, info?.agentState)
                val shown = display?.takeIf { it.itemsFor(snapshot.rows, grouped, turnComplete) != null }
                    ?: ChatDisplay(snapshot.rows, grouped, turnComplete, groupChatRowsForDisplay(snapshot.rows, grouped, turnComplete))
                display = shown
                val online = live?.online ?: (info?.session?.active == true)
                // The stored flag lags the socket, which never writes it: what reads the session (whether it can be resumed) must agree with [ChatState.online].
                val now = info?.takeIf { it.session.active != online }?.let { it.copy(session = it.session.copy(active = online)) } ?: info
                current = current?.takeIf { it == now } ?: now
                ChatState(
                    snapshot = snapshot,
                    session = current,
                    sessionLoaded = sessionLoaded,
                    online = online,
                    thinking = thinking,
                    activeAt = live?.activeAt?.takeIf { it > 0 } ?: info?.session?.activeAt ?: 0,
                    display = shown,
                )
            }
        emitAll(combined)
    }
        .distinctUntilChanged()
        .flowOn(Dispatchers.Default)
}

private data class ChatInputs(
    val page: ChatPage,
    val sessionLoaded: Boolean,
    val info: ChatSessionInfo?,
    val live: SessionPresenceState?,
    val grouped: Boolean,
)
