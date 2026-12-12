import Foundation
import HappyStore
import HappyWire
import XCTest
@testable import HappyCore

/// Codex's live model list (`codexModels`, published by happy-cli in session
/// and machine metadata): the pickers list it, with the efforts Codex runs
/// each model at, before the built-in catalog.
final class CodexLiveModelsTests: XCTestCase {
    private typealias Options = ModelModeOptions

    private static func json(_ text: String) -> JSONValue {
        // swiftlint:disable:next force_try
        try! JSONDecoder().decode(JSONValue.self, from: Data(text.utf8))
    }

    /// A made-up model the app has never heard of, a known one with Codex's
    /// long description, entries the parser skips, and a model without
    /// efforts.
    private static let live = json("""
    [
      { "id": "gpt-7-nova", "name": "GPT-7 Nova", "description": "Our newest model.", "efforts": ["low", "persistent"], "defaultEffort": "low" },
      { "id": "gpt-6.3-astra", "name": "GPT-6.3 Astra", "description": "Our most capable and intuitive model.",
        "efforts": ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"], "defaultEffort": "low" },
      { "name": "No id" },
      { "id": "no-name" },
      { "id": "gpt-7-nova", "name": "Duplicate", "efforts": ["high"] },
      { "id": "gpt-6-luna", "name": "GPT-6 Luna" }
    ]
    """)

    private static let machineLive = json("""
    [{ "id": "gpt-7-terra", "name": "GPT-7 Terra", "efforts": ["medium", "high"] }]
    """)

    private func keys(_ options: [ModeOption]) -> [String] {
        options.map(\.key)
    }

    private func codexMetadata(_ codexModels: JSONValue? = CodexLiveModelsTests.live, extra: [String: JSONValue] = [:]) -> JSONValue {
        var values: [String: JSONValue] = ["flavor": .string("codex"), "machineId": .string("m1")]
        if let codexModels { values["codexModels"] = codexModels }
        values.merge(extra) { _, new in new }
        return .object(values)
    }

    private func machine(codexModels: JSONValue? = CodexLiveModelsTests.machineLive) -> MachineRecord {
        var values: [String: JSONValue] = ["displayName": .string("MacBook"), "homeDir": .string("/Users/steve")]
        if let codexModels { values["codexModels"] = codexModels }
        return MachineRecord(
            id: "m1", seq: 0, createdAt: 1, updatedAt: 1, active: true, activeAt: 1,
            metadataVersion: 1, metadataCipher: "c", metadata: .object(values),
            daemonStateVersion: 0, daemonStateCipher: nil, daemonState: nil, dataKeyCipher: "k", decryptable: true
        )
    }

    private func record(_ metadata: JSONValue) -> SessionRecord {
        SessionRecord(
            id: "s1", seq: 0, createdAt: 1, updatedAt: 1, active: true, activeAt: 1,
            projectId: nil, metadataVersion: 1, metadataCipher: "c", metadata: metadata,
            agentStateVersion: 0, agentStateCipher: nil, agentState: nil,
            dataKeyCipher: "k", decryptable: true
        )
    }

    // MARK: Parsing

    func testTheListIsReadLeniently() {
        let models = Options.codexModels(Self.live)
        XCTAssertEqual(models.map(\.id), ["gpt-7-nova", "gpt-6.3-astra", "gpt-6-luna"], "no id, no name and a repeat are skipped")
        XCTAssertEqual(models.first?.name, "GPT-7 Nova", "a repeated id keeps its first entry")
        XCTAssertEqual(models.first?.efforts, ["low", "persistent"])
        XCTAssertEqual(models.first?.defaultEffort, "low")
        XCTAssertNil(models.last?.efforts, "no efforts listed")
        XCTAssertEqual(Options.codexModels(nil), [])
        XCTAssertEqual(Options.codexModels(.string("nope")), [])
        XCTAssertNil(Options.codexModels(Self.json(#"[{ "id": "a", "name": "A", "efforts": [] }]"#)).first?.efforts)
    }

    // MARK: A session's picker

    func testASessionsOwnListReplacesTheBuiltInCatalog() {
        let models = Options.availableModels(flavor: "codex", metadata: codexMetadata(), selectedKey: "gpt-7-nova")
        XCTAssertEqual(keys(models), ["gpt-7-nova", "gpt-6.3-astra", "gpt-6-luna"])
        XCTAssertEqual(models.map(\.name), ["GPT-7 Nova", "GPT-6.3 Astra", "GPT-6 Luna"])
        XCTAssertEqual(models.map(\.description), [nil, "most capable", nil], "Codex's sentences are not shown; a known model keeps its short one")
        XCTAssertEqual(models.map(\.providerId), ["openai", "openai", "openai"])
        XCTAssertEqual(models.map(\.providerName), ["OpenAI", "OpenAI", "OpenAI"])
    }

    func testASavedModelCodexDoesNotListKeepsItsRow() {
        let models = Options.availableModels(flavor: "codex", metadata: codexMetadata(), selectedKey: "gpt-6.1-sol")
        XCTAssertEqual(keys(models), ["gpt-7-nova", "gpt-6.3-astra", "gpt-6-luna", "gpt-6.1-sol"])
        XCTAssertEqual(models.last?.description, "custom model")
    }

    func testWithoutAListTheBuiltInCatalogStands() {
        let builtIn = keys(Options.hardcodedModelModes(flavor: "codex"))
        XCTAssertEqual(keys(Options.availableModels(flavor: "codex", metadata: codexMetadata(nil))), builtIn)
        XCTAssertEqual(keys(Options.availableModels(flavor: "codex", metadata: codexMetadata(.array([])))), builtIn)
        XCTAssertEqual(keys(Options.availableModels(flavor: "codex", metadata: codexMetadata(Self.json(#"[{ "name": "No id" }]"#)))), builtIn)
    }

    func testTheComputersListStandsInForASessionThatListsNone() {
        let fromMachine = Options.availableModels(flavor: "codex", metadata: codexMetadata(nil), selectedKey: "gpt-7-terra", machineCodexModels: Self.machineLive)
        XCTAssertEqual(keys(fromMachine), ["gpt-7-terra"])
        let own = Options.availableModels(flavor: "codex", metadata: codexMetadata(), selectedKey: "gpt-7-nova", machineCodexModels: Self.machineLive)
        XCTAssertEqual(keys(own), ["gpt-7-nova", "gpt-6.3-astra", "gpt-6-luna"], "the session's own login wins")
    }

    func testPublishedMetadataModelsStillComeFirst() {
        let metadata = codexMetadata(extra: ["models": Self.json(#"[{ "code": "acp-model", "value": "ACP Model" }]"#)])
        XCTAssertEqual(keys(Options.availableModels(flavor: "codex", metadata: metadata)), ["default", "acp-model"])
    }

    func testOtherFlavorsIgnoreTheList() {
        let claude: JSONValue = .object(["flavor": .string("claude"), "codexModels": Self.live])
        XCTAssertFalse(keys(Options.availableModels(flavor: "claude", metadata: claude)).contains("gpt-7-nova"))
        XCTAssertEqual(
            keys(Options.effortLevelsForModel(flavor: "claude", modelKey: "gpt-7-nova", metadata: claude)),
            ["low", "medium", "high", "xhigh", "max"]
        )
    }

    // MARK: Efforts

    func testAListedModelTakesItsListedEfforts() {
        let levels = Options.effortLevelsForModel(flavor: "codex", modelKey: "gpt-7-nova", metadata: codexMetadata())
        XCTAssertEqual(keys(levels), ["low", "persistent"])
        XCTAssertEqual(levels.map(\.name), ["Low", "Persistent"])
    }

    func testAModelWithoutListedEffortsFallsBackToTheBuiltInLevels() {
        XCTAssertEqual(
            keys(Options.effortLevelsForModel(flavor: "codex", modelKey: "gpt-6-luna", metadata: codexMetadata())),
            ["low", "medium", "high", "xhigh", "max"]
        )
        XCTAssertEqual(
            keys(Options.effortLevelsForModel(flavor: "codex", modelKey: "gpt-6.2-sol", metadata: codexMetadata())),
            ["low", "medium", "high", "xhigh", "max", "ultra"],
            "a model the list leaves out"
        )
        XCTAssertEqual(
            keys(Options.effortLevelsForModel(flavor: "codex", modelKey: "gpt-7-nova", metadata: codexMetadata(nil))),
            ["low", "medium", "high", "xhigh"],
            "no list: the conservative range"
        )
    }

    func testEffortsComeFromWhicheverListHasTheModel() {
        XCTAssertEqual(
            keys(Options.effortLevelsForModel(flavor: "codex", modelKey: "gpt-7-terra", metadata: codexMetadata(), machineCodexModels: Self.machineLive)),
            ["medium", "high"]
        )
        XCTAssertEqual(
            keys(Options.effortLevelsForModel(flavor: "codex", modelKey: "gpt-7-nova", metadata: codexMetadata(), machineCodexModels: Self.machineLive)),
            ["low", "persistent"]
        )
    }

    func testTheComposerShowsTheListedModelAndEffort() {
        let modes = ComposerModes(
            metadata: codexMetadata(),
            picks: ComposerPicks(modelMode: "gpt-7-nova", effortLevel: "persistent"),
            agentDefaultOverrides: [:]
        )
        XCTAssertEqual(modes.modelMode?.key, "gpt-7-nova")
        XCTAssertEqual(modes.modelMode?.name, "GPT-7 Nova")
        XCTAssertEqual(keys(modes.availableEffortLevels), ["low", "persistent"])
        XCTAssertEqual(modes.effortLevel?.key, "persistent")

        let fromMachine = ComposerModes(
            metadata: codexMetadata(nil),
            picks: ComposerPicks(modelMode: "gpt-7-terra", effortLevel: "high"),
            agentDefaultOverrides: [:],
            machineCodexModels: Self.machineLive
        )
        XCTAssertEqual(fromMachine.modelMode?.key, "gpt-7-terra")
        XCTAssertEqual(keys(fromMachine.availableEffortLevels), ["medium", "high"])
        XCTAssertEqual(fromMachine.effortLevel?.key, "high")
    }

    func testPickingAListedModelKeepsAnEffortItRuns() {
        let nova = ModeOption(key: "gpt-7-nova", name: "GPT-7 Nova")
        XCTAssertEqual(
            ComposerModes.patch(selectingModel: nova, flavor: "codex", metadata: codexMetadata(), sessionEffortLevel: "persistent"),
            SessionAgentModesPatch(modelMode: .string("gpt-7-nova"))
        )
        XCTAssertEqual(
            ComposerModes.patch(selectingModel: nova, flavor: "codex", metadata: codexMetadata(), sessionEffortLevel: "high"),
            SessionAgentModesPatch(modelMode: .string("gpt-7-nova"), effortLevel: .null)
        )
        let terra = ModeOption(key: "gpt-7-terra", name: "GPT-7 Terra")
        XCTAssertEqual(
            ComposerModes.patch(selectingModel: terra, flavor: "codex", metadata: codexMetadata(nil), sessionEffortLevel: "low",
                                machineCodexModels: Self.machineLive),
            SessionAgentModesPatch(modelMode: .string("gpt-7-terra"), effortLevel: .null)
        )
    }

    // MARK: The computer's list in the chat

    func testTheChatReadsTheComputersListOnlyForACodexSessionWithoutOne() {
        XCTAssertEqual(ChatSessionState.machineCodexModels(record(codexMetadata(nil)), machines: [machine()]), Self.machineLive)
        XCTAssertNil(ChatSessionState.machineCodexModels(record(codexMetadata()), machines: [machine()]), "the session lists its own")
        XCTAssertNil(ChatSessionState.machineCodexModels(record(codexMetadata(nil)), machines: [machine(codexModels: nil)]), "an older Happy CLI")
        let claude: JSONValue = .object(["flavor": .string("claude"), "machineId": .string("m1")])
        XCTAssertNil(ChatSessionState.machineCodexModels(record(claude), machines: [machine()]))
        let elsewhere = codexMetadata(nil, extra: ["machineId": .string("m2")])
        XCTAssertNil(ChatSessionState.machineCodexModels(record(elsewhere), machines: [machine()]))
    }

    // MARK: A new session

    func testANewSessionListsTheComputersModels() {
        let modes = ComposerModes.newSession(
            agentType: "codex",
            picks: ComposerPicks(modelMode: "gpt-7-nova", effortLevel: "persistent"),
            agentDefaultOverrides: [:],
            cliVersion: "1.2.7",
            codexModels: Self.live
        )
        XCTAssertEqual(keys(modes.availableModels), ["gpt-7-nova", "gpt-6.3-astra", "gpt-6-luna", "gpt-6.1-sol"],
                       "the code default Codex does not list keeps its row")
        XCTAssertEqual(modes.availableModels[1].description, "most capable")
        XCTAssertEqual(modes.modelMode?.key, "gpt-7-nova")
        XCTAssertEqual(keys(modes.availableEffortLevels), ["low", "persistent"])
        XCTAssertEqual(modes.effortLevel?.key, "persistent")
    }

    func testANewSessionWithoutAListOffersTheBuiltInCatalog() {
        let modes = ComposerModes.newSession(
            agentType: "codex",
            picks: ComposerPicks(),
            agentDefaultOverrides: [:],
            cliVersion: "1.2.7"
        )
        XCTAssertEqual(keys(modes.availableModels), keys(Options.hardcodedModelModes(flavor: "codex")))
        XCTAssertEqual(modes.modelMode?.key, "gpt-6.1-sol")
        let claude = ComposerModes.newSession(
            agentType: "claude", picks: ComposerPicks(), agentDefaultOverrides: [:], cliVersion: "1.2.7", codexModels: Self.live
        )
        XCTAssertFalse(keys(claude.availableModels).contains("gpt-7-nova"), "only Codex reads the list")
    }

    func testTheNewSessionComposerReadsThePickedComputersList() {
        let draft = NewSessionDraft(
            selectedMachineId: "m1", selectedPath: "/Users/steve/happy", agentType: .codex, pickedAgentType: .codex,
            modelMode: "gpt-7-terra", effortLevel: "high"
        )
        let choices = NewSessionChoices(.init(draft: draft, machines: [machine()], sessions: []))
        XCTAssertEqual(choices.modelOptions.map(\.key), ["gpt-7-terra", "gpt-6.1-sol"])
        XCTAssertEqual(choices.currentModel?.key, "gpt-7-terra")
        XCTAssertEqual(choices.effortOptions.map(\.key), ["medium", "high"])
        XCTAssertEqual(choices.currentEffort?.key, "high")

        let launch = try? NewSessionLaunch.resolve(
            draft: draft, pickedAgent: .codex, machines: [machine()], sessions: [],
            agentDefaultOverrides: [:], prompt: "hi", attachments: []
        ).get()
        XCTAssertEqual(launch?.modelMode, "gpt-7-terra")
        XCTAssertEqual(launch?.effortLevel, "high")

        let older = NewSessionChoices(.init(draft: draft, machines: [machine(codexModels: nil)], sessions: []))
        XCTAssertEqual(older.modelOptions.map(\.key), keys(Options.hardcodedModelModes(flavor: "codex")))
        XCTAssertEqual(older.currentModel?.key, "gpt-6.1-sol", "a pick the built-in catalog lacks falls to the default")
    }
}
