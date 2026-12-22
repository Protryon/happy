package com.slopus.happy.model.settings

import com.slopus.happy.R
import com.slopus.happy.model.CodexModelOption
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * happy-app components/modelModeOptions.ts: the hardcoded catalogs, in
 * order, with Happy's one-word mode names and agentInput.* descriptions;
 * includeConfiguredModel appending a saved model the list lacks; per-model
 * effort levels.
 */
class ModeOptionsTest {
    private val translate: (Int) -> String = { id -> "string:$id" }

    @Test
    fun permissionModesPerHarness() {
        val claude = ModeOptions.permissionModes("claude", translate)
        assertEquals(listOf("auto", "acceptEdits", "plan", "bypassPermissions", "default"), claude.map { it.key })
        assertEquals(listOf("Auto", "Edits", "Plan", "Yolo", "Default"), claude.map { it.name })
        assertEquals("string:${R.string.agent_input_permission_mode_plan}", claude[2].description)
        assertEquals(AgentDefaults.CLI_VERSION_WITH_AUTO, claude[0].sinceCliVersion)
        assertNull(claude[1].sinceCliVersion)

        val codex = ModeOptions.permissionModes("codex", translate)
        assertEquals(listOf("auto", "safe-yolo", "read-only", "yolo", "default"), codex.map { it.key })
        assertEquals(listOf("Auto", "Workspace", "Read", "Yolo", "Default"), codex.map { it.name })
        assertEquals("string:${R.string.agent_input_codex_permission_mode_safe_yolo_description}", codex[1].description)

        assertEquals(listOf("yolo", "default"), ModeOptions.permissionModes("gemini", translate).map { it.key })
        assertEquals(listOf("bypassPermissions", "default"), ModeOptions.permissionModes("openclaw", translate).map { it.key })
        // agy's sandboxed default leads.
        val agy = ModeOptions.permissionModes("agy", translate)
        assertEquals(listOf("default", "bypassPermissions"), agy.map { it.key })
        assertEquals("string:${R.string.agent_input_permission_mode_agy_default}", agy[0].description)
        // An unknown flavor gets Claude's.
        assertEquals(claude, ModeOptions.permissionModes(null, translate))
    }

    @Test
    fun modelModesPerHarness() {
        assertEquals(
            listOf("claude-fable-5-2", "claude-fable-5-1", "claude-fable-5", "claude-opus-5-6", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-haiku-5-5"),
            ModeOptions.modelModes("claude").map { it.key },
        )
        assertEquals("1M context", ModeOptions.modelModes("claude")[0].description)
        assertEquals(AgentDefaults.CLI_VERSION_WITH_FABLE_5_2, ModeOptions.modelModes("claude")[0].sinceCliVersion)
        assertTrue(ModeOptions.modelModes("claude").drop(1).all { it.sinceCliVersion == null })
        assertEquals(
            listOf(
                "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-sol", "gpt-6-luna",
                "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
            ),
            ModeOptions.modelModes("codex").map { it.key },
        )
        assertEquals("most capable", ModeOptions.modelModes("codex")[0].description)
        assertNull("GPT-6.2 Astra is no longer the most capable", ModeOptions.modelModes("codex")[1].description)
        assertNull("GPT-6 Astra is no longer the most capable", ModeOptions.modelModes("codex")[3].description)
        assertEquals(6, ModeOptions.modelModes("gemini").size)
        assertEquals(listOf("default"), ModeOptions.modelModes("openclaw").map { it.key })
        assertEquals("Gemini 4 Neon", ModeOptions.modelModes("agy")[0].name)
    }

    @Test
    fun includeConfiguredModelAppendsSavedModels() {
        val codex = ModeOptions.modelModes("codex")
        assertEquals(ModeOption("my-model", "my-model", "custom model"), ModeOptions.includeConfiguredModel("codex", codex, "my-model").last())
        assertEquals(codex, ModeOptions.includeConfiguredModel("codex", codex, "gpt-6-sol"))
        assertEquals(codex, ModeOptions.includeConfiguredModel("codex", codex, "default"))
        assertEquals(codex, ModeOptions.includeConfiguredModel("codex", codex, null))

        val claude = ModeOptions.modelModes("claude")
        assertEquals(ModeOption("claude-sonnet-5", "Sonnet 5", "saved model"), ModeOptions.includeConfiguredModel("claude", claude, "claude-sonnet-5").last())
        // A saved [1m] key is its 1M-native row.
        assertEquals(claude, ModeOptions.includeConfiguredModel("claude", claude, "claude-opus-5-5[1m]"))

        val agy = ModeOptions.modelModes("agy")
        assertEquals(ModeOption("Other", "Other", "saved model"), ModeOptions.includeConfiguredModel("agy", agy, "Other").last())

        val gemini = ModeOptions.modelModes("gemini")
        assertEquals(gemini, ModeOptions.includeConfiguredModel("gemini", gemini, "gemini-1"))
    }

    @Test
    fun fable52OnlyForACliThatRunsIt() {
        val claude = ModeOptions.modelModes("claude")
        assertFalse(ModeOptions.filterModelModesForCli(claude, "1.2.6").any { it.key == "claude-fable-5-2" })
        assertFalse(ModeOptions.filterModelModesForCli(claude, "garbage").any { it.key == "claude-fable-5-2" })
        assertEquals(claude, ModeOptions.filterModelModesForCli(claude, "1.2.7-beta.0"))
        assertEquals("an unknown CLI is not gated", claude, ModeOptions.filterModelModesForCli(claude, null))
        assertEquals("a saved pick stays", claude, ModeOptions.filterModelModesForCli(claude, "1.2.6", keeping = "claude-fable-5-2"))
    }

    @Test
    fun effortLevelsPerModel() {
        assertEquals("xHigh", ModeOptions.effortDisplayName("xhigh"))
        assertEquals("Ultra", ModeOptions.effortDisplayName("ultra"))
        assertEquals("Persistent", ModeOptions.effortDisplayName("persistent"))

        assertEquals(listOf("Low", "Medium", "High", "xHigh", "Max"), ModeOptions.effortLevelsForModel("claude", "claude-haiku-5-5").map { it.name })
        assertEquals(listOf("low", "medium", "high", "xhigh", "max", "ultra", "persistent"), ModeOptions.effortLevelsForModel("codex", "gpt-6.3-astra").map { it.key })
        assertEquals(listOf("low", "medium", "high", "xhigh", "max", "ultra"), ModeOptions.effortLevelsForModel("codex", "gpt-6.2-astra").map { it.key })
        assertEquals(listOf("low", "medium", "high", "xhigh", "max", "ultra"), ModeOptions.effortLevelsForModel("codex", "gpt-6.2-sol").map { it.key })
        assertEquals(listOf("low", "medium", "high", "xhigh", "max", "ultra"), ModeOptions.effortLevelsForModel("codex", "gpt-6.1-sol").map { it.key })
        assertEquals(listOf("low", "medium", "high", "xhigh", "max", "ultra"), ModeOptions.effortLevelsForModel("codex", "gpt-6.1-terra").map { it.key })
        assertEquals(listOf("low", "medium", "high", "xhigh", "max"), ModeOptions.effortLevelsForModel("codex", "gpt-6-luna").map { it.key })
        assertEquals(listOf("low", "medium", "high", "xhigh"), ModeOptions.effortLevelsForModel("codex", "my-model").map { it.key })
        assertEquals(listOf("low", "medium", "high", "xhigh"), ModeOptions.effortLevelsForModel("agy", "Gemini 4 Neon").map { it.key })
        assertEquals(listOf("low", "medium", "high"), ModeOptions.effortLevelsForModel("agy", "Gemini 4 Carbon").map { it.key })
        assertEquals(listOf("low", "medium", "high"), ModeOptions.effortLevelsForModel("agy", "Gemini 4 Argon").map { it.key })
        assertEquals(listOf("low", "medium", "high", "xhigh"), ModeOptions.effortLevelsForModel("agy", "Gemini 4 Hydrogen").map { it.key })
        assertEquals(listOf("low", "medium", "high"), ModeOptions.effortLevelsForModel("agy", "Gemini 3.8 Flash").map { it.key })
        assertEquals(emptyList<ModeOption>(), ModeOptions.effortLevelsForModel("agy", "Orchestrator (Neon)"))
        assertEquals(emptyList<ModeOption>(), ModeOptions.effortLevelsForModel("agy", "Orchestrator (Carbon)"))
        assertEquals(emptyList<ModeOption>(), ModeOptions.effortLevelsForModel("agy", "GPT-OSS 120B (Medium)"))
        assertEquals(emptyList<ModeOption>(), ModeOptions.effortLevelsForModel("gemini", "gemini-2.5-pro"))
    }

    // Codex's own list (`codexModels`), as its CLI publishes it.
    private val liveCodex = listOf(
        CodexModelOption("gpt-7-nova", "GPT-7 Nova", "Our newest model, with a long sentence about it.", listOf("low", "persistent"), "low"),
        CodexModelOption("gpt-6.3-astra", "GPT-6.3 Astra", "Our most capable and intuitive model.", listOf("low", "medium", "high")),
        CodexModelOption("gpt-6-luna", "GPT-6 Luna", null, null),
    )

    @Test
    fun codexListsItsPublishedModelsByTheirNamesWithTheShortNotesKept() {
        val models = ModeOptions.modelModes("codex", liveCodex)
        assertEquals(listOf("gpt-7-nova", "gpt-6.3-astra", "gpt-6-luna"), models.map { it.key })
        assertEquals(listOf("GPT-7 Nova", "GPT-6.3 Astra", "GPT-6 Luna"), models.map { it.name })
        // Codex's sentences are never shown: a known model keeps the app's note, a new one has none.
        assertEquals(listOf(null, "most capable", null), models.map { it.description })
    }

    @Test
    fun codexWithoutAPublishedListKeepsTheBuiltInOne() {
        val builtIn = ModeOptions.modelModes("codex")
        assertEquals("gpt-6.3-astra", builtIn.first().key)
        assertEquals("most capable", builtIn.first().description)
        assertEquals(builtIn, ModeOptions.modelModes("codex", emptyList()))
        assertEquals(builtIn, ModeOptions.codexModelModes(null))
        // Another harness never reads Codex's list.
        assertEquals(ModeOptions.modelModes("claude"), ModeOptions.modelModes("claude", liveCodex))
    }

    @Test
    fun codexEffortsComeFromThePublishedListThenTheBuiltInOnes() {
        assertEquals(listOf("low", "persistent"), ModeOptions.effortLevelsForModel("codex", "gpt-7-nova", liveCodex).map { it.key })
        assertEquals(listOf("Low", "Persistent"), ModeOptions.effortLevelsForModel("codex", "gpt-7-nova", liveCodex).map { it.name })
        // The published levels win over the built-in ones for a model the app knows.
        assertEquals(listOf("low", "medium", "high"), ModeOptions.effortLevelsForModel("codex", "gpt-6.3-astra", liveCodex).map { it.key })
        // A model published without levels, or not published, takes the app's own.
        assertEquals(listOf("low", "medium", "high", "xhigh", "max"), ModeOptions.effortLevelsForModel("codex", "gpt-6-luna", liveCodex).map { it.key })
        assertEquals(listOf("low", "medium", "high", "xhigh", "max", "ultra"), ModeOptions.effortLevelsForModel("codex", "gpt-6.2-sol", liveCodex).map { it.key })
        assertEquals(listOf("low", "medium", "high", "xhigh"), ModeOptions.effortLevelsForModel("codex", "gpt-7-nova").map { it.key })
        assertEquals(listOf("Low", "Medium", "High", "xHigh", "Max"), ModeOptions.effortLevelsForModel("claude", "claude-haiku-5-5", liveCodex).map { it.name })
    }

    @Test
    fun aCustomCodexModelStaysListedBesideThePublishedOnes() {
        val models = ModeOptions.includeConfiguredModel("codex", ModeOptions.modelModes("codex", liveCodex), "my-model")
        assertEquals(listOf("gpt-7-nova", "gpt-6.3-astra", "gpt-6-luna", "my-model"), models.map { it.key })
        assertEquals("custom model", models.last().description)
    }
}
