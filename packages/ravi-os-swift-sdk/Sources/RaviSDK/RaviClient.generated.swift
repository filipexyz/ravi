// GENERATED FILE - DO NOT EDIT.
// Run `ravi sdk swift generate` to regenerate.
// Drift is detected by `ravi sdk swift check`.

import Foundation

public final class RaviClient {
  private let transport: any RaviTransport

  public init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var access: AccessNamespace {
    AccessNamespace(transport: transport)
  }

  public var adapters: AdaptersNamespace {
    AdaptersNamespace(transport: transport)
  }

  public var agenda: AgendaNamespace {
    AgendaNamespace(transport: transport)
  }

  public var agents: AgentsNamespace {
    AgentsNamespace(transport: transport)
  }

  public var apps: AppsNamespace {
    AppsNamespace(transport: transport)
  }

  public var artifacts: ArtifactsNamespace {
    ArtifactsNamespace(transport: transport)
  }

  public var audio: AudioNamespace {
    AudioNamespace(transport: transport)
  }

  public var authority: AuthorityNamespace {
    AuthorityNamespace(transport: transport)
  }

  public var bases: BasesNamespace {
    BasesNamespace(transport: transport)
  }

  public var bridge: BridgeNamespace {
    BridgeNamespace(transport: transport)
  }

  public var bridges: BridgesNamespace {
    BridgesNamespace(transport: transport)
  }

  public var bug: BugNamespace {
    BugNamespace(transport: transport)
  }

  public var calendars: CalendarsNamespace {
    CalendarsNamespace(transport: transport)
  }

  public var channels: ChannelsNamespace {
    ChannelsNamespace(transport: transport)
  }

  public var chats: ChatsNamespace {
    ChatsNamespace(transport: transport)
  }

  public var cloud: CloudNamespace {
    CloudNamespace(transport: transport)
  }

  public var commands: CommandsNamespace {
    CommandsNamespace(transport: transport)
  }

  public var connectors: ConnectorsNamespace {
    ConnectorsNamespace(transport: transport)
  }

  public var contacts: ContactsNamespace {
    ContactsNamespace(transport: transport)
  }

  public var context: ContextNamespace {
    ContextNamespace(transport: transport)
  }

  public var costs: CostsNamespace {
    CostsNamespace(transport: transport)
  }

  public var credentials: CredentialsNamespace {
    CredentialsNamespace(transport: transport)
  }

  public var crm: CrmNamespace {
    CrmNamespace(transport: transport)
  }

  public var cron: CronNamespace {
    CronNamespace(transport: transport)
  }

  public var daemon: DaemonNamespace {
    DaemonNamespace(transport: transport)
  }

  public var db: DbNamespace {
    DbNamespace(transport: transport)
  }

  public var decisions: DecisionsNamespace {
    DecisionsNamespace(transport: transport)
  }

  public var devin: DevinNamespace {
    DevinNamespace(transport: transport)
  }

  public var eval: EvalNamespace {
    EvalNamespace(transport: transport)
  }

  public var feedback: FeedbackNamespace {
    FeedbackNamespace(transport: transport)
  }

  public var gmail: GmailNamespace {
    GmailNamespace(transport: transport)
  }

  public var heartbeat: HeartbeatNamespace {
    HeartbeatNamespace(transport: transport)
  }

  public var hooks: HooksNamespace {
    HooksNamespace(transport: transport)
  }

  public var identity: IdentityNamespace {
    IdentityNamespace(transport: transport)
  }

  public var image: ImageNamespace {
    ImageNamespace(transport: transport)
  }

  public var inbox: InboxNamespace {
    InboxNamespace(transport: transport)
  }

  public var insights: InsightsNamespace {
    InsightsNamespace(transport: transport)
  }

  public var instances: InstancesNamespace {
    InstancesNamespace(transport: transport)
  }

  public var invites: InvitesNamespace {
    InvitesNamespace(transport: transport)
  }

  public var jobs: JobsNamespace {
    JobsNamespace(transport: transport)
  }

  public var knowledge: KnowledgeNamespace {
    KnowledgeNamespace(transport: transport)
  }

  public var mail: MailNamespace {
    MailNamespace(transport: transport)
  }

  public var mcp: McpNamespace {
    McpNamespace(transport: transport)
  }

  public var media: MediaNamespace {
    MediaNamespace(transport: transport)
  }

  public var meetings: MeetingsNamespace {
    MeetingsNamespace(transport: transport)
  }

  public var metrics: MetricsNamespace {
    MetricsNamespace(transport: transport)
  }

  public var observers: ObserversNamespace {
    ObserversNamespace(transport: transport)
  }

  public var owner: OwnerNamespace {
    OwnerNamespace(transport: transport)
  }

  public var pages: PagesNamespace {
    PagesNamespace(transport: transport)
  }

  public var permissions: PermissionsNamespace {
    PermissionsNamespace(transport: transport)
  }

  public var pr: PrNamespace {
    PrNamespace(transport: transport)
  }

  public var projects: ProjectsNamespace {
    ProjectsNamespace(transport: transport)
  }

  public var prox: ProxNamespace {
    ProxNamespace(transport: transport)
  }

  public var react: ReactNamespace {
    ReactNamespace(transport: transport)
  }

  public var routes: RoutesNamespace {
    RoutesNamespace(transport: transport)
  }

  public var rules: RulesNamespace {
    RulesNamespace(transport: transport)
  }

  public var runtime: RuntimeNamespace {
    RuntimeNamespace(transport: transport)
  }

  public var sdk: SdkNamespace {
    SdkNamespace(transport: transport)
  }

  public var security: SecurityNamespace {
    SecurityNamespace(transport: transport)
  }

  public var self_: SelfNamespace {
    SelfNamespace(transport: transport)
  }

  public var sessions: SessionsNamespace {
    SessionsNamespace(transport: transport)
  }

  public var settings: SettingsNamespace {
    SettingsNamespace(transport: transport)
  }

  public var signals: SignalsNamespace {
    SignalsNamespace(transport: transport)
  }

  public var skillGates: SkillGatesNamespace {
    SkillGatesNamespace(transport: transport)
  }

  public var skills: SkillsNamespace {
    SkillsNamespace(transport: transport)
  }

  public var slack: SlackNamespace {
    SlackNamespace(transport: transport)
  }

  public var specs: SpecsNamespace {
    SpecsNamespace(transport: transport)
  }

  public var stickers: StickersNamespace {
    StickersNamespace(transport: transport)
  }

  public var sync: SyncNamespace {
    SyncNamespace(transport: transport)
  }

  public var tagRules: TagRulesNamespace {
    TagRulesNamespace(transport: transport)
  }

  public var tags: TagsNamespace {
    TagsNamespace(transport: transport)
  }

  public var tasks: TasksNamespace {
    TasksNamespace(transport: transport)
  }

  public var themes: ThemesNamespace {
    ThemesNamespace(transport: transport)
  }

  public var threads: ThreadsNamespace {
    ThreadsNamespace(transport: transport)
  }

  public var tools: ToolsNamespace {
    ToolsNamespace(transport: transport)
  }

  public var transcribe: TranscribeNamespace {
    TranscribeNamespace(transport: transport)
  }

  public var triggers: TriggersNamespace {
    TriggersNamespace(transport: transport)
  }

  public var video: VideoNamespace {
    VideoNamespace(transport: transport)
  }

  public var voice: VoiceNamespace {
    VoiceNamespace(transport: transport)
  }

  public var watch: WatchNamespace {
    WatchNamespace(transport: transport)
  }

  public var whatsapp: WhatsappNamespace {
    WhatsappNamespace(transport: transport)
  }

  public var widgets: WidgetsNamespace {
    WidgetsNamespace(transport: transport)
  }

  public var workObjects: WorkObjectsNamespace {
    WorkObjectsNamespace(transport: transport)
  }

  public var workflows: WorkflowsNamespace {
    WorkflowsNamespace(transport: transport)
  }

  public var yt: YtNamespace {
    YtNamespace(transport: transport)
  }

}

public struct AccessNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func request(_ url: String, _ options: AccessRequestOptions = .init()) async throws -> AccessRequestReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["url"] = try RaviJSON.fromEncodable(url)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["access"], command: "request", body: requestBody, as: AccessRequestReturn.self)
  }

  public func status(_ requestId: String, _ options: AccessStatusOptions = .init()) async throws -> AccessStatusReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["requestId"] = try RaviJSON.fromEncodable(requestId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["access"], command: "status", body: requestBody, as: AccessStatusReturn.self)
  }
}

public struct AdaptersNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func list(_ options: AdaptersListOptions = .init()) async throws -> AdaptersListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["adapters"], command: "list", body: requestBody, as: AdaptersListReturn.self)
  }

  public func show(_ adapterId: String) async throws -> AdaptersShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["adapterId"] = try RaviJSON.fromEncodable(adapterId)
    return try await transport.call(groupSegments: ["adapters"], command: "show", body: requestBody, as: AdaptersShowReturn.self)
  }
}

public struct AgendaNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func briefing(_ eventId: String, _ options: AgendaBriefingOptions = .init()) async throws -> AgendaBriefingReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["eventId"] = try RaviJSON.fromEncodable(eventId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agenda"], command: "briefing", body: requestBody, as: AgendaBriefingReturn.self)
  }

  public func list(_ options: AgendaListOptions = .init()) async throws -> AgendaListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agenda"], command: "list", body: requestBody, as: AgendaListReturn.self)
  }

  public func record(_ eventId: String, _ options: AgendaRecordOptions = .init()) async throws -> AgendaRecordReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["eventId"] = try RaviJSON.fromEncodable(eventId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agenda"], command: "record", body: requestBody, as: AgendaRecordReturn.self)
  }

  public func settings(_ options: AgendaSettingsOptions = .init()) async throws -> AgendaSettingsReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agenda"], command: "settings", body: requestBody, as: AgendaSettingsReturn.self)
  }

  public func show(_ eventId: String) async throws -> AgendaShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["eventId"] = try RaviJSON.fromEncodable(eventId)
    return try await transport.call(groupSegments: ["agenda"], command: "show", body: requestBody, as: AgendaShowReturn.self)
  }

  public func skip(_ eventId: String) async throws -> AgendaSkipReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["eventId"] = try RaviJSON.fromEncodable(eventId)
    return try await transport.call(groupSegments: ["agenda"], command: "skip", body: requestBody, as: AgendaSkipReturn.self)
  }

  public func status() async throws -> AgendaStatusReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["agenda"], command: "status", body: requestBody, as: AgendaStatusReturn.self)
  }

  public func undo(_ eventId: String, _ options: AgendaUndoOptions = .init()) async throws -> AgendaUndoReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["eventId"] = try RaviJSON.fromEncodable(eventId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agenda"], command: "undo", body: requestBody, as: AgendaUndoReturn.self)
  }
}

public struct AgentsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var requests: AgentsRequestsNamespace {
    AgentsRequestsNamespace(transport: transport)
  }

  public func ask(_ target: String, _ message: String, _ options: AgentsAskOptions = .init()) async throws -> AgentsAskReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["target"] = try RaviJSON.fromEncodable(target)
    requestBody["message"] = try RaviJSON.fromEncodable(message)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agents"], command: "ask", body: requestBody, as: AgentsAskReturn.self)
  }

  public func create(_ id: String, _ cwd: String, _ options: AgentsCreateOptions = .init()) async throws -> AgentsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    requestBody["cwd"] = try RaviJSON.fromEncodable(cwd)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agents"], command: "create", body: requestBody, as: AgentsCreateReturn.self)
  }

  public func debounce(_ id: String, _ ms: String? = nil) async throws -> AgentsDebounceReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    if let ms {
      requestBody["ms"] = try RaviJSON.fromEncodable(ms)
    }
    return try await transport.call(groupSegments: ["agents"], command: "debounce", body: requestBody, as: AgentsDebounceReturn.self)
  }

  public func debug(_ id: String, _ nameOrKey: String? = nil, _ options: AgentsDebugOptions = .init()) async throws -> AgentsDebugReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    if let nameOrKey {
      requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agents"], command: "debug", body: requestBody, as: AgentsDebugReturn.self)
  }

  public func delete(_ id: String, _ options: AgentsDeleteOptions = .init()) async throws -> AgentsDeleteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agents"], command: "delete", body: requestBody, as: AgentsDeleteReturn.self)
  }

  public func directory(_ query: String? = nil, _ options: AgentsDirectoryOptions = .init()) async throws -> AgentsDirectoryReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let query {
      requestBody["query"] = try RaviJSON.fromEncodable(query)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agents"], command: "directory", body: requestBody, as: AgentsDirectoryReturn.self)
  }

  public func install(_ ref: String, _ options: AgentsInstallOptions = .init()) async throws -> AgentsInstallReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["ref"] = try RaviJSON.fromEncodable(ref)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agents"], command: "install", body: requestBody, as: AgentsInstallReturn.self)
  }

  public func list(_ options: AgentsListOptions = .init()) async throws -> AgentsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agents"], command: "list", body: requestBody, as: AgentsListReturn.self)
  }

  public func listing(_ id: String, _ state: String? = nil, _ options: AgentsListingOptions = .init()) async throws -> AgentsListingReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    if let state {
      requestBody["state"] = try RaviJSON.fromEncodable(state)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agents"], command: "listing", body: requestBody, as: AgentsListingReturn.self)
  }

  public func modelBroker(_ id: String, _ options: AgentsModelBrokerOptions = .init()) async throws -> AgentsModelBrokerReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agents"], command: "model-broker", body: requestBody, as: AgentsModelBrokerReturn.self)
  }

  public func permissions(_ id: String, _ profile: String? = nil, _ options: AgentsPermissionsOptions = .init()) async throws -> AgentsPermissionsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    if let profile {
      requestBody["profile"] = try RaviJSON.fromEncodable(profile)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agents"], command: "permissions", body: requestBody, as: AgentsPermissionsReturn.self)
  }

  public func publish(_ id: String, _ options: AgentsPublishOptions = .init()) async throws -> AgentsPublishReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agents"], command: "publish", body: requestBody, as: AgentsPublishReturn.self)
  }

  public func requestsCommand(_ id: String, _ state: String? = nil, _ options: AgentsRequestsOptions = .init()) async throws -> AgentsRequestsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    if let state {
      requestBody["state"] = try RaviJSON.fromEncodable(state)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agents"], command: "requests", body: requestBody, as: AgentsRequestsReturn.self)
  }

  public func reset(_ id: String, _ nameOrKey: String? = nil, _ options: AgentsResetOptions = .init()) async throws -> AgentsResetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    if let nameOrKey {
      requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agents"], command: "reset", body: requestBody, as: AgentsResetReturn.self)
  }

  public func search(_ query: String? = nil, _ options: AgentsSearchOptions = .init()) async throws -> AgentsSearchReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let query {
      requestBody["query"] = try RaviJSON.fromEncodable(query)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agents"], command: "search", body: requestBody, as: AgentsSearchReturn.self)
  }

  public func session(_ id: String) async throws -> AgentsSessionReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["agents"], command: "session", body: requestBody, as: AgentsSessionReturn.self)
  }

  public func set(_ id: String, _ key: String, _ value: String, _ options: AgentsSetOptions = .init()) async throws -> AgentsSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    requestBody["value"] = try RaviJSON.fromEncodable(value)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agents"], command: "set", body: requestBody, as: AgentsSetReturn.self)
  }

  public func show(_ id: String) async throws -> AgentsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["agents"], command: "show", body: requestBody, as: AgentsShowReturn.self)
  }

  public func specMode(_ id: String, _ enabled: String? = nil) async throws -> AgentsSpecModeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    if let enabled {
      requestBody["enabled"] = try RaviJSON.fromEncodable(enabled)
    }
    return try await transport.call(groupSegments: ["agents"], command: "spec-mode", body: requestBody, as: AgentsSpecModeReturn.self)
  }

  public func syncInstructions(_ options: AgentsSyncInstructionsOptions = .init()) async throws -> AgentsSyncInstructionsReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agents"], command: "sync-instructions", body: requestBody, as: AgentsSyncInstructionsReturn.self)
  }

  public func update(_ id: String, _ options: AgentsUpdateOptions = .init()) async throws -> AgentsUpdateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agents"], command: "update", body: requestBody, as: AgentsUpdateReturn.self)
  }
}

public struct AgentsRequestsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func cancel(_ id: String) async throws -> AgentsRequestsCancelReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["agents","requests"], command: "cancel", body: requestBody, as: AgentsRequestsCancelReturn.self)
  }

  public func list(_ options: AgentsRequestsListOptions = .init()) async throws -> AgentsRequestsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["agents","requests"], command: "list", body: requestBody, as: AgentsRequestsListReturn.self)
  }
}

public struct AppsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var hooks: AppsHooksNamespace {
    AppsHooksNamespace(transport: transport)
  }

  public var index: AppsIndexNamespace {
    AppsIndexNamespace(transport: transport)
  }

  public func allow(_ id: String, _ options: AppsAllowOptions) async throws -> AppsAllowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["apps"], command: "allow", body: requestBody, as: AppsAllowReturn.self)
  }

  public func check(_ id: String? = nil) async throws -> AppsCheckReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let id {
      requestBody["id"] = try RaviJSON.fromEncodable(id)
    }
    return try await transport.call(groupSegments: ["apps"], command: "check", body: requestBody, as: AppsCheckReturn.self)
  }

  public func delete(_ id: String, _ options: AppsDeleteOptions = .init()) async throws -> AppsDeleteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["apps"], command: "delete", body: requestBody, as: AppsDeleteReturn.self)
  }

  public func guide(_ id: String? = nil) async throws -> AppsGuideReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let id {
      requestBody["id"] = try RaviJSON.fromEncodable(id)
    }
    return try await transport.call(groupSegments: ["apps"], command: "guide", body: requestBody, as: AppsGuideReturn.self)
  }

  public func importCli(_ command: String, _ options: AppsImportCliOptions = .init()) async throws -> AppsImportCliReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["command"] = try RaviJSON.fromEncodable(command)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["apps"], command: "import-cli", body: requestBody, as: AppsImportCliReturn.self)
  }

  public func install(_ id: String? = nil, _ options: AppsInstallOptions = .init()) async throws -> AppsInstallReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let id {
      requestBody["id"] = try RaviJSON.fromEncodable(id)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["apps"], command: "install", body: requestBody, as: AppsInstallReturn.self)
  }

  public func list(_ options: AppsListOptions = .init()) async throws -> AppsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["apps"], command: "list", body: requestBody, as: AppsListReturn.self)
  }

  public func prompts(_ id: String? = nil) async throws -> AppsPromptsReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let id {
      requestBody["id"] = try RaviJSON.fromEncodable(id)
    }
    return try await transport.call(groupSegments: ["apps"], command: "prompts", body: requestBody, as: AppsPromptsReturn.self)
  }

  public func refresh() async throws -> AppsRefreshReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["apps"], command: "refresh", body: requestBody, as: AppsRefreshReturn.self)
  }

  public func revoke(_ id: String, _ options: AppsRevokeOptions) async throws -> AppsRevokeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["apps"], command: "revoke", body: requestBody, as: AppsRevokeReturn.self)
  }

  public func rollback(_ id: String, _ options: AppsRollbackOptions = .init()) async throws -> AppsRollbackReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["apps"], command: "rollback", body: requestBody, as: AppsRollbackReturn.self)
  }

  public func run(_ id: String, _ operation: String? = nil, _ args: [String]? = nil, _ options: AppsRunOptions = .init()) async throws -> AppsRunReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    if let operation {
      requestBody["operation"] = try RaviJSON.fromEncodable(operation)
    }
    if let args {
      requestBody["args"] = try RaviJSON.fromEncodable(args)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["apps"], command: "run", body: requestBody, as: AppsRunReturn.self)
  }

  public func scaffold(_ id: String, _ options: AppsScaffoldOptions = .init()) async throws -> AppsScaffoldReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["apps"], command: "scaffold", body: requestBody, as: AppsScaffoldReturn.self)
  }

  public func search(_ query: String? = nil, _ options: AppsSearchOptions = .init()) async throws -> AppsSearchReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let query {
      requestBody["query"] = try RaviJSON.fromEncodable(query)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["apps"], command: "search", body: requestBody, as: AppsSearchReturn.self)
  }

  public func show(_ id: String) async throws -> AppsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["apps"], command: "show", body: requestBody, as: AppsShowReturn.self)
  }

  public func trust(_ id: String, _ options: AppsTrustOptions = .init()) async throws -> AppsTrustReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["apps"], command: "trust", body: requestBody, as: AppsTrustReturn.self)
  }

  public func uninstall(_ id: String) async throws -> AppsUninstallReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["apps"], command: "uninstall", body: requestBody, as: AppsUninstallReturn.self)
  }

  public func untrust(_ id: String) async throws -> AppsUntrustReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["apps"], command: "untrust", body: requestBody, as: AppsUntrustReturn.self)
  }

  public func update(_ id: String, _ options: AppsUpdateOptions = .init()) async throws -> AppsUpdateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["apps"], command: "update", body: requestBody, as: AppsUpdateReturn.self)
  }

  public func verify(_ id: String? = nil) async throws -> AppsVerifyReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let id {
      requestBody["id"] = try RaviJSON.fromEncodable(id)
    }
    return try await transport.call(groupSegments: ["apps"], command: "verify", body: requestBody, as: AppsVerifyReturn.self)
  }
}

public struct AppsHooksNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func list(_ options: AppsHooksListOptions = .init()) async throws -> AppsHooksListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["apps","hooks"], command: "list", body: requestBody, as: AppsHooksListReturn.self)
  }

  public func off(_ app: String, _ options: AppsHooksOffOptions = .init()) async throws -> AppsHooksOffReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["app"] = try RaviJSON.fromEncodable(app)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["apps","hooks"], command: "off", body: requestBody, as: AppsHooksOffReturn.self)
  }

  public func on(_ app: String, _ options: AppsHooksOnOptions = .init()) async throws -> AppsHooksOnReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["app"] = try RaviJSON.fromEncodable(app)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["apps","hooks"], command: "on", body: requestBody, as: AppsHooksOnReturn.self)
  }
}

public struct AppsIndexNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func sign(_ file: String, _ options: AppsIndexSignOptions = .init()) async throws -> AppsIndexSignReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["file"] = try RaviJSON.fromEncodable(file)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["apps","index"], command: "sign", body: requestBody, as: AppsIndexSignReturn.self)
  }
}

public struct ArtifactsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var release: ArtifactsReleaseNamespace {
    ArtifactsReleaseNamespace(transport: transport)
  }

  public func archive(_ id: String) async throws -> ArtifactsArchiveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["artifacts"], command: "archive", body: requestBody, as: ArtifactsArchiveReturn.self)
  }

  public func attach(_ id: String, _ targetType: String, _ targetId: String, _ options: ArtifactsAttachOptions = .init()) async throws -> ArtifactsAttachReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    requestBody["targetType"] = try RaviJSON.fromEncodable(targetType)
    requestBody["targetId"] = try RaviJSON.fromEncodable(targetId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["artifacts"], command: "attach", body: requestBody, as: ArtifactsAttachReturn.self)
  }

  public func blob(_ id: String) async throws -> ArtifactsBlobReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.callBinary(groupSegments: ["artifacts"], command: "blob", body: requestBody)
  }

  public func create(_ options: ArtifactsCreateOptions = .init()) async throws -> ArtifactsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["artifacts"], command: "create", body: requestBody, as: ArtifactsCreateReturn.self)
  }

  public func event(_ id: String, _ eventType: String, _ options: ArtifactsEventOptions = .init()) async throws -> ArtifactsEventReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    requestBody["eventType"] = try RaviJSON.fromEncodable(eventType)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["artifacts"], command: "event", body: requestBody, as: ArtifactsEventReturn.self)
  }

  public func events(_ id: String) async throws -> ArtifactsEventsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["artifacts"], command: "events", body: requestBody, as: ArtifactsEventsReturn.self)
  }

  public func list(_ options: ArtifactsListOptions = .init()) async throws -> ArtifactsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["artifacts"], command: "list", body: requestBody, as: ArtifactsListReturn.self)
  }

  public func publish(_ target: String, _ options: ArtifactsPublishOptions = .init()) async throws -> ArtifactsPublishReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["target"] = try RaviJSON.fromEncodable(target)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["artifacts"], command: "publish", body: requestBody, as: ArtifactsPublishReturn.self)
  }

  public func restore(_ id: String, _ options: ArtifactsRestoreOptions = .init()) async throws -> ArtifactsRestoreReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["artifacts"], command: "restore", body: requestBody, as: ArtifactsRestoreReturn.self)
  }

  public func show(_ id: String) async throws -> ArtifactsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["artifacts"], command: "show", body: requestBody, as: ArtifactsShowReturn.self)
  }

  public func snapshot(_ id: String, _ options: ArtifactsSnapshotOptions = .init()) async throws -> ArtifactsSnapshotReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["artifacts"], command: "snapshot", body: requestBody, as: ArtifactsSnapshotReturn.self)
  }

  public func update(_ id: String, _ options: ArtifactsUpdateOptions = .init()) async throws -> ArtifactsUpdateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["artifacts"], command: "update", body: requestBody, as: ArtifactsUpdateReturn.self)
  }

  public func version(_ id: String, _ options: ArtifactsVersionOptions = .init()) async throws -> ArtifactsVersionReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["artifacts"], command: "version", body: requestBody, as: ArtifactsVersionReturn.self)
  }

  public func versions(_ id: String) async throws -> ArtifactsVersionsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["artifacts"], command: "versions", body: requestBody, as: ArtifactsVersionsReturn.self)
  }
}

public struct ArtifactsReleaseNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func activate(_ id: String, _ options: ArtifactsReleaseActivateOptions = .init()) async throws -> ArtifactsReleaseActivateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["artifacts","release"], command: "activate", body: requestBody, as: ArtifactsReleaseActivateReturn.self)
  }
}

public struct AudioNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func blob(_ id: String) async throws -> AudioBlobReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.callBinary(groupSegments: ["audio"], command: "blob", body: requestBody)
  }

  public func generate(_ text: String? = nil, _ options: AudioGenerateOptions = .init()) async throws -> AudioGenerateReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let text {
      requestBody["text"] = try RaviJSON.fromEncodable(text)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["audio"], command: "generate", body: requestBody, as: AudioGenerateReturn.self)
  }

  public func pending(_ options: AudioPendingOptions = .init()) async throws -> AudioPendingReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["audio"], command: "pending", body: requestBody, as: AudioPendingReturn.self)
  }

  public func tts(_ text: String, _ options: AudioTtsOptions = .init()) async throws -> AudioTtsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["text"] = try RaviJSON.fromEncodable(text)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["audio"], command: "tts", body: requestBody, as: AudioTtsReturn.self)
  }

  public func voices(_ options: AudioVoicesOptions = .init()) async throws -> AudioVoicesReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["audio"], command: "voices", body: requestBody, as: AudioVoicesReturn.self)
  }
}

public struct AuthorityNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func parity(_ options: AuthorityParityOptions = .init()) async throws -> AuthorityParityReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["authority"], command: "parity", body: requestBody, as: AuthorityParityReturn.self)
  }

  public func status() async throws -> AuthorityStatusReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["authority"], command: "status", body: requestBody, as: AuthorityStatusReturn.self)
  }
}

public struct BasesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var charts: BasesChartsNamespace {
    BasesChartsNamespace(transport: transport)
  }

  public var props: BasesPropsNamespace {
    BasesPropsNamespace(transport: transport)
  }

  public var rows: BasesRowsNamespace {
    BasesRowsNamespace(transport: transport)
  }

  public var views: BasesViewsNamespace {
    BasesViewsNamespace(transport: transport)
  }

  public func aggregate(_ base: String, _ options: BasesAggregateOptions = .init()) async throws -> BasesAggregateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases"], command: "aggregate", body: requestBody, as: BasesAggregateReturn.self)
  }

  public func archive(_ base: String, _ options: BasesArchiveOptions = .init()) async throws -> BasesArchiveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases"], command: "archive", body: requestBody, as: BasesArchiveReturn.self)
  }

  public func create(_ name: String, _ options: BasesCreateOptions = .init()) async throws -> BasesCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases"], command: "create", body: requestBody, as: BasesCreateReturn.self)
  }

  public func list(_ options: BasesListOptions = .init()) async throws -> BasesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases"], command: "list", body: requestBody, as: BasesListReturn.self)
  }

  public func restore(_ base: String, _ options: BasesRestoreOptions = .init()) async throws -> BasesRestoreReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases"], command: "restore", body: requestBody, as: BasesRestoreReturn.self)
  }

  public func show(_ base: String, _ options: BasesShowOptions = .init()) async throws -> BasesShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases"], command: "show", body: requestBody, as: BasesShowReturn.self)
  }

  public func subscribe(_ base: String, _ options: BasesSubscribeOptions = .init()) async throws -> BasesSubscribeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases"], command: "subscribe", body: requestBody, as: BasesSubscribeReturn.self)
  }

  public func subscriptions(_ base: String, _ options: BasesSubscriptionsOptions = .init()) async throws -> BasesSubscriptionsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases"], command: "subscriptions", body: requestBody, as: BasesSubscriptionsReturn.self)
  }

  public func unsubscribe(_ base: String, _ subscription: String, _ options: BasesUnsubscribeOptions = .init()) async throws -> BasesUnsubscribeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["subscription"] = try RaviJSON.fromEncodable(subscription)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases"], command: "unsubscribe", body: requestBody, as: BasesUnsubscribeReturn.self)
  }

  public func update(_ base: String, _ options: BasesUpdateOptions = .init()) async throws -> BasesUpdateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases"], command: "update", body: requestBody, as: BasesUpdateReturn.self)
  }
}

public struct BasesChartsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func archive(_ base: String, _ chart: String, _ options: BasesChartsArchiveOptions = .init()) async throws -> BasesChartsArchiveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["chart"] = try RaviJSON.fromEncodable(chart)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","charts"], command: "archive", body: requestBody, as: BasesChartsArchiveReturn.self)
  }

  public func create(_ base: String, _ options: BasesChartsCreateOptions = .init()) async throws -> BasesChartsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","charts"], command: "create", body: requestBody, as: BasesChartsCreateReturn.self)
  }

  public func data(_ base: String, _ chart: String, _ options: BasesChartsDataOptions = .init()) async throws -> BasesChartsDataReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["chart"] = try RaviJSON.fromEncodable(chart)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","charts"], command: "data", body: requestBody, as: BasesChartsDataReturn.self)
  }

  public func list(_ base: String, _ options: BasesChartsListOptions = .init()) async throws -> BasesChartsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","charts"], command: "list", body: requestBody, as: BasesChartsListReturn.self)
  }

  public func show(_ base: String, _ chart: String, _ options: BasesChartsShowOptions = .init()) async throws -> BasesChartsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["chart"] = try RaviJSON.fromEncodable(chart)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","charts"], command: "show", body: requestBody, as: BasesChartsShowReturn.self)
  }

  public func update(_ base: String, _ chart: String, _ options: BasesChartsUpdateOptions = .init()) async throws -> BasesChartsUpdateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["chart"] = try RaviJSON.fromEncodable(chart)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","charts"], command: "update", body: requestBody, as: BasesChartsUpdateReturn.self)
  }
}

public struct BasesPropsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func add(_ base: String, _ name: String, _ options: BasesPropsAddOptions = .init()) async throws -> BasesPropsAddReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","props"], command: "add", body: requestBody, as: BasesPropsAddReturn.self)
  }

  public func delete(_ base: String, _ prop: String, _ options: BasesPropsDeleteOptions = .init()) async throws -> BasesPropsDeleteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["prop"] = try RaviJSON.fromEncodable(prop)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","props"], command: "delete", body: requestBody, as: BasesPropsDeleteReturn.self)
  }

  public func list(_ base: String, _ options: BasesPropsListOptions = .init()) async throws -> BasesPropsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","props"], command: "list", body: requestBody, as: BasesPropsListReturn.self)
  }

  public func restore(_ base: String, _ prop: String, _ options: BasesPropsRestoreOptions = .init()) async throws -> BasesPropsRestoreReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["prop"] = try RaviJSON.fromEncodable(prop)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","props"], command: "restore", body: requestBody, as: BasesPropsRestoreReturn.self)
  }

  public func update(_ base: String, _ prop: String, _ options: BasesPropsUpdateOptions = .init()) async throws -> BasesPropsUpdateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["prop"] = try RaviJSON.fromEncodable(prop)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","props"], command: "update", body: requestBody, as: BasesPropsUpdateReturn.self)
  }
}

public struct BasesRowsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func add(_ base: String, _ options: BasesRowsAddOptions = .init()) async throws -> BasesRowsAddReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","rows"], command: "add", body: requestBody, as: BasesRowsAddReturn.self)
  }

  public func approve(_ base: String, _ row: String, _ prop: String, _ options: BasesRowsApproveOptions = .init()) async throws -> BasesRowsApproveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["row"] = try RaviJSON.fromEncodable(row)
    requestBody["prop"] = try RaviJSON.fromEncodable(prop)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","rows"], command: "approve", body: requestBody, as: BasesRowsApproveReturn.self)
  }

  public func archive(_ base: String, _ row: String, _ options: BasesRowsArchiveOptions = .init()) async throws -> BasesRowsArchiveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["row"] = try RaviJSON.fromEncodable(row)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","rows"], command: "archive", body: requestBody, as: BasesRowsArchiveReturn.self)
  }

  public func export(_ base: String, _ options: BasesRowsExportOptions = .init()) async throws -> BasesRowsExportReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","rows"], command: "export", body: requestBody, as: BasesRowsExportReturn.self)
  }

  public func fill(_ base: String, _ row: String, _ prop: String, _ options: BasesRowsFillOptions = .init()) async throws -> BasesRowsFillReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["row"] = try RaviJSON.fromEncodable(row)
    requestBody["prop"] = try RaviJSON.fromEncodable(prop)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","rows"], command: "fill", body: requestBody, as: BasesRowsFillReturn.self)
  }

  public func get(_ base: String, _ row: String, _ options: BasesRowsGetOptions = .init()) async throws -> BasesRowsGetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["row"] = try RaviJSON.fromEncodable(row)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","rows"], command: "get", body: requestBody, as: BasesRowsGetReturn.self)
  }

  public func history(_ base: String, _ row: String, _ options: BasesRowsHistoryOptions = .init()) async throws -> BasesRowsHistoryReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["row"] = try RaviJSON.fromEncodable(row)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","rows"], command: "history", body: requestBody, as: BasesRowsHistoryReturn.self)
  }

  public func import_(_ base: String, _ file: String, _ options: BasesRowsImportOptions = .init()) async throws -> BasesRowsImportReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["file"] = try RaviJSON.fromEncodable(file)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","rows"], command: "import", body: requestBody, as: BasesRowsImportReturn.self)
  }

  public func purge(_ base: String, _ row: String, _ options: BasesRowsPurgeOptions = .init()) async throws -> BasesRowsPurgeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["row"] = try RaviJSON.fromEncodable(row)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","rows"], command: "purge", body: requestBody, as: BasesRowsPurgeReturn.self)
  }

  public func query(_ base: String, _ options: BasesRowsQueryOptions = .init()) async throws -> BasesRowsQueryReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","rows"], command: "query", body: requestBody, as: BasesRowsQueryReturn.self)
  }

  public func reject(_ base: String, _ row: String, _ prop: String, _ options: BasesRowsRejectOptions = .init()) async throws -> BasesRowsRejectReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["row"] = try RaviJSON.fromEncodable(row)
    requestBody["prop"] = try RaviJSON.fromEncodable(prop)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","rows"], command: "reject", body: requestBody, as: BasesRowsRejectReturn.self)
  }

  public func requestApproval(_ base: String, _ row: String, _ prop: String, _ options: BasesRowsRequestApprovalOptions = .init()) async throws -> BasesRowsRequestApprovalReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["row"] = try RaviJSON.fromEncodable(row)
    requestBody["prop"] = try RaviJSON.fromEncodable(prop)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","rows"], command: "request-approval", body: requestBody, as: BasesRowsRequestApprovalReturn.self)
  }

  public func rerun(_ base: String, _ row: String, _ prop: String, _ options: BasesRowsRerunOptions = .init()) async throws -> BasesRowsRerunReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["row"] = try RaviJSON.fromEncodable(row)
    requestBody["prop"] = try RaviJSON.fromEncodable(prop)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","rows"], command: "rerun", body: requestBody, as: BasesRowsRerunReturn.self)
  }

  public func restore(_ base: String, _ row: String, _ options: BasesRowsRestoreOptions = .init()) async throws -> BasesRowsRestoreReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["row"] = try RaviJSON.fromEncodable(row)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","rows"], command: "restore", body: requestBody, as: BasesRowsRestoreReturn.self)
  }

  public func update(_ base: String, _ row: String, _ options: BasesRowsUpdateOptions = .init()) async throws -> BasesRowsUpdateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["row"] = try RaviJSON.fromEncodable(row)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","rows"], command: "update", body: requestBody, as: BasesRowsUpdateReturn.self)
  }
}

public struct BasesViewsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func archive(_ base: String, _ view: String, _ options: BasesViewsArchiveOptions = .init()) async throws -> BasesViewsArchiveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["view"] = try RaviJSON.fromEncodable(view)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","views"], command: "archive", body: requestBody, as: BasesViewsArchiveReturn.self)
  }

  public func bind(_ base: String, _ view: String, _ widget: String, _ options: BasesViewsBindOptions = .init()) async throws -> BasesViewsBindReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["view"] = try RaviJSON.fromEncodable(view)
    requestBody["widget"] = try RaviJSON.fromEncodable(widget)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","views"], command: "bind", body: requestBody, as: BasesViewsBindReturn.self)
  }

  public func create(_ base: String, _ options: BasesViewsCreateOptions = .init()) async throws -> BasesViewsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","views"], command: "create", body: requestBody, as: BasesViewsCreateReturn.self)
  }

  public func list(_ base: String, _ options: BasesViewsListOptions = .init()) async throws -> BasesViewsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","views"], command: "list", body: requestBody, as: BasesViewsListReturn.self)
  }

  public func query(_ base: String, _ view: String, _ options: BasesViewsQueryOptions = .init()) async throws -> BasesViewsQueryReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["view"] = try RaviJSON.fromEncodable(view)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","views"], command: "query", body: requestBody, as: BasesViewsQueryReturn.self)
  }

  public func share(_ base: String, _ view: String, _ options: BasesViewsShareOptions = .init()) async throws -> BasesViewsShareReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["view"] = try RaviJSON.fromEncodable(view)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","views"], command: "share", body: requestBody, as: BasesViewsShareReturn.self)
  }

  public func show(_ base: String, _ view: String, _ options: BasesViewsShowOptions = .init()) async throws -> BasesViewsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["view"] = try RaviJSON.fromEncodable(view)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","views"], command: "show", body: requestBody, as: BasesViewsShowReturn.self)
  }

  public func update(_ base: String, _ view: String, _ options: BasesViewsUpdateOptions = .init()) async throws -> BasesViewsUpdateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["base"] = try RaviJSON.fromEncodable(base)
    requestBody["view"] = try RaviJSON.fromEncodable(view)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bases","views"], command: "update", body: requestBody, as: BasesViewsUpdateReturn.self)
  }
}

public struct BridgeNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func enroll(_ file: String, _ options: BridgeEnrollOptions = .init()) async throws -> BridgeEnrollReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["file"] = try RaviJSON.fromEncodable(file)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bridge"], command: "enroll", body: requestBody, as: BridgeEnrollReturn.self)
  }

  public func init_(_ options: BridgeInitOptions = .init()) async throws -> BridgeInitReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bridge"], command: "init", body: requestBody, as: BridgeInitReturn.self)
  }

  public func revoke(_ id: String, _ options: BridgeRevokeOptions = .init()) async throws -> BridgeRevokeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bridge"], command: "revoke", body: requestBody, as: BridgeRevokeReturn.self)
  }
}

public struct BridgesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func create(_ options: BridgesCreateOptions = .init()) async throws -> BridgesCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bridges"], command: "create", body: requestBody, as: BridgesCreateReturn.self)
  }

  public func list(_ options: BridgesListOptions = .init()) async throws -> BridgesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bridges"], command: "list", body: requestBody, as: BridgesListReturn.self)
  }

  public func revoke(_ id: String, _ options: BridgesRevokeOptions = .init()) async throws -> BridgesRevokeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bridges"], command: "revoke", body: requestBody, as: BridgesRevokeReturn.self)
  }
}

public struct BugNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func comment(_ id: String, _ options: BugCommentOptions = .init()) async throws -> BugCommentReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bug"], command: "comment", body: requestBody, as: BugCommentReturn.self)
  }

  public func list(_ options: BugListOptions = .init()) async throws -> BugListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bug"], command: "list", body: requestBody, as: BugListReturn.self)
  }

  public func report(_ options: BugReportOptions = .init()) async throws -> BugReportReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bug"], command: "report", body: requestBody, as: BugReportReturn.self)
  }

  public func status(_ id: String, _ options: BugStatusOptions = .init()) async throws -> BugStatusReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["bug"], command: "status", body: requestBody, as: BugStatusReturn.self)
  }
}

public struct CalendarsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var events: CalendarsEventsNamespace {
    CalendarsEventsNamespace(transport: transport)
  }

  public func availability(_ options: CalendarsAvailabilityOptions = .init()) async throws -> CalendarsAvailabilityReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["calendars"], command: "availability", body: requestBody, as: CalendarsAvailabilityReturn.self)
  }

  public func create(_ options: CalendarsCreateOptions = .init()) async throws -> CalendarsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["calendars"], command: "create", body: requestBody, as: CalendarsCreateReturn.self)
  }

  public func disable(_ calendar: String) async throws -> CalendarsDisableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["calendar"] = try RaviJSON.fromEncodable(calendar)
    return try await transport.call(groupSegments: ["calendars"], command: "disable", body: requestBody, as: CalendarsDisableReturn.self)
  }

  public func list(_ options: CalendarsListOptions = .init()) async throws -> CalendarsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["calendars"], command: "list", body: requestBody, as: CalendarsListReturn.self)
  }

  public func share(_ calendar: String, _ options: CalendarsShareOptions = .init()) async throws -> CalendarsShareReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["calendar"] = try RaviJSON.fromEncodable(calendar)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["calendars"], command: "share", body: requestBody, as: CalendarsShareReturn.self)
  }

  public func show(_ calendar: String, _ options: CalendarsShowOptions = .init()) async throws -> CalendarsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["calendar"] = try RaviJSON.fromEncodable(calendar)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["calendars"], command: "show", body: requestBody, as: CalendarsShowReturn.self)
  }
}

public struct CalendarsEventsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func cancel(_ event: String, _ options: CalendarsEventsCancelOptions = .init()) async throws -> CalendarsEventsCancelReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["event"] = try RaviJSON.fromEncodable(event)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["calendars","events"], command: "cancel", body: requestBody, as: CalendarsEventsCancelReturn.self)
  }

  public func create(_ options: CalendarsEventsCreateOptions = .init()) async throws -> CalendarsEventsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["calendars","events"], command: "create", body: requestBody, as: CalendarsEventsCreateReturn.self)
  }

  public func list(_ options: CalendarsEventsListOptions = .init()) async throws -> CalendarsEventsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["calendars","events"], command: "list", body: requestBody, as: CalendarsEventsListReturn.self)
  }

  public func read(_ event: String) async throws -> CalendarsEventsReadReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["event"] = try RaviJSON.fromEncodable(event)
    return try await transport.call(groupSegments: ["calendars","events"], command: "read", body: requestBody, as: CalendarsEventsReadReturn.self)
  }

  public func respond(_ event: String, _ options: CalendarsEventsRespondOptions = .init()) async throws -> CalendarsEventsRespondReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["event"] = try RaviJSON.fromEncodable(event)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["calendars","events"], command: "respond", body: requestBody, as: CalendarsEventsRespondReturn.self)
  }

  public func update(_ event: String, _ options: CalendarsEventsUpdateOptions = .init()) async throws -> CalendarsEventsUpdateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["event"] = try RaviJSON.fromEncodable(event)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["calendars","events"], command: "update", body: requestBody, as: CalendarsEventsUpdateReturn.self)
  }
}

public struct ChannelsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var backend: ChannelsBackendNamespace {
    ChannelsBackendNamespace(transport: transport)
  }

  public func create(_ name: String, _ options: ChannelsCreateOptions = .init()) async throws -> ChannelsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["channels"], command: "create", body: requestBody, as: ChannelsCreateReturn.self)
  }

  public func list(_ options: ChannelsListOptions = .init()) async throws -> ChannelsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["channels"], command: "list", body: requestBody, as: ChannelsListReturn.self)
  }

  public func probe() async throws -> ChannelsProbeReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["channels"], command: "probe", body: requestBody, as: ChannelsProbeReturn.self)
  }

  public func restart(_ options: ChannelsRestartOptions = .init()) async throws -> ChannelsRestartReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["channels"], command: "restart", body: requestBody, as: ChannelsRestartReturn.self)
  }

  public func set(_ name: String, _ key: String, _ value: String, _ options: ChannelsSetOptions = .init()) async throws -> ChannelsSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    requestBody["value"] = try RaviJSON.fromEncodable(value)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["channels"], command: "set", body: requestBody, as: ChannelsSetReturn.self)
  }

  public func shadowReport(_ name: String, _ options: ChannelsShadowReportOptions = .init()) async throws -> ChannelsShadowReportReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["channels"], command: "shadow-report", body: requestBody, as: ChannelsShadowReportReturn.self)
  }

  public func show(_ name: String) async throws -> ChannelsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    return try await transport.call(groupSegments: ["channels"], command: "show", body: requestBody, as: ChannelsShowReturn.self)
  }

  public func start(_ options: ChannelsStartOptions = .init()) async throws -> ChannelsStartReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["channels"], command: "start", body: requestBody, as: ChannelsStartReturn.self)
  }

  public func status() async throws -> ChannelsStatusReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["channels"], command: "status", body: requestBody, as: ChannelsStatusReturn.self)
  }

  public func stop() async throws -> ChannelsStopReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["channels"], command: "stop", body: requestBody, as: ChannelsStopReturn.self)
  }
}

public struct ChannelsBackendNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var runtime: ChannelsBackendRuntimeNamespace {
    ChannelsBackendRuntimeNamespace(transport: transport)
  }

  public func ingress(_ agentId: String, _ request: RaviJSON) async throws -> ChannelsBackendIngressReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["agentId"] = try RaviJSON.fromEncodable(agentId)
    requestBody["request"] = try RaviJSON.fromEncodable(request)
    return try await transport.call(groupSegments: ["channels","backend"], command: "ingress", body: requestBody, as: ChannelsBackendIngressReturn.self)
  }
}

public struct ChannelsBackendRuntimeNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func interrupt(_ agentId: String, _ request: RaviJSON) async throws -> ChannelsBackendRuntimeInterruptReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["agentId"] = try RaviJSON.fromEncodable(agentId)
    requestBody["request"] = try RaviJSON.fromEncodable(request)
    return try await transport.call(groupSegments: ["channels","backend","runtime"], command: "interrupt", body: requestBody, as: ChannelsBackendRuntimeInterruptReturn.self)
  }

  public func readback(_ agentId: String, _ request: RaviJSON) async throws -> ChannelsBackendRuntimeReadbackReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["agentId"] = try RaviJSON.fromEncodable(agentId)
    requestBody["request"] = try RaviJSON.fromEncodable(request)
    return try await transport.call(groupSegments: ["channels","backend","runtime"], command: "readback", body: requestBody, as: ChannelsBackendRuntimeReadbackReturn.self)
  }
}

public struct ChatsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var lists: ChatsListsNamespace {
    ChatsListsNamespace(transport: transport)
  }

  public var messages: ChatsMessagesNamespace {
    ChatsMessagesNamespace(transport: transport)
  }

  public func backfillProviderTimestamps(_ options: ChatsBackfillProviderTimestampsOptions = .init()) async throws -> ChatsBackfillProviderTimestampsReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["chats"], command: "backfill-provider-timestamps", body: requestBody, as: ChatsBackfillProviderTimestampsReturn.self)
  }

  public func ensure(_ actorId: String, _ agentId: String, _ clientRequestId: String) async throws -> ChatsEnsureReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["actorId"] = try RaviJSON.fromEncodable(actorId)
    requestBody["agentId"] = try RaviJSON.fromEncodable(agentId)
    requestBody["clientRequestId"] = try RaviJSON.fromEncodable(clientRequestId)
    return try await transport.call(groupSegments: ["chats"], command: "ensure", body: requestBody, as: ChatsEnsureReturn.self)
  }

  public func list(_ options: ChatsListOptions = .init()) async throws -> ChatsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["chats"], command: "list", body: requestBody, as: ChatsListReturn.self)
  }

  public func read(_ chat: String, _ options: ChatsReadOptions = .init()) async throws -> ChatsReadReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["chat"] = try RaviJSON.fromEncodable(chat)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["chats"], command: "read", body: requestBody, as: ChatsReadReturn.self)
  }
}

public struct ChatsListsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func add(_ list: String, _ chat: String, _ options: ChatsListsAddOptions = .init()) async throws -> ChatsListsAddReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["list"] = try RaviJSON.fromEncodable(list)
    requestBody["chat"] = try RaviJSON.fromEncodable(chat)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["chats","lists"], command: "add", body: requestBody, as: ChatsListsAddReturn.self)
  }

  public func create(_ name: String, _ options: ChatsListsCreateOptions = .init()) async throws -> ChatsListsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["chats","lists"], command: "create", body: requestBody, as: ChatsListsCreateReturn.self)
  }

  public func delta(_ list: String, _ chat: String, _ options: ChatsListsDeltaOptions = .init()) async throws -> ChatsListsDeltaReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["list"] = try RaviJSON.fromEncodable(list)
    requestBody["chat"] = try RaviJSON.fromEncodable(chat)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["chats","lists"], command: "delta", body: requestBody, as: ChatsListsDeltaReturn.self)
  }

  public func list(_ options: ChatsListsListOptions = .init()) async throws -> ChatsListsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["chats","lists"], command: "list", body: requestBody, as: ChatsListsListReturn.self)
  }

  public func markRead(_ list: String, _ chat: String, _ options: ChatsListsMarkReadOptions = .init()) async throws -> ChatsListsMarkReadReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["list"] = try RaviJSON.fromEncodable(list)
    requestBody["chat"] = try RaviJSON.fromEncodable(chat)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["chats","lists"], command: "mark-read", body: requestBody, as: ChatsListsMarkReadReturn.self)
  }

  public func members(_ list: String, _ options: ChatsListsMembersOptions = .init()) async throws -> ChatsListsMembersReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["list"] = try RaviJSON.fromEncodable(list)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["chats","lists"], command: "members", body: requestBody, as: ChatsListsMembersReturn.self)
  }

  public func preview(_ listId: String, _ options: ChatsListsPreviewOptions = .init()) async throws -> ChatsListsPreviewReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["listId"] = try RaviJSON.fromEncodable(listId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["chats","lists"], command: "preview", body: requestBody, as: ChatsListsPreviewReturn.self)
  }

  public func recompute(_ listId: String, _ options: ChatsListsRecomputeOptions = .init()) async throws -> ChatsListsRecomputeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["listId"] = try RaviJSON.fromEncodable(listId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["chats","lists"], command: "recompute", body: requestBody, as: ChatsListsRecomputeReturn.self)
  }

  public func remove(_ list: String, _ chat: String, _ options: ChatsListsRemoveOptions = .init()) async throws -> ChatsListsRemoveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["list"] = try RaviJSON.fromEncodable(list)
    requestBody["chat"] = try RaviJSON.fromEncodable(chat)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["chats","lists"], command: "remove", body: requestBody, as: ChatsListsRemoveReturn.self)
  }

  public func show(_ listId: String, _ options: ChatsListsShowOptions = .init()) async throws -> ChatsListsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["listId"] = try RaviJSON.fromEncodable(listId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["chats","lists"], command: "show", body: requestBody, as: ChatsListsShowReturn.self)
  }
}

public struct ChatsMessagesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func create(_ chatId: String, _ actorId: String, _ clientMessageId: String, _ content: String) async throws -> ChatsMessagesCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["chatId"] = try RaviJSON.fromEncodable(chatId)
    requestBody["actorId"] = try RaviJSON.fromEncodable(actorId)
    requestBody["clientMessageId"] = try RaviJSON.fromEncodable(clientMessageId)
    requestBody["content"] = try RaviJSON.fromEncodable(content)
    return try await transport.call(groupSegments: ["chats","messages"], command: "create", body: requestBody, as: ChatsMessagesCreateReturn.self)
  }
}

public struct CloudNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var agents: CloudAgentsNamespace {
    CloudAgentsNamespace(transport: transport)
  }

  public var catalog: CloudCatalogNamespace {
    CloudCatalogNamespace(transport: transport)
  }

  public var credits: CloudCreditsNamespace {
    CloudCreditsNamespace(transport: transport)
  }

  public var key: CloudKeyNamespace {
    CloudKeyNamespace(transport: transport)
  }

  public var projects: CloudProjectsNamespace {
    CloudProjectsNamespace(transport: transport)
  }

  public var runs: CloudRunsNamespace {
    CloudRunsNamespace(transport: transport)
  }

  public var schedules: CloudSchedulesNamespace {
    CloudSchedulesNamespace(transport: transport)
  }

  public var scope: CloudScopeNamespace {
    CloudScopeNamespace(transport: transport)
  }

  public var secrets: CloudSecretsNamespace {
    CloudSecretsNamespace(transport: transport)
  }

  public var settings: CloudSettingsNamespace {
    CloudSettingsNamespace(transport: transport)
  }

  public var triggers: CloudTriggersNamespace {
    CloudTriggersNamespace(transport: transport)
  }

  public var webhook: CloudWebhookNamespace {
    CloudWebhookNamespace(transport: transport)
  }

  public var worker: CloudWorkerNamespace {
    CloudWorkerNamespace(transport: transport)
  }
}

public struct CloudAgentsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func approve(_ agent: String, _ options: CloudAgentsApproveOptions = .init()) async throws -> CloudAgentsApproveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["agent"] = try RaviJSON.fromEncodable(agent)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","agents"], command: "approve", body: requestBody, as: CloudAgentsApproveReturn.self)
  }

  public func archive(_ agent: String, _ options: CloudAgentsArchiveOptions = .init()) async throws -> CloudAgentsArchiveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["agent"] = try RaviJSON.fromEncodable(agent)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","agents"], command: "archive", body: requestBody, as: CloudAgentsArchiveReturn.self)
  }

  public func cap(_ agent: String, _ usd: String, _ options: CloudAgentsCapOptions = .init()) async throws -> CloudAgentsCapReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["agent"] = try RaviJSON.fromEncodable(agent)
    requestBody["usd"] = try RaviJSON.fromEncodable(usd)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","agents"], command: "cap", body: requestBody, as: CloudAgentsCapReturn.self)
  }

  public func deploy(_ agent: String, _ options: CloudAgentsDeployOptions = .init()) async throws -> CloudAgentsDeployReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["agent"] = try RaviJSON.fromEncodable(agent)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","agents"], command: "deploy", body: requestBody, as: CloudAgentsDeployReturn.self)
  }

  public func list(_ options: CloudAgentsListOptions = .init()) async throws -> CloudAgentsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","agents"], command: "list", body: requestBody, as: CloudAgentsListReturn.self)
  }

  public func memoryReset(_ agent: String, _ options: CloudAgentsMemoryResetOptions = .init()) async throws -> CloudAgentsMemoryResetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["agent"] = try RaviJSON.fromEncodable(agent)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","agents"], command: "memory-reset", body: requestBody, as: CloudAgentsMemoryResetReturn.self)
  }

  public func show(_ agent: String, _ options: CloudAgentsShowOptions = .init()) async throws -> CloudAgentsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["agent"] = try RaviJSON.fromEncodable(agent)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","agents"], command: "show", body: requestBody, as: CloudAgentsShowReturn.self)
  }
}

public struct CloudCatalogNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var packs: CloudCatalogPacksNamespace {
    CloudCatalogPacksNamespace(transport: transport)
  }

  public func install(_ entry: String, _ options: CloudCatalogInstallOptions = .init()) async throws -> CloudCatalogInstallReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["entry"] = try RaviJSON.fromEncodable(entry)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","catalog"], command: "install", body: requestBody, as: CloudCatalogInstallReturn.self)
  }

  public func list(_ options: CloudCatalogListOptions = .init()) async throws -> CloudCatalogListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","catalog"], command: "list", body: requestBody, as: CloudCatalogListReturn.self)
  }
}

public struct CloudCatalogPacksNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func install(_ pack: String, _ options: CloudCatalogPacksInstallOptions = .init()) async throws -> CloudCatalogPacksInstallReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["pack"] = try RaviJSON.fromEncodable(pack)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","catalog","packs"], command: "install", body: requestBody, as: CloudCatalogPacksInstallReturn.self)
  }
}

public struct CloudCreditsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func show() async throws -> CloudCreditsShowReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["cloud","credits"], command: "show", body: requestBody, as: CloudCreditsShowReturn.self)
  }

  public func topup(_ amount: String, _ options: CloudCreditsTopupOptions = .init()) async throws -> CloudCreditsTopupReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["amount"] = try RaviJSON.fromEncodable(amount)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","credits"], command: "topup", body: requestBody, as: CloudCreditsTopupReturn.self)
  }
}

public struct CloudKeyNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func remove() async throws -> CloudKeyRemoveReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["cloud","key"], command: "remove", body: requestBody, as: CloudKeyRemoveReturn.self)
  }

  public func status() async throws -> CloudKeyStatusReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["cloud","key"], command: "status", body: requestBody, as: CloudKeyStatusReturn.self)
  }
}

public struct CloudProjectsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func create(_ slug: String, _ options: CloudProjectsCreateOptions = .init()) async throws -> CloudProjectsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["slug"] = try RaviJSON.fromEncodable(slug)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","projects"], command: "create", body: requestBody, as: CloudProjectsCreateReturn.self)
  }

  public func list(_ options: CloudProjectsListOptions = .init()) async throws -> CloudProjectsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","projects"], command: "list", body: requestBody, as: CloudProjectsListReturn.self)
  }
}

public struct CloudRunsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func answer(_ run: String, _ question: String, _ text: String, _ options: CloudRunsAnswerOptions = .init()) async throws -> CloudRunsAnswerReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["run"] = try RaviJSON.fromEncodable(run)
    requestBody["question"] = try RaviJSON.fromEncodable(question)
    requestBody["text"] = try RaviJSON.fromEncodable(text)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","runs"], command: "answer", body: requestBody, as: CloudRunsAnswerReturn.self)
  }

  public func approve(_ run: String, _ approval: String, _ options: CloudRunsApproveOptions = .init()) async throws -> CloudRunsApproveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["run"] = try RaviJSON.fromEncodable(run)
    requestBody["approval"] = try RaviJSON.fromEncodable(approval)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","runs"], command: "approve", body: requestBody, as: CloudRunsApproveReturn.self)
  }

  public func deny(_ run: String, _ approval: String, _ options: CloudRunsDenyOptions = .init()) async throws -> CloudRunsDenyReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["run"] = try RaviJSON.fromEncodable(run)
    requestBody["approval"] = try RaviJSON.fromEncodable(approval)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","runs"], command: "deny", body: requestBody, as: CloudRunsDenyReturn.self)
  }

  public func list(_ options: CloudRunsListOptions = .init()) async throws -> CloudRunsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","runs"], command: "list", body: requestBody, as: CloudRunsListReturn.self)
  }

  public func outputs(_ run: String, _ options: CloudRunsOutputsOptions = .init()) async throws -> CloudRunsOutputsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["run"] = try RaviJSON.fromEncodable(run)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","runs"], command: "outputs", body: requestBody, as: CloudRunsOutputsReturn.self)
  }

  public func reply(_ run: String, _ text: String, _ options: CloudRunsReplyOptions = .init()) async throws -> CloudRunsReplyReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["run"] = try RaviJSON.fromEncodable(run)
    requestBody["text"] = try RaviJSON.fromEncodable(text)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","runs"], command: "reply", body: requestBody, as: CloudRunsReplyReturn.self)
  }

  public func show(_ run: String) async throws -> CloudRunsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["run"] = try RaviJSON.fromEncodable(run)
    return try await transport.call(groupSegments: ["cloud","runs"], command: "show", body: requestBody, as: CloudRunsShowReturn.self)
  }

  public func start(_ agent: String, _ prompt: String, _ options: CloudRunsStartOptions = .init()) async throws -> CloudRunsStartReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["agent"] = try RaviJSON.fromEncodable(agent)
    requestBody["prompt"] = try RaviJSON.fromEncodable(prompt)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","runs"], command: "start", body: requestBody, as: CloudRunsStartReturn.self)
  }

  public func stop(_ run: String) async throws -> CloudRunsStopReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["run"] = try RaviJSON.fromEncodable(run)
    return try await transport.call(groupSegments: ["cloud","runs"], command: "stop", body: requestBody, as: CloudRunsStopReturn.self)
  }
}

public struct CloudSchedulesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func add(_ agent: String, _ options: CloudSchedulesAddOptions = .init()) async throws -> CloudSchedulesAddReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["agent"] = try RaviJSON.fromEncodable(agent)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","schedules"], command: "add", body: requestBody, as: CloudSchedulesAddReturn.self)
  }

  public func list(_ options: CloudSchedulesListOptions = .init()) async throws -> CloudSchedulesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","schedules"], command: "list", body: requestBody, as: CloudSchedulesListReturn.self)
  }

  public func remove(_ id: String) async throws -> CloudSchedulesRemoveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["cloud","schedules"], command: "remove", body: requestBody, as: CloudSchedulesRemoveReturn.self)
  }

  public func update(_ id: String, _ options: CloudSchedulesUpdateOptions = .init()) async throws -> CloudSchedulesUpdateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","schedules"], command: "update", body: requestBody, as: CloudSchedulesUpdateReturn.self)
  }
}

public struct CloudScopeNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func clear(_ options: CloudScopeClearOptions = .init()) async throws -> CloudScopeClearReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","scope"], command: "clear", body: requestBody, as: CloudScopeClearReturn.self)
  }

  public func explain(_ options: CloudScopeExplainOptions = .init()) async throws -> CloudScopeExplainReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","scope"], command: "explain", body: requestBody, as: CloudScopeExplainReturn.self)
  }

  public func set(_ options: CloudScopeSetOptions = .init()) async throws -> CloudScopeSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","scope"], command: "set", body: requestBody, as: CloudScopeSetReturn.self)
  }

  public func show(_ options: CloudScopeShowOptions = .init()) async throws -> CloudScopeShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","scope"], command: "show", body: requestBody, as: CloudScopeShowReturn.self)
  }
}

public struct CloudSecretsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func list(_ options: CloudSecretsListOptions = .init()) async throws -> CloudSecretsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","secrets"], command: "list", body: requestBody, as: CloudSecretsListReturn.self)
  }

  public func remove(_ secret: String, _ options: CloudSecretsRemoveOptions = .init()) async throws -> CloudSecretsRemoveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["secret"] = try RaviJSON.fromEncodable(secret)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","secrets"], command: "remove", body: requestBody, as: CloudSecretsRemoveReturn.self)
  }
}

public struct CloudSettingsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func set(_ options: CloudSettingsSetOptions = .init()) async throws -> CloudSettingsSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","settings"], command: "set", body: requestBody, as: CloudSettingsSetReturn.self)
  }

  public func show() async throws -> CloudSettingsShowReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["cloud","settings"], command: "show", body: requestBody, as: CloudSettingsShowReturn.self)
  }
}

public struct CloudTriggersNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func create(_ agent: String, _ options: CloudTriggersCreateOptions = .init()) async throws -> CloudTriggersCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["agent"] = try RaviJSON.fromEncodable(agent)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","triggers"], command: "create", body: requestBody, as: CloudTriggersCreateReturn.self)
  }

  public func list(_ options: CloudTriggersListOptions = .init()) async throws -> CloudTriggersListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","triggers"], command: "list", body: requestBody, as: CloudTriggersListReturn.self)
  }

  public func remove(_ id: String) async throws -> CloudTriggersRemoveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["cloud","triggers"], command: "remove", body: requestBody, as: CloudTriggersRemoveReturn.self)
  }

  public func test(_ id: String) async throws -> CloudTriggersTestReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["cloud","triggers"], command: "test", body: requestBody, as: CloudTriggersTestReturn.self)
  }

  public func update(_ id: String, _ options: CloudTriggersUpdateOptions = .init()) async throws -> CloudTriggersUpdateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","triggers"], command: "update", body: requestBody, as: CloudTriggersUpdateReturn.self)
  }
}

public struct CloudWebhookNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func remove() async throws -> CloudWebhookRemoveReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["cloud","webhook"], command: "remove", body: requestBody, as: CloudWebhookRemoveReturn.self)
  }

  public func show() async throws -> CloudWebhookShowReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["cloud","webhook"], command: "show", body: requestBody, as: CloudWebhookShowReturn.self)
  }
}

public struct CloudWorkerNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var key: CloudWorkerKeyNamespace {
    CloudWorkerKeyNamespace(transport: transport)
  }

  public func disable() async throws -> CloudWorkerDisableReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["cloud","worker"], command: "disable", body: requestBody, as: CloudWorkerDisableReturn.self)
  }

  public func list(_ options: CloudWorkerListOptions = .init()) async throws -> CloudWorkerListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cloud","worker"], command: "list", body: requestBody, as: CloudWorkerListReturn.self)
  }
}

public struct CloudWorkerKeyNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func remove(_ workerId: String) async throws -> CloudWorkerKeyRemoveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["workerId"] = try RaviJSON.fromEncodable(workerId)
    return try await transport.call(groupSegments: ["cloud","worker","key"], command: "remove", body: requestBody, as: CloudWorkerKeyRemoveReturn.self)
  }
}

public struct CommandsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func list(_ options: CommandsListOptions = .init()) async throws -> CommandsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["commands"], command: "list", body: requestBody, as: CommandsListReturn.self)
  }

  public func run(_ name: String, _ args: [String]? = nil, _ options: CommandsRunOptions = .init()) async throws -> CommandsRunReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    if let args {
      requestBody["args"] = try RaviJSON.fromEncodable(args)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["commands"], command: "run", body: requestBody, as: CommandsRunReturn.self)
  }

  public func show(_ name: String, _ options: CommandsShowOptions = .init()) async throws -> CommandsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["commands"], command: "show", body: requestBody, as: CommandsShowReturn.self)
  }

  public func validate(_ options: CommandsValidateOptions = .init()) async throws -> CommandsValidateReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["commands"], command: "validate", body: requestBody, as: CommandsValidateReturn.self)
  }
}

public struct ConnectorsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func list(_ options: ConnectorsListOptions = .init()) async throws -> ConnectorsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["connectors"], command: "list", body: requestBody, as: ConnectorsListReturn.self)
  }

  public func mode(_ agent: String, _ provider: String, _ mode: String? = nil, _ options: ConnectorsModeOptions = .init()) async throws -> ConnectorsModeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["agent"] = try RaviJSON.fromEncodable(agent)
    requestBody["provider"] = try RaviJSON.fromEncodable(provider)
    if let mode {
      requestBody["mode"] = try RaviJSON.fromEncodable(mode)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["connectors"], command: "mode", body: requestBody, as: ConnectorsModeReturn.self)
  }

  public func revoke(_ id: String, _ options: ConnectorsRevokeOptions = .init()) async throws -> ConnectorsRevokeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["connectors"], command: "revoke", body: requestBody, as: ConnectorsRevokeReturn.self)
  }

  public func show(_ id: String) async throws -> ConnectorsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["connectors"], command: "show", body: requestBody, as: ConnectorsShowReturn.self)
  }
}

public struct ContactsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var metadata: ContactsMetadataNamespace {
    ContactsMetadataNamespace(transport: transport)
  }

  public func activity(_ contact: String, _ options: ContactsActivityOptions = .init()) async throws -> ContactsActivityReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts"], command: "activity", body: requestBody, as: ContactsActivityReturn.self)
  }

  public func add(_ identity: String, _ name: String? = nil, _ options: ContactsAddOptions = .init()) async throws -> ContactsAddReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["identity"] = try RaviJSON.fromEncodable(identity)
    if let name {
      requestBody["name"] = try RaviJSON.fromEncodable(name)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts"], command: "add", body: requestBody, as: ContactsAddReturn.self)
  }

  public func allow(_ contact: String) async throws -> ContactsAllowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    return try await transport.call(groupSegments: ["contacts"], command: "allow", body: requestBody, as: ContactsAllowReturn.self)
  }

  public func approve(_ contact: String, _ mode: String? = nil, _ options: ContactsApproveOptions = .init()) async throws -> ContactsApproveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    if let mode {
      requestBody["mode"] = try RaviJSON.fromEncodable(mode)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts"], command: "approve", body: requestBody, as: ContactsApproveReturn.self)
  }

  public func backfill(_ options: ContactsBackfillOptions = .init()) async throws -> ContactsBackfillReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts"], command: "backfill", body: requestBody, as: ContactsBackfillReturn.self)
  }

  public func block(_ contact: String, _ options: ContactsBlockOptions = .init()) async throws -> ContactsBlockReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts"], command: "block", body: requestBody, as: ContactsBlockReturn.self)
  }

  public func check(_ contact: String) async throws -> ContactsCheckReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    return try await transport.call(groupSegments: ["contacts"], command: "check", body: requestBody, as: ContactsCheckReturn.self)
  }

  public func duplicates() async throws -> ContactsDuplicatesReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["contacts"], command: "duplicates", body: requestBody, as: ContactsDuplicatesReturn.self)
  }

  public func find(_ query: String, _ options: ContactsFindOptions = .init()) async throws -> ContactsFindReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["query"] = try RaviJSON.fromEncodable(query)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts"], command: "find", body: requestBody, as: ContactsFindReturn.self)
  }

  public func get(_ contact: String) async throws -> ContactsGetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    return try await transport.call(groupSegments: ["contacts"], command: "get", body: requestBody, as: ContactsGetReturn.self)
  }

  public func info(_ contact: String) async throws -> ContactsInfoReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    return try await transport.call(groupSegments: ["contacts"], command: "info", body: requestBody, as: ContactsInfoReturn.self)
  }

  public func link(_ contact: String, _ options: ContactsLinkOptions = .init()) async throws -> ContactsLinkReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts"], command: "link", body: requestBody, as: ContactsLinkReturn.self)
  }

  public func linkAgent(_ agent: String, _ options: ContactsLinkAgentOptions = .init()) async throws -> ContactsLinkAgentReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["agent"] = try RaviJSON.fromEncodable(agent)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts"], command: "link-agent", body: requestBody, as: ContactsLinkAgentReturn.self)
  }

  public func list(_ options: ContactsListOptions = .init()) async throws -> ContactsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts"], command: "list", body: requestBody, as: ContactsListReturn.self)
  }

  public func merge(_ source: String, _ target: String, _ options: ContactsMergeOptions = .init()) async throws -> ContactsMergeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["source"] = try RaviJSON.fromEncodable(source)
    requestBody["target"] = try RaviJSON.fromEncodable(target)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts"], command: "merge", body: requestBody, as: ContactsMergeReturn.self)
  }

  public func messages(_ contact: String, _ options: ContactsMessagesOptions = .init()) async throws -> ContactsMessagesReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts"], command: "messages", body: requestBody, as: ContactsMessagesReturn.self)
  }

  public func note(_ contact: String, _ text: String, _ options: ContactsNoteOptions = .init()) async throws -> ContactsNoteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    requestBody["text"] = try RaviJSON.fromEncodable(text)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts"], command: "note", body: requestBody, as: ContactsNoteReturn.self)
  }

  public func pending(_ options: ContactsPendingOptions = .init()) async throws -> ContactsPendingReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts"], command: "pending", body: requestBody, as: ContactsPendingReturn.self)
  }

  public func profile(_ contact: String, _ options: ContactsProfileOptions = .init()) async throws -> ContactsProfileReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts"], command: "profile", body: requestBody, as: ContactsProfileReturn.self)
  }

  public func remove(_ contact: String, _ options: ContactsRemoveOptions = .init()) async throws -> ContactsRemoveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts"], command: "remove", body: requestBody, as: ContactsRemoveReturn.self)
  }

  public func sessions(_ contact: String, _ options: ContactsSessionsOptions = .init()) async throws -> ContactsSessionsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts"], command: "sessions", body: requestBody, as: ContactsSessionsReturn.self)
  }

  public func set(_ contact: String, _ key: String, _ value: String) async throws -> ContactsSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    requestBody["value"] = try RaviJSON.fromEncodable(value)
    return try await transport.call(groupSegments: ["contacts"], command: "set", body: requestBody, as: ContactsSetReturn.self)
  }

  public func tag(_ contact: String, _ tag: String) async throws -> ContactsTagReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    requestBody["tag"] = try RaviJSON.fromEncodable(tag)
    return try await transport.call(groupSegments: ["contacts"], command: "tag", body: requestBody, as: ContactsTagReturn.self)
  }

  public func timeline(_ contact: String, _ options: ContactsTimelineOptions = .init()) async throws -> ContactsTimelineReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts"], command: "timeline", body: requestBody, as: ContactsTimelineReturn.self)
  }

  public func unlink(_ platformIdentity: String, _ options: ContactsUnlinkOptions = .init()) async throws -> ContactsUnlinkReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["platformIdentity"] = try RaviJSON.fromEncodable(platformIdentity)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts"], command: "unlink", body: requestBody, as: ContactsUnlinkReturn.self)
  }

  public func unlinkAgent(_ platformIdentity: String, _ options: ContactsUnlinkAgentOptions = .init()) async throws -> ContactsUnlinkAgentReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["platformIdentity"] = try RaviJSON.fromEncodable(platformIdentity)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts"], command: "unlink-agent", body: requestBody, as: ContactsUnlinkAgentReturn.self)
  }

  public func untag(_ contact: String, _ tag: String) async throws -> ContactsUntagReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    requestBody["tag"] = try RaviJSON.fromEncodable(tag)
    return try await transport.call(groupSegments: ["contacts"], command: "untag", body: requestBody, as: ContactsUntagReturn.self)
  }
}

public struct ContactsMetadataNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func list(_ contact: String, _ options: ContactsMetadataListOptions = .init()) async throws -> ContactsMetadataListReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts","metadata"], command: "list", body: requestBody, as: ContactsMetadataListReturn.self)
  }

  public func remove(_ contact: String, _ key: String, _ options: ContactsMetadataRemoveOptions = .init()) async throws -> ContactsMetadataRemoveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts","metadata"], command: "remove", body: requestBody, as: ContactsMetadataRemoveReturn.self)
  }

  public func set(_ contact: String, _ key: String, _ value: String, _ options: ContactsMetadataSetOptions = .init()) async throws -> ContactsMetadataSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    requestBody["value"] = try RaviJSON.fromEncodable(value)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["contacts","metadata"], command: "set", body: requestBody, as: ContactsMetadataSetReturn.self)
  }
}

public struct ContextNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var credentials: ContextCredentialsNamespace {
    ContextCredentialsNamespace(transport: transport)
  }

  public func authorize(_ permission: String, _ objectType: String, _ objectId: String) async throws -> ContextAuthorizeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["permission"] = try RaviJSON.fromEncodable(permission)
    requestBody["objectType"] = try RaviJSON.fromEncodable(objectType)
    requestBody["objectId"] = try RaviJSON.fromEncodable(objectId)
    return try await transport.call(groupSegments: ["context"], command: "authorize", body: requestBody, as: ContextAuthorizeReturn.self)
  }

  public func bridgeToolHook(_ options: ContextBridgeToolHookOptions = .init()) async throws -> ContextBridgeToolHookReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["context"], command: "bridge-tool-hook", body: requestBody, as: ContextBridgeToolHookReturn.self)
  }

  public func capabilities() async throws -> ContextCapabilitiesReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["context"], command: "capabilities", body: requestBody, as: ContextCapabilitiesReturn.self)
  }

  public func check(_ permission: String, _ objectType: String, _ objectId: String) async throws -> ContextCheckReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["permission"] = try RaviJSON.fromEncodable(permission)
    requestBody["objectType"] = try RaviJSON.fromEncodable(objectType)
    requestBody["objectId"] = try RaviJSON.fromEncodable(objectId)
    return try await transport.call(groupSegments: ["context"], command: "check", body: requestBody, as: ContextCheckReturn.self)
  }

  public func cleanupAgentRuntime(_ options: ContextCleanupAgentRuntimeOptions = .init()) async throws -> ContextCleanupAgentRuntimeReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["context"], command: "cleanup-agent-runtime", body: requestBody, as: ContextCleanupAgentRuntimeReturn.self)
  }

  public func codexBashHook(_ options: ContextCodexBashHookOptions = .init()) async throws -> ContextCodexBashHookReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["context"], command: "codex-bash-hook", body: requestBody, as: ContextCodexBashHookReturn.self)
  }

  public func info(_ contextId: String) async throws -> ContextInfoReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contextId"] = try RaviJSON.fromEncodable(contextId)
    return try await transport.call(groupSegments: ["context"], command: "info", body: requestBody, as: ContextInfoReturn.self)
  }

  public func issue(_ cliName: String, _ options: ContextIssueOptions = .init()) async throws -> ContextIssueReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["cliName"] = try RaviJSON.fromEncodable(cliName)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["context"], command: "issue", body: requestBody, as: ContextIssueReturn.self)
  }

  public func lineage(_ contextId: String) async throws -> ContextLineageReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contextId"] = try RaviJSON.fromEncodable(contextId)
    return try await transport.call(groupSegments: ["context"], command: "lineage", body: requestBody, as: ContextLineageReturn.self)
  }

  public func list(_ options: ContextListOptions = .init()) async throws -> ContextListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["context"], command: "list", body: requestBody, as: ContextListReturn.self)
  }

  public func prune(_ options: ContextPruneOptions = .init()) async throws -> ContextPruneReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["context"], command: "prune", body: requestBody, as: ContextPruneReturn.self)
  }

  public func revoke(_ contextId: String, _ options: ContextRevokeOptions = .init()) async throws -> ContextRevokeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contextId"] = try RaviJSON.fromEncodable(contextId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["context"], command: "revoke", body: requestBody, as: ContextRevokeReturn.self)
  }

  public func visibility() async throws -> ContextVisibilityReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["context"], command: "visibility", body: requestBody, as: ContextVisibilityReturn.self)
  }

  public func whoami() async throws -> ContextWhoamiReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["context"], command: "whoami", body: requestBody, as: ContextWhoamiReturn.self)
  }
}

public struct ContextCredentialsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func add(_ contextKey: String, _ options: ContextCredentialsAddOptions = .init()) async throws -> ContextCredentialsAddReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contextKey"] = try RaviJSON.fromEncodable(contextKey)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["context","credentials"], command: "add", body: requestBody, as: ContextCredentialsAddReturn.self)
  }

  public func list(_ options: ContextCredentialsListOptions = .init()) async throws -> ContextCredentialsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["context","credentials"], command: "list", body: requestBody, as: ContextCredentialsListReturn.self)
  }

  public func remove(_ contextKey: String, _ options: ContextCredentialsRemoveOptions = .init()) async throws -> ContextCredentialsRemoveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contextKey"] = try RaviJSON.fromEncodable(contextKey)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["context","credentials"], command: "remove", body: requestBody, as: ContextCredentialsRemoveReturn.self)
  }

  public func setDefault(_ contextKey: String) async throws -> ContextCredentialsSetDefaultReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contextKey"] = try RaviJSON.fromEncodable(contextKey)
    return try await transport.call(groupSegments: ["context","credentials"], command: "set-default", body: requestBody, as: ContextCredentialsSetDefaultReturn.self)
  }
}

public struct CostsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func agent(_ agentId: String, _ options: CostsAgentOptions = .init()) async throws -> CostsAgentReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["agentId"] = try RaviJSON.fromEncodable(agentId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["costs"], command: "agent", body: requestBody, as: CostsAgentReturn.self)
  }

  public func agents(_ options: CostsAgentsOptions = .init()) async throws -> CostsAgentsReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["costs"], command: "agents", body: requestBody, as: CostsAgentsReturn.self)
  }

  public func pricing(_ options: CostsPricingOptions = .init()) async throws -> CostsPricingReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["costs"], command: "pricing", body: requestBody, as: CostsPricingReturn.self)
  }

  public func session(_ nameOrKey: String) async throws -> CostsSessionReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    return try await transport.call(groupSegments: ["costs"], command: "session", body: requestBody, as: CostsSessionReturn.self)
  }

  public func summary(_ options: CostsSummaryOptions = .init()) async throws -> CostsSummaryReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["costs"], command: "summary", body: requestBody, as: CostsSummaryReturn.self)
  }

  public func topSessions(_ options: CostsTopSessionsOptions = .init()) async throws -> CostsTopSessionsReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["costs"], command: "top-sessions", body: requestBody, as: CostsTopSessionsReturn.self)
  }
}

public struct CredentialsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var connections: CredentialsConnectionsNamespace {
    CredentialsConnectionsNamespace(transport: transport)
  }

  public var policies: CredentialsPoliciesNamespace {
    CredentialsPoliciesNamespace(transport: transport)
  }

  public func request(_ target: String, _ options: CredentialsRequestOptions = .init()) async throws -> CredentialsRequestReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["target"] = try RaviJSON.fromEncodable(target)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["credentials"], command: "request", body: requestBody, as: CredentialsRequestReturn.self)
  }

  public func requestStatus(_ target: String, _ requestId: String) async throws -> CredentialsRequestStatusReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["target"] = try RaviJSON.fromEncodable(target)
    requestBody["requestId"] = try RaviJSON.fromEncodable(requestId)
    return try await transport.call(groupSegments: ["credentials"], command: "request-status", body: requestBody, as: CredentialsRequestStatusReturn.self)
  }
}

public struct CredentialsConnectionsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func disable(_ options: CredentialsConnectionsDisableOptions = .init()) async throws -> CredentialsConnectionsDisableReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["credentials","connections"], command: "disable", body: requestBody, as: CredentialsConnectionsDisableReturn.self)
  }

  public func enable(_ options: CredentialsConnectionsEnableOptions = .init()) async throws -> CredentialsConnectionsEnableReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["credentials","connections"], command: "enable", body: requestBody, as: CredentialsConnectionsEnableReturn.self)
  }

  public func inventory(_ options: CredentialsConnectionsInventoryOptions = .init()) async throws -> CredentialsConnectionsInventoryReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["credentials","connections"], command: "inventory", body: requestBody, as: CredentialsConnectionsInventoryReturn.self)
  }

  public func list(_ options: CredentialsConnectionsListOptions = .init()) async throws -> CredentialsConnectionsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["credentials","connections"], command: "list", body: requestBody, as: CredentialsConnectionsListReturn.self)
  }

  public func show(_ options: CredentialsConnectionsShowOptions = .init()) async throws -> CredentialsConnectionsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["credentials","connections"], command: "show", body: requestBody, as: CredentialsConnectionsShowReturn.self)
  }
}

public struct CredentialsPoliciesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func explain(_ options: CredentialsPoliciesExplainOptions = .init()) async throws -> CredentialsPoliciesExplainReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["credentials","policies"], command: "explain", body: requestBody, as: CredentialsPoliciesExplainReturn.self)
  }
}

public struct CrmNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var account: CrmAccountNamespace {
    CrmAccountNamespace(transport: transport)
  }

  public var contact: CrmContactNamespace {
    CrmContactNamespace(transport: transport)
  }

  public var fact: CrmFactNamespace {
    CrmFactNamespace(transport: transport)
  }

  public var opportunity: CrmOpportunityNamespace {
    CrmOpportunityNamespace(transport: transport)
  }

  public var pipeline: CrmPipelineNamespace {
    CrmPipelineNamespace(transport: transport)
  }

  public var task: CrmTaskNamespace {
    CrmTaskNamespace(transport: transport)
  }

  public func accountCommand(_ account: String) async throws -> CrmAccountReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["account"] = try RaviJSON.fromEncodable(account)
    return try await transport.call(groupSegments: ["crm"], command: "account", body: requestBody, as: CrmAccountReturn.self)
  }

  public func board(_ options: CrmBoardOptions = .init()) async throws -> CrmBoardReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm"], command: "board", body: requestBody, as: CrmBoardReturn.self)
  }

  public func contactCommand(_ contact: String) async throws -> CrmContactReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    return try await transport.call(groupSegments: ["crm"], command: "contact", body: requestBody, as: CrmContactReturn.self)
  }

  public func contacts(_ options: CrmContactsOptions = .init()) async throws -> CrmContactsReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm"], command: "contacts", body: requestBody, as: CrmContactsReturn.self)
  }

  public func next(_ options: CrmNextOptions = .init()) async throws -> CrmNextReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm"], command: "next", body: requestBody, as: CrmNextReturn.self)
  }

  public func opportunityCommand(_ opportunity: String) async throws -> CrmOpportunityReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["opportunity"] = try RaviJSON.fromEncodable(opportunity)
    return try await transport.call(groupSegments: ["crm"], command: "opportunity", body: requestBody, as: CrmOpportunityReturn.self)
  }
}

public struct CrmAccountNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func create(_ name: String, _ options: CrmAccountCreateOptions = .init()) async throws -> CrmAccountCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","account"], command: "create", body: requestBody, as: CrmAccountCreateReturn.self)
  }

  public func linkContact(_ account: String, _ contact: String, _ options: CrmAccountLinkContactOptions = .init()) async throws -> CrmAccountLinkContactReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["account"] = try RaviJSON.fromEncodable(account)
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","account"], command: "link-contact", body: requestBody, as: CrmAccountLinkContactReturn.self)
  }

  public func show(_ account: String) async throws -> CrmAccountShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["account"] = try RaviJSON.fromEncodable(account)
    return try await transport.call(groupSegments: ["crm","account"], command: "show", body: requestBody, as: CrmAccountShowReturn.self)
  }
}

public struct CrmContactNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func set(_ contact: String, _ field: String, _ value: String, _ options: CrmContactSetOptions = .init()) async throws -> CrmContactSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    requestBody["field"] = try RaviJSON.fromEncodable(field)
    requestBody["value"] = try RaviJSON.fromEncodable(value)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","contact"], command: "set", body: requestBody, as: CrmContactSetReturn.self)
  }

  public func show(_ contact: String) async throws -> CrmContactShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    return try await transport.call(groupSegments: ["crm","contact"], command: "show", body: requestBody, as: CrmContactShowReturn.self)
  }
}

public struct CrmFactNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func confirm(_ fact: String) async throws -> CrmFactConfirmReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["fact"] = try RaviJSON.fromEncodable(fact)
    return try await transport.call(groupSegments: ["crm","fact"], command: "confirm", body: requestBody, as: CrmFactConfirmReturn.self)
  }

  public func list(_ options: CrmFactListOptions = .init()) async throws -> CrmFactListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","fact"], command: "list", body: requestBody, as: CrmFactListReturn.self)
  }

  public func propose(_ entityType: String, _ entity: String, _ key: String, _ value: String, _ options: CrmFactProposeOptions = .init()) async throws -> CrmFactProposeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["entityType"] = try RaviJSON.fromEncodable(entityType)
    requestBody["entity"] = try RaviJSON.fromEncodable(entity)
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    requestBody["value"] = try RaviJSON.fromEncodable(value)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","fact"], command: "propose", body: requestBody, as: CrmFactProposeReturn.self)
  }

  public func reject(_ fact: String) async throws -> CrmFactRejectReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["fact"] = try RaviJSON.fromEncodable(fact)
    return try await transport.call(groupSegments: ["crm","fact"], command: "reject", body: requestBody, as: CrmFactRejectReturn.self)
  }
}

public struct CrmOpportunityNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func contacts(_ opportunity: String) async throws -> CrmOpportunityContactsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["opportunity"] = try RaviJSON.fromEncodable(opportunity)
    return try await transport.call(groupSegments: ["crm","opportunity"], command: "contacts", body: requestBody, as: CrmOpportunityContactsReturn.self)
  }

  public func create(_ title: String, _ options: CrmOpportunityCreateOptions = .init()) async throws -> CrmOpportunityCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["title"] = try RaviJSON.fromEncodable(title)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","opportunity"], command: "create", body: requestBody, as: CrmOpportunityCreateReturn.self)
  }

  public func linkContact(_ opportunity: String, _ contact: String, _ options: CrmOpportunityLinkContactOptions = .init()) async throws -> CrmOpportunityLinkContactReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["opportunity"] = try RaviJSON.fromEncodable(opportunity)
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","opportunity"], command: "link-contact", body: requestBody, as: CrmOpportunityLinkContactReturn.self)
  }

  public func move(_ opportunity: String, _ stage: String, _ options: CrmOpportunityMoveOptions = .init()) async throws -> CrmOpportunityMoveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["opportunity"] = try RaviJSON.fromEncodable(opportunity)
    requestBody["stage"] = try RaviJSON.fromEncodable(stage)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","opportunity"], command: "move", body: requestBody, as: CrmOpportunityMoveReturn.self)
  }

  public func show(_ opportunity: String) async throws -> CrmOpportunityShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["opportunity"] = try RaviJSON.fromEncodable(opportunity)
    return try await transport.call(groupSegments: ["crm","opportunity"], command: "show", body: requestBody, as: CrmOpportunityShowReturn.self)
  }
}

public struct CrmPipelineNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var policy: CrmPipelinePolicyNamespace {
    CrmPipelinePolicyNamespace(transport: transport)
  }

  public var stage: CrmPipelineStageNamespace {
    CrmPipelineStageNamespace(transport: transport)
  }

  public func create(_ name: String, _ options: CrmPipelineCreateOptions = .init()) async throws -> CrmPipelineCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","pipeline"], command: "create", body: requestBody, as: CrmPipelineCreateReturn.self)
  }

  public func list(_ options: CrmPipelineListOptions = .init()) async throws -> CrmPipelineListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","pipeline"], command: "list", body: requestBody, as: CrmPipelineListReturn.self)
  }

  public func review(_ pipeline: String) async throws -> CrmPipelineReviewReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["pipeline"] = try RaviJSON.fromEncodable(pipeline)
    return try await transport.call(groupSegments: ["crm","pipeline"], command: "review", body: requestBody, as: CrmPipelineReviewReturn.self)
  }

  public func set(_ pipeline: String, _ field: String, _ value: String, _ options: CrmPipelineSetOptions = .init()) async throws -> CrmPipelineSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["pipeline"] = try RaviJSON.fromEncodable(pipeline)
    requestBody["field"] = try RaviJSON.fromEncodable(field)
    requestBody["value"] = try RaviJSON.fromEncodable(value)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","pipeline"], command: "set", body: requestBody, as: CrmPipelineSetReturn.self)
  }

  public func show(_ pipeline: String, _ options: CrmPipelineShowOptions = .init()) async throws -> CrmPipelineShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["pipeline"] = try RaviJSON.fromEncodable(pipeline)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","pipeline"], command: "show", body: requestBody, as: CrmPipelineShowReturn.self)
  }

  public func validate(_ pipeline: String? = nil, _ options: CrmPipelineValidateOptions = .init()) async throws -> CrmPipelineValidateReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let pipeline {
      requestBody["pipeline"] = try RaviJSON.fromEncodable(pipeline)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","pipeline"], command: "validate", body: requestBody, as: CrmPipelineValidateReturn.self)
  }
}

public struct CrmPipelinePolicyNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func hitlCheck(_ pipeline: String, _ options: CrmPipelinePolicyHitlCheckOptions = .init()) async throws -> CrmPipelinePolicyHitlCheckReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["pipeline"] = try RaviJSON.fromEncodable(pipeline)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","pipeline","policy"], command: "hitl-check", body: requestBody, as: CrmPipelinePolicyHitlCheckReturn.self)
  }

  public func sendWindowCheck(_ pipeline: String, _ options: CrmPipelinePolicySendWindowCheckOptions = .init()) async throws -> CrmPipelinePolicySendWindowCheckReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["pipeline"] = try RaviJSON.fromEncodable(pipeline)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","pipeline","policy"], command: "send-window-check", body: requestBody, as: CrmPipelinePolicySendWindowCheckReturn.self)
  }
}

public struct CrmPipelineStageNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var topic: CrmPipelineStageTopicNamespace {
    CrmPipelineStageTopicNamespace(transport: transport)
  }

  public func add(_ pipeline: String, _ key: String, _ options: CrmPipelineStageAddOptions = .init()) async throws -> CrmPipelineStageAddReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["pipeline"] = try RaviJSON.fromEncodable(pipeline)
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","pipeline","stage"], command: "add", body: requestBody, as: CrmPipelineStageAddReturn.self)
  }

  public func archive(_ pipeline: String, _ stage: String) async throws -> CrmPipelineStageArchiveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["pipeline"] = try RaviJSON.fromEncodable(pipeline)
    requestBody["stage"] = try RaviJSON.fromEncodable(stage)
    return try await transport.call(groupSegments: ["crm","pipeline","stage"], command: "archive", body: requestBody, as: CrmPipelineStageArchiveReturn.self)
  }

  public func list(_ pipeline: String, _ options: CrmPipelineStageListOptions = .init()) async throws -> CrmPipelineStageListReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["pipeline"] = try RaviJSON.fromEncodable(pipeline)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","pipeline","stage"], command: "list", body: requestBody, as: CrmPipelineStageListReturn.self)
  }

  public func set(_ pipeline: String, _ stage: String, _ field: String, _ value: String) async throws -> CrmPipelineStageSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["pipeline"] = try RaviJSON.fromEncodable(pipeline)
    requestBody["stage"] = try RaviJSON.fromEncodable(stage)
    requestBody["field"] = try RaviJSON.fromEncodable(field)
    requestBody["value"] = try RaviJSON.fromEncodable(value)
    return try await transport.call(groupSegments: ["crm","pipeline","stage"], command: "set", body: requestBody, as: CrmPipelineStageSetReturn.self)
  }

  public func show(_ pipeline: String, _ stage: String) async throws -> CrmPipelineStageShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["pipeline"] = try RaviJSON.fromEncodable(pipeline)
    requestBody["stage"] = try RaviJSON.fromEncodable(stage)
    return try await transport.call(groupSegments: ["crm","pipeline","stage"], command: "show", body: requestBody, as: CrmPipelineStageShowReturn.self)
  }

  public func topics(_ pipeline: String, _ stage: String, _ options: CrmPipelineStageTopicsOptions = .init()) async throws -> CrmPipelineStageTopicsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["pipeline"] = try RaviJSON.fromEncodable(pipeline)
    requestBody["stage"] = try RaviJSON.fromEncodable(stage)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","pipeline","stage"], command: "topics", body: requestBody, as: CrmPipelineStageTopicsReturn.self)
  }
}

public struct CrmPipelineStageTopicNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func add(_ pipeline: String, _ stage: String, _ key: String, _ options: CrmPipelineStageTopicAddOptions = .init()) async throws -> CrmPipelineStageTopicAddReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["pipeline"] = try RaviJSON.fromEncodable(pipeline)
    requestBody["stage"] = try RaviJSON.fromEncodable(stage)
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","pipeline","stage","topic"], command: "add", body: requestBody, as: CrmPipelineStageTopicAddReturn.self)
  }

  public func archive(_ pipeline: String, _ stage: String, _ topic: String) async throws -> CrmPipelineStageTopicArchiveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["pipeline"] = try RaviJSON.fromEncodable(pipeline)
    requestBody["stage"] = try RaviJSON.fromEncodable(stage)
    requestBody["topic"] = try RaviJSON.fromEncodable(topic)
    return try await transport.call(groupSegments: ["crm","pipeline","stage","topic"], command: "archive", body: requestBody, as: CrmPipelineStageTopicArchiveReturn.self)
  }

  public func set(_ pipeline: String, _ stage: String, _ topic: String, _ field: String, _ value: String) async throws -> CrmPipelineStageTopicSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["pipeline"] = try RaviJSON.fromEncodable(pipeline)
    requestBody["stage"] = try RaviJSON.fromEncodable(stage)
    requestBody["topic"] = try RaviJSON.fromEncodable(topic)
    requestBody["field"] = try RaviJSON.fromEncodable(field)
    requestBody["value"] = try RaviJSON.fromEncodable(value)
    return try await transport.call(groupSegments: ["crm","pipeline","stage","topic"], command: "set", body: requestBody, as: CrmPipelineStageTopicSetReturn.self)
  }
}

public struct CrmTaskNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func cancel(_ task: String, _ options: CrmTaskCancelOptions = .init()) async throws -> CrmTaskCancelReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["task"] = try RaviJSON.fromEncodable(task)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","task"], command: "cancel", body: requestBody, as: CrmTaskCancelReturn.self)
  }

  public func create(_ title: String, _ options: CrmTaskCreateOptions = .init()) async throws -> CrmTaskCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["title"] = try RaviJSON.fromEncodable(title)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","task"], command: "create", body: requestBody, as: CrmTaskCreateReturn.self)
  }

  public func done(_ task: String) async throws -> CrmTaskDoneReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["task"] = try RaviJSON.fromEncodable(task)
    return try await transport.call(groupSegments: ["crm","task"], command: "done", body: requestBody, as: CrmTaskDoneReturn.self)
  }

  public func list(_ options: CrmTaskListOptions = .init()) async throws -> CrmTaskListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","task"], command: "list", body: requestBody, as: CrmTaskListReturn.self)
  }

  public func show(_ task: String) async throws -> CrmTaskShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["task"] = try RaviJSON.fromEncodable(task)
    return try await transport.call(groupSegments: ["crm","task"], command: "show", body: requestBody, as: CrmTaskShowReturn.self)
  }

  public func snooze(_ task: String, _ options: CrmTaskSnoozeOptions = .init()) async throws -> CrmTaskSnoozeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["task"] = try RaviJSON.fromEncodable(task)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["crm","task"], command: "snooze", body: requestBody, as: CrmTaskSnoozeReturn.self)
  }
}

public struct CronNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func ackFailures(_ options: CronAckFailuresOptions = .init()) async throws -> CronAckFailuresReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cron"], command: "ack-failures", body: requestBody, as: CronAckFailuresReturn.self)
  }

  public func add(_ name: String, _ options: CronAddOptions = .init()) async throws -> CronAddReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cron"], command: "add", body: requestBody, as: CronAddReturn.self)
  }

  public func disable(_ id: String) async throws -> CronDisableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["cron"], command: "disable", body: requestBody, as: CronDisableReturn.self)
  }

  public func enable(_ id: String) async throws -> CronEnableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["cron"], command: "enable", body: requestBody, as: CronEnableReturn.self)
  }

  public func list(_ options: CronListOptions = .init()) async throws -> CronListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cron"], command: "list", body: requestBody, as: CronListReturn.self)
  }

  public func rm(_ id: String, _ options: CronRmOptions = .init()) async throws -> CronRmReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cron"], command: "rm", body: requestBody, as: CronRmReturn.self)
  }

  public func run(_ id: String, _ options: CronRunOptions = .init()) async throws -> CronRunReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["cron"], command: "run", body: requestBody, as: CronRunReturn.self)
  }

  public func set(_ id: String, _ key: String, _ value: String) async throws -> CronSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    requestBody["value"] = try RaviJSON.fromEncodable(value)
    return try await transport.call(groupSegments: ["cron"], command: "set", body: requestBody, as: CronSetReturn.self)
  }

  public func show(_ id: String) async throws -> CronShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["cron"], command: "show", body: requestBody, as: CronShowReturn.self)
  }
}

public struct DaemonNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func env() async throws -> DaemonEnvReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["daemon"], command: "env", body: requestBody, as: DaemonEnvReturn.self)
  }

  public func initAdminKey(_ options: DaemonInitAdminKeyOptions = .init()) async throws -> DaemonInitAdminKeyReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["daemon"], command: "init-admin-key", body: requestBody, as: DaemonInitAdminKeyReturn.self)
  }

  public func install() async throws -> DaemonInstallReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["daemon"], command: "install", body: requestBody, as: DaemonInstallReturn.self)
  }

  public func logs(_ options: DaemonLogsOptions = .init()) async throws -> DaemonLogsReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["daemon"], command: "logs", body: requestBody, as: DaemonLogsReturn.self)
  }

  public func profile(_ options: DaemonProfileOptions = .init()) async throws -> DaemonProfileReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["daemon"], command: "profile", body: requestBody, as: DaemonProfileReturn.self)
  }

  public func restart(_ options: DaemonRestartOptions = .init()) async throws -> DaemonRestartReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["daemon"], command: "restart", body: requestBody, as: DaemonRestartReturn.self)
  }

  public func start() async throws -> DaemonStartReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["daemon"], command: "start", body: requestBody, as: DaemonStartReturn.self)
  }

  public func status() async throws -> DaemonStatusReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["daemon"], command: "status", body: requestBody, as: DaemonStatusReturn.self)
  }

  public func stop() async throws -> DaemonStopReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["daemon"], command: "stop", body: requestBody, as: DaemonStopReturn.self)
  }

  public func uninstall() async throws -> DaemonUninstallReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["daemon"], command: "uninstall", body: requestBody, as: DaemonUninstallReturn.self)
  }

  public func update(_ options: DaemonUpdateOptions = .init()) async throws -> DaemonUpdateReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["daemon"], command: "update", body: requestBody, as: DaemonUpdateReturn.self)
  }
}

public struct DbNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func prune(_ options: DbPruneOptions = .init()) async throws -> DbPruneReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["db"], command: "prune", body: requestBody, as: DbPruneReturn.self)
  }
}

public struct DecisionsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func answer(_ id: String, _ options: DecisionsAnswerOptions = .init()) async throws -> DecisionsAnswerReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["decisions"], command: "answer", body: requestBody, as: DecisionsAnswerReturn.self)
  }

  public func ask(_ options: DecisionsAskOptions = .init()) async throws -> DecisionsAskReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["decisions"], command: "ask", body: requestBody, as: DecisionsAskReturn.self)
  }

  public func list(_ options: DecisionsListOptions = .init()) async throws -> DecisionsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["decisions"], command: "list", body: requestBody, as: DecisionsListReturn.self)
  }

  public func resolveDelivery(_ id: String, _ options: DecisionsResolveDeliveryOptions = .init()) async throws -> DecisionsResolveDeliveryReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["decisions"], command: "resolve-delivery", body: requestBody, as: DecisionsResolveDeliveryReturn.self)
  }

  public func retry(_ id: String, _ options: DecisionsRetryOptions = .init()) async throws -> DecisionsRetryReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["decisions"], command: "retry", body: requestBody, as: DecisionsRetryReturn.self)
  }

  public func show(_ id: String) async throws -> DecisionsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["decisions"], command: "show", body: requestBody, as: DecisionsShowReturn.self)
  }

  public func supersede(_ id: String, _ options: DecisionsSupersedeOptions = .init()) async throws -> DecisionsSupersedeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["decisions"], command: "supersede", body: requestBody, as: DecisionsSupersedeReturn.self)
  }

  public func withdraw(_ id: String, _ options: DecisionsWithdrawOptions = .init()) async throws -> DecisionsWithdrawReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["decisions"], command: "withdraw", body: requestBody, as: DecisionsWithdrawReturn.self)
  }
}

public struct DevinNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var auth: DevinAuthNamespace {
    DevinAuthNamespace(transport: transport)
  }

  public var sessions: DevinSessionsNamespace {
    DevinSessionsNamespace(transport: transport)
  }
}

public struct DevinAuthNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func check() async throws -> DevinAuthCheckReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["devin","auth"], command: "check", body: requestBody, as: DevinAuthCheckReturn.self)
  }
}

public struct DevinSessionsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func archive(_ session: String, _ options: DevinSessionsArchiveOptions = .init()) async throws -> DevinSessionsArchiveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["session"] = try RaviJSON.fromEncodable(session)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["devin","sessions"], command: "archive", body: requestBody, as: DevinSessionsArchiveReturn.self)
  }

  public func attachments(_ session: String, _ options: DevinSessionsAttachmentsOptions = .init()) async throws -> DevinSessionsAttachmentsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["session"] = try RaviJSON.fromEncodable(session)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["devin","sessions"], command: "attachments", body: requestBody, as: DevinSessionsAttachmentsReturn.self)
  }

  public func create(_ options: DevinSessionsCreateOptions = .init()) async throws -> DevinSessionsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["devin","sessions"], command: "create", body: requestBody, as: DevinSessionsCreateReturn.self)
  }

  public func insights(_ session: String, _ options: DevinSessionsInsightsOptions = .init()) async throws -> DevinSessionsInsightsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["session"] = try RaviJSON.fromEncodable(session)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["devin","sessions"], command: "insights", body: requestBody, as: DevinSessionsInsightsReturn.self)
  }

  public func list(_ options: DevinSessionsListOptions = .init()) async throws -> DevinSessionsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["devin","sessions"], command: "list", body: requestBody, as: DevinSessionsListReturn.self)
  }

  public func messages(_ session: String, _ options: DevinSessionsMessagesOptions = .init()) async throws -> DevinSessionsMessagesReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["session"] = try RaviJSON.fromEncodable(session)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["devin","sessions"], command: "messages", body: requestBody, as: DevinSessionsMessagesReturn.self)
  }

  public func send(_ session: String, _ message: String, _ options: DevinSessionsSendOptions = .init()) async throws -> DevinSessionsSendReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["session"] = try RaviJSON.fromEncodable(session)
    requestBody["message"] = try RaviJSON.fromEncodable(message)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["devin","sessions"], command: "send", body: requestBody, as: DevinSessionsSendReturn.self)
  }

  public func show(_ session: String, _ options: DevinSessionsShowOptions = .init()) async throws -> DevinSessionsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["session"] = try RaviJSON.fromEncodable(session)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["devin","sessions"], command: "show", body: requestBody, as: DevinSessionsShowReturn.self)
  }

  public func sync(_ session: String, _ options: DevinSessionsSyncOptions = .init()) async throws -> DevinSessionsSyncReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["session"] = try RaviJSON.fromEncodable(session)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["devin","sessions"], command: "sync", body: requestBody, as: DevinSessionsSyncReturn.self)
  }

  public func terminate(_ session: String, _ options: DevinSessionsTerminateOptions = .init()) async throws -> DevinSessionsTerminateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["session"] = try RaviJSON.fromEncodable(session)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["devin","sessions"], command: "terminate", body: requestBody, as: DevinSessionsTerminateReturn.self)
  }
}

public struct EvalNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func run(_ specPath: String, _ options: EvalRunOptions = .init()) async throws -> EvalRunReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["specPath"] = try RaviJSON.fromEncodable(specPath)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["eval"], command: "run", body: requestBody, as: EvalRunReturn.self)
  }
}

public struct FeedbackNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func send(_ message: [String], _ options: FeedbackSendOptions = .init()) async throws -> FeedbackSendReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["message"] = try RaviJSON.fromEncodable(message)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["feedback"], command: "send", body: requestBody, as: FeedbackSendReturn.self)
  }
}

public struct GmailNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func list(_ options: GmailListOptions = .init()) async throws -> GmailListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["gmail"], command: "list", body: requestBody, as: GmailListReturn.self)
  }

  public func read(_ id: String, _ options: GmailReadOptions = .init()) async throws -> GmailReadReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["gmail"], command: "read", body: requestBody, as: GmailReadReturn.self)
  }

  public func send(_ options: GmailSendOptions = .init()) async throws -> GmailSendReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["gmail"], command: "send", body: requestBody, as: GmailSendReturn.self)
  }
}

public struct HeartbeatNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func disable(_ id: String) async throws -> HeartbeatDisableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["heartbeat"], command: "disable", body: requestBody, as: HeartbeatDisableReturn.self)
  }

  public func enable(_ id: String, _ interval: String? = nil) async throws -> HeartbeatEnableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    if let interval {
      requestBody["interval"] = try RaviJSON.fromEncodable(interval)
    }
    return try await transport.call(groupSegments: ["heartbeat"], command: "enable", body: requestBody, as: HeartbeatEnableReturn.self)
  }

  public func set(_ id: String, _ key: String, _ value: String) async throws -> HeartbeatSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    requestBody["value"] = try RaviJSON.fromEncodable(value)
    return try await transport.call(groupSegments: ["heartbeat"], command: "set", body: requestBody, as: HeartbeatSetReturn.self)
  }

  public func show(_ id: String) async throws -> HeartbeatShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["heartbeat"], command: "show", body: requestBody, as: HeartbeatShowReturn.self)
  }

  public func status(_ options: HeartbeatStatusOptions = .init()) async throws -> HeartbeatStatusReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["heartbeat"], command: "status", body: requestBody, as: HeartbeatStatusReturn.self)
  }

  public func trigger(_ id: String, _ options: HeartbeatTriggerOptions = .init()) async throws -> HeartbeatTriggerReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["heartbeat"], command: "trigger", body: requestBody, as: HeartbeatTriggerReturn.self)
  }
}

public struct HooksNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func create(_ name: String, _ options: HooksCreateOptions = .init()) async throws -> HooksCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["hooks"], command: "create", body: requestBody, as: HooksCreateReturn.self)
  }

  public func disable(_ id: String) async throws -> HooksDisableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["hooks"], command: "disable", body: requestBody, as: HooksDisableReturn.self)
  }

  public func enable(_ id: String) async throws -> HooksEnableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["hooks"], command: "enable", body: requestBody, as: HooksEnableReturn.self)
  }

  public func list(_ options: HooksListOptions = .init()) async throws -> HooksListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["hooks"], command: "list", body: requestBody, as: HooksListReturn.self)
  }

  public func rm(_ id: String, _ options: HooksRmOptions = .init()) async throws -> HooksRmReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["hooks"], command: "rm", body: requestBody, as: HooksRmReturn.self)
  }

  public func show(_ id: String) async throws -> HooksShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["hooks"], command: "show", body: requestBody, as: HooksShowReturn.self)
  }

  public func test(_ id: String, _ options: HooksTestOptions = .init()) async throws -> HooksTestReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["hooks"], command: "test", body: requestBody, as: HooksTestReturn.self)
  }
}

public struct IdentityNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func link() async throws -> IdentityLinkReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["identity"], command: "link", body: requestBody, as: IdentityLinkReturn.self)
  }

  public func unlink() async throws -> IdentityUnlinkReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["identity"], command: "unlink", body: requestBody, as: IdentityUnlinkReturn.self)
  }
}

public struct ImageNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var atlas: ImageAtlasNamespace {
    ImageAtlasNamespace(transport: transport)
  }

  public func generate(_ prompt: String, _ options: ImageGenerateOptions = .init()) async throws -> ImageGenerateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["prompt"] = try RaviJSON.fromEncodable(prompt)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["image"], command: "generate", body: requestBody, as: ImageGenerateReturn.self)
  }
}

public struct ImageAtlasNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func split(_ input: String, _ options: ImageAtlasSplitOptions = .init()) async throws -> ImageAtlasSplitReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["input"] = try RaviJSON.fromEncodable(input)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["image","atlas"], command: "split", body: requestBody, as: ImageAtlasSplitReturn.self)
  }
}

public struct InboxNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func archive(_ item: String) async throws -> InboxArchiveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["item"] = try RaviJSON.fromEncodable(item)
    return try await transport.call(groupSegments: ["inbox"], command: "archive", body: requestBody, as: InboxArchiveReturn.self)
  }

  public func disable() async throws -> InboxDisableReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["inbox"], command: "disable", body: requestBody, as: InboxDisableReturn.self)
  }

  public func done(_ item: String) async throws -> InboxDoneReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["item"] = try RaviJSON.fromEncodable(item)
    return try await transport.call(groupSegments: ["inbox"], command: "done", body: requestBody, as: InboxDoneReturn.self)
  }

  public func enable() async throws -> InboxEnableReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["inbox"], command: "enable", body: requestBody, as: InboxEnableReturn.self)
  }

  public func items(_ options: InboxItemsOptions = .init()) async throws -> InboxItemsReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["inbox"], command: "items", body: requestBody, as: InboxItemsReturn.self)
  }

  public func list(_ options: InboxListOptions = .init()) async throws -> InboxListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["inbox"], command: "list", body: requestBody, as: InboxListReturn.self)
  }

  public func poll(_ options: InboxPollOptions = .init()) async throws -> InboxPollReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["inbox"], command: "poll", body: requestBody, as: InboxPollReturn.self)
  }

  public func read(_ item: String) async throws -> InboxReadReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["item"] = try RaviJSON.fromEncodable(item)
    return try await transport.call(groupSegments: ["inbox"], command: "read", body: requestBody, as: InboxReadReturn.self)
  }

  public func replay(_ ref: String, _ options: InboxReplayOptions = .init()) async throws -> InboxReplayReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["ref"] = try RaviJSON.fromEncodable(ref)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["inbox"], command: "replay", body: requestBody, as: InboxReplayReturn.self)
  }

  public func snooze(_ item: String, _ options: InboxSnoozeOptions = .init()) async throws -> InboxSnoozeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["item"] = try RaviJSON.fromEncodable(item)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["inbox"], command: "snooze", body: requestBody, as: InboxSnoozeReturn.self)
  }

  public func sources() async throws -> InboxSourcesReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["inbox"], command: "sources", body: requestBody, as: InboxSourcesReturn.self)
  }

  public func status() async throws -> InboxStatusReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["inbox"], command: "status", body: requestBody, as: InboxStatusReturn.self)
  }
}

public struct InsightsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func create(_ summary: String, _ options: InsightsCreateOptions = .init()) async throws -> InsightsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["summary"] = try RaviJSON.fromEncodable(summary)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["insights"], command: "create", body: requestBody, as: InsightsCreateReturn.self)
  }

  public func list(_ options: InsightsListOptions = .init()) async throws -> InsightsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["insights"], command: "list", body: requestBody, as: InsightsListReturn.self)
  }

  public func search(_ text: String, _ options: InsightsSearchOptions = .init()) async throws -> InsightsSearchReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["text"] = try RaviJSON.fromEncodable(text)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["insights"], command: "search", body: requestBody, as: InsightsSearchReturn.self)
  }

  public func show(_ id: String) async throws -> InsightsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["insights"], command: "show", body: requestBody, as: InsightsShowReturn.self)
  }
}

public struct InstancesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var pending: InstancesPendingNamespace {
    InstancesPendingNamespace(transport: transport)
  }

  public var routes: InstancesRoutesNamespace {
    InstancesRoutesNamespace(transport: transport)
  }

  public func create(_ name: String, _ options: InstancesCreateOptions = .init()) async throws -> InstancesCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["instances"], command: "create", body: requestBody, as: InstancesCreateReturn.self)
  }

  public func delete(_ name: String) async throws -> InstancesDeleteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    return try await transport.call(groupSegments: ["instances"], command: "delete", body: requestBody, as: InstancesDeleteReturn.self)
  }

  public func deleted() async throws -> InstancesDeletedReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["instances"], command: "deleted", body: requestBody, as: InstancesDeletedReturn.self)
  }

  public func disable(_ target: String) async throws -> InstancesDisableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["target"] = try RaviJSON.fromEncodable(target)
    return try await transport.call(groupSegments: ["instances"], command: "disable", body: requestBody, as: InstancesDisableReturn.self)
  }

  public func disconnect(_ name: String) async throws -> InstancesDisconnectReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    return try await transport.call(groupSegments: ["instances"], command: "disconnect", body: requestBody, as: InstancesDisconnectReturn.self)
  }

  public func enable(_ target: String) async throws -> InstancesEnableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["target"] = try RaviJSON.fromEncodable(target)
    return try await transport.call(groupSegments: ["instances"], command: "enable", body: requestBody, as: InstancesEnableReturn.self)
  }

  public func get(_ name: String, _ key: String) async throws -> InstancesGetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    return try await transport.call(groupSegments: ["instances"], command: "get", body: requestBody, as: InstancesGetReturn.self)
  }

  public func list(_ options: InstancesListOptions = .init()) async throws -> InstancesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["instances"], command: "list", body: requestBody, as: InstancesListReturn.self)
  }

  public func restore(_ name: String) async throws -> InstancesRestoreReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    return try await transport.call(groupSegments: ["instances"], command: "restore", body: requestBody, as: InstancesRestoreReturn.self)
  }

  public func set(_ name: String, _ key: String, _ value: String) async throws -> InstancesSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    requestBody["value"] = try RaviJSON.fromEncodable(value)
    return try await transport.call(groupSegments: ["instances"], command: "set", body: requestBody, as: InstancesSetReturn.self)
  }

  public func show(_ name: String) async throws -> InstancesShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    return try await transport.call(groupSegments: ["instances"], command: "show", body: requestBody, as: InstancesShowReturn.self)
  }

  public func status(_ name: String) async throws -> InstancesStatusReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    return try await transport.call(groupSegments: ["instances"], command: "status", body: requestBody, as: InstancesStatusReturn.self)
  }

  public func target(_ name: String, _ options: InstancesTargetOptions = .init()) async throws -> InstancesTargetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["instances"], command: "target", body: requestBody, as: InstancesTargetReturn.self)
  }
}

public struct InstancesPendingNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func approve(_ name: String, _ contact: String, _ options: InstancesPendingApproveOptions = .init()) async throws -> InstancesPendingApproveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["instances","pending"], command: "approve", body: requestBody, as: InstancesPendingApproveReturn.self)
  }

  public func list(_ name: String, _ options: InstancesPendingListOptions = .init()) async throws -> InstancesPendingListReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["instances","pending"], command: "list", body: requestBody, as: InstancesPendingListReturn.self)
  }

  public func reject(_ name: String, _ contact: String, _ options: InstancesPendingRejectOptions = .init()) async throws -> InstancesPendingRejectReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["instances","pending"], command: "reject", body: requestBody, as: InstancesPendingRejectReturn.self)
  }
}

public struct InstancesRoutesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func add(_ name: String, _ pattern: String, _ agent: String, _ options: InstancesRoutesAddOptions = .init()) async throws -> InstancesRoutesAddReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    requestBody["pattern"] = try RaviJSON.fromEncodable(pattern)
    requestBody["agent"] = try RaviJSON.fromEncodable(agent)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["instances","routes"], command: "add", body: requestBody, as: InstancesRoutesAddReturn.self)
  }

  public func deleted(_ name: String? = nil) async throws -> InstancesRoutesDeletedReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let name {
      requestBody["name"] = try RaviJSON.fromEncodable(name)
    }
    return try await transport.call(groupSegments: ["instances","routes"], command: "deleted", body: requestBody, as: InstancesRoutesDeletedReturn.self)
  }

  public func list(_ name: String, _ options: InstancesRoutesListOptions = .init()) async throws -> InstancesRoutesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["instances","routes"], command: "list", body: requestBody, as: InstancesRoutesListReturn.self)
  }

  public func remove(_ name: String, _ pattern: String, _ options: InstancesRoutesRemoveOptions = .init()) async throws -> InstancesRoutesRemoveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    requestBody["pattern"] = try RaviJSON.fromEncodable(pattern)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["instances","routes"], command: "remove", body: requestBody, as: InstancesRoutesRemoveReturn.self)
  }

  public func restore(_ name: String, _ pattern: String, _ options: InstancesRoutesRestoreOptions = .init()) async throws -> InstancesRoutesRestoreReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    requestBody["pattern"] = try RaviJSON.fromEncodable(pattern)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["instances","routes"], command: "restore", body: requestBody, as: InstancesRoutesRestoreReturn.self)
  }

  public func set(_ name: String, _ pattern: String, _ key: String, _ value: String, _ options: InstancesRoutesSetOptions = .init()) async throws -> InstancesRoutesSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    requestBody["pattern"] = try RaviJSON.fromEncodable(pattern)
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    requestBody["value"] = try RaviJSON.fromEncodable(value)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["instances","routes"], command: "set", body: requestBody, as: InstancesRoutesSetReturn.self)
  }

  public func show(_ name: String, _ pattern: String) async throws -> InstancesRoutesShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    requestBody["pattern"] = try RaviJSON.fromEncodable(pattern)
    return try await transport.call(groupSegments: ["instances","routes"], command: "show", body: requestBody, as: InstancesRoutesShowReturn.self)
  }
}

public struct InvitesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func create(_ options: InvitesCreateOptions = .init()) async throws -> InvitesCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["invites"], command: "create", body: requestBody, as: InvitesCreateReturn.self)
  }

  public func list(_ options: InvitesListOptions = .init()) async throws -> InvitesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["invites"], command: "list", body: requestBody, as: InvitesListReturn.self)
  }

  public func revoke(_ inviteId: String, _ options: InvitesRevokeOptions = .init()) async throws -> InvitesRevokeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["inviteId"] = try RaviJSON.fromEncodable(inviteId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["invites"], command: "revoke", body: requestBody, as: InvitesRevokeReturn.self)
  }
}

public struct JobsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func finish(_ options: JobsFinishOptions = .init()) async throws -> JobsFinishReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["jobs"], command: "finish", body: requestBody, as: JobsFinishReturn.self)
  }

  public func kill(_ id: String) async throws -> JobsKillReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["jobs"], command: "kill", body: requestBody, as: JobsKillReturn.self)
  }

  public func list(_ options: JobsListOptions = .init()) async throws -> JobsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["jobs"], command: "list", body: requestBody, as: JobsListReturn.self)
  }

  public func register(_ options: JobsRegisterOptions = .init()) async throws -> JobsRegisterReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["jobs"], command: "register", body: requestBody, as: JobsRegisterReturn.self)
  }

  public func run(_ command: [String], _ options: JobsRunOptions = .init()) async throws -> JobsRunReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["command"] = try RaviJSON.fromEncodable(command)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["jobs"], command: "run", body: requestBody, as: JobsRunReturn.self)
  }

  public func show(_ id: String) async throws -> JobsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["jobs"], command: "show", body: requestBody, as: JobsShowReturn.self)
  }

  public func tail(_ id: String, _ options: JobsTailOptions = .init()) async throws -> JobsTailReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["jobs"], command: "tail", body: requestBody, as: JobsTailReturn.self)
  }

  public func wait(_ id: String, _ options: JobsWaitOptions = .init()) async throws -> JobsWaitReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["jobs"], command: "wait", body: requestBody, as: JobsWaitReturn.self)
  }
}

public struct KnowledgeNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func forget(_ id: String? = nil, _ options: KnowledgeForgetOptions = .init()) async throws -> KnowledgeForgetReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let id {
      requestBody["id"] = try RaviJSON.fromEncodable(id)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["knowledge"], command: "forget", body: requestBody, as: KnowledgeForgetReturn.self)
  }

  public func marks(_ options: KnowledgeMarksOptions = .init()) async throws -> KnowledgeMarksReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["knowledge"], command: "marks", body: requestBody, as: KnowledgeMarksReturn.self)
  }

  public func propose(_ options: KnowledgeProposeOptions = .init()) async throws -> KnowledgeProposeReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["knowledge"], command: "propose", body: requestBody, as: KnowledgeProposeReturn.self)
  }

  public func read(_ ref: String, _ options: KnowledgeReadOptions = .init()) async throws -> KnowledgeReadReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["ref"] = try RaviJSON.fromEncodable(ref)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["knowledge"], command: "read", body: requestBody, as: KnowledgeReadReturn.self)
  }

  public func remember(_ text: String? = nil, _ options: KnowledgeRememberOptions = .init()) async throws -> KnowledgeRememberReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let text {
      requestBody["text"] = try RaviJSON.fromEncodable(text)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["knowledge"], command: "remember", body: requestBody, as: KnowledgeRememberReturn.self)
  }

  public func search(_ query: String, _ options: KnowledgeSearchOptions = .init()) async throws -> KnowledgeSearchReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["query"] = try RaviJSON.fromEncodable(query)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["knowledge"], command: "search", body: requestBody, as: KnowledgeSearchReturn.self)
  }

  public func sources(_ options: KnowledgeSourcesOptions = .init()) async throws -> KnowledgeSourcesReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["knowledge"], command: "sources", body: requestBody, as: KnowledgeSourcesReturn.self)
  }

  public func why(_ options: KnowledgeWhyOptions = .init()) async throws -> KnowledgeWhyReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["knowledge"], command: "why", body: requestBody, as: KnowledgeWhyReturn.self)
  }
}

public struct MailNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var accounts: MailAccountsNamespace {
    MailAccountsNamespace(transport: transport)
  }

  public var domains: MailDomainsNamespace {
    MailDomainsNamespace(transport: transport)
  }

  public var mailboxes: MailMailboxesNamespace {
    MailMailboxesNamespace(transport: transport)
  }

  public var messages: MailMessagesNamespace {
    MailMessagesNamespace(transport: transport)
  }

  public var outbox: MailOutboxNamespace {
    MailOutboxNamespace(transport: transport)
  }

  public var providers: MailProvidersNamespace {
    MailProvidersNamespace(transport: transport)
  }

  public var threads: MailThreadsNamespace {
    MailThreadsNamespace(transport: transport)
  }

  public func reply(_ message: String, _ options: MailReplyOptions = .init()) async throws -> MailReplyReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["message"] = try RaviJSON.fromEncodable(message)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail"], command: "reply", body: requestBody, as: MailReplyReturn.self)
  }

  public func send(_ options: MailSendOptions = .init()) async throws -> MailSendReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail"], command: "send", body: requestBody, as: MailSendReturn.self)
  }
}

public struct MailAccountsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func create(_ options: MailAccountsCreateOptions = .init()) async throws -> MailAccountsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","accounts"], command: "create", body: requestBody, as: MailAccountsCreateReturn.self)
  }

  public func list(_ options: MailAccountsListOptions = .init()) async throws -> MailAccountsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","accounts"], command: "list", body: requestBody, as: MailAccountsListReturn.self)
  }

  public func sync(_ account: String, _ options: MailAccountsSyncOptions = .init()) async throws -> MailAccountsSyncReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["account"] = try RaviJSON.fromEncodable(account)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","accounts"], command: "sync", body: requestBody, as: MailAccountsSyncReturn.self)
  }
}

public struct MailDomainsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func create(_ domain: String, _ options: MailDomainsCreateOptions = .init()) async throws -> MailDomainsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["domain"] = try RaviJSON.fromEncodable(domain)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","domains"], command: "create", body: requestBody, as: MailDomainsCreateReturn.self)
  }

  public func list(_ options: MailDomainsListOptions = .init()) async throws -> MailDomainsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","domains"], command: "list", body: requestBody, as: MailDomainsListReturn.self)
  }
}

public struct MailMailboxesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func create(_ address: String, _ options: MailMailboxesCreateOptions = .init()) async throws -> MailMailboxesCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["address"] = try RaviJSON.fromEncodable(address)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","mailboxes"], command: "create", body: requestBody, as: MailMailboxesCreateReturn.self)
  }

  public func disable(_ mailbox: String) async throws -> MailMailboxesDisableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["mailbox"] = try RaviJSON.fromEncodable(mailbox)
    return try await transport.call(groupSegments: ["mail","mailboxes"], command: "disable", body: requestBody, as: MailMailboxesDisableReturn.self)
  }

  public func list(_ options: MailMailboxesListOptions = .init()) async throws -> MailMailboxesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","mailboxes"], command: "list", body: requestBody, as: MailMailboxesListReturn.self)
  }

  public func show(_ mailbox: String) async throws -> MailMailboxesShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["mailbox"] = try RaviJSON.fromEncodable(mailbox)
    return try await transport.call(groupSegments: ["mail","mailboxes"], command: "show", body: requestBody, as: MailMailboxesShowReturn.self)
  }
}

public struct MailMessagesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func import_(_ options: MailMessagesImportOptions = .init()) async throws -> MailMessagesImportReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","messages"], command: "import", body: requestBody, as: MailMessagesImportReturn.self)
  }

  public func list(_ options: MailMessagesListOptions = .init()) async throws -> MailMessagesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","messages"], command: "list", body: requestBody, as: MailMessagesListReturn.self)
  }

  public func read(_ message: String, _ options: MailMessagesReadOptions = .init()) async throws -> MailMessagesReadReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["message"] = try RaviJSON.fromEncodable(message)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","messages"], command: "read", body: requestBody, as: MailMessagesReadReturn.self)
  }

  public func search(_ query: String, _ options: MailMessagesSearchOptions = .init()) async throws -> MailMessagesSearchReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["query"] = try RaviJSON.fromEncodable(query)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","messages"], command: "search", body: requestBody, as: MailMessagesSearchReturn.self)
  }
}

public struct MailOutboxNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func inspect(_ outbox: String) async throws -> MailOutboxInspectReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["outbox"] = try RaviJSON.fromEncodable(outbox)
    return try await transport.call(groupSegments: ["mail","outbox"], command: "inspect", body: requestBody, as: MailOutboxInspectReturn.self)
  }

  public func list(_ options: MailOutboxListOptions = .init()) async throws -> MailOutboxListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","outbox"], command: "list", body: requestBody, as: MailOutboxListReturn.self)
  }

  public func retry(_ outbox: String) async throws -> MailOutboxRetryReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["outbox"] = try RaviJSON.fromEncodable(outbox)
    return try await transport.call(groupSegments: ["mail","outbox"], command: "retry", body: requestBody, as: MailOutboxRetryReturn.self)
  }

  public func status() async throws -> MailOutboxStatusReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["mail","outbox"], command: "status", body: requestBody, as: MailOutboxStatusReturn.self)
  }
}

public struct MailProvidersNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var raviMail: MailProvidersRaviMailNamespace {
    MailProvidersRaviMailNamespace(transport: transport)
  }

  public func list(_ options: MailProvidersListOptions = .init()) async throws -> MailProvidersListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","providers"], command: "list", body: requestBody, as: MailProvidersListReturn.self)
  }
}

public struct MailProvidersRaviMailNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var mailboxes: MailProvidersRaviMailMailboxesNamespace {
    MailProvidersRaviMailMailboxesNamespace(transport: transport)
  }

  public var messages: MailProvidersRaviMailMessagesNamespace {
    MailProvidersRaviMailMessagesNamespace(transport: transport)
  }

  public func send(_ options: MailProvidersRaviMailSendOptions = .init()) async throws -> MailProvidersRaviMailSendReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","providers","ravi-mail"], command: "send", body: requestBody, as: MailProvidersRaviMailSendReturn.self)
  }
}

public struct MailProvidersRaviMailMailboxesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func create(_ addressOrLocalPart: String, _ options: MailProvidersRaviMailMailboxesCreateOptions = .init()) async throws -> MailProvidersRaviMailMailboxesCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["addressOrLocalPart"] = try RaviJSON.fromEncodable(addressOrLocalPart)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","providers","ravi-mail","mailboxes"], command: "create", body: requestBody, as: MailProvidersRaviMailMailboxesCreateReturn.self)
  }

  public func disable(_ mailbox: String, _ options: MailProvidersRaviMailMailboxesDisableOptions = .init()) async throws -> MailProvidersRaviMailMailboxesDisableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["mailbox"] = try RaviJSON.fromEncodable(mailbox)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","providers","ravi-mail","mailboxes"], command: "disable", body: requestBody, as: MailProvidersRaviMailMailboxesDisableReturn.self)
  }

  public func list(_ options: MailProvidersRaviMailMailboxesListOptions = .init()) async throws -> MailProvidersRaviMailMailboxesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","providers","ravi-mail","mailboxes"], command: "list", body: requestBody, as: MailProvidersRaviMailMailboxesListReturn.self)
  }

  public func show(_ mailbox: String, _ options: MailProvidersRaviMailMailboxesShowOptions = .init()) async throws -> MailProvidersRaviMailMailboxesShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["mailbox"] = try RaviJSON.fromEncodable(mailbox)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","providers","ravi-mail","mailboxes"], command: "show", body: requestBody, as: MailProvidersRaviMailMailboxesShowReturn.self)
  }
}

public struct MailProvidersRaviMailMessagesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func list(_ options: MailProvidersRaviMailMessagesListOptions = .init()) async throws -> MailProvidersRaviMailMessagesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","providers","ravi-mail","messages"], command: "list", body: requestBody, as: MailProvidersRaviMailMessagesListReturn.self)
  }

  public func read(_ message: String, _ options: MailProvidersRaviMailMessagesReadOptions = .init()) async throws -> MailProvidersRaviMailMessagesReadReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["message"] = try RaviJSON.fromEncodable(message)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","providers","ravi-mail","messages"], command: "read", body: requestBody, as: MailProvidersRaviMailMessagesReadReturn.self)
  }

  public func show(_ message: String, _ options: MailProvidersRaviMailMessagesShowOptions = .init()) async throws -> MailProvidersRaviMailMessagesShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["message"] = try RaviJSON.fromEncodable(message)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","providers","ravi-mail","messages"], command: "show", body: requestBody, as: MailProvidersRaviMailMessagesShowReturn.self)
  }
}

public struct MailThreadsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func read(_ thread: String, _ options: MailThreadsReadOptions = .init()) async throws -> MailThreadsReadReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["thread"] = try RaviJSON.fromEncodable(thread)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mail","threads"], command: "read", body: requestBody, as: MailThreadsReadReturn.self)
  }
}

public struct McpNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var calls: McpCallsNamespace {
    McpCallsNamespace(transport: transport)
  }

  public var skills: McpSkillsNamespace {
    McpSkillsNamespace(transport: transport)
  }

  public func add(_ name: String, _ options: McpAddOptions = .init()) async throws -> McpAddReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mcp"], command: "add", body: requestBody, as: McpAddReturn.self)
  }

  public func attach(_ name: String, _ agent: String, _ options: McpAttachOptions = .init()) async throws -> McpAttachReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    requestBody["agent"] = try RaviJSON.fromEncodable(agent)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mcp"], command: "attach", body: requestBody, as: McpAttachReturn.self)
  }

  public func call(_ server: String, _ tool: String, _ options: McpCallOptions = .init()) async throws -> McpCallReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["server"] = try RaviJSON.fromEncodable(server)
    requestBody["tool"] = try RaviJSON.fromEncodable(tool)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mcp"], command: "call", body: requestBody, as: McpCallReturn.self)
  }

  public func detach(_ name: String, _ agent: String) async throws -> McpDetachReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    requestBody["agent"] = try RaviJSON.fromEncodable(agent)
    return try await transport.call(groupSegments: ["mcp"], command: "detach", body: requestBody, as: McpDetachReturn.self)
  }

  public func disable(_ name: String) async throws -> McpDisableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    return try await transport.call(groupSegments: ["mcp"], command: "disable", body: requestBody, as: McpDisableReturn.self)
  }

  public func enable(_ name: String, _ options: McpEnableOptions = .init()) async throws -> McpEnableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mcp"], command: "enable", body: requestBody, as: McpEnableReturn.self)
  }

  public func list(_ options: McpListOptions = .init()) async throws -> McpListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mcp"], command: "list", body: requestBody, as: McpListReturn.self)
  }

  public func logout(_ name: String) async throws -> McpLogoutReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    return try await transport.call(groupSegments: ["mcp"], command: "logout", body: requestBody, as: McpLogoutReturn.self)
  }

  public func remove(_ name: String) async throws -> McpRemoveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    return try await transport.call(groupSegments: ["mcp"], command: "remove", body: requestBody, as: McpRemoveReturn.self)
  }

  public func set(_ name: String, _ options: McpSetOptions = .init()) async throws -> McpSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mcp"], command: "set", body: requestBody, as: McpSetReturn.self)
  }

  public func show(_ name: String) async throws -> McpShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    return try await transport.call(groupSegments: ["mcp"], command: "show", body: requestBody, as: McpShowReturn.self)
  }

  public func tools(_ server: String? = nil, _ options: McpToolsOptions = .init()) async throws -> McpToolsReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let server {
      requestBody["server"] = try RaviJSON.fromEncodable(server)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mcp"], command: "tools", body: requestBody, as: McpToolsReturn.self)
  }
}

public struct McpCallsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func cancel(_ id: String) async throws -> McpCallsCancelReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["mcp","calls"], command: "cancel", body: requestBody, as: McpCallsCancelReturn.self)
  }

  public func list(_ options: McpCallsListOptions = .init()) async throws -> McpCallsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mcp","calls"], command: "list", body: requestBody, as: McpCallsListReturn.self)
  }
}

public struct McpSkillsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func list(_ server: String, _ options: McpSkillsListOptions = .init()) async throws -> McpSkillsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["server"] = try RaviJSON.fromEncodable(server)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mcp","skills"], command: "list", body: requestBody, as: McpSkillsListReturn.self)
  }

  public func pin(_ server: String, _ skill: String, _ options: McpSkillsPinOptions = .init()) async throws -> McpSkillsPinReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["server"] = try RaviJSON.fromEncodable(server)
    requestBody["skill"] = try RaviJSON.fromEncodable(skill)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mcp","skills"], command: "pin", body: requestBody, as: McpSkillsPinReturn.self)
  }

  public func read(_ id: String, _ options: McpSkillsReadOptions = .init()) async throws -> McpSkillsReadReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mcp","skills"], command: "read", body: requestBody, as: McpSkillsReadReturn.self)
  }

  public func unpin(_ id: String, _ options: McpSkillsUnpinOptions = .init()) async throws -> McpSkillsUnpinReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["mcp","skills"], command: "unpin", body: requestBody, as: McpSkillsUnpinReturn.self)
  }
}

public struct MediaNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func send(_ filePath: String, _ options: MediaSendOptions = .init()) async throws -> MediaSendReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["filePath"] = try RaviJSON.fromEncodable(filePath)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["media"], command: "send", body: requestBody, as: MediaSendReturn.self)
  }
}

public struct MeetingsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var profiles: MeetingsProfilesNamespace {
    MeetingsProfilesNamespace(transport: transport)
  }

  public func fetch(_ meetingId: String, _ options: MeetingsFetchOptions = .init()) async throws -> MeetingsFetchReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["meetingId"] = try RaviJSON.fromEncodable(meetingId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["meetings"], command: "fetch", body: requestBody, as: MeetingsFetchReturn.self)
  }

  public func finalize(_ options: MeetingsFinalizeOptions = .init()) async throws -> MeetingsFinalizeReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["meetings"], command: "finalize", body: requestBody, as: MeetingsFinalizeReturn.self)
  }

  public func join(_ options: MeetingsJoinOptions = .init()) async throws -> MeetingsJoinReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["meetings"], command: "join", body: requestBody, as: MeetingsJoinReturn.self)
  }

  public func leave(_ meetingId: String, _ options: MeetingsLeaveOptions = .init()) async throws -> MeetingsLeaveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["meetingId"] = try RaviJSON.fromEncodable(meetingId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["meetings"], command: "leave", body: requestBody, as: MeetingsLeaveReturn.self)
  }

  public func list(_ options: MeetingsListOptions = .init()) async throws -> MeetingsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["meetings"], command: "list", body: requestBody, as: MeetingsListReturn.self)
  }

  public func read(_ meeting: String, _ options: MeetingsReadOptions = .init()) async throws -> MeetingsReadReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["meeting"] = try RaviJSON.fromEncodable(meeting)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["meetings"], command: "read", body: requestBody, as: MeetingsReadReturn.self)
  }

  public func show(_ meetingId: String, _ options: MeetingsShowOptions = .init()) async throws -> MeetingsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["meetingId"] = try RaviJSON.fromEncodable(meetingId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["meetings"], command: "show", body: requestBody, as: MeetingsShowReturn.self)
  }

  public func voiceRuntimes() async throws -> MeetingsVoiceRuntimesReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["meetings"], command: "voice-runtimes", body: requestBody, as: MeetingsVoiceRuntimesReturn.self)
  }
}

public struct MeetingsProfilesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func init_(_ profileId: String, _ options: MeetingsProfilesInitOptions = .init()) async throws -> MeetingsProfilesInitReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["profileId"] = try RaviJSON.fromEncodable(profileId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["meetings","profiles"], command: "init", body: requestBody, as: MeetingsProfilesInitReturn.self)
  }

  public func list(_ options: MeetingsProfilesListOptions = .init()) async throws -> MeetingsProfilesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["meetings","profiles"], command: "list", body: requestBody, as: MeetingsProfilesListReturn.self)
  }

  public func show(_ profileId: String) async throws -> MeetingsProfilesShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["profileId"] = try RaviJSON.fromEncodable(profileId)
    return try await transport.call(groupSegments: ["meetings","profiles"], command: "show", body: requestBody, as: MeetingsProfilesShowReturn.self)
  }

  public func validate(_ profileId: String? = nil) async throws -> MeetingsProfilesValidateReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let profileId {
      requestBody["profileId"] = try RaviJSON.fromEncodable(profileId)
    }
    return try await transport.call(groupSegments: ["meetings","profiles"], command: "validate", body: requestBody, as: MeetingsProfilesValidateReturn.self)
  }
}

public struct MetricsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func dates() async throws -> MetricsDatesReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["metrics"], command: "dates", body: requestBody, as: MetricsDatesReturn.self)
  }

  public func rollup(_ options: MetricsRollupOptions = .init()) async throws -> MetricsRollupReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["metrics"], command: "rollup", body: requestBody, as: MetricsRollupReturn.self)
  }

  public func show(_ options: MetricsShowOptions = .init()) async throws -> MetricsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["metrics"], command: "show", body: requestBody, as: MetricsShowReturn.self)
  }
}

public struct ObserversNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var profiles: ObserversProfilesNamespace {
    ObserversProfilesNamespace(transport: transport)
  }

  public var rules: ObserversRulesNamespace {
    ObserversRulesNamespace(transport: transport)
  }

  public func list(_ options: ObserversListOptions = .init()) async throws -> ObserversListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["observers"], command: "list", body: requestBody, as: ObserversListReturn.self)
  }

  public func refresh(_ session: String, _ options: ObserversRefreshOptions = .init()) async throws -> ObserversRefreshReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["session"] = try RaviJSON.fromEncodable(session)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["observers"], command: "refresh", body: requestBody, as: ObserversRefreshReturn.self)
  }

  public func show(_ bindingId: String) async throws -> ObserversShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["bindingId"] = try RaviJSON.fromEncodable(bindingId)
    return try await transport.call(groupSegments: ["observers"], command: "show", body: requestBody, as: ObserversShowReturn.self)
  }
}

public struct ObserversProfilesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func init_(_ profileId: String, _ options: ObserversProfilesInitOptions = .init()) async throws -> ObserversProfilesInitReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["profileId"] = try RaviJSON.fromEncodable(profileId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["observers","profiles"], command: "init", body: requestBody, as: ObserversProfilesInitReturn.self)
  }

  public func list(_ options: ObserversProfilesListOptions = .init()) async throws -> ObserversProfilesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["observers","profiles"], command: "list", body: requestBody, as: ObserversProfilesListReturn.self)
  }

  public func preview(_ profileId: String, _ options: ObserversProfilesPreviewOptions = .init()) async throws -> ObserversProfilesPreviewReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["profileId"] = try RaviJSON.fromEncodable(profileId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["observers","profiles"], command: "preview", body: requestBody, as: ObserversProfilesPreviewReturn.self)
  }

  public func show(_ profileId: String) async throws -> ObserversProfilesShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["profileId"] = try RaviJSON.fromEncodable(profileId)
    return try await transport.call(groupSegments: ["observers","profiles"], command: "show", body: requestBody, as: ObserversProfilesShowReturn.self)
  }

  public func validate(_ profileId: String? = nil) async throws -> ObserversProfilesValidateReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let profileId {
      requestBody["profileId"] = try RaviJSON.fromEncodable(profileId)
    }
    return try await transport.call(groupSegments: ["observers","profiles"], command: "validate", body: requestBody, as: ObserversProfilesValidateReturn.self)
  }
}

public struct ObserversRulesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func disable(_ id: String) async throws -> ObserversRulesDisableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["observers","rules"], command: "disable", body: requestBody, as: ObserversRulesDisableReturn.self)
  }

  public func enable(_ id: String) async throws -> ObserversRulesEnableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["observers","rules"], command: "enable", body: requestBody, as: ObserversRulesEnableReturn.self)
  }

  public func explain(_ session: String) async throws -> ObserversRulesExplainReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["session"] = try RaviJSON.fromEncodable(session)
    return try await transport.call(groupSegments: ["observers","rules"], command: "explain", body: requestBody, as: ObserversRulesExplainReturn.self)
  }

  public func list(_ options: ObserversRulesListOptions = .init()) async throws -> ObserversRulesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["observers","rules"], command: "list", body: requestBody, as: ObserversRulesListReturn.self)
  }

  public func rm(_ id: String, _ options: ObserversRulesRmOptions = .init()) async throws -> ObserversRulesRmReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["observers","rules"], command: "rm", body: requestBody, as: ObserversRulesRmReturn.self)
  }

  public func set(_ id: String, _ observerAgentId: String, _ options: ObserversRulesSetOptions = .init()) async throws -> ObserversRulesSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    requestBody["observerAgentId"] = try RaviJSON.fromEncodable(observerAgentId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["observers","rules"], command: "set", body: requestBody, as: ObserversRulesSetReturn.self)
  }

  public func show(_ id: String) async throws -> ObserversRulesShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["observers","rules"], command: "show", body: requestBody, as: ObserversRulesShowReturn.self)
  }

  public func validate() async throws -> ObserversRulesValidateReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["observers","rules"], command: "validate", body: requestBody, as: ObserversRulesValidateReturn.self)
  }
}

public struct OwnerNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func claim(_ options: OwnerClaimOptions = .init()) async throws -> OwnerClaimReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["owner"], command: "claim", body: requestBody, as: OwnerClaimReturn.self)
  }
}

public struct PagesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var assertion: PagesAssertionNamespace {
    PagesAssertionNamespace(transport: transport)
  }

  public var chat: PagesChatNamespace {
    PagesChatNamespace(transport: transport)
  }

  public var password: PagesPasswordNamespace {
    PagesPasswordNamespace(transport: transport)
  }

  public func access(_ url: String, _ options: PagesAccessOptions = .init()) async throws -> PagesAccessReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["url"] = try RaviJSON.fromEncodable(url)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["pages"], command: "access", body: requestBody, as: PagesAccessReturn.self)
  }

  public func create(_ args: [String], _ options: PagesCreateOptions = .init()) async throws -> PagesCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["args"] = try RaviJSON.fromEncodable(args)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["pages"], command: "create", body: requestBody, as: PagesCreateReturn.self)
  }

  public func domains(_ args: [String], _ options: PagesDomainsOptions = .init()) async throws -> PagesDomainsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["args"] = try RaviJSON.fromEncodable(args)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["pages"], command: "domains", body: requestBody, as: PagesDomainsReturn.self)
  }

  public func list(_ project: String? = nil, _ options: PagesListOptions = .init()) async throws -> PagesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let project {
      requestBody["project"] = try RaviJSON.fromEncodable(project)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["pages"], command: "list", body: requestBody, as: PagesListReturn.self)
  }

  public func outdated(_ options: PagesOutdatedOptions = .init()) async throws -> PagesOutdatedReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["pages"], command: "outdated", body: requestBody, as: PagesOutdatedReturn.self)
  }

  public func publish(_ args: [String], _ options: PagesPublishOptions = .init()) async throws -> PagesPublishReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["args"] = try RaviJSON.fromEncodable(args)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["pages"], command: "publish", body: requestBody, as: PagesPublishReturn.self)
  }

  public func published(_ project: String? = nil, _ options: PagesPublishedOptions = .init()) async throws -> PagesPublishedReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let project {
      requestBody["project"] = try RaviJSON.fromEncodable(project)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["pages"], command: "published", body: requestBody, as: PagesPublishedReturn.self)
  }

  public func read(_ url: String, _ options: PagesReadOptions = .init()) async throws -> PagesReadReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["url"] = try RaviJSON.fromEncodable(url)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["pages"], command: "read", body: requestBody, as: PagesReadReturn.self)
  }

  public func share(_ url: String, _ options: PagesShareOptions = .init()) async throws -> PagesShareReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["url"] = try RaviJSON.fromEncodable(url)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["pages"], command: "share", body: requestBody, as: PagesShareReturn.self)
  }

  public func ship(_ args: [String]? = nil, _ options: PagesShipOptions = .init()) async throws -> PagesShipReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let args {
      requestBody["args"] = try RaviJSON.fromEncodable(args)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["pages"], command: "ship", body: requestBody, as: PagesShipReturn.self)
  }

  public func unshare(_ url: String? = nil, _ options: PagesUnshareOptions = .init()) async throws -> PagesUnshareReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let url {
      requestBody["url"] = try RaviJSON.fromEncodable(url)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["pages"], command: "unshare", body: requestBody, as: PagesUnshareReturn.self)
  }

  public func update(_ args: [String], _ options: PagesUpdateOptions = .init()) async throws -> PagesUpdateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["args"] = try RaviJSON.fromEncodable(args)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["pages"], command: "update", body: requestBody, as: PagesUpdateReturn.self)
  }

  public func visibility(_ args: [String], _ options: PagesVisibilityOptions = .init()) async throws -> PagesVisibilityReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["args"] = try RaviJSON.fromEncodable(args)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["pages"], command: "visibility", body: requestBody, as: PagesVisibilityReturn.self)
  }
}

public struct PagesAssertionNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var audiences: PagesAssertionAudiencesNamespace {
    PagesAssertionAudiencesNamespace(transport: transport)
  }
}

public struct PagesAssertionAudiencesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func list(_ options: PagesAssertionAudiencesListOptions = .init()) async throws -> PagesAssertionAudiencesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["pages","assertion","audiences"], command: "list", body: requestBody, as: PagesAssertionAudiencesListReturn.self)
  }

  public func remove(_ options: PagesAssertionAudiencesRemoveOptions = .init()) async throws -> PagesAssertionAudiencesRemoveReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["pages","assertion","audiences"], command: "remove", body: requestBody, as: PagesAssertionAudiencesRemoveReturn.self)
  }

  public func set(_ options: PagesAssertionAudiencesSetOptions = .init()) async throws -> PagesAssertionAudiencesSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["pages","assertion","audiences"], command: "set", body: requestBody, as: PagesAssertionAudiencesSetReturn.self)
  }
}

public struct PagesChatNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func set(_ site: String, _ options: PagesChatSetOptions = .init()) async throws -> PagesChatSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["site"] = try RaviJSON.fromEncodable(site)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["pages","chat"], command: "set", body: requestBody, as: PagesChatSetReturn.self)
  }

  public func show(_ site: String, _ options: PagesChatShowOptions = .init()) async throws -> PagesChatShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["site"] = try RaviJSON.fromEncodable(site)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["pages","chat"], command: "show", body: requestBody, as: PagesChatShowReturn.self)
  }
}

public struct PagesPasswordNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func remove(_ args: [String], _ options: PagesPasswordRemoveOptions = .init()) async throws -> PagesPasswordRemoveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["args"] = try RaviJSON.fromEncodable(args)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["pages","password"], command: "remove", body: requestBody, as: PagesPasswordRemoveReturn.self)
  }

  public func status(_ args: [String], _ options: PagesPasswordStatusOptions = .init()) async throws -> PagesPasswordStatusReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["args"] = try RaviJSON.fromEncodable(args)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["pages","password"], command: "status", body: requestBody, as: PagesPasswordStatusReturn.self)
  }
}

public struct PermissionsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func allow(_ profile: String, _ options: PermissionsAllowOptions = .init()) async throws -> PermissionsAllowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["profile"] = try RaviJSON.fromEncodable(profile)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["permissions"], command: "allow", body: requestBody, as: PermissionsAllowReturn.self)
  }

  public func check(_ options: PermissionsCheckOptions = .init()) async throws -> PermissionsCheckReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["permissions"], command: "check", body: requestBody, as: PermissionsCheckReturn.self)
  }

  public func deny(_ profile: String, _ options: PermissionsDenyOptions = .init()) async throws -> PermissionsDenyReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["profile"] = try RaviJSON.fromEncodable(profile)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["permissions"], command: "deny", body: requestBody, as: PermissionsDenyReturn.self)
  }

  public func diff(_ options: PermissionsDiffOptions = .init()) async throws -> PermissionsDiffReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["permissions"], command: "diff", body: requestBody, as: PermissionsDiffReturn.self)
  }

  public func inventory(_ options: PermissionsInventoryOptions = .init()) async throws -> PermissionsInventoryReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["permissions"], command: "inventory", body: requestBody, as: PermissionsInventoryReturn.self)
  }

  public func list(_ options: PermissionsListOptions = .init()) async throws -> PermissionsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["permissions"], command: "list", body: requestBody, as: PermissionsListReturn.self)
  }

  public func materialize(_ options: PermissionsMaterializeOptions = .init()) async throws -> PermissionsMaterializeReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["permissions"], command: "materialize", body: requestBody, as: PermissionsMaterializeReturn.self)
  }

  public func request(_ profile: String, _ options: PermissionsRequestOptions) async throws -> PermissionsRequestReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["profile"] = try RaviJSON.fromEncodable(profile)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["permissions"], command: "request", body: requestBody, as: PermissionsRequestReturn.self)
  }

  public func requestStatus(_ requestId: String) async throws -> PermissionsRequestStatusReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["requestId"] = try RaviJSON.fromEncodable(requestId)
    return try await transport.call(groupSegments: ["permissions"], command: "request-status", body: requestBody, as: PermissionsRequestStatusReturn.self)
  }

  public func resolve(_ denialId: String, _ options: PermissionsResolveOptions = .init()) async throws -> PermissionsResolveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["denialId"] = try RaviJSON.fromEncodable(denialId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["permissions"], command: "resolve", body: requestBody, as: PermissionsResolveReturn.self)
  }

  public func show(_ contact: String, _ options: PermissionsShowOptions = .init()) async throws -> PermissionsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["permissions"], command: "show", body: requestBody, as: PermissionsShowReturn.self)
  }

  public func status() async throws -> PermissionsStatusReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["permissions"], command: "status", body: requestBody, as: PermissionsStatusReturn.self)
  }
}

public struct PrNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func publish(_ options: PrPublishOptions = .init()) async throws -> PrPublishReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["pr"], command: "publish", body: requestBody, as: PrPublishReturn.self)
  }
}

public struct ProjectsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func create(_ slug: String, _ options: ProjectsCreateOptions = .init()) async throws -> ProjectsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["slug"] = try RaviJSON.fromEncodable(slug)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["projects"], command: "create", body: requestBody, as: ProjectsCreateReturn.self)
  }

  public func list(_ options: ProjectsListOptions = .init()) async throws -> ProjectsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["projects"], command: "list", body: requestBody, as: ProjectsListReturn.self)
  }
}

public struct ProxNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var calls: ProxCallsNamespace {
    ProxCallsNamespace(transport: transport)
  }
}

public struct ProxCallsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var profiles: ProxCallsProfilesNamespace {
    ProxCallsProfilesNamespace(transport: transport)
  }

  public var tools: ProxCallsToolsNamespace {
    ProxCallsToolsNamespace(transport: transport)
  }

  public var voiceAgents: ProxCallsVoiceAgentsNamespace {
    ProxCallsVoiceAgentsNamespace(transport: transport)
  }

  public func cancel(_ callRequestId: String, _ options: ProxCallsCancelOptions = .init()) async throws -> ProxCallsCancelReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["call_request_id"] = try RaviJSON.fromEncodable(callRequestId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["prox","calls"], command: "cancel", body: requestBody, as: ProxCallsCancelReturn.self)
  }

  public func events(_ callRequestId: String) async throws -> ProxCallsEventsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["call_request_id"] = try RaviJSON.fromEncodable(callRequestId)
    return try await transport.call(groupSegments: ["prox","calls"], command: "events", body: requestBody, as: ProxCallsEventsReturn.self)
  }

  public func request(_ options: ProxCallsRequestOptions = .init()) async throws -> ProxCallsRequestReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["prox","calls"], command: "request", body: requestBody, as: ProxCallsRequestReturn.self)
  }

  public func rules(_ options: ProxCallsRulesOptions = .init()) async throws -> ProxCallsRulesReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["prox","calls"], command: "rules", body: requestBody, as: ProxCallsRulesReturn.self)
  }

  public func show(_ callRequestId: String) async throws -> ProxCallsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["call_request_id"] = try RaviJSON.fromEncodable(callRequestId)
    return try await transport.call(groupSegments: ["prox","calls"], command: "show", body: requestBody, as: ProxCallsShowReturn.self)
  }

  public func transcript(_ callRequestId: String, _ options: ProxCallsTranscriptOptions = .init()) async throws -> ProxCallsTranscriptReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["call_request_id"] = try RaviJSON.fromEncodable(callRequestId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["prox","calls"], command: "transcript", body: requestBody, as: ProxCallsTranscriptReturn.self)
  }
}

public struct ProxCallsProfilesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func configure(_ profileId: String, _ options: ProxCallsProfilesConfigureOptions = .init()) async throws -> ProxCallsProfilesConfigureReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["profile_id"] = try RaviJSON.fromEncodable(profileId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["prox","calls","profiles"], command: "configure", body: requestBody, as: ProxCallsProfilesConfigureReturn.self)
  }

  public func list(_ options: ProxCallsProfilesListOptions = .init()) async throws -> ProxCallsProfilesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["prox","calls","profiles"], command: "list", body: requestBody, as: ProxCallsProfilesListReturn.self)
  }

  public func show(_ profileId: String) async throws -> ProxCallsProfilesShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["profile_id"] = try RaviJSON.fromEncodable(profileId)
    return try await transport.call(groupSegments: ["prox","calls","profiles"], command: "show", body: requestBody, as: ProxCallsProfilesShowReturn.self)
  }
}

public struct ProxCallsToolsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func bind(_ profileId: String, _ toolId: String, _ options: ProxCallsToolsBindOptions = .init()) async throws -> ProxCallsToolsBindReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["profile_id"] = try RaviJSON.fromEncodable(profileId)
    requestBody["tool_id"] = try RaviJSON.fromEncodable(toolId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["prox","calls","tools"], command: "bind", body: requestBody, as: ProxCallsToolsBindReturn.self)
  }

  public func configure(_ toolId: String, _ options: ProxCallsToolsConfigureOptions = .init()) async throws -> ProxCallsToolsConfigureReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["tool_id"] = try RaviJSON.fromEncodable(toolId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["prox","calls","tools"], command: "configure", body: requestBody, as: ProxCallsToolsConfigureReturn.self)
  }

  public func create(_ toolId: String, _ options: ProxCallsToolsCreateOptions = .init()) async throws -> ProxCallsToolsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["tool_id"] = try RaviJSON.fromEncodable(toolId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["prox","calls","tools"], command: "create", body: requestBody, as: ProxCallsToolsCreateReturn.self)
  }

  public func list(_ options: ProxCallsToolsListOptions = .init()) async throws -> ProxCallsToolsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["prox","calls","tools"], command: "list", body: requestBody, as: ProxCallsToolsListReturn.self)
  }

  public func run(_ toolId: String, _ options: ProxCallsToolsRunOptions = .init()) async throws -> ProxCallsToolsRunReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["tool_id"] = try RaviJSON.fromEncodable(toolId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["prox","calls","tools"], command: "run", body: requestBody, as: ProxCallsToolsRunReturn.self)
  }

  public func runs(_ callRequestId: String) async throws -> ProxCallsToolsRunsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["call_request_id"] = try RaviJSON.fromEncodable(callRequestId)
    return try await transport.call(groupSegments: ["prox","calls","tools"], command: "runs", body: requestBody, as: ProxCallsToolsRunsReturn.self)
  }

  public func show(_ toolId: String) async throws -> ProxCallsToolsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["tool_id"] = try RaviJSON.fromEncodable(toolId)
    return try await transport.call(groupSegments: ["prox","calls","tools"], command: "show", body: requestBody, as: ProxCallsToolsShowReturn.self)
  }

  public func unbind(_ profileId: String, _ toolId: String) async throws -> ProxCallsToolsUnbindReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["profile_id"] = try RaviJSON.fromEncodable(profileId)
    requestBody["tool_id"] = try RaviJSON.fromEncodable(toolId)
    return try await transport.call(groupSegments: ["prox","calls","tools"], command: "unbind", body: requestBody, as: ProxCallsToolsUnbindReturn.self)
  }
}

public struct ProxCallsVoiceAgentsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func bindTool(_ voiceAgentId: String, _ toolId: String, _ options: ProxCallsVoiceAgentsBindToolOptions = .init()) async throws -> ProxCallsVoiceAgentsBindToolReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["voice_agent_id"] = try RaviJSON.fromEncodable(voiceAgentId)
    requestBody["tool_id"] = try RaviJSON.fromEncodable(toolId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["prox","calls","voice-agents"], command: "bind-tool", body: requestBody, as: ProxCallsVoiceAgentsBindToolReturn.self)
  }

  public func configure(_ voiceAgentId: String, _ options: ProxCallsVoiceAgentsConfigureOptions = .init()) async throws -> ProxCallsVoiceAgentsConfigureReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["voice_agent_id"] = try RaviJSON.fromEncodable(voiceAgentId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["prox","calls","voice-agents"], command: "configure", body: requestBody, as: ProxCallsVoiceAgentsConfigureReturn.self)
  }

  public func create(_ voiceAgentId: String, _ options: ProxCallsVoiceAgentsCreateOptions = .init()) async throws -> ProxCallsVoiceAgentsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["voice_agent_id"] = try RaviJSON.fromEncodable(voiceAgentId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["prox","calls","voice-agents"], command: "create", body: requestBody, as: ProxCallsVoiceAgentsCreateReturn.self)
  }

  public func list(_ options: ProxCallsVoiceAgentsListOptions = .init()) async throws -> ProxCallsVoiceAgentsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["prox","calls","voice-agents"], command: "list", body: requestBody, as: ProxCallsVoiceAgentsListReturn.self)
  }

  public func show(_ voiceAgentId: String) async throws -> ProxCallsVoiceAgentsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["voice_agent_id"] = try RaviJSON.fromEncodable(voiceAgentId)
    return try await transport.call(groupSegments: ["prox","calls","voice-agents"], command: "show", body: requestBody, as: ProxCallsVoiceAgentsShowReturn.self)
  }

  public func sync(_ voiceAgentId: String, _ options: ProxCallsVoiceAgentsSyncOptions = .init()) async throws -> ProxCallsVoiceAgentsSyncReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["voice_agent_id"] = try RaviJSON.fromEncodable(voiceAgentId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["prox","calls","voice-agents"], command: "sync", body: requestBody, as: ProxCallsVoiceAgentsSyncReturn.self)
  }

  public func unbindTool(_ voiceAgentId: String, _ toolId: String) async throws -> ProxCallsVoiceAgentsUnbindToolReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["voice_agent_id"] = try RaviJSON.fromEncodable(voiceAgentId)
    requestBody["tool_id"] = try RaviJSON.fromEncodable(toolId)
    return try await transport.call(groupSegments: ["prox","calls","voice-agents"], command: "unbind-tool", body: requestBody, as: ProxCallsVoiceAgentsUnbindToolReturn.self)
  }
}

public struct ReactNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func send(_ messageId: String, _ emoji: String) async throws -> ReactSendReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["messageId"] = try RaviJSON.fromEncodable(messageId)
    requestBody["emoji"] = try RaviJSON.fromEncodable(emoji)
    return try await transport.call(groupSegments: ["react"], command: "send", body: requestBody, as: ReactSendReturn.self)
  }
}

public struct RoutesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func explain(_ name: String, _ pattern: String, _ options: RoutesExplainOptions = .init()) async throws -> RoutesExplainReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    requestBody["pattern"] = try RaviJSON.fromEncodable(pattern)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["routes"], command: "explain", body: requestBody, as: RoutesExplainReturn.self)
  }

  public func list(_ name: String? = nil, _ options: RoutesListOptions = .init()) async throws -> RoutesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let name {
      requestBody["name"] = try RaviJSON.fromEncodable(name)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["routes"], command: "list", body: requestBody, as: RoutesListReturn.self)
  }

  public func show(_ name: String, _ pattern: String) async throws -> RoutesShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    requestBody["pattern"] = try RaviJSON.fromEncodable(pattern)
    return try await transport.call(groupSegments: ["routes"], command: "show", body: requestBody, as: RoutesShowReturn.self)
  }
}

public struct RulesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func import_(_ source: String? = nil, _ options: RulesImportOptions = .init()) async throws -> RulesImportReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let source {
      requestBody["source"] = try RaviJSON.fromEncodable(source)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["rules"], command: "import", body: requestBody, as: RulesImportReturn.self)
  }

  public func sources(_ source: String? = nil, _ options: RulesSourcesOptions = .init()) async throws -> RulesSourcesReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let source {
      requestBody["source"] = try RaviJSON.fromEncodable(source)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["rules"], command: "sources", body: requestBody, as: RulesSourcesReturn.self)
  }
}

public struct RuntimeNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var credentials: RuntimeCredentialsNamespace {
    RuntimeCredentialsNamespace(transport: transport)
  }

  public var env: RuntimeEnvNamespace {
    RuntimeEnvNamespace(transport: transport)
  }

  public var presets: RuntimePresetsNamespace {
    RuntimePresetsNamespace(transport: transport)
  }

  public var providers: RuntimeProvidersNamespace {
    RuntimeProvidersNamespace(transport: transport)
  }
}

public struct RuntimeCredentialsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func add(_ options: RuntimeCredentialsAddOptions = .init()) async throws -> RuntimeCredentialsAddReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["runtime","credentials"], command: "add", body: requestBody, as: RuntimeCredentialsAddReturn.self)
  }

  public func classify(_ options: RuntimeCredentialsClassifyOptions = .init()) async throws -> RuntimeCredentialsClassifyReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["runtime","credentials"], command: "classify", body: requestBody, as: RuntimeCredentialsClassifyReturn.self)
  }

  public func disable(_ id: String) async throws -> RuntimeCredentialsDisableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["runtime","credentials"], command: "disable", body: requestBody, as: RuntimeCredentialsDisableReturn.self)
  }

  public func enable(_ id: String) async throws -> RuntimeCredentialsEnableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["runtime","credentials"], command: "enable", body: requestBody, as: RuntimeCredentialsEnableReturn.self)
  }

  public func import_(_ options: RuntimeCredentialsImportOptions = .init()) async throws -> RuntimeCredentialsImportReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["runtime","credentials"], command: "import", body: requestBody, as: RuntimeCredentialsImportReturn.self)
  }

  public func list(_ options: RuntimeCredentialsListOptions = .init()) async throws -> RuntimeCredentialsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["runtime","credentials"], command: "list", body: requestBody, as: RuntimeCredentialsListReturn.self)
  }

  public func refresh(_ id: String? = nil, _ options: RuntimeCredentialsRefreshOptions = .init()) async throws -> RuntimeCredentialsRefreshReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let id {
      requestBody["id"] = try RaviJSON.fromEncodable(id)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["runtime","credentials"], command: "refresh", body: requestBody, as: RuntimeCredentialsRefreshReturn.self)
  }

  public func rename(_ id: String, _ label: String, _ options: RuntimeCredentialsRenameOptions = .init()) async throws -> RuntimeCredentialsRenameReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    requestBody["label"] = try RaviJSON.fromEncodable(label)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["runtime","credentials"], command: "rename", body: requestBody, as: RuntimeCredentialsRenameReturn.self)
  }

  public func resetHealth(_ id: String) async throws -> RuntimeCredentialsResetHealthReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["runtime","credentials"], command: "reset-health", body: requestBody, as: RuntimeCredentialsResetHealthReturn.self)
  }

  public func select(_ options: RuntimeCredentialsSelectOptions = .init()) async throws -> RuntimeCredentialsSelectReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["runtime","credentials"], command: "select", body: requestBody, as: RuntimeCredentialsSelectReturn.self)
  }

  public func status(_ id: String? = nil) async throws -> RuntimeCredentialsStatusReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let id {
      requestBody["id"] = try RaviJSON.fromEncodable(id)
    }
    return try await transport.call(groupSegments: ["runtime","credentials"], command: "status", body: requestBody, as: RuntimeCredentialsStatusReturn.self)
  }

  public func usage(_ id: String? = nil) async throws -> RuntimeCredentialsUsageReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let id {
      requestBody["id"] = try RaviJSON.fromEncodable(id)
    }
    return try await transport.call(groupSegments: ["runtime","credentials"], command: "usage", body: requestBody, as: RuntimeCredentialsUsageReturn.self)
  }
}

public struct RuntimeEnvNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func get(_ key: String) async throws -> RuntimeEnvGetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    return try await transport.call(groupSegments: ["runtime","env"], command: "get", body: requestBody, as: RuntimeEnvGetReturn.self)
  }

  public func set(_ key: String, _ options: RuntimeEnvSetOptions = .init()) async throws -> RuntimeEnvSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["runtime","env"], command: "set", body: requestBody, as: RuntimeEnvSetReturn.self)
  }

  public func unset(_ key: String) async throws -> RuntimeEnvUnsetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    return try await transport.call(groupSegments: ["runtime","env"], command: "unset", body: requestBody, as: RuntimeEnvUnsetReturn.self)
  }
}

public struct RuntimePresetsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func create(_ id: String, _ options: RuntimePresetsCreateOptions = .init()) async throws -> RuntimePresetsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["runtime","presets"], command: "create", body: requestBody, as: RuntimePresetsCreateReturn.self)
  }

  public func delete(_ id: String, _ options: RuntimePresetsDeleteOptions = .init()) async throws -> RuntimePresetsDeleteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["runtime","presets"], command: "delete", body: requestBody, as: RuntimePresetsDeleteReturn.self)
  }

  public func disable(_ id: String, _ options: RuntimePresetsDisableOptions = .init()) async throws -> RuntimePresetsDisableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["runtime","presets"], command: "disable", body: requestBody, as: RuntimePresetsDisableReturn.self)
  }

  public func enable(_ id: String, _ options: RuntimePresetsEnableOptions = .init()) async throws -> RuntimePresetsEnableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["runtime","presets"], command: "enable", body: requestBody, as: RuntimePresetsEnableReturn.self)
  }

  public func impact(_ id: String, _ options: RuntimePresetsImpactOptions = .init()) async throws -> RuntimePresetsImpactReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["runtime","presets"], command: "impact", body: requestBody, as: RuntimePresetsImpactReturn.self)
  }

  public func list(_ options: RuntimePresetsListOptions = .init()) async throws -> RuntimePresetsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["runtime","presets"], command: "list", body: requestBody, as: RuntimePresetsListReturn.self)
  }

  public func set(_ id: String, _ field: String, _ value: String, _ options: RuntimePresetsSetOptions = .init()) async throws -> RuntimePresetsSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    requestBody["field"] = try RaviJSON.fromEncodable(field)
    requestBody["value"] = try RaviJSON.fromEncodable(value)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["runtime","presets"], command: "set", body: requestBody, as: RuntimePresetsSetReturn.self)
  }

  public func show(_ id: String) async throws -> RuntimePresetsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["runtime","presets"], command: "show", body: requestBody, as: RuntimePresetsShowReturn.self)
  }
}

public struct RuntimeProvidersNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var claude: RuntimeProvidersClaudeNamespace {
    RuntimeProvidersClaudeNamespace(transport: transport)
  }

  public var codex: RuntimeProvidersCodexNamespace {
    RuntimeProvidersCodexNamespace(transport: transport)
  }

  public var grok: RuntimeProvidersGrokNamespace {
    RuntimeProvidersGrokNamespace(transport: transport)
  }
}

public struct RuntimeProvidersClaudeNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func configure(_ options: RuntimeProvidersClaudeConfigureOptions = .init()) async throws -> RuntimeProvidersClaudeConfigureReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["runtime","providers","claude"], command: "configure", body: requestBody, as: RuntimeProvidersClaudeConfigureReturn.self)
  }
}

public struct RuntimeProvidersCodexNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var login: RuntimeProvidersCodexLoginNamespace {
    RuntimeProvidersCodexLoginNamespace(transport: transport)
  }
}

public struct RuntimeProvidersCodexLoginNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func cancel(_ id: String? = nil) async throws -> RuntimeProvidersCodexLoginCancelReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let id {
      requestBody["id"] = try RaviJSON.fromEncodable(id)
    }
    return try await transport.call(groupSegments: ["runtime","providers","codex","login"], command: "cancel", body: requestBody, as: RuntimeProvidersCodexLoginCancelReturn.self)
  }

  public func complete(_ id: String? = nil, _ options: RuntimeProvidersCodexLoginCompleteOptions = .init()) async throws -> RuntimeProvidersCodexLoginCompleteReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let id {
      requestBody["id"] = try RaviJSON.fromEncodable(id)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["runtime","providers","codex","login"], command: "complete", body: requestBody, as: RuntimeProvidersCodexLoginCompleteReturn.self)
  }

  public func start() async throws -> RuntimeProvidersCodexLoginStartReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["runtime","providers","codex","login"], command: "start", body: requestBody, as: RuntimeProvidersCodexLoginStartReturn.self)
  }

  public func status(_ id: String? = nil) async throws -> RuntimeProvidersCodexLoginStatusReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let id {
      requestBody["id"] = try RaviJSON.fromEncodable(id)
    }
    return try await transport.call(groupSegments: ["runtime","providers","codex","login"], command: "status", body: requestBody, as: RuntimeProvidersCodexLoginStatusReturn.self)
  }
}

public struct RuntimeProvidersGrokNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var login: RuntimeProvidersGrokLoginNamespace {
    RuntimeProvidersGrokLoginNamespace(transport: transport)
  }
}

public struct RuntimeProvidersGrokLoginNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func cancel(_ id: String? = nil) async throws -> RuntimeProvidersGrokLoginCancelReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let id {
      requestBody["id"] = try RaviJSON.fromEncodable(id)
    }
    return try await transport.call(groupSegments: ["runtime","providers","grok","login"], command: "cancel", body: requestBody, as: RuntimeProvidersGrokLoginCancelReturn.self)
  }

  public func complete(_ id: String? = nil, _ options: RuntimeProvidersGrokLoginCompleteOptions = .init()) async throws -> RuntimeProvidersGrokLoginCompleteReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let id {
      requestBody["id"] = try RaviJSON.fromEncodable(id)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["runtime","providers","grok","login"], command: "complete", body: requestBody, as: RuntimeProvidersGrokLoginCompleteReturn.self)
  }

  public func start() async throws -> RuntimeProvidersGrokLoginStartReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["runtime","providers","grok","login"], command: "start", body: requestBody, as: RuntimeProvidersGrokLoginStartReturn.self)
  }

  public func status(_ id: String? = nil) async throws -> RuntimeProvidersGrokLoginStatusReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let id {
      requestBody["id"] = try RaviJSON.fromEncodable(id)
    }
    return try await transport.call(groupSegments: ["runtime","providers","grok","login"], command: "status", body: requestBody, as: RuntimeProvidersGrokLoginStatusReturn.self)
  }
}

public struct SdkNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var client: SdkClientNamespace {
    SdkClientNamespace(transport: transport)
  }

  public var dart: SdkDartNamespace {
    SdkDartNamespace(transport: transport)
  }

  public var openapi: SdkOpenapiNamespace {
    SdkOpenapiNamespace(transport: transport)
  }

  public var swift: SdkSwiftNamespace {
    SdkSwiftNamespace(transport: transport)
  }
}

public struct SdkClientNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func check(_ options: SdkClientCheckOptions = .init()) async throws -> SdkClientCheckReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sdk","client"], command: "check", body: requestBody, as: SdkClientCheckReturn.self)
  }

  public func generate(_ options: SdkClientGenerateOptions = .init()) async throws -> SdkClientGenerateReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sdk","client"], command: "generate", body: requestBody, as: SdkClientGenerateReturn.self)
  }
}

public struct SdkDartNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func check(_ options: SdkDartCheckOptions = .init()) async throws -> SdkDartCheckReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sdk","dart"], command: "check", body: requestBody, as: SdkDartCheckReturn.self)
  }

  public func generate(_ options: SdkDartGenerateOptions = .init()) async throws -> SdkDartGenerateReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sdk","dart"], command: "generate", body: requestBody, as: SdkDartGenerateReturn.self)
  }
}

public struct SdkOpenapiNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func check(_ options: SdkOpenapiCheckOptions = .init()) async throws -> SdkOpenapiCheckReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sdk","openapi"], command: "check", body: requestBody, as: SdkOpenapiCheckReturn.self)
  }

  public func emit(_ options: SdkOpenapiEmitOptions = .init()) async throws -> SdkOpenapiEmitReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sdk","openapi"], command: "emit", body: requestBody, as: SdkOpenapiEmitReturn.self)
  }
}

public struct SdkSwiftNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func check(_ options: SdkSwiftCheckOptions = .init()) async throws -> SdkSwiftCheckReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sdk","swift"], command: "check", body: requestBody, as: SdkSwiftCheckReturn.self)
  }

  public func generate(_ options: SdkSwiftGenerateOptions = .init()) async throws -> SdkSwiftGenerateReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sdk","swift"], command: "generate", body: requestBody, as: SdkSwiftGenerateReturn.self)
  }
}

public struct SecurityNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func audit() async throws -> SecurityAuditReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["security"], command: "audit", body: requestBody, as: SecurityAuditReturn.self)
  }
}

public struct SelfNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func chat(_ options: SelfChatOptions = .init()) async throws -> SelfChatReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["self"], command: "chat", body: requestBody, as: SelfChatReturn.self)
  }

  public func context(_ options: SelfContextOptions = .init()) async throws -> SelfContextReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["self"], command: "context", body: requestBody, as: SelfContextReturn.self)
  }

  public func explain() async throws -> SelfExplainReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["self"], command: "explain", body: requestBody, as: SelfExplainReturn.self)
  }

  public func knowledge() async throws -> SelfKnowledgeReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["self"], command: "knowledge", body: requestBody, as: SelfKnowledgeReturn.self)
  }

  public func permissions() async throws -> SelfPermissionsReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["self"], command: "permissions", body: requestBody, as: SelfPermissionsReturn.self)
  }

  public func recent(_ options: SelfRecentOptions = .init()) async throws -> SelfRecentReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["self"], command: "recent", body: requestBody, as: SelfRecentReturn.self)
  }

  public func route() async throws -> SelfRouteReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["self"], command: "route", body: requestBody, as: SelfRouteReturn.self)
  }

  public func whoami() async throws -> SelfWhoamiReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["self"], command: "whoami", body: requestBody, as: SelfWhoamiReturn.self)
  }
}

public struct SessionsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var conversations: SessionsConversationsNamespace {
    SessionsConversationsNamespace(transport: transport)
  }

  public var followups: SessionsFollowupsNamespace {
    SessionsFollowupsNamespace(transport: transport)
  }

  public var retained: SessionsRetainedNamespace {
    SessionsRetainedNamespace(transport: transport)
  }

  public var runtime: SessionsRuntimeNamespace {
    SessionsRuntimeNamespace(transport: transport)
  }

  public func actions(_ nameOrKey: String? = nil, _ options: SessionsActionsOptions = .init()) async throws -> SessionsActionsReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let nameOrKey {
      requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "actions", body: requestBody, as: SessionsActionsReturn.self)
  }

  public func answer(_ target: String, _ message: String, _ sender: String? = nil, _ options: SessionsAnswerOptions = .init()) async throws -> SessionsAnswerReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["target"] = try RaviJSON.fromEncodable(target)
    requestBody["message"] = try RaviJSON.fromEncodable(message)
    if let sender {
      requestBody["sender"] = try RaviJSON.fromEncodable(sender)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "answer", body: requestBody, as: SessionsAnswerReturn.self)
  }

  public func ask(_ target: String, _ message: String, _ sender: String? = nil, _ options: SessionsAskOptions = .init()) async throws -> SessionsAskReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["target"] = try RaviJSON.fromEncodable(target)
    requestBody["message"] = try RaviJSON.fromEncodable(message)
    if let sender {
      requestBody["sender"] = try RaviJSON.fromEncodable(sender)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "ask", body: requestBody, as: SessionsAskReturn.self)
  }

  public func attach(_ nameOrKey: String, _ options: SessionsAttachOptions = .init()) async throws -> SessionsAttachReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "attach", body: requestBody, as: SessionsAttachReturn.self)
  }

  public func clone(_ name: String, _ options: SessionsCloneOptions = .init()) async throws -> SessionsCloneReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "clone", body: requestBody, as: SessionsCloneReturn.self)
  }

  public func closeThread(_ thread: String? = nil, _ options: SessionsCloseThreadOptions = .init()) async throws -> SessionsCloseThreadReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let thread {
      requestBody["thread"] = try RaviJSON.fromEncodable(thread)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "close-thread", body: requestBody, as: SessionsCloseThreadReturn.self)
  }

  public func createThread(_ message: String, _ options: SessionsCreateThreadOptions = .init()) async throws -> SessionsCreateThreadReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["message"] = try RaviJSON.fromEncodable(message)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "create-thread", body: requestBody, as: SessionsCreateThreadReturn.self)
  }

  public func delete(_ nameOrKey: String, _ options: SessionsDeleteOptions = .init()) async throws -> SessionsDeleteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "delete", body: requestBody, as: SessionsDeleteReturn.self)
  }

  public func deleteMessage(_ sessionOrMessage: String, _ messageRef: String? = nil, _ options: SessionsDeleteMessageOptions = .init()) async throws -> SessionsDeleteMessageReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["sessionOrMessage"] = try RaviJSON.fromEncodable(sessionOrMessage)
    if let messageRef {
      requestBody["messageRef"] = try RaviJSON.fromEncodable(messageRef)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "delete-message", body: requestBody, as: SessionsDeleteMessageReturn.self)
  }

  public func detach(_ nameOrKey: String, _ options: SessionsDetachOptions = .init()) async throws -> SessionsDetachReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "detach", body: requestBody, as: SessionsDetachReturn.self)
  }

  public func editMessage(_ sessionOrMessage: String, _ messageOrText: String? = nil, _ textArg: String? = nil, _ options: SessionsEditMessageOptions = .init()) async throws -> SessionsEditMessageReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["sessionOrMessage"] = try RaviJSON.fromEncodable(sessionOrMessage)
    if let messageOrText {
      requestBody["messageOrText"] = try RaviJSON.fromEncodable(messageOrText)
    }
    if let textArg {
      requestBody["textArg"] = try RaviJSON.fromEncodable(textArg)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "edit-message", body: requestBody, as: SessionsEditMessageReturn.self)
  }

  public func execute(_ target: String, _ message: String, _ options: SessionsExecuteOptions = .init()) async throws -> SessionsExecuteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["target"] = try RaviJSON.fromEncodable(target)
    requestBody["message"] = try RaviJSON.fromEncodable(message)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "execute", body: requestBody, as: SessionsExecuteReturn.self)
  }

  public func extend(_ nameOrKey: String, _ duration: String? = nil) async throws -> SessionsExtendReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    if let duration {
      requestBody["duration"] = try RaviJSON.fromEncodable(duration)
    }
    return try await transport.call(groupSegments: ["sessions"], command: "extend", body: requestBody, as: SessionsExtendReturn.self)
  }

  public func goal(_ action: String, _ nameOrKey: String, _ objective: String? = nil, _ options: SessionsGoalOptions = .init()) async throws -> SessionsGoalReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["action"] = try RaviJSON.fromEncodable(action)
    requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    if let objective {
      requestBody["objective"] = try RaviJSON.fromEncodable(objective)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "goal", body: requestBody, as: SessionsGoalReturn.self)
  }

  public func handoffAck(_ handoff: String, _ options: SessionsHandoffAckOptions = .init()) async throws -> SessionsHandoffAckReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["handoff"] = try RaviJSON.fromEncodable(handoff)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "handoff-ack", body: requestBody, as: SessionsHandoffAckReturn.self)
  }

  public func handoffs(_ options: SessionsHandoffsOptions = .init()) async throws -> SessionsHandoffsReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "handoffs", body: requestBody, as: SessionsHandoffsReturn.self)
  }

  public func info(_ nameOrKey: String) async throws -> SessionsInfoReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    return try await transport.call(groupSegments: ["sessions"], command: "info", body: requestBody, as: SessionsInfoReturn.self)
  }

  public func inform(_ target: String, _ message: String, _ options: SessionsInformOptions = .init()) async throws -> SessionsInformReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["target"] = try RaviJSON.fromEncodable(target)
    requestBody["message"] = try RaviJSON.fromEncodable(message)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "inform", body: requestBody, as: SessionsInformReturn.self)
  }

  public func keep(_ nameOrKey: String) async throws -> SessionsKeepReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    return try await transport.call(groupSegments: ["sessions"], command: "keep", body: requestBody, as: SessionsKeepReturn.self)
  }

  public func list(_ options: SessionsListOptions = .init()) async throws -> SessionsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "list", body: requestBody, as: SessionsListReturn.self)
  }

  public func observe(_ source: String, _ options: SessionsObserveOptions = .init()) async throws -> SessionsObserveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["source"] = try RaviJSON.fromEncodable(source)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "observe", body: requestBody, as: SessionsObserveReturn.self)
  }

  public func observing() async throws -> SessionsObservingReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["sessions"], command: "observing", body: requestBody, as: SessionsObservingReturn.self)
  }

  public func prune(_ options: SessionsPruneOptions = .init()) async throws -> SessionsPruneReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "prune", body: requestBody, as: SessionsPruneReturn.self)
  }

  public func queue(_ session: String? = nil) async throws -> SessionsQueueReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let session {
      requestBody["session"] = try RaviJSON.fromEncodable(session)
    }
    return try await transport.call(groupSegments: ["sessions"], command: "queue", body: requestBody, as: SessionsQueueReturn.self)
  }

  public func read(_ nameOrKey: String? = nil, _ options: SessionsReadOptions = .init()) async throws -> SessionsReadReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let nameOrKey {
      requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "read", body: requestBody, as: SessionsReadReturn.self)
  }

  public func recap(_ nameOrKey: String? = nil, _ options: SessionsRecapOptions = .init()) async throws -> SessionsRecapReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let nameOrKey {
      requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "recap", body: requestBody, as: SessionsRecapReturn.self)
  }

  public func rename(_ nameOrKey: String, _ newName: String) async throws -> SessionsRenameReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    requestBody["newName"] = try RaviJSON.fromEncodable(newName)
    return try await transport.call(groupSegments: ["sessions"], command: "rename", body: requestBody, as: SessionsRenameReturn.self)
  }

  public func report(_ message: String, _ options: SessionsReportOptions = .init()) async throws -> SessionsReportReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["message"] = try RaviJSON.fromEncodable(message)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "report", body: requestBody, as: SessionsReportReturn.self)
  }

  public func reset(_ nameOrKey: String, _ options: SessionsResetOptions = .init()) async throws -> SessionsResetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "reset", body: requestBody, as: SessionsResetReturn.self)
  }

  public func send(_ nameOrKey: String, _ prompt: String? = nil, _ options: SessionsSendOptions = .init()) async throws -> SessionsSendReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    if let prompt {
      requestBody["prompt"] = try RaviJSON.fromEncodable(prompt)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "send", body: requestBody, as: SessionsSendReturn.self)
  }

  public func setDisplay(_ nameOrKey: String, _ displayName: String) async throws -> SessionsSetDisplayReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    requestBody["displayName"] = try RaviJSON.fromEncodable(displayName)
    return try await transport.call(groupSegments: ["sessions"], command: "set-display", body: requestBody, as: SessionsSetDisplayReturn.self)
  }

  public func setEffort(_ nameOrKey: String, _ level: String) async throws -> SessionsSetEffortReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    requestBody["level"] = try RaviJSON.fromEncodable(level)
    return try await transport.call(groupSegments: ["sessions"], command: "set-effort", body: requestBody, as: SessionsSetEffortReturn.self)
  }

  public func setModel(_ nameOrKey: String, _ model: String, _ options: SessionsSetModelOptions = .init()) async throws -> SessionsSetModelReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    requestBody["model"] = try RaviJSON.fromEncodable(model)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "set-model", body: requestBody, as: SessionsSetModelReturn.self)
  }

  public func setProvider(_ nameOrKey: String, _ provider: String, _ options: SessionsSetProviderOptions = .init()) async throws -> SessionsSetProviderReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    requestBody["provider"] = try RaviJSON.fromEncodable(provider)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "set-provider", body: requestBody, as: SessionsSetProviderReturn.self)
  }

  public func setThinking(_ nameOrKey: String, _ level: String) async throws -> SessionsSetThinkingReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    requestBody["level"] = try RaviJSON.fromEncodable(level)
    return try await transport.call(groupSegments: ["sessions"], command: "set-thinking", body: requestBody, as: SessionsSetThinkingReturn.self)
  }

  public func setTtl(_ nameOrKey: String, _ duration: String) async throws -> SessionsSetTtlReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    requestBody["duration"] = try RaviJSON.fromEncodable(duration)
    return try await transport.call(groupSegments: ["sessions"], command: "set-ttl", body: requestBody, as: SessionsSetTtlReturn.self)
  }

  public func subscriptions(_ nameOrKey: String) async throws -> SessionsSubscriptionsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    return try await transport.call(groupSegments: ["sessions"], command: "subscriptions", body: requestBody, as: SessionsSubscriptionsReturn.self)
  }

  public func threadConfigure(_ thread: String, _ options: SessionsThreadConfigureOptions) async throws -> SessionsThreadConfigureReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["thread"] = try RaviJSON.fromEncodable(thread)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "thread-configure", body: requestBody, as: SessionsThreadConfigureReturn.self)
  }

  public func threadSend(_ thread: String, _ message: String, _ options: SessionsThreadSendOptions = .init()) async throws -> SessionsThreadSendReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["thread"] = try RaviJSON.fromEncodable(thread)
    requestBody["message"] = try RaviJSON.fromEncodable(message)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "thread-send", body: requestBody, as: SessionsThreadSendReturn.self)
  }

  public func threads(_ options: SessionsThreadsOptions = .init()) async throws -> SessionsThreadsReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "threads", body: requestBody, as: SessionsThreadsReturn.self)
  }

  public func trace(_ nameOrKey: String, _ options: SessionsTraceOptions = .init()) async throws -> SessionsTraceReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "trace", body: requestBody, as: SessionsTraceReturn.self)
  }

  public func unobserve(_ source: String, _ options: SessionsUnobserveOptions = .init()) async throws -> SessionsUnobserveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["source"] = try RaviJSON.fromEncodable(source)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "unobserve", body: requestBody, as: SessionsUnobserveReturn.self)
  }

  public func update(_ nameOrKey: String, _ options: SessionsUpdateOptions = .init()) async throws -> SessionsUpdateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions"], command: "update", body: requestBody, as: SessionsUpdateReturn.self)
  }

  public func visibility(_ nameOrKey: String) async throws -> SessionsVisibilityReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["nameOrKey"] = try RaviJSON.fromEncodable(nameOrKey)
    return try await transport.call(groupSegments: ["sessions"], command: "visibility", body: requestBody, as: SessionsVisibilityReturn.self)
  }
}

public struct SessionsConversationsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func agents(_ projectId: String, _ requestId: String, _ createdAt: Int) async throws -> SessionsConversationsAgentsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["projectId"] = try RaviJSON.fromEncodable(projectId)
    requestBody["requestId"] = try RaviJSON.fromEncodable(requestId)
    requestBody["createdAt"] = try RaviJSON.fromEncodable(createdAt)
    return try await transport.call(groupSegments: ["sessions","conversations"], command: "agents", body: requestBody, as: SessionsConversationsAgentsReturn.self)
  }

  public func cancel(_ projectId: String, _ requestId: String, _ createdAt: Int, _ conversationId: String, _ turnId: String) async throws -> SessionsConversationsCancelReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["projectId"] = try RaviJSON.fromEncodable(projectId)
    requestBody["requestId"] = try RaviJSON.fromEncodable(requestId)
    requestBody["createdAt"] = try RaviJSON.fromEncodable(createdAt)
    requestBody["conversationId"] = try RaviJSON.fromEncodable(conversationId)
    requestBody["turnId"] = try RaviJSON.fromEncodable(turnId)
    return try await transport.call(groupSegments: ["sessions","conversations"], command: "cancel", body: requestBody, as: SessionsConversationsCancelReturn.self)
  }

  public func create(_ projectId: String, _ requestId: String, _ createdAt: Int, _ agentId: String) async throws -> SessionsConversationsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["projectId"] = try RaviJSON.fromEncodable(projectId)
    requestBody["requestId"] = try RaviJSON.fromEncodable(requestId)
    requestBody["createdAt"] = try RaviJSON.fromEncodable(createdAt)
    requestBody["agentId"] = try RaviJSON.fromEncodable(agentId)
    return try await transport.call(groupSegments: ["sessions","conversations"], command: "create", body: requestBody, as: SessionsConversationsCreateReturn.self)
  }

  public func decide(_ projectId: String, _ requestId: String, _ createdAt: Int, _ conversationId: String, _ approvalId: String, _ decision: String, _ expectedVersion: Int, _ actionDigest: String) async throws -> SessionsConversationsDecideReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["projectId"] = try RaviJSON.fromEncodable(projectId)
    requestBody["requestId"] = try RaviJSON.fromEncodable(requestId)
    requestBody["createdAt"] = try RaviJSON.fromEncodable(createdAt)
    requestBody["conversationId"] = try RaviJSON.fromEncodable(conversationId)
    requestBody["approvalId"] = try RaviJSON.fromEncodable(approvalId)
    requestBody["decision"] = try RaviJSON.fromEncodable(decision)
    requestBody["expectedVersion"] = try RaviJSON.fromEncodable(expectedVersion)
    requestBody["actionDigest"] = try RaviJSON.fromEncodable(actionDigest)
    return try await transport.call(groupSegments: ["sessions","conversations"], command: "decide", body: requestBody, as: SessionsConversationsDecideReturn.self)
  }

  public func events(_ projectId: String, _ requestId: String, _ createdAt: Int, _ conversationId: String, _ cursor: RaviJSON) async throws -> SessionsConversationsEventsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["projectId"] = try RaviJSON.fromEncodable(projectId)
    requestBody["requestId"] = try RaviJSON.fromEncodable(requestId)
    requestBody["createdAt"] = try RaviJSON.fromEncodable(createdAt)
    requestBody["conversationId"] = try RaviJSON.fromEncodable(conversationId)
    requestBody["cursor"] = try RaviJSON.fromEncodable(cursor)
    return try await transport.call(groupSegments: ["sessions","conversations"], command: "events", body: requestBody, as: SessionsConversationsEventsReturn.self)
  }

  public func history(_ projectId: String, _ requestId: String, _ createdAt: Int, _ conversationId: String, _ before: RaviJSON) async throws -> SessionsConversationsHistoryReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["projectId"] = try RaviJSON.fromEncodable(projectId)
    requestBody["requestId"] = try RaviJSON.fromEncodable(requestId)
    requestBody["createdAt"] = try RaviJSON.fromEncodable(createdAt)
    requestBody["conversationId"] = try RaviJSON.fromEncodable(conversationId)
    requestBody["before"] = try RaviJSON.fromEncodable(before)
    return try await transport.call(groupSegments: ["sessions","conversations"], command: "history", body: requestBody, as: SessionsConversationsHistoryReturn.self)
  }

  public func list(_ projectId: String, _ requestId: String, _ createdAt: Int, _ options: SessionsConversationsListOptions = .init()) async throws -> SessionsConversationsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["projectId"] = try RaviJSON.fromEncodable(projectId)
    requestBody["requestId"] = try RaviJSON.fromEncodable(requestId)
    requestBody["createdAt"] = try RaviJSON.fromEncodable(createdAt)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions","conversations"], command: "list", body: requestBody, as: SessionsConversationsListReturn.self)
  }

  public func open_(_ projectId: String, _ requestId: String, _ createdAt: Int, _ conversationId: String) async throws -> SessionsConversationsOpenReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["projectId"] = try RaviJSON.fromEncodable(projectId)
    requestBody["requestId"] = try RaviJSON.fromEncodable(requestId)
    requestBody["createdAt"] = try RaviJSON.fromEncodable(createdAt)
    requestBody["conversationId"] = try RaviJSON.fromEncodable(conversationId)
    return try await transport.call(groupSegments: ["sessions","conversations"], command: "open", body: requestBody, as: SessionsConversationsOpenReturn.self)
  }

  public func receipt(_ projectId: String, _ requestId: String, _ createdAt: Int, _ targetRequestId: String) async throws -> SessionsConversationsReceiptReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["projectId"] = try RaviJSON.fromEncodable(projectId)
    requestBody["requestId"] = try RaviJSON.fromEncodable(requestId)
    requestBody["createdAt"] = try RaviJSON.fromEncodable(createdAt)
    requestBody["targetRequestId"] = try RaviJSON.fromEncodable(targetRequestId)
    return try await transport.call(groupSegments: ["sessions","conversations"], command: "receipt", body: requestBody, as: SessionsConversationsReceiptReturn.self)
  }

  public func renew(_ projectId: String, _ requestId: String, _ createdAt: Int, _ conversationId: String) async throws -> SessionsConversationsRenewReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["projectId"] = try RaviJSON.fromEncodable(projectId)
    requestBody["requestId"] = try RaviJSON.fromEncodable(requestId)
    requestBody["createdAt"] = try RaviJSON.fromEncodable(createdAt)
    requestBody["conversationId"] = try RaviJSON.fromEncodable(conversationId)
    return try await transport.call(groupSegments: ["sessions","conversations"], command: "renew", body: requestBody, as: SessionsConversationsRenewReturn.self)
  }

  public func send(_ projectId: String, _ requestId: String, _ createdAt: Int, _ conversationId: String, _ text: String, _ expectedVersion: Int) async throws -> SessionsConversationsSendReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["projectId"] = try RaviJSON.fromEncodable(projectId)
    requestBody["requestId"] = try RaviJSON.fromEncodable(requestId)
    requestBody["createdAt"] = try RaviJSON.fromEncodable(createdAt)
    requestBody["conversationId"] = try RaviJSON.fromEncodable(conversationId)
    requestBody["text"] = try RaviJSON.fromEncodable(text)
    requestBody["expectedVersion"] = try RaviJSON.fromEncodable(expectedVersion)
    return try await transport.call(groupSegments: ["sessions","conversations"], command: "send", body: requestBody, as: SessionsConversationsSendReturn.self)
  }
}

public struct SessionsFollowupsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func add(_ name: String, _ options: SessionsFollowupsAddOptions = .init()) async throws -> SessionsFollowupsAddReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions","followups"], command: "add", body: requestBody, as: SessionsFollowupsAddReturn.self)
  }

  public func inspect(_ id: String, _ options: SessionsFollowupsInspectOptions = .init()) async throws -> SessionsFollowupsInspectReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions","followups"], command: "inspect", body: requestBody, as: SessionsFollowupsInspectReturn.self)
  }

  public func list(_ options: SessionsFollowupsListOptions = .init()) async throws -> SessionsFollowupsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions","followups"], command: "list", body: requestBody, as: SessionsFollowupsListReturn.self)
  }

  public func pause(_ id: String) async throws -> SessionsFollowupsPauseReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["sessions","followups"], command: "pause", body: requestBody, as: SessionsFollowupsPauseReturn.self)
  }

  public func resume(_ id: String) async throws -> SessionsFollowupsResumeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["sessions","followups"], command: "resume", body: requestBody, as: SessionsFollowupsResumeReturn.self)
  }

  public func retry(_ run: String? = nil, _ options: SessionsFollowupsRetryOptions = .init()) async throws -> SessionsFollowupsRetryReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let run {
      requestBody["run"] = try RaviJSON.fromEncodable(run)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions","followups"], command: "retry", body: requestBody, as: SessionsFollowupsRetryReturn.self)
  }

  public func run(_ id: String) async throws -> SessionsFollowupsRunReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["sessions","followups"], command: "run", body: requestBody, as: SessionsFollowupsRunReturn.self)
  }

  public func runs(_ options: SessionsFollowupsRunsOptions = .init()) async throws -> SessionsFollowupsRunsReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions","followups"], command: "runs", body: requestBody, as: SessionsFollowupsRunsReturn.self)
  }

  public func snooze(_ id: String, _ options: SessionsFollowupsSnoozeOptions = .init()) async throws -> SessionsFollowupsSnoozeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions","followups"], command: "snooze", body: requestBody, as: SessionsFollowupsSnoozeReturn.self)
  }

  public func update(_ id: String, _ options: SessionsFollowupsUpdateOptions = .init()) async throws -> SessionsFollowupsUpdateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions","followups"], command: "update", body: requestBody, as: SessionsFollowupsUpdateReturn.self)
  }
}

public struct SessionsRetainedNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func list(_ options: SessionsRetainedListOptions = .init()) async throws -> SessionsRetainedListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions","retained"], command: "list", body: requestBody, as: SessionsRetainedListReturn.self)
  }

  public func resume(_ item: String, _ options: SessionsRetainedResumeOptions = .init()) async throws -> SessionsRetainedResumeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["item"] = try RaviJSON.fromEncodable(item)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions","retained"], command: "resume", body: requestBody, as: SessionsRetainedResumeReturn.self)
  }
}

public struct SessionsRuntimeNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func followUp(_ session: String, _ text: String, _ options: SessionsRuntimeFollowUpOptions = .init()) async throws -> SessionsRuntimeFollowUpReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["session"] = try RaviJSON.fromEncodable(session)
    requestBody["text"] = try RaviJSON.fromEncodable(text)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions","runtime"], command: "follow-up", body: requestBody, as: SessionsRuntimeFollowUpReturn.self)
  }

  public func fork(_ session: String, _ threadId: String? = nil, _ options: SessionsRuntimeForkOptions = .init()) async throws -> SessionsRuntimeForkReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["session"] = try RaviJSON.fromEncodable(session)
    if let threadId {
      requestBody["threadId"] = try RaviJSON.fromEncodable(threadId)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions","runtime"], command: "fork", body: requestBody, as: SessionsRuntimeForkReturn.self)
  }

  public func interrupt(_ session: String, _ options: SessionsRuntimeInterruptOptions = .init()) async throws -> SessionsRuntimeInterruptReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["session"] = try RaviJSON.fromEncodable(session)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions","runtime"], command: "interrupt", body: requestBody, as: SessionsRuntimeInterruptReturn.self)
  }

  public func list(_ session: String, _ options: SessionsRuntimeListOptions = .init()) async throws -> SessionsRuntimeListReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["session"] = try RaviJSON.fromEncodable(session)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions","runtime"], command: "list", body: requestBody, as: SessionsRuntimeListReturn.self)
  }

  public func read(_ session: String, _ threadId: String? = nil, _ options: SessionsRuntimeReadOptions = .init()) async throws -> SessionsRuntimeReadReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["session"] = try RaviJSON.fromEncodable(session)
    if let threadId {
      requestBody["threadId"] = try RaviJSON.fromEncodable(threadId)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions","runtime"], command: "read", body: requestBody, as: SessionsRuntimeReadReturn.self)
  }

  public func rollback(_ session: String, _ turns: String? = nil, _ options: SessionsRuntimeRollbackOptions = .init()) async throws -> SessionsRuntimeRollbackReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["session"] = try RaviJSON.fromEncodable(session)
    if let turns {
      requestBody["turns"] = try RaviJSON.fromEncodable(turns)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions","runtime"], command: "rollback", body: requestBody, as: SessionsRuntimeRollbackReturn.self)
  }

  public func steer(_ session: String, _ text: String, _ options: SessionsRuntimeSteerOptions = .init()) async throws -> SessionsRuntimeSteerReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["session"] = try RaviJSON.fromEncodable(session)
    requestBody["text"] = try RaviJSON.fromEncodable(text)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sessions","runtime"], command: "steer", body: requestBody, as: SessionsRuntimeSteerReturn.self)
  }
}

public struct SettingsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func delete(_ key: String, _ options: SettingsDeleteOptions = .init()) async throws -> SettingsDeleteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["settings"], command: "delete", body: requestBody, as: SettingsDeleteReturn.self)
  }

  public func get(_ key: String) async throws -> SettingsGetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    return try await transport.call(groupSegments: ["settings"], command: "get", body: requestBody, as: SettingsGetReturn.self)
  }

  public func list(_ options: SettingsListOptions = .init()) async throws -> SettingsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["settings"], command: "list", body: requestBody, as: SettingsListReturn.self)
  }

  public func set(_ key: String, _ value: String) async throws -> SettingsSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    requestBody["value"] = try RaviJSON.fromEncodable(value)
    return try await transport.call(groupSegments: ["settings"], command: "set", body: requestBody, as: SettingsSetReturn.self)
  }
}

public struct SignalsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func ack(_ idOrKey: String, _ options: SignalsAckOptions = .init()) async throws -> SignalsAckReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["idOrKey"] = try RaviJSON.fromEncodable(idOrKey)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["signals"], command: "ack", body: requestBody, as: SignalsAckReturn.self)
  }

  public func budget() async throws -> SignalsBudgetReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["signals"], command: "budget", body: requestBody, as: SignalsBudgetReturn.self)
  }

  public func explain(_ idOrKey: String) async throws -> SignalsExplainReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["idOrKey"] = try RaviJSON.fromEncodable(idOrKey)
    return try await transport.call(groupSegments: ["signals"], command: "explain", body: requestBody, as: SignalsExplainReturn.self)
  }

  public func list(_ options: SignalsListOptions = .init()) async throws -> SignalsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["signals"], command: "list", body: requestBody, as: SignalsListReturn.self)
  }

  public func mute(_ idOrKey: String, _ options: SignalsMuteOptions = .init()) async throws -> SignalsMuteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["idOrKey"] = try RaviJSON.fromEncodable(idOrKey)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["signals"], command: "mute", body: requestBody, as: SignalsMuteReturn.self)
  }

  public func muteKey(_ key: String, _ options: SignalsMuteKeyOptions = .init()) async throws -> SignalsMuteKeyReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["signals"], command: "mute-key", body: requestBody, as: SignalsMuteKeyReturn.self)
  }

  public func raise(_ key: String, _ options: SignalsRaiseOptions = .init()) async throws -> SignalsRaiseReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["signals"], command: "raise", body: requestBody, as: SignalsRaiseReturn.self)
  }

  public func resolve(_ idOrKey: String, _ options: SignalsResolveOptions = .init()) async throws -> SignalsResolveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["idOrKey"] = try RaviJSON.fromEncodable(idOrKey)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["signals"], command: "resolve", body: requestBody, as: SignalsResolveReturn.self)
  }

  public func show(_ idOrKey: String) async throws -> SignalsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["idOrKey"] = try RaviJSON.fromEncodable(idOrKey)
    return try await transport.call(groupSegments: ["signals"], command: "show", body: requestBody, as: SignalsShowReturn.self)
  }

  public func tick(_ options: SignalsTickOptions = .init()) async throws -> SignalsTickReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["signals"], command: "tick", body: requestBody, as: SignalsTickReturn.self)
  }

  public func unmute(_ idOrKey: String) async throws -> SignalsUnmuteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["idOrKey"] = try RaviJSON.fromEncodable(idOrKey)
    return try await transport.call(groupSegments: ["signals"], command: "unmute", body: requestBody, as: SignalsUnmuteReturn.self)
  }

  public func unmuteKey(_ key: String) async throws -> SignalsUnmuteKeyReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    return try await transport.call(groupSegments: ["signals"], command: "unmute-key", body: requestBody, as: SignalsUnmuteKeyReturn.self)
  }

  public func update(_ idOrKey: String, _ options: SignalsUpdateOptions = .init()) async throws -> SignalsUpdateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["idOrKey"] = try RaviJSON.fromEncodable(idOrKey)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["signals"], command: "update", body: requestBody, as: SignalsUpdateReturn.self)
  }
}

public struct SkillGatesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func disable(_ id: String) async throws -> SkillGatesDisableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["skill-gates"], command: "disable", body: requestBody, as: SkillGatesDisableReturn.self)
  }

  public func enable(_ id: String) async throws -> SkillGatesEnableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["skill-gates"], command: "enable", body: requestBody, as: SkillGatesEnableReturn.self)
  }

  public func list(_ options: SkillGatesListOptions = .init()) async throws -> SkillGatesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["skill-gates"], command: "list", body: requestBody, as: SkillGatesListReturn.self)
  }

  public func reset(_ id: String, _ options: SkillGatesResetOptions = .init()) async throws -> SkillGatesResetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["skill-gates"], command: "reset", body: requestBody, as: SkillGatesResetReturn.self)
  }

  public func rm(_ id: String, _ options: SkillGatesRmOptions = .init()) async throws -> SkillGatesRmReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["skill-gates"], command: "rm", body: requestBody, as: SkillGatesRmReturn.self)
  }

  public func set(_ id: String, _ skill: String, _ options: SkillGatesSetOptions = .init()) async throws -> SkillGatesSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    requestBody["skill"] = try RaviJSON.fromEncodable(skill)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["skill-gates"], command: "set", body: requestBody, as: SkillGatesSetReturn.self)
  }

  public func show(_ id: String) async throws -> SkillGatesShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["skill-gates"], command: "show", body: requestBody, as: SkillGatesShowReturn.self)
  }
}

public struct SkillsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func grant(_ agent: String, _ skill: String, _ options: SkillsGrantOptions = .init()) async throws -> SkillsGrantReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["agent"] = try RaviJSON.fromEncodable(agent)
    requestBody["skill"] = try RaviJSON.fromEncodable(skill)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["skills"], command: "grant", body: requestBody, as: SkillsGrantReturn.self)
  }

  public func grantBatch(_ options: SkillsGrantBatchOptions = .init()) async throws -> SkillsGrantBatchReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["skills"], command: "grant-batch", body: requestBody, as: SkillsGrantBatchReturn.self)
  }

  public func inspect(_ agent: String) async throws -> SkillsInspectReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["agent"] = try RaviJSON.fromEncodable(agent)
    return try await transport.call(groupSegments: ["skills"], command: "inspect", body: requestBody, as: SkillsInspectReturn.self)
  }

  public func install(_ name: String? = nil, _ options: SkillsInstallOptions = .init()) async throws -> SkillsInstallReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let name {
      requestBody["name"] = try RaviJSON.fromEncodable(name)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["skills"], command: "install", body: requestBody, as: SkillsInstallReturn.self)
  }

  public func list(_ options: SkillsListOptions = .init()) async throws -> SkillsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["skills"], command: "list", body: requestBody, as: SkillsListReturn.self)
  }

  public func pin(_ ref: String, _ options: SkillsPinOptions = .init()) async throws -> SkillsPinReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["ref"] = try RaviJSON.fromEncodable(ref)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["skills"], command: "pin", body: requestBody, as: SkillsPinReturn.self)
  }

  public func pins(_ ref: String? = nil, _ options: SkillsPinsOptions = .init()) async throws -> SkillsPinsReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let ref {
      requestBody["ref"] = try RaviJSON.fromEncodable(ref)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["skills"], command: "pins", body: requestBody, as: SkillsPinsReturn.self)
  }

  public func proposal(_ ref: String, _ number: String) async throws -> SkillsProposalReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["ref"] = try RaviJSON.fromEncodable(ref)
    requestBody["number"] = try RaviJSON.fromEncodable(number)
    return try await transport.call(groupSegments: ["skills"], command: "proposal", body: requestBody, as: SkillsProposalReturn.self)
  }

  public func proposals(_ ref: String? = nil, _ options: SkillsProposalsOptions = .init()) async throws -> SkillsProposalsReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let ref {
      requestBody["ref"] = try RaviJSON.fromEncodable(ref)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["skills"], command: "proposals", body: requestBody, as: SkillsProposalsReturn.self)
  }

  public func propose(_ dir: String, _ options: SkillsProposeOptions = .init()) async throws -> SkillsProposeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["dir"] = try RaviJSON.fromEncodable(dir)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["skills"], command: "propose", body: requestBody, as: SkillsProposeReturn.self)
  }

  public func publish(_ dir: String, _ options: SkillsPublishOptions = .init()) async throws -> SkillsPublishReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["dir"] = try RaviJSON.fromEncodable(dir)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["skills"], command: "publish", body: requestBody, as: SkillsPublishReturn.self)
  }

  public func revoke(_ agent: String, _ skill: String) async throws -> SkillsRevokeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["agent"] = try RaviJSON.fromEncodable(agent)
    requestBody["skill"] = try RaviJSON.fromEncodable(skill)
    return try await transport.call(groupSegments: ["skills"], command: "revoke", body: requestBody, as: SkillsRevokeReturn.self)
  }

  public func revokeBatch(_ options: SkillsRevokeBatchOptions = .init()) async throws -> SkillsRevokeBatchReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["skills"], command: "revoke-batch", body: requestBody, as: SkillsRevokeBatchReturn.self)
  }

  public func search(_ query: String, _ options: SkillsSearchOptions = .init()) async throws -> SkillsSearchReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["query"] = try RaviJSON.fromEncodable(query)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["skills"], command: "search", body: requestBody, as: SkillsSearchReturn.self)
  }

  public func show(_ name: String, _ options: SkillsShowOptions = .init()) async throws -> SkillsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["skills"], command: "show", body: requestBody, as: SkillsShowReturn.self)
  }

  public func sync() async throws -> SkillsSyncReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["skills"], command: "sync", body: requestBody, as: SkillsSyncReturn.self)
  }

  public func unpin(_ ref: String, _ options: SkillsUnpinOptions = .init()) async throws -> SkillsUnpinReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["ref"] = try RaviJSON.fromEncodable(ref)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["skills"], command: "unpin", body: requestBody, as: SkillsUnpinReturn.self)
  }

  public func who(_ skill: String? = nil, _ options: SkillsWhoOptions = .init()) async throws -> SkillsWhoReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let skill {
      requestBody["skill"] = try RaviJSON.fromEncodable(skill)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["skills"], command: "who", body: requestBody, as: SkillsWhoReturn.self)
  }
}

public struct SlackNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func blocksSend(_ channel: String, _ file: String, _ options: SlackBlocksSendOptions = .init()) async throws -> SlackBlocksSendReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["channel"] = try RaviJSON.fromEncodable(channel)
    requestBody["file"] = try RaviJSON.fromEncodable(file)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "blocks-send", body: requestBody, as: SlackBlocksSendReturn.self)
  }

  public func blocksShowcase(_ channel: String, _ options: SlackBlocksShowcaseOptions = .init()) async throws -> SlackBlocksShowcaseReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["channel"] = try RaviJSON.fromEncodable(channel)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "blocks-showcase", body: requestBody, as: SlackBlocksShowcaseReturn.self)
  }

  public func blocksUpdate(_ channel: String, _ ts: String, _ file: String, _ options: SlackBlocksUpdateOptions = .init()) async throws -> SlackBlocksUpdateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["channel"] = try RaviJSON.fromEncodable(channel)
    requestBody["ts"] = try RaviJSON.fromEncodable(ts)
    requestBody["file"] = try RaviJSON.fromEncodable(file)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "blocks-update", body: requestBody, as: SlackBlocksUpdateReturn.self)
  }

  public func blocksValidate(_ file: String, _ options: SlackBlocksValidateOptions = .init()) async throws -> SlackBlocksValidateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["file"] = try RaviJSON.fromEncodable(file)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "blocks-validate", body: requestBody, as: SlackBlocksValidateReturn.self)
  }

  public func canvasAccessDelete(_ canvas: String, _ options: SlackCanvasAccessDeleteOptions = .init()) async throws -> SlackCanvasAccessDeleteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["canvas"] = try RaviJSON.fromEncodable(canvas)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "canvas-access-delete", body: requestBody, as: SlackCanvasAccessDeleteReturn.self)
  }

  public func canvasAccessSet(_ canvas: String, _ access: String, _ options: SlackCanvasAccessSetOptions = .init()) async throws -> SlackCanvasAccessSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["canvas"] = try RaviJSON.fromEncodable(canvas)
    requestBody["access"] = try RaviJSON.fromEncodable(access)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "canvas-access-set", body: requestBody, as: SlackCanvasAccessSetReturn.self)
  }

  public func canvasArtifactPublish(_ artifactOrFile: String, _ options: SlackCanvasArtifactPublishOptions = .init()) async throws -> SlackCanvasArtifactPublishReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["artifactOrFile"] = try RaviJSON.fromEncodable(artifactOrFile)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "canvas-artifact-publish", body: requestBody, as: SlackCanvasArtifactPublishReturn.self)
  }

  public func canvasArtifactStatus(_ artifact: String) async throws -> SlackCanvasArtifactStatusReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["artifact"] = try RaviJSON.fromEncodable(artifact)
    return try await transport.call(groupSegments: ["slack"], command: "canvas-artifact-status", body: requestBody, as: SlackCanvasArtifactStatusReturn.self)
  }

  public func canvasChannelCreate(_ channel: String, _ options: SlackCanvasChannelCreateOptions = .init()) async throws -> SlackCanvasChannelCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["channel"] = try RaviJSON.fromEncodable(channel)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "canvas-channel-create", body: requestBody, as: SlackCanvasChannelCreateReturn.self)
  }

  public func canvasChannelShowcase(_ channel: String, _ options: SlackCanvasChannelShowcaseOptions = .init()) async throws -> SlackCanvasChannelShowcaseReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["channel"] = try RaviJSON.fromEncodable(channel)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "canvas-channel-showcase", body: requestBody, as: SlackCanvasChannelShowcaseReturn.self)
  }

  public func canvasCreate(_ options: SlackCanvasCreateOptions = .init()) async throws -> SlackCanvasCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "canvas-create", body: requestBody, as: SlackCanvasCreateReturn.self)
  }

  public func canvasDelete(_ canvas: String, _ options: SlackCanvasDeleteOptions = .init()) async throws -> SlackCanvasDeleteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["canvas"] = try RaviJSON.fromEncodable(canvas)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "canvas-delete", body: requestBody, as: SlackCanvasDeleteReturn.self)
  }

  public func canvasEdit(_ canvas: String, _ operation: String, _ options: SlackCanvasEditOptions = .init()) async throws -> SlackCanvasEditReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["canvas"] = try RaviJSON.fromEncodable(canvas)
    requestBody["operation"] = try RaviJSON.fromEncodable(operation)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "canvas-edit", body: requestBody, as: SlackCanvasEditReturn.self)
  }

  public func canvasSectionsLookup(_ canvas: String, _ options: SlackCanvasSectionsLookupOptions = .init()) async throws -> SlackCanvasSectionsLookupReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["canvas"] = try RaviJSON.fromEncodable(canvas)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "canvas-sections-lookup", body: requestBody, as: SlackCanvasSectionsLookupReturn.self)
  }

  public func canvasShowcase(_ canvas: String, _ options: SlackCanvasShowcaseOptions = .init()) async throws -> SlackCanvasShowcaseReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["canvas"] = try RaviJSON.fromEncodable(canvas)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "canvas-showcase", body: requestBody, as: SlackCanvasShowcaseReturn.self)
  }

  public func channelsCreate(_ name: String, _ options: SlackChannelsCreateOptions = .init()) async throws -> SlackChannelsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "channels-create", body: requestBody, as: SlackChannelsCreateReturn.self)
  }

  public func channelsHistory(_ channel: String, _ options: SlackChannelsHistoryOptions = .init()) async throws -> SlackChannelsHistoryReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["channel"] = try RaviJSON.fromEncodable(channel)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "channels-history", body: requestBody, as: SlackChannelsHistoryReturn.self)
  }

  public func channelsInfo(_ channel: String) async throws -> SlackChannelsInfoReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["channel"] = try RaviJSON.fromEncodable(channel)
    return try await transport.call(groupSegments: ["slack"], command: "channels-info", body: requestBody, as: SlackChannelsInfoReturn.self)
  }

  public func channelsInvite(_ channel: String, _ users: String, _ options: SlackChannelsInviteOptions = .init()) async throws -> SlackChannelsInviteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["channel"] = try RaviJSON.fromEncodable(channel)
    requestBody["users"] = try RaviJSON.fromEncodable(users)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "channels-invite", body: requestBody, as: SlackChannelsInviteReturn.self)
  }

  public func channelsList(_ options: SlackChannelsListOptions = .init()) async throws -> SlackChannelsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "channels-list", body: requestBody, as: SlackChannelsListReturn.self)
  }

  public func channelsRename(_ channel: String, _ name: String, _ options: SlackChannelsRenameOptions = .init()) async throws -> SlackChannelsRenameReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["channel"] = try RaviJSON.fromEncodable(channel)
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "channels-rename", body: requestBody, as: SlackChannelsRenameReturn.self)
  }

  public func filesList(_ options: SlackFilesListOptions = .init()) async throws -> SlackFilesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "files-list", body: requestBody, as: SlackFilesListReturn.self)
  }

  public func filesRead(_ ref: String, _ options: SlackFilesReadOptions = .init()) async throws -> SlackFilesReadReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["ref"] = try RaviJSON.fromEncodable(ref)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "files-read", body: requestBody, as: SlackFilesReadReturn.self)
  }

  public func interactionsRespond(_ responseUrlId: String, _ file: String, _ options: SlackInteractionsRespondOptions = .init()) async throws -> SlackInteractionsRespondReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["responseUrlId"] = try RaviJSON.fromEncodable(responseUrlId)
    requestBody["file"] = try RaviJSON.fromEncodable(file)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "interactions-respond", body: requestBody, as: SlackInteractionsRespondReturn.self)
  }

  public func membersList(_ channel: String, _ options: SlackMembersListOptions = .init()) async throws -> SlackMembersListReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["channel"] = try RaviJSON.fromEncodable(channel)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "members-list", body: requestBody, as: SlackMembersListReturn.self)
  }

  public func messagesInspect(_ channel: String, _ ts: String) async throws -> SlackMessagesInspectReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["channel"] = try RaviJSON.fromEncodable(channel)
    requestBody["ts"] = try RaviJSON.fromEncodable(ts)
    return try await transport.call(groupSegments: ["slack"], command: "messages-inspect", body: requestBody, as: SlackMessagesInspectReturn.self)
  }

  public func messagesReplay(_ channel: String, _ ts: String, _ options: SlackMessagesReplayOptions = .init()) async throws -> SlackMessagesReplayReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["channel"] = try RaviJSON.fromEncodable(channel)
    requestBody["ts"] = try RaviJSON.fromEncodable(ts)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "messages-replay", body: requestBody, as: SlackMessagesReplayReturn.self)
  }

  public func messagesSend(_ channel: String, _ text: String, _ options: SlackMessagesSendOptions = .init()) async throws -> SlackMessagesSendReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["channel"] = try RaviJSON.fromEncodable(channel)
    requestBody["text"] = try RaviJSON.fromEncodable(text)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "messages-send", body: requestBody, as: SlackMessagesSendReturn.self)
  }

  public func modalsOpen(_ triggerId: String, _ file: String, _ options: SlackModalsOpenOptions = .init()) async throws -> SlackModalsOpenReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["triggerId"] = try RaviJSON.fromEncodable(triggerId)
    requestBody["file"] = try RaviJSON.fromEncodable(file)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "modals-open", body: requestBody, as: SlackModalsOpenReturn.self)
  }

  public func modalsPush(_ triggerId: String, _ file: String, _ options: SlackModalsPushOptions = .init()) async throws -> SlackModalsPushReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["triggerId"] = try RaviJSON.fromEncodable(triggerId)
    requestBody["file"] = try RaviJSON.fromEncodable(file)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "modals-push", body: requestBody, as: SlackModalsPushReturn.self)
  }

  public func modalsUpdate(_ view: String, _ file: String, _ options: SlackModalsUpdateOptions = .init()) async throws -> SlackModalsUpdateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["view"] = try RaviJSON.fromEncodable(view)
    requestBody["file"] = try RaviJSON.fromEncodable(file)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "modals-update", body: requestBody, as: SlackModalsUpdateReturn.self)
  }

  public func permissionsList(_ options: SlackPermissionsListOptions = .init()) async throws -> SlackPermissionsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "permissions-list", body: requestBody, as: SlackPermissionsListReturn.self)
  }

  public func topology(_ options: SlackTopologyOptions = .init()) async throws -> SlackTopologyReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "topology", body: requestBody, as: SlackTopologyReturn.self)
  }

  public func workObjectsPresentDetails(_ triggerId: String, _ file: String, _ options: SlackWorkObjectsPresentDetailsOptions = .init()) async throws -> SlackWorkObjectsPresentDetailsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["triggerId"] = try RaviJSON.fromEncodable(triggerId)
    requestBody["file"] = try RaviJSON.fromEncodable(file)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "work-objects-present-details", body: requestBody, as: SlackWorkObjectsPresentDetailsReturn.self)
  }

  public func workObjectsSend(_ channel: String, _ file: String, _ options: SlackWorkObjectsSendOptions = .init()) async throws -> SlackWorkObjectsSendReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["channel"] = try RaviJSON.fromEncodable(channel)
    requestBody["file"] = try RaviJSON.fromEncodable(file)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "work-objects-send", body: requestBody, as: SlackWorkObjectsSendReturn.self)
  }

  public func workObjectsUnfurl(_ channel: String, _ ts: String, _ url: String, _ file: String, _ options: SlackWorkObjectsUnfurlOptions = .init()) async throws -> SlackWorkObjectsUnfurlReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["channel"] = try RaviJSON.fromEncodable(channel)
    requestBody["ts"] = try RaviJSON.fromEncodable(ts)
    requestBody["url"] = try RaviJSON.fromEncodable(url)
    requestBody["file"] = try RaviJSON.fromEncodable(file)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "work-objects-unfurl", body: requestBody, as: SlackWorkObjectsUnfurlReturn.self)
  }

  public func workObjectsValidate(_ file: String, _ options: SlackWorkObjectsValidateOptions = .init()) async throws -> SlackWorkObjectsValidateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["file"] = try RaviJSON.fromEncodable(file)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["slack"], command: "work-objects-validate", body: requestBody, as: SlackWorkObjectsValidateReturn.self)
  }
}

public struct SpecsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func get(_ id: String, _ options: SpecsGetOptions = .init()) async throws -> SpecsGetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["specs"], command: "get", body: requestBody, as: SpecsGetReturn.self)
  }

  public func list(_ options: SpecsListOptions = .init()) async throws -> SpecsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["specs"], command: "list", body: requestBody, as: SpecsListReturn.self)
  }

  public func new(_ id: String, _ options: SpecsNewOptions = .init()) async throws -> SpecsNewReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["specs"], command: "new", body: requestBody, as: SpecsNewReturn.self)
  }

  public func sync() async throws -> SpecsSyncReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["specs"], command: "sync", body: requestBody, as: SpecsSyncReturn.self)
  }
}

public struct StickersNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func add(_ id: String, _ mediaPath: String, _ options: StickersAddOptions = .init()) async throws -> StickersAddReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    requestBody["mediaPath"] = try RaviJSON.fromEncodable(mediaPath)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["stickers"], command: "add", body: requestBody, as: StickersAddReturn.self)
  }

  public func list(_ options: StickersListOptions = .init()) async throws -> StickersListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["stickers"], command: "list", body: requestBody, as: StickersListReturn.self)
  }

  public func remove(_ id: String, _ options: StickersRemoveOptions = .init()) async throws -> StickersRemoveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["stickers"], command: "remove", body: requestBody, as: StickersRemoveReturn.self)
  }

  public func send(_ id: String, _ options: StickersSendOptions = .init()) async throws -> StickersSendReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["stickers"], command: "send", body: requestBody, as: StickersSendReturn.self)
  }

  public func show(_ id: String) async throws -> StickersShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["stickers"], command: "show", body: requestBody, as: StickersShowReturn.self)
  }
}

public struct SyncNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func inspect(_ id: String) async throws -> SyncInspectReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["sync"], command: "inspect", body: requestBody, as: SyncInspectReturn.self)
  }

  public func pull(_ options: SyncPullOptions = .init()) async throws -> SyncPullReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sync"], command: "pull", body: requestBody, as: SyncPullReturn.self)
  }

  public func push(_ options: SyncPushOptions = .init()) async throws -> SyncPushReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sync"], command: "push", body: requestBody, as: SyncPushReturn.self)
  }

  public func retry(_ options: SyncRetryOptions = .init()) async throws -> SyncRetryReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["sync"], command: "retry", body: requestBody, as: SyncRetryReturn.self)
  }

  public func status() async throws -> SyncStatusReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["sync"], command: "status", body: requestBody, as: SyncStatusReturn.self)
  }
}

public struct TagRulesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func evaluate(_ ruleId: String, _ options: TagRulesEvaluateOptions = .init()) async throws -> TagRulesEvaluateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["ruleId"] = try RaviJSON.fromEncodable(ruleId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tag-rules"], command: "evaluate", body: requestBody, as: TagRulesEvaluateReturn.self)
  }

  public func explain(_ options: TagRulesExplainOptions = .init()) async throws -> TagRulesExplainReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tag-rules"], command: "explain", body: requestBody, as: TagRulesExplainReturn.self)
  }

  public func list(_ options: TagRulesListOptions = .init()) async throws -> TagRulesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tag-rules"], command: "list", body: requestBody, as: TagRulesListReturn.self)
  }

  public func show(_ id: String) async throws -> TagRulesShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["tag-rules"], command: "show", body: requestBody, as: TagRulesShowReturn.self)
  }

  public func tick(_ options: TagRulesTickOptions = .init()) async throws -> TagRulesTickReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tag-rules"], command: "tick", body: requestBody, as: TagRulesTickReturn.self)
  }

  public func validate() async throws -> TagRulesValidateReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["tag-rules"], command: "validate", body: requestBody, as: TagRulesValidateReturn.self)
  }
}

public struct TagsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func attach(_ slug: String, _ options: TagsAttachOptions = .init()) async throws -> TagsAttachReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["slug"] = try RaviJSON.fromEncodable(slug)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tags"], command: "attach", body: requestBody, as: TagsAttachReturn.self)
  }

  public func create(_ slug: String, _ options: TagsCreateOptions = .init()) async throws -> TagsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["slug"] = try RaviJSON.fromEncodable(slug)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tags"], command: "create", body: requestBody, as: TagsCreateReturn.self)
  }

  public func detach(_ slug: String, _ options: TagsDetachOptions = .init()) async throws -> TagsDetachReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["slug"] = try RaviJSON.fromEncodable(slug)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tags"], command: "detach", body: requestBody, as: TagsDetachReturn.self)
  }

  public func doctor(_ options: TagsDoctorOptions = .init()) async throws -> TagsDoctorReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tags"], command: "doctor", body: requestBody, as: TagsDoctorReturn.self)
  }

  public func list(_ options: TagsListOptions = .init()) async throws -> TagsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tags"], command: "list", body: requestBody, as: TagsListReturn.self)
  }

  public func search(_ options: TagsSearchOptions = .init()) async throws -> TagsSearchReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tags"], command: "search", body: requestBody, as: TagsSearchReturn.self)
  }

  public func set(_ slug: String, _ key: String, _ value: String) async throws -> TagsSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["slug"] = try RaviJSON.fromEncodable(slug)
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    requestBody["value"] = try RaviJSON.fromEncodable(value)
    return try await transport.call(groupSegments: ["tags"], command: "set", body: requestBody, as: TagsSetReturn.self)
  }

  public func show(_ slug: String) async throws -> TagsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["slug"] = try RaviJSON.fromEncodable(slug)
    return try await transport.call(groupSegments: ["tags"], command: "show", body: requestBody, as: TagsShowReturn.self)
  }
}

public struct TasksNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var automations: TasksAutomationsNamespace {
    TasksAutomationsNamespace(transport: transport)
  }

  public var deps: TasksDepsNamespace {
    TasksDepsNamespace(transport: transport)
  }

  public var profiles: TasksProfilesNamespace {
    TasksProfilesNamespace(transport: transport)
  }

  public func archive(_ taskId: String, _ options: TasksArchiveOptions = .init()) async throws -> TasksArchiveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["taskId"] = try RaviJSON.fromEncodable(taskId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tasks"], command: "archive", body: requestBody, as: TasksArchiveReturn.self)
  }

  public func attention(_ options: TasksAttentionOptions = .init()) async throws -> TasksAttentionReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tasks"], command: "attention", body: requestBody, as: TasksAttentionReturn.self)
  }

  public func block(_ taskId: String, _ options: TasksBlockOptions = .init()) async throws -> TasksBlockReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["taskId"] = try RaviJSON.fromEncodable(taskId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tasks"], command: "block", body: requestBody, as: TasksBlockReturn.self)
  }

  public func comment(_ taskId: String, _ body: String, _ options: TasksCommentOptions = .init()) async throws -> TasksCommentReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["taskId"] = try RaviJSON.fromEncodable(taskId)
    requestBody["body"] = try RaviJSON.fromEncodable(body)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tasks"], command: "comment", body: requestBody, as: TasksCommentReturn.self)
  }

  public func create(_ title: String, _ options: TasksCreateOptions = .init()) async throws -> TasksCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["title"] = try RaviJSON.fromEncodable(title)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tasks"], command: "create", body: requestBody, as: TasksCreateReturn.self)
  }

  public func dispatch(_ taskId: String, _ options: TasksDispatchOptions = .init()) async throws -> TasksDispatchReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["taskId"] = try RaviJSON.fromEncodable(taskId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tasks"], command: "dispatch", body: requestBody, as: TasksDispatchReturn.self)
  }

  public func done(_ taskId: String, _ options: TasksDoneOptions = .init()) async throws -> TasksDoneReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["taskId"] = try RaviJSON.fromEncodable(taskId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tasks"], command: "done", body: requestBody, as: TasksDoneReturn.self)
  }

  public func fail(_ taskId: String, _ options: TasksFailOptions = .init()) async throws -> TasksFailReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["taskId"] = try RaviJSON.fromEncodable(taskId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tasks"], command: "fail", body: requestBody, as: TasksFailReturn.self)
  }

  public func list(_ options: TasksListOptions = .init()) async throws -> TasksListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tasks"], command: "list", body: requestBody, as: TasksListReturn.self)
  }

  public func report(_ taskId: String, _ options: TasksReportOptions = .init()) async throws -> TasksReportReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["taskId"] = try RaviJSON.fromEncodable(taskId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tasks"], command: "report", body: requestBody, as: TasksReportReturn.self)
  }

  public func show(_ taskId: String, _ options: TasksShowOptions = .init()) async throws -> TasksShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["taskId"] = try RaviJSON.fromEncodable(taskId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tasks"], command: "show", body: requestBody, as: TasksShowReturn.self)
  }

  public func unarchive(_ taskId: String) async throws -> TasksUnarchiveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["taskId"] = try RaviJSON.fromEncodable(taskId)
    return try await transport.call(groupSegments: ["tasks"], command: "unarchive", body: requestBody, as: TasksUnarchiveReturn.self)
  }
}

public struct TasksAutomationsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func add(_ name: String, _ options: TasksAutomationsAddOptions = .init()) async throws -> TasksAutomationsAddReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tasks","automations"], command: "add", body: requestBody, as: TasksAutomationsAddReturn.self)
  }

  public func disable(_ id: String) async throws -> TasksAutomationsDisableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["tasks","automations"], command: "disable", body: requestBody, as: TasksAutomationsDisableReturn.self)
  }

  public func enable(_ id: String) async throws -> TasksAutomationsEnableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["tasks","automations"], command: "enable", body: requestBody, as: TasksAutomationsEnableReturn.self)
  }

  public func list(_ options: TasksAutomationsListOptions = .init()) async throws -> TasksAutomationsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tasks","automations"], command: "list", body: requestBody, as: TasksAutomationsListReturn.self)
  }

  public func rm(_ id: String, _ options: TasksAutomationsRmOptions = .init()) async throws -> TasksAutomationsRmReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tasks","automations"], command: "rm", body: requestBody, as: TasksAutomationsRmReturn.self)
  }

  public func show(_ id: String) async throws -> TasksAutomationsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["tasks","automations"], command: "show", body: requestBody, as: TasksAutomationsShowReturn.self)
  }
}

public struct TasksDepsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func add(_ taskId: String, _ dependencyTaskId: String) async throws -> TasksDepsAddReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["taskId"] = try RaviJSON.fromEncodable(taskId)
    requestBody["dependencyTaskId"] = try RaviJSON.fromEncodable(dependencyTaskId)
    return try await transport.call(groupSegments: ["tasks","deps"], command: "add", body: requestBody, as: TasksDepsAddReturn.self)
  }

  public func ls(_ taskId: String, _ options: TasksDepsLsOptions = .init()) async throws -> TasksDepsLsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["taskId"] = try RaviJSON.fromEncodable(taskId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tasks","deps"], command: "ls", body: requestBody, as: TasksDepsLsReturn.self)
  }

  public func rm(_ taskId: String, _ dependencyTaskId: String, _ options: TasksDepsRmOptions = .init()) async throws -> TasksDepsRmReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["taskId"] = try RaviJSON.fromEncodable(taskId)
    requestBody["dependencyTaskId"] = try RaviJSON.fromEncodable(dependencyTaskId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tasks","deps"], command: "rm", body: requestBody, as: TasksDepsRmReturn.self)
  }
}

public struct TasksProfilesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func init_(_ profileId: String, _ options: TasksProfilesInitOptions = .init()) async throws -> TasksProfilesInitReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["profileId"] = try RaviJSON.fromEncodable(profileId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tasks","profiles"], command: "init", body: requestBody, as: TasksProfilesInitReturn.self)
  }

  public func list(_ options: TasksProfilesListOptions = .init()) async throws -> TasksProfilesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tasks","profiles"], command: "list", body: requestBody, as: TasksProfilesListReturn.self)
  }

  public func preview(_ profileId: String, _ options: TasksProfilesPreviewOptions = .init()) async throws -> TasksProfilesPreviewReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["profileId"] = try RaviJSON.fromEncodable(profileId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tasks","profiles"], command: "preview", body: requestBody, as: TasksProfilesPreviewReturn.self)
  }

  public func show(_ profileId: String) async throws -> TasksProfilesShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["profileId"] = try RaviJSON.fromEncodable(profileId)
    return try await transport.call(groupSegments: ["tasks","profiles"], command: "show", body: requestBody, as: TasksProfilesShowReturn.self)
  }

  public func validate(_ profileId: String? = nil) async throws -> TasksProfilesValidateReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let profileId {
      requestBody["profileId"] = try RaviJSON.fromEncodable(profileId)
    }
    return try await transport.call(groupSegments: ["tasks","profiles"], command: "validate", body: requestBody, as: TasksProfilesValidateReturn.self)
  }
}

public struct ThemesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func active(_ options: ThemesActiveOptions = .init()) async throws -> ThemesActiveReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["themes"], command: "active", body: requestBody, as: ThemesActiveReturn.self)
  }

  public func check(_ dir: String) async throws -> ThemesCheckReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["dir"] = try RaviJSON.fromEncodable(dir)
    return try await transport.call(groupSegments: ["themes"], command: "check", body: requestBody, as: ThemesCheckReturn.self)
  }

  public func init_(_ dir: String, _ options: ThemesInitOptions = .init()) async throws -> ThemesInitReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["dir"] = try RaviJSON.fromEncodable(dir)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["themes"], command: "init", body: requestBody, as: ThemesInitReturn.self)
  }

  public func proposal(_ ref: String, _ number: String) async throws -> ThemesProposalReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["ref"] = try RaviJSON.fromEncodable(ref)
    requestBody["number"] = try RaviJSON.fromEncodable(number)
    return try await transport.call(groupSegments: ["themes"], command: "proposal", body: requestBody, as: ThemesProposalReturn.self)
  }

  public func proposals(_ ref: String? = nil, _ options: ThemesProposalsOptions = .init()) async throws -> ThemesProposalsReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let ref {
      requestBody["ref"] = try RaviJSON.fromEncodable(ref)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["themes"], command: "proposals", body: requestBody, as: ThemesProposalsReturn.self)
  }

  public func propose(_ dir: String, _ options: ThemesProposeOptions = .init()) async throws -> ThemesProposeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["dir"] = try RaviJSON.fromEncodable(dir)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["themes"], command: "propose", body: requestBody, as: ThemesProposeReturn.self)
  }

  public func publish(_ dir: String, _ options: ThemesPublishOptions = .init()) async throws -> ThemesPublishReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["dir"] = try RaviJSON.fromEncodable(dir)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["themes"], command: "publish", body: requestBody, as: ThemesPublishReturn.self)
  }

  public func search(_ query: String? = nil, _ options: ThemesSearchOptions = .init()) async throws -> ThemesSearchReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let query {
      requestBody["query"] = try RaviJSON.fromEncodable(query)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["themes"], command: "search", body: requestBody, as: ThemesSearchReturn.self)
  }

  public func show(_ ref: String, _ options: ThemesShowOptions = .init()) async throws -> ThemesShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["ref"] = try RaviJSON.fromEncodable(ref)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["themes"], command: "show", body: requestBody, as: ThemesShowReturn.self)
  }

  public func use(_ ref: String, _ options: ThemesUseOptions = .init()) async throws -> ThemesUseReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["ref"] = try RaviJSON.fromEncodable(ref)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["themes"], command: "use", body: requestBody, as: ThemesUseReturn.self)
  }
}

public struct ThreadsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func brief(_ thread: String, _ options: ThreadsBriefOptions = .init()) async throws -> ThreadsBriefReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["thread"] = try RaviJSON.fromEncodable(thread)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["threads"], command: "brief", body: requestBody, as: ThreadsBriefReturn.self)
  }

  public func close(_ thread: String, _ options: ThreadsCloseOptions = .init()) async throws -> ThreadsCloseReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["thread"] = try RaviJSON.fromEncodable(thread)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["threads"], command: "close", body: requestBody, as: ThreadsCloseReturn.self)
  }

  public func comment(_ thread: String, _ body: String, _ options: ThreadsCommentOptions = .init()) async throws -> ThreadsCommentReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["thread"] = try RaviJSON.fromEncodable(thread)
    requestBody["body"] = try RaviJSON.fromEncodable(body)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["threads"], command: "comment", body: requestBody, as: ThreadsCommentReturn.self)
  }

  public func create(_ slug: String, _ options: ThreadsCreateOptions = .init()) async throws -> ThreadsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["slug"] = try RaviJSON.fromEncodable(slug)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["threads"], command: "create", body: requestBody, as: ThreadsCreateReturn.self)
  }

  public func entries(_ thread: String, _ options: ThreadsEntriesOptions = .init()) async throws -> ThreadsEntriesReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["thread"] = try RaviJSON.fromEncodable(thread)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["threads"], command: "entries", body: requestBody, as: ThreadsEntriesReturn.self)
  }

  public func link(_ thread: String, _ target: String, _ options: ThreadsLinkOptions = .init()) async throws -> ThreadsLinkReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["thread"] = try RaviJSON.fromEncodable(thread)
    requestBody["target"] = try RaviJSON.fromEncodable(target)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["threads"], command: "link", body: requestBody, as: ThreadsLinkReturn.self)
  }

  public func list(_ options: ThreadsListOptions = .init()) async throws -> ThreadsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["threads"], command: "list", body: requestBody, as: ThreadsListReturn.self)
  }

  public func note(_ thread: String, _ body: String, _ options: ThreadsNoteOptions = .init()) async throws -> ThreadsNoteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["thread"] = try RaviJSON.fromEncodable(thread)
    requestBody["body"] = try RaviJSON.fromEncodable(body)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["threads"], command: "note", body: requestBody, as: ThreadsNoteReturn.self)
  }

  public func show(_ thread: String, _ options: ThreadsShowOptions = .init()) async throws -> ThreadsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["thread"] = try RaviJSON.fromEncodable(thread)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["threads"], command: "show", body: requestBody, as: ThreadsShowReturn.self)
  }
}

public struct ToolsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func invoke(_ name: String, _ args: String? = nil) async throws -> ToolsInvokeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    if let args {
      requestBody["args"] = try RaviJSON.fromEncodable(args)
    }
    return try await transport.call(groupSegments: ["tools"], command: "invoke", body: requestBody, as: ToolsInvokeReturn.self)
  }

  public func list(_ options: ToolsListOptions = .init()) async throws -> ToolsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tools"], command: "list", body: requestBody, as: ToolsListReturn.self)
  }

  public func manifest() async throws -> ToolsManifestReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["tools"], command: "manifest", body: requestBody, as: ToolsManifestReturn.self)
  }

  public func schema() async throws -> ToolsSchemaReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["tools"], command: "schema", body: requestBody, as: ToolsSchemaReturn.self)
  }

  public func search(_ query: String, _ options: ToolsSearchOptions = .init()) async throws -> ToolsSearchReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["query"] = try RaviJSON.fromEncodable(query)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["tools"], command: "search", body: requestBody, as: ToolsSearchReturn.self)
  }

  public func show(_ name: String) async throws -> ToolsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    return try await transport.call(groupSegments: ["tools"], command: "show", body: requestBody, as: ToolsShowReturn.self)
  }

  public func test(_ name: String, _ args: String? = nil) async throws -> ToolsTestReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    if let args {
      requestBody["args"] = try RaviJSON.fromEncodable(args)
    }
    return try await transport.call(groupSegments: ["tools"], command: "test", body: requestBody, as: ToolsTestReturn.self)
  }
}

public struct TranscribeNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func file(_ path: String, _ options: TranscribeFileOptions = .init()) async throws -> TranscribeFileReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["path"] = try RaviJSON.fromEncodable(path)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["transcribe"], command: "file", body: requestBody, as: TranscribeFileReturn.self)
  }
}

public struct TriggersNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func add(_ name: String, _ options: TriggersAddOptions = .init()) async throws -> TriggersAddReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["triggers"], command: "add", body: requestBody, as: TriggersAddReturn.self)
  }

  public func disable(_ id: String) async throws -> TriggersDisableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["triggers"], command: "disable", body: requestBody, as: TriggersDisableReturn.self)
  }

  public func enable(_ id: String) async throws -> TriggersEnableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["triggers"], command: "enable", body: requestBody, as: TriggersEnableReturn.self)
  }

  public func list(_ options: TriggersListOptions = .init()) async throws -> TriggersListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["triggers"], command: "list", body: requestBody, as: TriggersListReturn.self)
  }

  public func rm(_ id: String, _ options: TriggersRmOptions = .init()) async throws -> TriggersRmReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["triggers"], command: "rm", body: requestBody, as: TriggersRmReturn.self)
  }

  public func set(_ id: String, _ key: String, _ value: String) async throws -> TriggersSetReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    requestBody["key"] = try RaviJSON.fromEncodable(key)
    requestBody["value"] = try RaviJSON.fromEncodable(value)
    return try await transport.call(groupSegments: ["triggers"], command: "set", body: requestBody, as: TriggersSetReturn.self)
  }

  public func show(_ id: String) async throws -> TriggersShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["triggers"], command: "show", body: requestBody, as: TriggersShowReturn.self)
  }

  public func test(_ id: String, _ options: TriggersTestOptions = .init()) async throws -> TriggersTestReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["triggers"], command: "test", body: requestBody, as: TriggersTestReturn.self)
  }

  public func topics() async throws -> TriggersTopicsReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["triggers"], command: "topics", body: requestBody, as: TriggersTopicsReturn.self)
  }
}

public struct VideoNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func analyze(_ url: String, _ options: VideoAnalyzeOptions = .init()) async throws -> VideoAnalyzeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["url"] = try RaviJSON.fromEncodable(url)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["video"], command: "analyze", body: requestBody, as: VideoAnalyzeReturn.self)
  }
}

public struct VoiceNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var calls: VoiceCallsNamespace {
    VoiceCallsNamespace(transport: transport)
  }

  public var devices: VoiceDevicesNamespace {
    VoiceDevicesNamespace(transport: transport)
  }

  public var engines: VoiceEnginesNamespace {
    VoiceEnginesNamespace(transport: transport)
  }

  public var profiles: VoiceProfilesNamespace {
    VoiceProfilesNamespace(transport: transport)
  }

  public var targets: VoiceTargetsNamespace {
    VoiceTargetsNamespace(transport: transport)
  }

  public var voices: VoiceVoicesNamespace {
    VoiceVoicesNamespace(transport: transport)
  }
}

public struct VoiceCallsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func activity(_ call: String, _ state: String) async throws -> VoiceCallsActivityReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["call"] = try RaviJSON.fromEncodable(call)
    requestBody["state"] = try RaviJSON.fromEncodable(state)
    return try await transport.call(groupSegments: ["voice","calls"], command: "activity", body: requestBody, as: VoiceCallsActivityReturn.self)
  }

  public func approve(_ call: String, _ approval: String, _ options: VoiceCallsApproveOptions = .init()) async throws -> VoiceCallsApproveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["call"] = try RaviJSON.fromEncodable(call)
    requestBody["approval"] = try RaviJSON.fromEncodable(approval)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["voice","calls"], command: "approve", body: requestBody, as: VoiceCallsApproveReturn.self)
  }

  public func audio(_ call: String, _ item: String, _ options: VoiceCallsAudioOptions = .init()) async throws -> VoiceCallsAudioReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["call"] = try RaviJSON.fromEncodable(call)
    requestBody["item"] = try RaviJSON.fromEncodable(item)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["voice","calls"], command: "audio", body: requestBody, as: VoiceCallsAudioReturn.self)
  }

  public func cancelTurn(_ call: String, _ options: VoiceCallsCancelTurnOptions = .init()) async throws -> VoiceCallsCancelTurnReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["call"] = try RaviJSON.fromEncodable(call)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["voice","calls"], command: "cancel-turn", body: requestBody, as: VoiceCallsCancelTurnReturn.self)
  }

  public func connect(_ call: String, _ options: VoiceCallsConnectOptions = .init()) async throws -> VoiceCallsConnectReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["call"] = try RaviJSON.fromEncodable(call)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["voice","calls"], command: "connect", body: requestBody, as: VoiceCallsConnectReturn.self)
  }

  public func deny(_ call: String, _ approval: String) async throws -> VoiceCallsDenyReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["call"] = try RaviJSON.fromEncodable(call)
    requestBody["approval"] = try RaviJSON.fromEncodable(approval)
    return try await transport.call(groupSegments: ["voice","calls"], command: "deny", body: requestBody, as: VoiceCallsDenyReturn.self)
  }

  public func end(_ call: String) async throws -> VoiceCallsEndReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["call"] = try RaviJSON.fromEncodable(call)
    return try await transport.call(groupSegments: ["voice","calls"], command: "end", body: requestBody, as: VoiceCallsEndReturn.self)
  }

  public func events(_ call: String, _ options: VoiceCallsEventsOptions = .init()) async throws -> VoiceCallsEventsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["call"] = try RaviJSON.fromEncodable(call)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["voice","calls"], command: "events", body: requestBody, as: VoiceCallsEventsReturn.self)
  }

  public func list(_ options: VoiceCallsListOptions = .init()) async throws -> VoiceCallsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["voice","calls"], command: "list", body: requestBody, as: VoiceCallsListReturn.self)
  }

  public func push(_ call: String, _ options: VoiceCallsPushOptions = .init()) async throws -> VoiceCallsPushReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["call"] = try RaviJSON.fromEncodable(call)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["voice","calls"], command: "push", body: requestBody, as: VoiceCallsPushReturn.self)
  }

  public func send(_ call: String, _ text: [String], _ options: VoiceCallsSendOptions = .init()) async throws -> VoiceCallsSendReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["call"] = try RaviJSON.fromEncodable(call)
    requestBody["text"] = try RaviJSON.fromEncodable(text)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["voice","calls"], command: "send", body: requestBody, as: VoiceCallsSendReturn.self)
  }

  public func show(_ call: String) async throws -> VoiceCallsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["call"] = try RaviJSON.fromEncodable(call)
    return try await transport.call(groupSegments: ["voice","calls"], command: "show", body: requestBody, as: VoiceCallsShowReturn.self)
  }

  public func silence(_ call: String) async throws -> VoiceCallsSilenceReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["call"] = try RaviJSON.fromEncodable(call)
    return try await transport.call(groupSegments: ["voice","calls"], command: "silence", body: requestBody, as: VoiceCallsSilenceReturn.self)
  }

  public func start(_ session: String, _ options: VoiceCallsStartOptions = .init()) async throws -> VoiceCallsStartReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["session"] = try RaviJSON.fromEncodable(session)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["voice","calls"], command: "start", body: requestBody, as: VoiceCallsStartReturn.self)
  }

  public func transcript(_ call: String) async throws -> VoiceCallsTranscriptReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["call"] = try RaviJSON.fromEncodable(call)
    return try await transport.call(groupSegments: ["voice","calls"], command: "transcript", body: requestBody, as: VoiceCallsTranscriptReturn.self)
  }
}

public struct VoiceDevicesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func list(_ options: VoiceDevicesListOptions = .init()) async throws -> VoiceDevicesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["voice","devices"], command: "list", body: requestBody, as: VoiceDevicesListReturn.self)
  }

  public func pair(_ options: VoiceDevicesPairOptions = .init()) async throws -> VoiceDevicesPairReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["voice","devices"], command: "pair", body: requestBody, as: VoiceDevicesPairReturn.self)
  }

  public func revoke(_ device: String) async throws -> VoiceDevicesRevokeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["device"] = try RaviJSON.fromEncodable(device)
    return try await transport.call(groupSegments: ["voice","devices"], command: "revoke", body: requestBody, as: VoiceDevicesRevokeReturn.self)
  }
}

public struct VoiceEnginesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func check() async throws -> VoiceEnginesCheckReturn {
    let requestBody: [String: RaviJSON] = [:]
    return try await transport.call(groupSegments: ["voice","engines"], command: "check", body: requestBody, as: VoiceEnginesCheckReturn.self)
  }

  public func list(_ options: VoiceEnginesListOptions = .init()) async throws -> VoiceEnginesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["voice","engines"], command: "list", body: requestBody, as: VoiceEnginesListReturn.self)
  }
}

public struct VoiceProfilesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func bind(_ id: String, _ session: String) async throws -> VoiceProfilesBindReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    requestBody["session"] = try RaviJSON.fromEncodable(session)
    return try await transport.call(groupSegments: ["voice","profiles"], command: "bind", body: requestBody, as: VoiceProfilesBindReturn.self)
  }

  public func create(_ id: String, _ options: VoiceProfilesCreateOptions = .init()) async throws -> VoiceProfilesCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["voice","profiles"], command: "create", body: requestBody, as: VoiceProfilesCreateReturn.self)
  }

  public func delete(_ id: String) async throws -> VoiceProfilesDeleteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["voice","profiles"], command: "delete", body: requestBody, as: VoiceProfilesDeleteReturn.self)
  }

  public func list(_ options: VoiceProfilesListOptions = .init()) async throws -> VoiceProfilesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["voice","profiles"], command: "list", body: requestBody, as: VoiceProfilesListReturn.self)
  }

  public func show(_ id: String) async throws -> VoiceProfilesShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["voice","profiles"], command: "show", body: requestBody, as: VoiceProfilesShowReturn.self)
  }

  public func unbind(_ session: String) async throws -> VoiceProfilesUnbindReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["session"] = try RaviJSON.fromEncodable(session)
    return try await transport.call(groupSegments: ["voice","profiles"], command: "unbind", body: requestBody, as: VoiceProfilesUnbindReturn.self)
  }

  public func update(_ id: String, _ options: VoiceProfilesUpdateOptions = .init()) async throws -> VoiceProfilesUpdateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["voice","profiles"], command: "update", body: requestBody, as: VoiceProfilesUpdateReturn.self)
  }
}

public struct VoiceTargetsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func list(_ options: VoiceTargetsListOptions = .init()) async throws -> VoiceTargetsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["voice","targets"], command: "list", body: requestBody, as: VoiceTargetsListReturn.self)
  }
}

public struct VoiceVoicesNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func list(_ options: VoiceVoicesListOptions = .init()) async throws -> VoiceVoicesListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["voice","voices"], command: "list", body: requestBody, as: VoiceVoicesListReturn.self)
  }
}

public struct WatchNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func connectors(_ options: WatchConnectorsOptions = .init()) async throws -> WatchConnectorsReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["watch"], command: "connectors", body: requestBody, as: WatchConnectorsReturn.self)
  }

  public func create(_ provider: String, _ resource: String, _ options: WatchCreateOptions = .init()) async throws -> WatchCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["provider"] = try RaviJSON.fromEncodable(provider)
    requestBody["resource"] = try RaviJSON.fromEncodable(resource)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["watch"], command: "create", body: requestBody, as: WatchCreateReturn.self)
  }

  public func disable(_ id: String) async throws -> WatchDisableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["watch"], command: "disable", body: requestBody, as: WatchDisableReturn.self)
  }

  public func enable(_ id: String) async throws -> WatchEnableReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["watch"], command: "enable", body: requestBody, as: WatchEnableReturn.self)
  }

  public func events(_ id: String) async throws -> WatchEventsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["watch"], command: "events", body: requestBody, as: WatchEventsReturn.self)
  }

  public func list(_ options: WatchListOptions = .init()) async throws -> WatchListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["watch"], command: "list", body: requestBody, as: WatchListReturn.self)
  }

  public func rm(_ id: String, _ options: WatchRmOptions = .init()) async throws -> WatchRmReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["watch"], command: "rm", body: requestBody, as: WatchRmReturn.self)
  }

  public func show(_ id: String) async throws -> WatchShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    return try await transport.call(groupSegments: ["watch"], command: "show", body: requestBody, as: WatchShowReturn.self)
  }

  public func trigger(_ id: String, _ options: WatchTriggerOptions = .init()) async throws -> WatchTriggerReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["watch"], command: "trigger", body: requestBody, as: WatchTriggerReturn.self)
  }
}

public struct WhatsappNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var dm: WhatsappDmNamespace {
    WhatsappDmNamespace(transport: transport)
  }

  public var group: WhatsappGroupNamespace {
    WhatsappGroupNamespace(transport: transport)
  }

  public func link(_ account: String, _ options: WhatsappLinkOptions = .init()) async throws -> WhatsappLinkReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["account"] = try RaviJSON.fromEncodable(account)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["whatsapp"], command: "link", body: requestBody, as: WhatsappLinkReturn.self)
  }
}

public struct WhatsappDmNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func ack(_ contact: String, _ messageId: String, _ options: WhatsappDmAckOptions = .init()) async throws -> WhatsappDmAckReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    requestBody["messageId"] = try RaviJSON.fromEncodable(messageId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["whatsapp","dm"], command: "ack", body: requestBody, as: WhatsappDmAckReturn.self)
  }

  public func read(_ contact: String, _ options: WhatsappDmReadOptions = .init()) async throws -> WhatsappDmReadReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["whatsapp","dm"], command: "read", body: requestBody, as: WhatsappDmReadReturn.self)
  }

  public func send(_ contact: String, _ message: String, _ options: WhatsappDmSendOptions = .init()) async throws -> WhatsappDmSendReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["contact"] = try RaviJSON.fromEncodable(contact)
    requestBody["message"] = try RaviJSON.fromEncodable(message)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["whatsapp","dm"], command: "send", body: requestBody, as: WhatsappDmSendReturn.self)
  }
}

public struct WhatsappGroupNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func add(_ groupId: String, _ participants: String, _ options: WhatsappGroupAddOptions = .init()) async throws -> WhatsappGroupAddReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["groupId"] = try RaviJSON.fromEncodable(groupId)
    requestBody["participants"] = try RaviJSON.fromEncodable(participants)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["whatsapp","group"], command: "add", body: requestBody, as: WhatsappGroupAddReturn.self)
  }

  public func create(_ name: String, _ participants: String? = nil, _ options: WhatsappGroupCreateOptions = .init()) async throws -> WhatsappGroupCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    if let participants {
      requestBody["participants"] = try RaviJSON.fromEncodable(participants)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["whatsapp","group"], command: "create", body: requestBody, as: WhatsappGroupCreateReturn.self)
  }

  public func demote(_ groupId: String, _ participants: String, _ options: WhatsappGroupDemoteOptions = .init()) async throws -> WhatsappGroupDemoteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["groupId"] = try RaviJSON.fromEncodable(groupId)
    requestBody["participants"] = try RaviJSON.fromEncodable(participants)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["whatsapp","group"], command: "demote", body: requestBody, as: WhatsappGroupDemoteReturn.self)
  }

  public func description(_ groupId: String, _ text: String, _ options: WhatsappGroupDescriptionOptions = .init()) async throws -> WhatsappGroupDescriptionReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["groupId"] = try RaviJSON.fromEncodable(groupId)
    requestBody["text"] = try RaviJSON.fromEncodable(text)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["whatsapp","group"], command: "description", body: requestBody, as: WhatsappGroupDescriptionReturn.self)
  }

  public func info(_ groupId: String, _ options: WhatsappGroupInfoOptions = .init()) async throws -> WhatsappGroupInfoReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["groupId"] = try RaviJSON.fromEncodable(groupId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["whatsapp","group"], command: "info", body: requestBody, as: WhatsappGroupInfoReturn.self)
  }

  public func invite(_ groupId: String, _ options: WhatsappGroupInviteOptions = .init()) async throws -> WhatsappGroupInviteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["groupId"] = try RaviJSON.fromEncodable(groupId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["whatsapp","group"], command: "invite", body: requestBody, as: WhatsappGroupInviteReturn.self)
  }

  public func join(_ code: String, _ options: WhatsappGroupJoinOptions = .init()) async throws -> WhatsappGroupJoinReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["code"] = try RaviJSON.fromEncodable(code)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["whatsapp","group"], command: "join", body: requestBody, as: WhatsappGroupJoinReturn.self)
  }

  public func leave(_ groupId: String, _ options: WhatsappGroupLeaveOptions = .init()) async throws -> WhatsappGroupLeaveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["groupId"] = try RaviJSON.fromEncodable(groupId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["whatsapp","group"], command: "leave", body: requestBody, as: WhatsappGroupLeaveReturn.self)
  }

  public func list(_ options: WhatsappGroupListOptions = .init()) async throws -> WhatsappGroupListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["whatsapp","group"], command: "list", body: requestBody, as: WhatsappGroupListReturn.self)
  }

  public func promote(_ groupId: String, _ participants: String, _ options: WhatsappGroupPromoteOptions = .init()) async throws -> WhatsappGroupPromoteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["groupId"] = try RaviJSON.fromEncodable(groupId)
    requestBody["participants"] = try RaviJSON.fromEncodable(participants)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["whatsapp","group"], command: "promote", body: requestBody, as: WhatsappGroupPromoteReturn.self)
  }

  public func remove(_ groupId: String, _ participants: String, _ options: WhatsappGroupRemoveOptions = .init()) async throws -> WhatsappGroupRemoveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["groupId"] = try RaviJSON.fromEncodable(groupId)
    requestBody["participants"] = try RaviJSON.fromEncodable(participants)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["whatsapp","group"], command: "remove", body: requestBody, as: WhatsappGroupRemoveReturn.self)
  }

  public func rename(_ groupId: String, _ name: String, _ options: WhatsappGroupRenameOptions = .init()) async throws -> WhatsappGroupRenameReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["groupId"] = try RaviJSON.fromEncodable(groupId)
    requestBody["name"] = try RaviJSON.fromEncodable(name)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["whatsapp","group"], command: "rename", body: requestBody, as: WhatsappGroupRenameReturn.self)
  }

  public func revokeInvite(_ groupId: String, _ options: WhatsappGroupRevokeInviteOptions = .init()) async throws -> WhatsappGroupRevokeInviteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["groupId"] = try RaviJSON.fromEncodable(groupId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["whatsapp","group"], command: "revoke-invite", body: requestBody, as: WhatsappGroupRevokeInviteReturn.self)
  }

  public func send(_ groupId: String, _ message: String, _ options: WhatsappGroupSendOptions = .init()) async throws -> WhatsappGroupSendReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["groupId"] = try RaviJSON.fromEncodable(groupId)
    requestBody["message"] = try RaviJSON.fromEncodable(message)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["whatsapp","group"], command: "send", body: requestBody, as: WhatsappGroupSendReturn.self)
  }

  public func settings(_ groupId: String, _ setting: String, _ options: WhatsappGroupSettingsOptions = .init()) async throws -> WhatsappGroupSettingsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["groupId"] = try RaviJSON.fromEncodable(groupId)
    requestBody["setting"] = try RaviJSON.fromEncodable(setting)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["whatsapp","group"], command: "settings", body: requestBody, as: WhatsappGroupSettingsReturn.self)
  }
}

public struct WidgetsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func catalog(_ options: WidgetsCatalogOptions = .init()) async throws -> WidgetsCatalogReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["widgets"], command: "catalog", body: requestBody, as: WidgetsCatalogReturn.self)
  }

  public func check(_ dir: String) async throws -> WidgetsCheckReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["dir"] = try RaviJSON.fromEncodable(dir)
    return try await transport.call(groupSegments: ["widgets"], command: "check", body: requestBody, as: WidgetsCheckReturn.self)
  }

  public func init_(_ dir: String, _ options: WidgetsInitOptions = .init()) async throws -> WidgetsInitReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["dir"] = try RaviJSON.fromEncodable(dir)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["widgets"], command: "init", body: requestBody, as: WidgetsInitReturn.self)
  }

  public func preview(_ dir: String, _ options: WidgetsPreviewOptions = .init()) async throws -> WidgetsPreviewReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["dir"] = try RaviJSON.fromEncodable(dir)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["widgets"], command: "preview", body: requestBody, as: WidgetsPreviewReturn.self)
  }

  public func proposal(_ ref: String, _ number: String) async throws -> WidgetsProposalReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["ref"] = try RaviJSON.fromEncodable(ref)
    requestBody["number"] = try RaviJSON.fromEncodable(number)
    return try await transport.call(groupSegments: ["widgets"], command: "proposal", body: requestBody, as: WidgetsProposalReturn.self)
  }

  public func proposals(_ ref: String? = nil, _ options: WidgetsProposalsOptions = .init()) async throws -> WidgetsProposalsReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let ref {
      requestBody["ref"] = try RaviJSON.fromEncodable(ref)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["widgets"], command: "proposals", body: requestBody, as: WidgetsProposalsReturn.self)
  }

  public func propose(_ dir: String, _ options: WidgetsProposeOptions = .init()) async throws -> WidgetsProposeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["dir"] = try RaviJSON.fromEncodable(dir)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["widgets"], command: "propose", body: requestBody, as: WidgetsProposeReturn.self)
  }

  public func publish(_ dir: String, _ options: WidgetsPublishOptions = .init()) async throws -> WidgetsPublishReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["dir"] = try RaviJSON.fromEncodable(dir)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["widgets"], command: "publish", body: requestBody, as: WidgetsPublishReturn.self)
  }

  public func search(_ query: String? = nil, _ options: WidgetsSearchOptions = .init()) async throws -> WidgetsSearchReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let query {
      requestBody["query"] = try RaviJSON.fromEncodable(query)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["widgets"], command: "search", body: requestBody, as: WidgetsSearchReturn.self)
  }

  public func show(_ ref: String, _ options: WidgetsShowOptions = .init()) async throws -> WidgetsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["ref"] = try RaviJSON.fromEncodable(ref)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["widgets"], command: "show", body: requestBody, as: WidgetsShowReturn.self)
  }
}

public struct WorkObjectsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func action(_ type: String, _ id: String, _ actionId: String, _ options: WorkObjectsActionOptions = .init()) async throws -> WorkObjectsActionReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["type"] = try RaviJSON.fromEncodable(type)
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    requestBody["actionId"] = try RaviJSON.fromEncodable(actionId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["work-objects"], command: "action", body: requestBody, as: WorkObjectsActionReturn.self)
  }

  public func resolve(_ target: String? = nil, _ options: WorkObjectsResolveOptions = .init()) async throws -> WorkObjectsResolveReturn {
    var requestBody: [String: RaviJSON] = [:]
    if let target {
      requestBody["target"] = try RaviJSON.fromEncodable(target)
    }
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["work-objects"], command: "resolve", body: requestBody, as: WorkObjectsResolveReturn.self)
  }

  public func suggest(_ type: String, _ id: String, _ fieldId: String, _ options: WorkObjectsSuggestOptions = .init()) async throws -> WorkObjectsSuggestReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["type"] = try RaviJSON.fromEncodable(type)
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    requestBody["fieldId"] = try RaviJSON.fromEncodable(fieldId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["work-objects"], command: "suggest", body: requestBody, as: WorkObjectsSuggestReturn.self)
  }

  public func update(_ type: String, _ id: String, _ options: WorkObjectsUpdateOptions = .init()) async throws -> WorkObjectsUpdateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["type"] = try RaviJSON.fromEncodable(type)
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["work-objects"], command: "update", body: requestBody, as: WorkObjectsUpdateReturn.self)
  }
}

public struct WorkflowsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public var runs: WorkflowsRunsNamespace {
    WorkflowsRunsNamespace(transport: transport)
  }

  public var specs: WorkflowsSpecsNamespace {
    WorkflowsSpecsNamespace(transport: transport)
  }
}

public struct WorkflowsRunsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func archiveNode(_ runId: String, _ nodeKey: String, _ options: WorkflowsRunsArchiveNodeOptions = .init()) async throws -> WorkflowsRunsArchiveNodeReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["runId"] = try RaviJSON.fromEncodable(runId)
    requestBody["nodeKey"] = try RaviJSON.fromEncodable(nodeKey)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["workflows","runs"], command: "archive-node", body: requestBody, as: WorkflowsRunsArchiveNodeReturn.self)
  }

  public func cancel(_ runId: String, _ nodeKey: String) async throws -> WorkflowsRunsCancelReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["runId"] = try RaviJSON.fromEncodable(runId)
    requestBody["nodeKey"] = try RaviJSON.fromEncodable(nodeKey)
    return try await transport.call(groupSegments: ["workflows","runs"], command: "cancel", body: requestBody, as: WorkflowsRunsCancelReturn.self)
  }

  public func list(_ options: WorkflowsRunsListOptions = .init()) async throws -> WorkflowsRunsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["workflows","runs"], command: "list", body: requestBody, as: WorkflowsRunsListReturn.self)
  }

  public func release(_ runId: String, _ nodeKey: String) async throws -> WorkflowsRunsReleaseReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["runId"] = try RaviJSON.fromEncodable(runId)
    requestBody["nodeKey"] = try RaviJSON.fromEncodable(nodeKey)
    return try await transport.call(groupSegments: ["workflows","runs"], command: "release", body: requestBody, as: WorkflowsRunsReleaseReturn.self)
  }

  public func show(_ runId: String) async throws -> WorkflowsRunsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["runId"] = try RaviJSON.fromEncodable(runId)
    return try await transport.call(groupSegments: ["workflows","runs"], command: "show", body: requestBody, as: WorkflowsRunsShowReturn.self)
  }

  public func skip(_ runId: String, _ nodeKey: String) async throws -> WorkflowsRunsSkipReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["runId"] = try RaviJSON.fromEncodable(runId)
    requestBody["nodeKey"] = try RaviJSON.fromEncodable(nodeKey)
    return try await transport.call(groupSegments: ["workflows","runs"], command: "skip", body: requestBody, as: WorkflowsRunsSkipReturn.self)
  }

  public func start(_ specId: String, _ options: WorkflowsRunsStartOptions = .init()) async throws -> WorkflowsRunsStartReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["specId"] = try RaviJSON.fromEncodable(specId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["workflows","runs"], command: "start", body: requestBody, as: WorkflowsRunsStartReturn.self)
  }

  public func taskAttach(_ runId: String, _ nodeKey: String, _ taskId: String) async throws -> WorkflowsRunsTaskAttachReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["runId"] = try RaviJSON.fromEncodable(runId)
    requestBody["nodeKey"] = try RaviJSON.fromEncodable(nodeKey)
    requestBody["taskId"] = try RaviJSON.fromEncodable(taskId)
    return try await transport.call(groupSegments: ["workflows","runs"], command: "task-attach", body: requestBody, as: WorkflowsRunsTaskAttachReturn.self)
  }

  public func taskCreate(_ runId: String, _ nodeKey: String, _ options: WorkflowsRunsTaskCreateOptions = .init()) async throws -> WorkflowsRunsTaskCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["runId"] = try RaviJSON.fromEncodable(runId)
    requestBody["nodeKey"] = try RaviJSON.fromEncodable(nodeKey)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["workflows","runs"], command: "task-create", body: requestBody, as: WorkflowsRunsTaskCreateReturn.self)
  }
}

public struct WorkflowsSpecsNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func create(_ specId: String, _ options: WorkflowsSpecsCreateOptions = .init()) async throws -> WorkflowsSpecsCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["specId"] = try RaviJSON.fromEncodable(specId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["workflows","specs"], command: "create", body: requestBody, as: WorkflowsSpecsCreateReturn.self)
  }

  public func list(_ options: WorkflowsSpecsListOptions = .init()) async throws -> WorkflowsSpecsListReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["workflows","specs"], command: "list", body: requestBody, as: WorkflowsSpecsListReturn.self)
  }

  public func show(_ specId: String) async throws -> WorkflowsSpecsShowReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["specId"] = try RaviJSON.fromEncodable(specId)
    return try await transport.call(groupSegments: ["workflows","specs"], command: "show", body: requestBody, as: WorkflowsSpecsShowReturn.self)
  }
}

public struct YtNamespace: Sendable {
  private let transport: any RaviTransport

  init(transport: any RaviTransport) {
    self.transport = transport
  }

  public func analyticsCountries(_ options: YtAnalyticsCountriesOptions = .init()) async throws -> YtAnalyticsCountriesReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "analytics-countries", body: requestBody, as: YtAnalyticsCountriesReturn.self)
  }

  public func analyticsDemographics(_ options: YtAnalyticsDemographicsOptions = .init()) async throws -> YtAnalyticsDemographicsReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "analytics-demographics", body: requestBody, as: YtAnalyticsDemographicsReturn.self)
  }

  public func analyticsDevices(_ options: YtAnalyticsDevicesOptions = .init()) async throws -> YtAnalyticsDevicesReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "analytics-devices", body: requestBody, as: YtAnalyticsDevicesReturn.self)
  }

  public func analyticsOverview(_ options: YtAnalyticsOverviewOptions = .init()) async throws -> YtAnalyticsOverviewReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "analytics-overview", body: requestBody, as: YtAnalyticsOverviewReturn.self)
  }

  public func analyticsSeries(_ options: YtAnalyticsSeriesOptions = .init()) async throws -> YtAnalyticsSeriesReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "analytics-series", body: requestBody, as: YtAnalyticsSeriesReturn.self)
  }

  public func analyticsTop(_ options: YtAnalyticsTopOptions = .init()) async throws -> YtAnalyticsTopReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "analytics-top", body: requestBody, as: YtAnalyticsTopReturn.self)
  }

  public func analyticsTraffic(_ options: YtAnalyticsTrafficOptions = .init()) async throws -> YtAnalyticsTrafficReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "analytics-traffic", body: requestBody, as: YtAnalyticsTrafficReturn.self)
  }

  public func captionDownload(_ captionId: String, _ options: YtCaptionDownloadOptions = .init()) async throws -> YtCaptionDownloadReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["captionId"] = try RaviJSON.fromEncodable(captionId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "caption-download", body: requestBody, as: YtCaptionDownloadReturn.self)
  }

  public func captions(_ videoId: String, _ options: YtCaptionsOptions = .init()) async throws -> YtCaptionsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["videoId"] = try RaviJSON.fromEncodable(videoId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "captions", body: requestBody, as: YtCaptionsReturn.self)
  }

  public func comments(_ videoId: String, _ options: YtCommentsOptions = .init()) async throws -> YtCommentsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["videoId"] = try RaviJSON.fromEncodable(videoId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "comments", body: requestBody, as: YtCommentsReturn.self)
  }

  public func health(_ options: YtHealthOptions = .init()) async throws -> YtHealthReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "health", body: requestBody, as: YtHealthReturn.self)
  }

  public func info(_ options: YtInfoOptions = .init()) async throws -> YtInfoReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "info", body: requestBody, as: YtInfoReturn.self)
  }

  public func playlist(_ playlistId: String, _ options: YtPlaylistOptions = .init()) async throws -> YtPlaylistReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["playlistId"] = try RaviJSON.fromEncodable(playlistId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "playlist", body: requestBody, as: YtPlaylistReturn.self)
  }

  public func playlistAdd(_ playlistId: String, _ videoId: String, _ options: YtPlaylistAddOptions = .init()) async throws -> YtPlaylistAddReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["playlistId"] = try RaviJSON.fromEncodable(playlistId)
    requestBody["videoId"] = try RaviJSON.fromEncodable(videoId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "playlist-add", body: requestBody, as: YtPlaylistAddReturn.self)
  }

  public func playlistCreate(_ title: String, _ options: YtPlaylistCreateOptions = .init()) async throws -> YtPlaylistCreateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["title"] = try RaviJSON.fromEncodable(title)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "playlist-create", body: requestBody, as: YtPlaylistCreateReturn.self)
  }

  public func playlistDelete(_ playlistId: String, _ options: YtPlaylistDeleteOptions = .init()) async throws -> YtPlaylistDeleteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["playlistId"] = try RaviJSON.fromEncodable(playlistId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "playlist-delete", body: requestBody, as: YtPlaylistDeleteReturn.self)
  }

  public func playlistRemove(_ playlistItemId: String, _ options: YtPlaylistRemoveOptions = .init()) async throws -> YtPlaylistRemoveReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["playlistItemId"] = try RaviJSON.fromEncodable(playlistItemId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "playlist-remove", body: requestBody, as: YtPlaylistRemoveReturn.self)
  }

  public func playlists(_ options: YtPlaylistsOptions = .init()) async throws -> YtPlaylistsReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "playlists", body: requestBody, as: YtPlaylistsReturn.self)
  }

  public func reply(_ commentId: String, _ text: String, _ options: YtReplyOptions = .init()) async throws -> YtReplyReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["commentId"] = try RaviJSON.fromEncodable(commentId)
    requestBody["text"] = try RaviJSON.fromEncodable(text)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "reply", body: requestBody, as: YtReplyReturn.self)
  }

  public func search(_ query: String, _ options: YtSearchOptions = .init()) async throws -> YtSearchReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["query"] = try RaviJSON.fromEncodable(query)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "search", body: requestBody, as: YtSearchReturn.self)
  }

  public func stats(_ id: String, _ options: YtStatsOptions = .init()) async throws -> YtStatsReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "stats", body: requestBody, as: YtStatsReturn.self)
  }

  public func subscriptions(_ options: YtSubscriptionsOptions = .init()) async throws -> YtSubscriptionsReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "subscriptions", body: requestBody, as: YtSubscriptionsReturn.self)
  }

  public func unanswered(_ videoId: String, _ options: YtUnansweredOptions = .init()) async throws -> YtUnansweredReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["videoId"] = try RaviJSON.fromEncodable(videoId)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "unanswered", body: requestBody, as: YtUnansweredReturn.self)
  }

  public func video(_ id: String, _ options: YtVideoOptions = .init()) async throws -> YtVideoReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "video", body: requestBody, as: YtVideoReturn.self)
  }

  public func videoCategories(_ options: YtVideoCategoriesOptions = .init()) async throws -> YtVideoCategoriesReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "video-categories", body: requestBody, as: YtVideoCategoriesReturn.self)
  }

  public func videoDelete(_ id: String, _ options: YtVideoDeleteOptions = .init()) async throws -> YtVideoDeleteReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "video-delete", body: requestBody, as: YtVideoDeleteReturn.self)
  }

  public func videoUpdate(_ id: String, _ options: YtVideoUpdateOptions = .init()) async throws -> YtVideoUpdateReturn {
    var requestBody: [String: RaviJSON] = [:]
    requestBody["id"] = try RaviJSON.fromEncodable(id)
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "video-update", body: requestBody, as: YtVideoUpdateReturn.self)
  }

  public func videos(_ options: YtVideosOptions = .init()) async throws -> YtVideosReturn {
    var requestBody: [String: RaviJSON] = [:]
    try options.encodeBody(into: &requestBody)
    return try await transport.call(groupSegments: ["yt"], command: "videos", body: requestBody, as: YtVideosReturn.self)
  }
}
