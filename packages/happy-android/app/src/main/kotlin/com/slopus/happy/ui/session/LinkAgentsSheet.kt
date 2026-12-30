package com.slopus.happy.ui.session

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.min
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.slopus.happy.R
import com.slopus.happy.model.LinkCandidate
import com.slopus.happy.model.Session
import com.slopus.happy.sync.OpResult
import com.slopus.happy.ui.components.Alert
import com.slopus.happy.ui.components.AlertButton
import com.slopus.happy.ui.components.DialogWindowMotion
import com.slopus.happy.ui.components.HappyAlert
import com.slopus.happy.ui.components.Icon
import com.slopus.happy.ui.components.Ionicon
import com.slopus.happy.ui.components.TrackOverlay
import com.slopus.happy.ui.components.hairline
import com.slopus.happy.ui.theme.HappyTheme
import kotlinx.coroutines.launch

/** Links between agents, as the sheet makes them; tests use a fake. */
interface AgentLinker {
    fun candidates(session: Session): List<LinkCandidate>

    /** Links the session and [peers] all to one another, and unlinks the rest. */
    suspend fun setLinked(session: Session, peers: Set<String>): OpResult
}

object LinkAgentsTags {
    const val SHEET = "linkAgents.sheet"
    const val ROW = "linkAgents.row"
    const val SAVE = "linkAgents.save"
}

/**
 * Picks the agents [session]'s agent works with. Everything ticked is linked
 * together, each to each; unticking takes an agent out of the group.
 */
@Composable
fun LinkAgentsSheet(session: Session, linker: AgentLinker, onDismiss: () -> Unit) {
    val colors = HappyTheme.colors
    val scope = rememberCoroutineScope()
    // As it was when opened: rows that move or go under the finger pick the wrong agent.
    val candidates = remember(session.id) { linker.candidates(session) }
    val initial = remember(candidates) { candidates.filter { it.linked }.map { it.sessionId }.toSet() }
    var picked by remember(candidates) { mutableStateOf(initial) }
    var saving by remember { mutableStateOf(false) }
    var alert by remember { mutableStateOf<Alert?>(null) }
    val outdated = session.metadata?.acceptsAgentLinks != true
    val errorTitle = stringResource(R.string.common_error)
    val failed = stringResource(R.string.link_agents_failed)
    val ok = stringResource(R.string.common_ok)

    fun save() {
        saving = true
        scope.launch {
            try {
                val result = linker.setLinked(session, picked)
                if (result.success) onDismiss() else alert = Alert(errorTitle, failed, listOf(AlertButton(ok)))
            } finally {
                saving = false
            }
        }
    }

    TrackOverlay(true, onDismiss)
    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        DialogWindowMotion()
        BoxWithConstraints {
            val width = min(DuplicateSheetSpec.maxWidth, maxWidth - DuplicateSheetSpec.margin * 2)
            val shape = RoundedCornerShape(DuplicateSheetSpec.radius)
            Column(
                modifier = Modifier
                    .width(width)
                    .heightIn(max = maxHeight * DuplicateSheetSpec.MAX_HEIGHT_RATIO)
                    .clip(shape)
                    .background(colors.surface)
                    .background(colors.glass.backgroundStrong)
                    .border(hairline(), colors.glass.divider, shape)
                    .testTag(LinkAgentsTags.SHEET),
            ) {
                Column(modifier = Modifier.padding(start = 20.dp, end = 20.dp, top = 20.dp, bottom = 12.dp)) {
                    Text(stringResource(R.string.link_agents_title), style = DuplicateSheetSpec.title, color = colors.text)
                    Text(
                        stringResource(if (outdated) R.string.link_agents_outdated else R.string.link_agents_warning),
                        style = DuplicateSheetSpec.subtitle,
                        color = colors.textSecondary,
                        modifier = Modifier.padding(top = 4.dp),
                    )
                }
                HorizontalDivider(thickness = hairline(), color = colors.divider)
                Column(
                    modifier = Modifier
                        .weight(1f, fill = false)
                        .heightIn(max = DuplicateSheetSpec.listMaxHeight)
                        .verticalScroll(rememberScrollState()),
                ) {
                    if (candidates.isEmpty()) EmptyText(stringResource(R.string.link_agents_empty))
                    for (candidate in candidates) {
                        // Out of a group is always possible; into one takes a CLI that knows links, on both sides.
                        val enabled = !saving && (candidate.linked || (!candidate.outdated && !outdated))
                        CandidateRow(candidate, checked = candidate.sessionId in picked, enabled = enabled) { on ->
                            picked = if (on) picked + candidate.sessionId else picked - candidate.sessionId
                        }
                        HorizontalDivider(thickness = hairline(), color = colors.divider)
                    }
                }
                HorizontalDivider(thickness = hairline(), color = colors.divider)
                Row(modifier = Modifier.fillMaxWidth().padding(16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    SheetButton(
                        text = stringResource(R.string.common_cancel),
                        style = DuplicateSheetSpec.secondary,
                        background = colors.surfaceHigh,
                        color = colors.text,
                        enabled = true,
                        onClick = onDismiss,
                        modifier = Modifier.weight(1f),
                    )
                    SheetButton(
                        text = stringResource(if (saving) R.string.common_loading else R.string.common_save),
                        style = DuplicateSheetSpec.primary,
                        background = colors.button.primaryBackground,
                        color = colors.button.primaryTint,
                        // The same ticks again too: that repairs a link only one side has.
                        enabled = !saving && (picked.isNotEmpty() || initial.isNotEmpty()),
                        onClick = ::save,
                        modifier = Modifier.weight(1f).testTag(LinkAgentsTags.SAVE),
                    )
                }
            }
        }
    }
    alert?.let { HappyAlert(it, onDismiss = { alert = null }) }
}

@Composable
private fun CandidateRow(candidate: LinkCandidate, checked: Boolean, enabled: Boolean, onChange: (Boolean) -> Unit) {
    val colors = HappyTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .toggleable(value = checked, enabled = enabled, role = Role.Checkbox, onValueChange = onChange)
            .alpha(if (enabled) 1f else 0.5f)
            .testTag(LinkAgentsTags.ROW)
            .padding(horizontal = 20.dp, vertical = 12.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            if (checked) Ionicon.CheckmarkCircle else Ionicon.EllipseOutline,
            size = 22.dp,
            color = if (checked) colors.text else colors.textSecondary,
        )
        Column(Modifier.weight(1f)) {
            Text(
                candidate.name?.ifEmpty { null } ?: stringResource(R.string.link_agents_unnamed),
                style = DuplicateSheetSpec.rowText,
                color = colors.text,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            val place = listOfNotNull(candidate.kind, candidate.host).joinToString(" · ")
            val detail = if (candidate.outdated) stringResource(R.string.link_agents_peer_outdated) else place
            if (detail.isNotEmpty()) {
                Text(detail, style = DuplicateSheetSpec.rowMeta, color = colors.textSecondary, modifier = Modifier.padding(top = 2.dp))
            }
        }
    }
}
