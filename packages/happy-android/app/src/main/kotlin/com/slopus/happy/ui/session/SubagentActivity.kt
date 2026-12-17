package com.slopus.happy.ui.session

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.slopus.happy.R
import com.slopus.happy.chat.AgentState
import com.slopus.happy.chat.ChatMessage
import com.slopus.happy.chat.ChatRow
import com.slopus.happy.chat.str
import com.slopus.happy.chat.obj
import com.slopus.happy.model.RigActivityIndicator
import com.slopus.happy.ui.cards.CardListSpec
import com.slopus.happy.ui.components.Icon
import com.slopus.happy.ui.components.Ionicon
import com.slopus.happy.ui.components.TrackOverlay
import com.slopus.happy.ui.theme.HappyTheme
import com.slopus.happy.ui.theme.happyTextStyle
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import com.slopus.happy.ui.components.PageProgressIndicator as CircularProgressIndicator

object SubagentActivityTags {
    const val BAR = "subagent-activity-bar"
    const val SHEET = "subagent-activity-sheet"
    const val ROW = "subagent-activity-row"
}

/** One running subagent as the sheet lists it: the CLI's entry and, when the chat has it loaded, its Task/Agent call. */
data class SubagentEntry(val subagent: AgentState.RunningSubagent, val call: ChatMessage.ToolCallMessage?) {
    /** The call's `subagent_type` (Explore, general-purpose, …), when it names one. */
    val type: String? get() = call?.tool?.input?.obj?.get("subagent_type").str?.takeIf { it.isNotBlank() }
}

/**
 * The running subagents matched to their Task/Agent calls among [rows]: a
 * call is the subagent's when its call id or `input.sessionSubagent` is the
 * subagent's id (the same join ReducerTracer nests children by).
 */
fun subagentEntries(subagents: List<AgentState.RunningSubagent>, rows: List<ChatRow>): List<SubagentEntry> {
    if (subagents.isEmpty()) return emptyList()
    val calls = HashMap<String, ChatMessage.ToolCallMessage>()
    for (row in rows) {
        val message = (row as? ChatRow.Tool)?.message ?: continue
        message.tool.callId?.let { calls.putIfAbsent(it, message) }
        message.tool.input?.obj?.get("sessionSubagent").str?.let { calls.putIfAbsent(it, message) }
    }
    return subagents.map { SubagentEntry(it, calls[it.id]) }
}

/** "42s", "3m 05s", "1h 02m": how long a subagent has run. */
fun formatSubagentElapsed(ms: Long): String {
    val seconds = (ms / 1000).coerceAtLeast(0)
    return when {
        seconds < 60 -> "${seconds}s"
        seconds < 3600 -> "${seconds / 60}m ${"%02d".format(seconds % 60)}s"
        else -> "${seconds / 3600}h ${"%02d".format(seconds / 60 % 60)}m"
    }
}

/**
 * The session's running subagents as the activity bar's "N agents"
 * (RigActivityBar's look), opening a sheet that lists each with how long it
 * has run; picking one opens its call.
 */
@Composable
fun SubagentActivityBar(entries: List<SubagentEntry>, onOpenCall: (ChatMessage.ToolCallMessage) -> Unit) {
    if (entries.isEmpty()) return
    var open by remember { mutableStateOf(false) }
    RigActivityBar(
        listOf(RigActivityIndicator("subagents", entries.size.toLong())),
        modifier = Modifier.clickable { open = true }.testTag(SubagentActivityTags.BAR),
    )
    if (open) SubagentSheet(entries, onDismiss = { open = false }, onOpenCall = onOpenCall)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SubagentSheet(entries: List<SubagentEntry>, onDismiss: () -> Unit, onOpenCall: (ChatMessage.ToolCallMessage) -> Unit) {
    val colors = HappyTheme.colors
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scope = rememberCoroutineScope()
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(1000)
            now = System.currentTimeMillis()
        }
    }
    TrackOverlay(true, onDismiss)
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = sheet, containerColor = colors.surface, modifier = Modifier.testTag(SubagentActivityTags.SHEET)) {
        Column(Modifier.fillMaxWidth().navigationBarsPadding().padding(bottom = 8.dp)) {
            Text(
                stringResource(R.string.subagents_running_title),
                style = happyTextStyle(fontSize = 17, lineHeight = 22, weight = FontWeight.SemiBold),
                color = colors.text,
                modifier = Modifier.padding(horizontal = 24.dp).padding(bottom = 8.dp),
            )
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState())) {
                entries.forEach { entry ->
                    key(entry.subagent.id) {
                        SubagentRow(entry, now) { call ->
                            scope.launch {
                                sheet.hide()
                                onDismiss()
                                onOpenCall(call)
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SubagentRow(entry: SubagentEntry, now: Long, onOpen: (ChatMessage.ToolCallMessage) -> Unit) {
    val colors = HappyTheme.colors
    val call = entry.call
    val title = entry.subagent.title ?: call?.tool?.description ?: stringResource(R.string.subagents_untitled)
    val detail = listOfNotNull(entry.type, formatSubagentElapsed(now - entry.subagent.startedAt)).joinToString(" · ")
    Row(
        Modifier
            .fillMaxWidth()
            .then(if (call != null) Modifier.clickable { onOpen(call) } else Modifier)
            .heightIn(min = CardListSpec.tile + CardListSpec.padding * 2)
            .padding(horizontal = 24.dp, vertical = CardListSpec.padding)
            .testTag(SubagentActivityTags.ROW),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        CircularProgressIndicator(Modifier.size(18.dp), color = colors.textSecondary, strokeWidth = 2.dp)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(CardListSpec.lineGap)) {
            Text(title, style = CardListSpec.title, color = colors.text, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(detail, style = CardListSpec.subtitle, color = colors.textSecondary)
        }
        if (call != null) Icon(Ionicon.ChevronForward, 18.dp, colors.textSecondary)
    }
}
