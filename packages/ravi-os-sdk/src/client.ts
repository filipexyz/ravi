// GENERATED FILE — DO NOT EDIT.
// Run `ravi sdk client generate` to regenerate.
// Drift is detected by `ravi sdk client check` (CI).

import type { Transport } from "./transport/types.js";
import type {
  AccessRequestReturn,
  AccessStatusReturn,
  AdaptersListReturn,
  AdaptersShowReturn,
  AgendaBriefingReturn,
  AgendaListReturn,
  AgendaRecordReturn,
  AgendaSettingsReturn,
  AgendaShowReturn,
  AgendaSkipReturn,
  AgendaStatusReturn,
  AgendaUndoReturn,
  AgentsAskReturn,
  AgentsCreateReturn,
  AgentsDebounceReturn,
  AgentsDebugReturn,
  AgentsDeleteReturn,
  AgentsDirectoryReturn,
  AgentsInstallReturn,
  AgentsListReturn,
  AgentsListingReturn,
  AgentsModelBrokerReturn,
  AgentsPermissionsReturn,
  AgentsPublishReturn,
  AgentsRequestsCancelReturn,
  AgentsRequestsListReturn,
  AgentsRequestsReturn,
  AgentsResetReturn,
  AgentsSearchReturn,
  AgentsSessionReturn,
  AgentsSetReturn,
  AgentsShowReturn,
  AgentsSpecModeReturn,
  AgentsSyncInstructionsReturn,
  AgentsUpdateReturn,
  AppsAllowReturn,
  AppsCheckReturn,
  AppsDeleteReturn,
  AppsGuideReturn,
  AppsHooksListReturn,
  AppsHooksOffReturn,
  AppsHooksOnReturn,
  AppsImportCliReturn,
  AppsIndexSignReturn,
  AppsInstallReturn,
  AppsListReturn,
  AppsPromptsReturn,
  AppsRefreshReturn,
  AppsRevokeReturn,
  AppsRollbackReturn,
  AppsRunReturn,
  AppsScaffoldReturn,
  AppsSearchReturn,
  AppsShowReturn,
  AppsTrustReturn,
  AppsUninstallReturn,
  AppsUntrustReturn,
  AppsUpdateReturn,
  AppsVerifyReturn,
  ArtifactsArchiveReturn,
  ArtifactsAttachReturn,
  ArtifactsBlobReturn,
  ArtifactsCreateReturn,
  ArtifactsEventReturn,
  ArtifactsEventsReturn,
  ArtifactsListReturn,
  ArtifactsPublishReturn,
  ArtifactsReleaseActivateReturn,
  ArtifactsRestoreReturn,
  ArtifactsShowReturn,
  ArtifactsSnapshotReturn,
  ArtifactsUpdateReturn,
  ArtifactsVersionReturn,
  ArtifactsVersionsReturn,
  AudioBlobReturn,
  AudioGenerateReturn,
  AudioPendingReturn,
  AudioTtsReturn,
  AudioVoicesReturn,
  AuthorityParityReturn,
  AuthorityStatusReturn,
  BasesAggregateReturn,
  BasesArchiveReturn,
  BasesChartsArchiveReturn,
  BasesChartsCreateReturn,
  BasesChartsDataReturn,
  BasesChartsListReturn,
  BasesChartsShowReturn,
  BasesChartsUpdateReturn,
  BasesCreateReturn,
  BasesListReturn,
  BasesPropsAddReturn,
  BasesPropsDeleteReturn,
  BasesPropsListReturn,
  BasesPropsRestoreReturn,
  BasesPropsUpdateReturn,
  BasesRestoreReturn,
  BasesRowsAddReturn,
  BasesRowsApproveReturn,
  BasesRowsArchiveReturn,
  BasesRowsExportReturn,
  BasesRowsFillReturn,
  BasesRowsGetReturn,
  BasesRowsHistoryReturn,
  BasesRowsImportReturn,
  BasesRowsPurgeReturn,
  BasesRowsQueryReturn,
  BasesRowsRejectReturn,
  BasesRowsRequestApprovalReturn,
  BasesRowsRerunReturn,
  BasesRowsRestoreReturn,
  BasesRowsUpdateReturn,
  BasesShowReturn,
  BasesSubscribeReturn,
  BasesSubscriptionsReturn,
  BasesUnsubscribeReturn,
  BasesUpdateReturn,
  BasesViewsArchiveReturn,
  BasesViewsBindReturn,
  BasesViewsCreateReturn,
  BasesViewsListReturn,
  BasesViewsQueryReturn,
  BasesViewsShareReturn,
  BasesViewsShowReturn,
  BasesViewsUpdateReturn,
  BridgeEnrollReturn,
  BridgeInitReturn,
  BridgeRevokeReturn,
  BridgesCreateReturn,
  BridgesListReturn,
  BridgesRevokeReturn,
  BugCommentReturn,
  BugListReturn,
  BugReportReturn,
  BugStatusReturn,
  CalendarsAvailabilityReturn,
  CalendarsCreateReturn,
  CalendarsDisableReturn,
  CalendarsEventsCancelReturn,
  CalendarsEventsCreateReturn,
  CalendarsEventsListReturn,
  CalendarsEventsReadReturn,
  CalendarsEventsRespondReturn,
  CalendarsEventsUpdateReturn,
  CalendarsListReturn,
  CalendarsShareReturn,
  CalendarsShowReturn,
  ChannelsBackendIngressReturn,
  ChannelsBackendRuntimeInterruptReturn,
  ChannelsBackendRuntimeReadbackReturn,
  ChannelsCreateReturn,
  ChannelsListReturn,
  ChannelsProbeReturn,
  ChannelsRestartReturn,
  ChannelsSetReturn,
  ChannelsShadowReportReturn,
  ChannelsShowReturn,
  ChannelsStartReturn,
  ChannelsStatusReturn,
  ChannelsStopReturn,
  ChatsBackfillProviderTimestampsReturn,
  ChatsEnsureReturn,
  ChatsListReturn,
  ChatsListsAddReturn,
  ChatsListsCreateReturn,
  ChatsListsDeltaReturn,
  ChatsListsListReturn,
  ChatsListsMarkReadReturn,
  ChatsListsMembersReturn,
  ChatsListsPreviewReturn,
  ChatsListsRecomputeReturn,
  ChatsListsRemoveReturn,
  ChatsListsShowReturn,
  ChatsMessagesCreateReturn,
  ChatsReadReturn,
  CloudAgentsApproveReturn,
  CloudAgentsArchiveReturn,
  CloudAgentsCapReturn,
  CloudAgentsDeployReturn,
  CloudAgentsListReturn,
  CloudAgentsMemoryResetReturn,
  CloudAgentsShowReturn,
  CloudCatalogInstallReturn,
  CloudCatalogListReturn,
  CloudCatalogPacksInstallReturn,
  CloudCreditsShowReturn,
  CloudCreditsTopupReturn,
  CloudKeyRemoveReturn,
  CloudKeyStatusReturn,
  CloudProjectsCreateReturn,
  CloudProjectsListReturn,
  CloudRunsAnswerReturn,
  CloudRunsApproveReturn,
  CloudRunsDenyReturn,
  CloudRunsListReturn,
  CloudRunsOutputsReturn,
  CloudRunsReplyReturn,
  CloudRunsShowReturn,
  CloudRunsStartReturn,
  CloudRunsStopReturn,
  CloudSchedulesAddReturn,
  CloudSchedulesListReturn,
  CloudSchedulesRemoveReturn,
  CloudSchedulesUpdateReturn,
  CloudScopeClearReturn,
  CloudScopeExplainReturn,
  CloudScopeSetReturn,
  CloudScopeShowReturn,
  CloudSecretsListReturn,
  CloudSecretsRemoveReturn,
  CloudSettingsSetReturn,
  CloudSettingsShowReturn,
  CloudTriggersCreateReturn,
  CloudTriggersListReturn,
  CloudTriggersRemoveReturn,
  CloudTriggersTestReturn,
  CloudTriggersUpdateReturn,
  CloudWebhookRemoveReturn,
  CloudWebhookShowReturn,
  CloudWorkerDisableReturn,
  CloudWorkerKeyRemoveReturn,
  CloudWorkerListReturn,
  CommandsListReturn,
  CommandsRunReturn,
  CommandsShowReturn,
  CommandsValidateReturn,
  ConnectorsListReturn,
  ConnectorsModeReturn,
  ConnectorsRevokeReturn,
  ConnectorsShowReturn,
  ContactsActivityReturn,
  ContactsAddReturn,
  ContactsAllowReturn,
  ContactsApproveReturn,
  ContactsBackfillReturn,
  ContactsBlockReturn,
  ContactsCheckReturn,
  ContactsDuplicatesReturn,
  ContactsFindReturn,
  ContactsGetReturn,
  ContactsInfoReturn,
  ContactsLinkAgentReturn,
  ContactsLinkReturn,
  ContactsListReturn,
  ContactsMergeReturn,
  ContactsMessagesReturn,
  ContactsMetadataListReturn,
  ContactsMetadataRemoveReturn,
  ContactsMetadataSetReturn,
  ContactsNoteReturn,
  ContactsPendingReturn,
  ContactsProfileReturn,
  ContactsRemoveReturn,
  ContactsSessionsReturn,
  ContactsSetReturn,
  ContactsTagReturn,
  ContactsTimelineReturn,
  ContactsUnlinkAgentReturn,
  ContactsUnlinkReturn,
  ContactsUntagReturn,
  ContextAuthorizeReturn,
  ContextBridgeToolHookReturn,
  ContextCapabilitiesReturn,
  ContextCheckReturn,
  ContextCleanupAgentRuntimeReturn,
  ContextCodexBashHookReturn,
  ContextCredentialsAddReturn,
  ContextCredentialsListReturn,
  ContextCredentialsRemoveReturn,
  ContextCredentialsSetDefaultReturn,
  ContextInfoReturn,
  ContextIssueReturn,
  ContextLineageReturn,
  ContextListReturn,
  ContextPruneReturn,
  ContextRevokeReturn,
  ContextVisibilityReturn,
  ContextWhoamiReturn,
  CostsAgentReturn,
  CostsAgentsReturn,
  CostsPricingReturn,
  CostsSessionReturn,
  CostsSummaryReturn,
  CostsTopSessionsReturn,
  CredentialsConnectionsDisableReturn,
  CredentialsConnectionsEnableReturn,
  CredentialsConnectionsInventoryReturn,
  CredentialsConnectionsListReturn,
  CredentialsConnectionsShowReturn,
  CredentialsPoliciesExplainReturn,
  CredentialsRequestReturn,
  CredentialsRequestStatusReturn,
  CrmAccountCreateReturn,
  CrmAccountLinkContactReturn,
  CrmAccountReturn,
  CrmAccountShowReturn,
  CrmBoardReturn,
  CrmContactReturn,
  CrmContactSetReturn,
  CrmContactShowReturn,
  CrmContactsReturn,
  CrmFactConfirmReturn,
  CrmFactListReturn,
  CrmFactProposeReturn,
  CrmFactRejectReturn,
  CrmNextReturn,
  CrmOpportunityContactsReturn,
  CrmOpportunityCreateReturn,
  CrmOpportunityLinkContactReturn,
  CrmOpportunityMoveReturn,
  CrmOpportunityReturn,
  CrmOpportunityShowReturn,
  CrmPipelineCreateReturn,
  CrmPipelineListReturn,
  CrmPipelinePolicyHitlCheckReturn,
  CrmPipelinePolicySendWindowCheckReturn,
  CrmPipelineReviewReturn,
  CrmPipelineSetReturn,
  CrmPipelineShowReturn,
  CrmPipelineStageAddReturn,
  CrmPipelineStageArchiveReturn,
  CrmPipelineStageListReturn,
  CrmPipelineStageSetReturn,
  CrmPipelineStageShowReturn,
  CrmPipelineStageTopicAddReturn,
  CrmPipelineStageTopicArchiveReturn,
  CrmPipelineStageTopicSetReturn,
  CrmPipelineStageTopicsReturn,
  CrmPipelineValidateReturn,
  CrmTaskCancelReturn,
  CrmTaskCreateReturn,
  CrmTaskDoneReturn,
  CrmTaskListReturn,
  CrmTaskShowReturn,
  CrmTaskSnoozeReturn,
  CronAckFailuresReturn,
  CronAddReturn,
  CronDisableReturn,
  CronEnableReturn,
  CronListReturn,
  CronRmReturn,
  CronRunReturn,
  CronSetReturn,
  CronShowReturn,
  DaemonEnvReturn,
  DaemonInitAdminKeyReturn,
  DaemonInstallReturn,
  DaemonLogsReturn,
  DaemonProfileReturn,
  DaemonRestartReturn,
  DaemonStartReturn,
  DaemonStatusReturn,
  DaemonStopReturn,
  DaemonUninstallReturn,
  DaemonUpdateReturn,
  DbPruneReturn,
  DecisionsAnswerReturn,
  DecisionsAskReturn,
  DecisionsListReturn,
  DecisionsResolveDeliveryReturn,
  DecisionsRetryReturn,
  DecisionsShowReturn,
  DecisionsSupersedeReturn,
  DecisionsWithdrawReturn,
  DevinAuthCheckReturn,
  DevinSessionsArchiveReturn,
  DevinSessionsAttachmentsReturn,
  DevinSessionsCreateReturn,
  DevinSessionsInsightsReturn,
  DevinSessionsListReturn,
  DevinSessionsMessagesReturn,
  DevinSessionsSendReturn,
  DevinSessionsShowReturn,
  DevinSessionsSyncReturn,
  DevinSessionsTerminateReturn,
  EvalRunReturn,
  FeedbackSendReturn,
  GmailListReturn,
  GmailReadReturn,
  GmailSendReturn,
  HeartbeatDisableReturn,
  HeartbeatEnableReturn,
  HeartbeatSetReturn,
  HeartbeatShowReturn,
  HeartbeatStatusReturn,
  HeartbeatTriggerReturn,
  HooksCreateReturn,
  HooksDisableReturn,
  HooksEnableReturn,
  HooksListReturn,
  HooksRmReturn,
  HooksShowReturn,
  HooksTestReturn,
  IdentityLinkReturn,
  IdentityUnlinkReturn,
  ImageAtlasSplitReturn,
  ImageGenerateReturn,
  InboxArchiveReturn,
  InboxDisableReturn,
  InboxDoneReturn,
  InboxEnableReturn,
  InboxItemsReturn,
  InboxListReturn,
  InboxPollReturn,
  InboxReadReturn,
  InboxReplayReturn,
  InboxSnoozeReturn,
  InboxSourcesReturn,
  InboxStatusReturn,
  InsightsCreateReturn,
  InsightsListReturn,
  InsightsSearchReturn,
  InsightsShowReturn,
  InstancesCreateReturn,
  InstancesDeleteReturn,
  InstancesDeletedReturn,
  InstancesDisableReturn,
  InstancesDisconnectReturn,
  InstancesEnableReturn,
  InstancesGetReturn,
  InstancesListReturn,
  InstancesPendingApproveReturn,
  InstancesPendingListReturn,
  InstancesPendingRejectReturn,
  InstancesRestoreReturn,
  InstancesRoutesAddReturn,
  InstancesRoutesDeletedReturn,
  InstancesRoutesListReturn,
  InstancesRoutesRemoveReturn,
  InstancesRoutesRestoreReturn,
  InstancesRoutesSetReturn,
  InstancesRoutesShowReturn,
  InstancesSetReturn,
  InstancesShowReturn,
  InstancesStatusReturn,
  InstancesTargetReturn,
  InvitesCreateReturn,
  InvitesListReturn,
  InvitesRevokeReturn,
  JobsFinishReturn,
  JobsKillReturn,
  JobsListReturn,
  JobsRegisterReturn,
  JobsRunReturn,
  JobsShowReturn,
  JobsTailReturn,
  JobsWaitReturn,
  KnowledgeForgetReturn,
  KnowledgeMarksReturn,
  KnowledgeProposeReturn,
  KnowledgeReadReturn,
  KnowledgeRememberReturn,
  KnowledgeSearchReturn,
  KnowledgeSourcesReturn,
  KnowledgeWhyReturn,
  MailAccountsCreateReturn,
  MailAccountsListReturn,
  MailAccountsSyncReturn,
  MailDomainsCreateReturn,
  MailDomainsListReturn,
  MailMailboxesCreateReturn,
  MailMailboxesDisableReturn,
  MailMailboxesListReturn,
  MailMailboxesShowReturn,
  MailMessagesImportReturn,
  MailMessagesListReturn,
  MailMessagesReadReturn,
  MailMessagesSearchReturn,
  MailOutboxInspectReturn,
  MailOutboxListReturn,
  MailOutboxRetryReturn,
  MailOutboxStatusReturn,
  MailProvidersListReturn,
  MailProvidersRaviMailMailboxesCreateReturn,
  MailProvidersRaviMailMailboxesDisableReturn,
  MailProvidersRaviMailMailboxesListReturn,
  MailProvidersRaviMailMailboxesShowReturn,
  MailProvidersRaviMailMessagesListReturn,
  MailProvidersRaviMailMessagesReadReturn,
  MailProvidersRaviMailMessagesShowReturn,
  MailProvidersRaviMailSendReturn,
  MailReplyReturn,
  MailSendReturn,
  MailThreadsReadReturn,
  McpAddReturn,
  McpAttachReturn,
  McpCallReturn,
  McpCallsCancelReturn,
  McpCallsListReturn,
  McpDetachReturn,
  McpDisableReturn,
  McpEnableReturn,
  McpListReturn,
  McpLogoutReturn,
  McpRemoveReturn,
  McpSetReturn,
  McpShowReturn,
  McpSkillsListReturn,
  McpSkillsPinReturn,
  McpSkillsReadReturn,
  McpSkillsUnpinReturn,
  McpToolsReturn,
  MediaSendReturn,
  MeetingsFetchReturn,
  MeetingsFinalizeReturn,
  MeetingsJoinReturn,
  MeetingsLeaveReturn,
  MeetingsListReturn,
  MeetingsProfilesInitReturn,
  MeetingsProfilesListReturn,
  MeetingsProfilesShowReturn,
  MeetingsProfilesValidateReturn,
  MeetingsReadReturn,
  MeetingsShowReturn,
  MeetingsVoiceRuntimesReturn,
  MetricsDatesReturn,
  MetricsRollupReturn,
  MetricsShowReturn,
  ObserversListReturn,
  ObserversProfilesInitReturn,
  ObserversProfilesListReturn,
  ObserversProfilesPreviewReturn,
  ObserversProfilesShowReturn,
  ObserversProfilesValidateReturn,
  ObserversRefreshReturn,
  ObserversRulesDisableReturn,
  ObserversRulesEnableReturn,
  ObserversRulesExplainReturn,
  ObserversRulesListReturn,
  ObserversRulesRmReturn,
  ObserversRulesSetReturn,
  ObserversRulesShowReturn,
  ObserversRulesValidateReturn,
  ObserversShowReturn,
  OwnerClaimReturn,
  PagesAccessReturn,
  PagesAssertionAudiencesListReturn,
  PagesAssertionAudiencesRemoveReturn,
  PagesAssertionAudiencesSetReturn,
  PagesChatSetReturn,
  PagesChatShowReturn,
  PagesCreateReturn,
  PagesDomainsReturn,
  PagesListReturn,
  PagesOutdatedReturn,
  PagesPasswordRemoveReturn,
  PagesPasswordStatusReturn,
  PagesPublishReturn,
  PagesPublishedReturn,
  PagesReadReturn,
  PagesShareReturn,
  PagesShipReturn,
  PagesUnshareReturn,
  PagesUpdateReturn,
  PagesVisibilityReturn,
  PermissionsAllowReturn,
  PermissionsCheckReturn,
  PermissionsDenyReturn,
  PermissionsDiffReturn,
  PermissionsInventoryReturn,
  PermissionsListReturn,
  PermissionsMaterializeReturn,
  PermissionsRequestReturn,
  PermissionsRequestStatusReturn,
  PermissionsResolveReturn,
  PermissionsShowReturn,
  PermissionsStatusReturn,
  PrPublishReturn,
  ProjectsCreateReturn,
  ProjectsListReturn,
  ProxCallsCancelReturn,
  ProxCallsEventsReturn,
  ProxCallsProfilesConfigureReturn,
  ProxCallsProfilesListReturn,
  ProxCallsProfilesShowReturn,
  ProxCallsRequestReturn,
  ProxCallsRulesReturn,
  ProxCallsShowReturn,
  ProxCallsToolsBindReturn,
  ProxCallsToolsConfigureReturn,
  ProxCallsToolsCreateReturn,
  ProxCallsToolsListReturn,
  ProxCallsToolsRunReturn,
  ProxCallsToolsRunsReturn,
  ProxCallsToolsShowReturn,
  ProxCallsToolsUnbindReturn,
  ProxCallsTranscriptReturn,
  ProxCallsVoiceAgentsBindToolReturn,
  ProxCallsVoiceAgentsConfigureReturn,
  ProxCallsVoiceAgentsCreateReturn,
  ProxCallsVoiceAgentsListReturn,
  ProxCallsVoiceAgentsShowReturn,
  ProxCallsVoiceAgentsSyncReturn,
  ProxCallsVoiceAgentsUnbindToolReturn,
  ReactSendReturn,
  RoutesExplainReturn,
  RoutesListReturn,
  RoutesShowReturn,
  RulesImportReturn,
  RulesSourcesReturn,
  RuntimeCredentialsAddReturn,
  RuntimeCredentialsClassifyReturn,
  RuntimeCredentialsDisableReturn,
  RuntimeCredentialsEnableReturn,
  RuntimeCredentialsImportReturn,
  RuntimeCredentialsListReturn,
  RuntimeCredentialsRefreshReturn,
  RuntimeCredentialsRenameReturn,
  RuntimeCredentialsResetHealthReturn,
  RuntimeCredentialsSelectReturn,
  RuntimeCredentialsStatusReturn,
  RuntimeCredentialsUsageReturn,
  RuntimeEnvGetReturn,
  RuntimeEnvSetReturn,
  RuntimeEnvUnsetReturn,
  RuntimePresetsCreateReturn,
  RuntimePresetsDeleteReturn,
  RuntimePresetsDisableReturn,
  RuntimePresetsEnableReturn,
  RuntimePresetsImpactReturn,
  RuntimePresetsListReturn,
  RuntimePresetsSetReturn,
  RuntimePresetsShowReturn,
  RuntimeProvidersClaudeConfigureReturn,
  RuntimeProvidersCodexLoginCancelReturn,
  RuntimeProvidersCodexLoginCompleteReturn,
  RuntimeProvidersCodexLoginStartReturn,
  RuntimeProvidersCodexLoginStatusReturn,
  RuntimeProvidersGrokLoginCancelReturn,
  RuntimeProvidersGrokLoginCompleteReturn,
  RuntimeProvidersGrokLoginStartReturn,
  RuntimeProvidersGrokLoginStatusReturn,
  SdkClientCheckReturn,
  SdkClientGenerateReturn,
  SdkDartCheckReturn,
  SdkDartGenerateReturn,
  SdkOpenapiCheckReturn,
  SdkOpenapiEmitReturn,
  SdkSwiftCheckReturn,
  SdkSwiftGenerateReturn,
  SecurityAuditReturn,
  SelfChatReturn,
  SelfContextReturn,
  SelfExplainReturn,
  SelfKnowledgeReturn,
  SelfPermissionsReturn,
  SelfRecentReturn,
  SelfRouteReturn,
  SelfWhoamiReturn,
  SessionsActionsReturn,
  SessionsAnswerReturn,
  SessionsAskReturn,
  SessionsAttachReturn,
  SessionsCloneReturn,
  SessionsCloseThreadReturn,
  SessionsConversationsAgentsReturn,
  SessionsConversationsCancelReturn,
  SessionsConversationsCreateReturn,
  SessionsConversationsDecideReturn,
  SessionsConversationsEventsReturn,
  SessionsConversationsHistoryReturn,
  SessionsConversationsListReturn,
  SessionsConversationsOpenReturn,
  SessionsConversationsReceiptReturn,
  SessionsConversationsRenewReturn,
  SessionsConversationsSendReturn,
  SessionsCreateThreadReturn,
  SessionsDeleteMessageReturn,
  SessionsDeleteReturn,
  SessionsDetachReturn,
  SessionsEditMessageReturn,
  SessionsExecuteReturn,
  SessionsExtendReturn,
  SessionsFollowupsAddReturn,
  SessionsFollowupsInspectReturn,
  SessionsFollowupsListReturn,
  SessionsFollowupsPauseReturn,
  SessionsFollowupsResumeReturn,
  SessionsFollowupsRetryReturn,
  SessionsFollowupsRunReturn,
  SessionsFollowupsRunsReturn,
  SessionsFollowupsSnoozeReturn,
  SessionsFollowupsUpdateReturn,
  SessionsGoalReturn,
  SessionsHandoffAckReturn,
  SessionsHandoffsReturn,
  SessionsInfoReturn,
  SessionsInformReturn,
  SessionsKeepReturn,
  SessionsListReturn,
  SessionsObserveReturn,
  SessionsObservingReturn,
  SessionsPruneReturn,
  SessionsQueueReturn,
  SessionsReadReturn,
  SessionsRecapReturn,
  SessionsRenameReturn,
  SessionsReportReturn,
  SessionsResetReturn,
  SessionsRetainedListReturn,
  SessionsRetainedResumeReturn,
  SessionsRuntimeFollowUpReturn,
  SessionsRuntimeForkReturn,
  SessionsRuntimeInterruptReturn,
  SessionsRuntimeListReturn,
  SessionsRuntimeReadReturn,
  SessionsRuntimeRollbackReturn,
  SessionsRuntimeSteerReturn,
  SessionsSendReturn,
  SessionsSetDisplayReturn,
  SessionsSetEffortReturn,
  SessionsSetModelReturn,
  SessionsSetProviderReturn,
  SessionsSetThinkingReturn,
  SessionsSetTtlReturn,
  SessionsSubscriptionsReturn,
  SessionsThreadConfigureReturn,
  SessionsThreadSendReturn,
  SessionsThreadsReturn,
  SessionsTraceReturn,
  SessionsUnobserveReturn,
  SessionsUpdateReturn,
  SessionsVisibilityReturn,
  SettingsDeleteReturn,
  SettingsGetReturn,
  SettingsListReturn,
  SettingsSetReturn,
  SignalsAckReturn,
  SignalsBudgetReturn,
  SignalsExplainReturn,
  SignalsListReturn,
  SignalsMuteKeyReturn,
  SignalsMuteReturn,
  SignalsRaiseReturn,
  SignalsResolveReturn,
  SignalsShowReturn,
  SignalsTickReturn,
  SignalsUnmuteKeyReturn,
  SignalsUnmuteReturn,
  SignalsUpdateReturn,
  SkillGatesDisableReturn,
  SkillGatesEnableReturn,
  SkillGatesListReturn,
  SkillGatesResetReturn,
  SkillGatesRmReturn,
  SkillGatesSetReturn,
  SkillGatesShowReturn,
  SkillsGrantBatchReturn,
  SkillsGrantReturn,
  SkillsInspectReturn,
  SkillsInstallReturn,
  SkillsListReturn,
  SkillsPinReturn,
  SkillsPinsReturn,
  SkillsProposalReturn,
  SkillsProposalsReturn,
  SkillsProposeReturn,
  SkillsPublishReturn,
  SkillsRevokeBatchReturn,
  SkillsRevokeReturn,
  SkillsSearchReturn,
  SkillsShowReturn,
  SkillsSyncReturn,
  SkillsUnpinReturn,
  SkillsWhoReturn,
  SlackBlocksSendReturn,
  SlackBlocksShowcaseReturn,
  SlackBlocksUpdateReturn,
  SlackBlocksValidateReturn,
  SlackCanvasAccessDeleteReturn,
  SlackCanvasAccessSetReturn,
  SlackCanvasArtifactPublishReturn,
  SlackCanvasArtifactStatusReturn,
  SlackCanvasChannelCreateReturn,
  SlackCanvasChannelShowcaseReturn,
  SlackCanvasCreateReturn,
  SlackCanvasDeleteReturn,
  SlackCanvasEditReturn,
  SlackCanvasSectionsLookupReturn,
  SlackCanvasShowcaseReturn,
  SlackChannelsCreateReturn,
  SlackChannelsHistoryReturn,
  SlackChannelsInfoReturn,
  SlackChannelsInviteReturn,
  SlackChannelsListReturn,
  SlackChannelsRenameReturn,
  SlackFilesListReturn,
  SlackFilesReadReturn,
  SlackInteractionsRespondReturn,
  SlackMembersListReturn,
  SlackMessagesInspectReturn,
  SlackMessagesReplayReturn,
  SlackMessagesSendReturn,
  SlackModalsOpenReturn,
  SlackModalsPushReturn,
  SlackModalsUpdateReturn,
  SlackPermissionsListReturn,
  SlackTopologyReturn,
  SlackWorkObjectsPresentDetailsReturn,
  SlackWorkObjectsSendReturn,
  SlackWorkObjectsUnfurlReturn,
  SlackWorkObjectsValidateReturn,
  SpecsGetReturn,
  SpecsListReturn,
  SpecsNewReturn,
  SpecsSyncReturn,
  StickersAddReturn,
  StickersListReturn,
  StickersRemoveReturn,
  StickersSendReturn,
  StickersShowReturn,
  SyncInspectReturn,
  SyncPullReturn,
  SyncPushReturn,
  SyncRetryReturn,
  SyncStatusReturn,
  TagRulesEvaluateReturn,
  TagRulesExplainReturn,
  TagRulesListReturn,
  TagRulesShowReturn,
  TagRulesTickReturn,
  TagRulesValidateReturn,
  TagsAttachReturn,
  TagsCreateReturn,
  TagsDetachReturn,
  TagsDoctorReturn,
  TagsListReturn,
  TagsSearchReturn,
  TagsSetReturn,
  TagsShowReturn,
  TasksArchiveReturn,
  TasksAttentionReturn,
  TasksAutomationsAddReturn,
  TasksAutomationsDisableReturn,
  TasksAutomationsEnableReturn,
  TasksAutomationsListReturn,
  TasksAutomationsRmReturn,
  TasksAutomationsShowReturn,
  TasksBlockReturn,
  TasksCommentReturn,
  TasksCreateReturn,
  TasksDepsAddReturn,
  TasksDepsLsReturn,
  TasksDepsRmReturn,
  TasksDispatchReturn,
  TasksDoneReturn,
  TasksFailReturn,
  TasksListReturn,
  TasksProfilesInitReturn,
  TasksProfilesListReturn,
  TasksProfilesPreviewReturn,
  TasksProfilesShowReturn,
  TasksProfilesValidateReturn,
  TasksReportReturn,
  TasksShowReturn,
  TasksUnarchiveReturn,
  ThemesActiveReturn,
  ThemesCheckReturn,
  ThemesInitReturn,
  ThemesProposalReturn,
  ThemesProposalsReturn,
  ThemesProposeReturn,
  ThemesPublishReturn,
  ThemesSearchReturn,
  ThemesShowReturn,
  ThemesUseReturn,
  ThreadsBriefReturn,
  ThreadsCloseReturn,
  ThreadsCommentReturn,
  ThreadsCreateReturn,
  ThreadsEntriesReturn,
  ThreadsLinkReturn,
  ThreadsListReturn,
  ThreadsNoteReturn,
  ThreadsShowReturn,
  ToolsInvokeReturn,
  ToolsListReturn,
  ToolsManifestReturn,
  ToolsSchemaReturn,
  ToolsSearchReturn,
  ToolsShowReturn,
  ToolsTestReturn,
  TranscribeFileReturn,
  TriggersAddReturn,
  TriggersDisableReturn,
  TriggersEnableReturn,
  TriggersListReturn,
  TriggersRmReturn,
  TriggersSetReturn,
  TriggersShowReturn,
  TriggersTestReturn,
  TriggersTopicsReturn,
  VideoAnalyzeReturn,
  VoiceCallsActivityReturn,
  VoiceCallsApproveReturn,
  VoiceCallsAudioReturn,
  VoiceCallsCancelTurnReturn,
  VoiceCallsConnectReturn,
  VoiceCallsDenyReturn,
  VoiceCallsEndReturn,
  VoiceCallsEventsReturn,
  VoiceCallsListReturn,
  VoiceCallsPushReturn,
  VoiceCallsSendReturn,
  VoiceCallsShowReturn,
  VoiceCallsSilenceReturn,
  VoiceCallsStartReturn,
  VoiceCallsTranscriptReturn,
  VoiceDevicesListReturn,
  VoiceDevicesPairReturn,
  VoiceDevicesRevokeReturn,
  VoiceEnginesCheckReturn,
  VoiceEnginesListReturn,
  VoiceProfilesBindReturn,
  VoiceProfilesCreateReturn,
  VoiceProfilesDeleteReturn,
  VoiceProfilesListReturn,
  VoiceProfilesShowReturn,
  VoiceProfilesUnbindReturn,
  VoiceProfilesUpdateReturn,
  VoiceTargetsListReturn,
  VoiceVoicesListReturn,
  WatchConnectorsReturn,
  WatchCreateReturn,
  WatchDisableReturn,
  WatchEnableReturn,
  WatchEventsReturn,
  WatchListReturn,
  WatchRmReturn,
  WatchShowReturn,
  WatchTriggerReturn,
  WhatsappDmAckReturn,
  WhatsappDmReadReturn,
  WhatsappDmSendReturn,
  WhatsappGroupAddReturn,
  WhatsappGroupCreateReturn,
  WhatsappGroupDemoteReturn,
  WhatsappGroupDescriptionReturn,
  WhatsappGroupInfoReturn,
  WhatsappGroupInviteReturn,
  WhatsappGroupJoinReturn,
  WhatsappGroupLeaveReturn,
  WhatsappGroupListReturn,
  WhatsappGroupPromoteReturn,
  WhatsappGroupRemoveReturn,
  WhatsappGroupRenameReturn,
  WhatsappGroupRevokeInviteReturn,
  WhatsappGroupSendReturn,
  WhatsappGroupSettingsReturn,
  WhatsappLinkReturn,
  WidgetsCatalogReturn,
  WidgetsCheckReturn,
  WidgetsInitReturn,
  WidgetsPreviewReturn,
  WidgetsProposalReturn,
  WidgetsProposalsReturn,
  WidgetsProposeReturn,
  WidgetsPublishReturn,
  WidgetsSearchReturn,
  WidgetsShowReturn,
  WorkObjectsActionReturn,
  WorkObjectsResolveReturn,
  WorkObjectsSuggestReturn,
  WorkObjectsUpdateReturn,
  WorkflowsRunsArchiveNodeReturn,
  WorkflowsRunsCancelReturn,
  WorkflowsRunsListReturn,
  WorkflowsRunsReleaseReturn,
  WorkflowsRunsShowReturn,
  WorkflowsRunsSkipReturn,
  WorkflowsRunsStartReturn,
  WorkflowsRunsTaskAttachReturn,
  WorkflowsRunsTaskCreateReturn,
  WorkflowsSpecsCreateReturn,
  WorkflowsSpecsListReturn,
  WorkflowsSpecsShowReturn,
  YtAnalyticsCountriesReturn,
  YtAnalyticsDemographicsReturn,
  YtAnalyticsDevicesReturn,
  YtAnalyticsOverviewReturn,
  YtAnalyticsSeriesReturn,
  YtAnalyticsTopReturn,
  YtAnalyticsTrafficReturn,
  YtCaptionDownloadReturn,
  YtCaptionsReturn,
  YtCommentsReturn,
  YtHealthReturn,
  YtInfoReturn,
  YtPlaylistAddReturn,
  YtPlaylistCreateReturn,
  YtPlaylistDeleteReturn,
  YtPlaylistRemoveReturn,
  YtPlaylistReturn,
  YtPlaylistsReturn,
  YtReplyReturn,
  YtSearchReturn,
  YtStatsReturn,
  YtSubscriptionsReturn,
  YtUnansweredReturn,
  YtVideoCategoriesReturn,
  YtVideoDeleteReturn,
  YtVideoReturn,
  YtVideoUpdateReturn,
  YtVideosReturn,
} from "./types.js";

/**
 * `RaviClient` exposes every registry command as a typed method.
 *
 * The class is generated 1:1 from `getRegistry()`. Every method calls into
 * the supplied `Transport`, which is responsible for validation, scope
 * enforcement, and audit (see `transport/http.ts` and
 * `transport/in-process.ts`).
 */
export class RaviClient {
  constructor(private readonly transport: Transport) {}

  readonly access = {
    /** Ask the managers of a Ravi Page for access */
    request: async (url: string, options?: {
      console?: string;
      execute?: boolean;
      message?: string;
    }): Promise<AccessRequestReturn> => {
      return this.transport.call({
        groupSegments: ["access"],
        command: "request",
        body: { url, ...(options ?? {}) },
      });
    },
    /** Show an access request's status */
    status: async (requestId: string, options?: {
      console?: string;
    }): Promise<AccessStatusReturn> => {
      return this.transport.call({
        groupSegments: ["access"],
        command: "status",
        body: { requestId, ...(options ?? {}) },
      });
    }
  };

  readonly adapters = {
    /** List session adapters with health and bind state */
    list: async (options?: {
      limit?: string;
      offset?: string;
      session?: string;
      status?: string;
    }): Promise<AdaptersListReturn> => {
      return this.transport.call({
        groupSegments: ["adapters"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Show a session adapter debug snapshot */
    show: async (adapterId: string): Promise<AdaptersShowReturn> => {
      return this.transport.call({
        groupSegments: ["adapters"],
        command: "show",
        body: { adapterId },
      });
    }
  };

  readonly agenda = {
    /** Store the meeting's briefing (Markdown), shown on its Console page */
    briefing: async (eventId: string, options?: {
      clear?: boolean;
      file?: string;
      text?: string;
    }): Promise<AgendaBriefingReturn> => {
      return this.transport.call({
        groupSegments: ["agenda"],
        command: "briefing",
        body: { eventId, ...(options ?? {}) },
      });
    },
    /** List the next meetings on the operator's calendar */
    list: async (options?: {
      days?: string;
      limit?: string;
      offset?: string;
    }): Promise<AgendaListReturn> => {
      return this.transport.call({
        groupSegments: ["agenda"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Record this meeting (the Console sends the bot at the start) */
    record: async (eventId: string, options?: {
      execute?: boolean;
      project?: string;
    }): Promise<AgendaRecordReturn> => {
      return this.transport.call({
        groupSegments: ["agenda"],
        command: "record",
        body: { eventId, ...(options ?? {}) },
      });
    },
    /** Change how a calendar is used: sync, recording, project, briefing */
    settings: async (options?: {
      briefing?: string;
      briefingMinutes?: string;
      connection?: string;
      execute?: boolean;
      followup?: string;
      project?: string;
      record?: string;
      sync?: string;
    }): Promise<AgendaSettingsReturn> => {
      return this.transport.call({
        groupSegments: ["agenda"],
        command: "settings",
        body: { ...(options ?? {}) },
      });
    },
    /** Show one calendar event with its briefing */
    show: async (eventId: string): Promise<AgendaShowReturn> => {
      return this.transport.call({
        groupSegments: ["agenda"],
        command: "show",
        body: { eventId },
      });
    },
    /** Do not record this meeting */
    skip: async (eventId: string): Promise<AgendaSkipReturn> => {
      return this.transport.call({
        groupSegments: ["agenda"],
        command: "skip",
        body: { eventId },
      });
    },
    /** Show the calendar connections, their settings and the projects */
    status: async (): Promise<AgendaStatusReturn> => {
      return this.transport.call({
        groupSegments: ["agenda"],
        command: "status",
        body: {},
      });
    },
    /** Clear the record or skip decision of this meeting */
    undo: async (eventId: string, options?: {
      execute?: boolean;
    }): Promise<AgendaUndoReturn> => {
      return this.transport.call({
        groupSegments: ["agenda"],
        command: "undo",
        body: { eventId, ...(options ?? {}) },
      });
    }
  };

  readonly agents = {
    /** Ask an agent on another Ravi machine of the organization. Requires --execute. */
    ask: async (target: string, message: string, options?: {
      execute?: boolean;
    }): Promise<AgentsAskReturn> => {
      return this.transport.call({
        groupSegments: ["agents"],
        command: "ask",
        body: { target, message, ...(options ?? {}) },
      });
    },
    /** Create a new agent */
    create: async (id: string, cwd: string, options?: {
      allowRuntimeMismatch?: boolean;
      model?: string;
      modelPreset?: string;
      provider?: string;
    }): Promise<AgentsCreateReturn> => {
      return this.transport.call({
        groupSegments: ["agents"],
        command: "create",
        body: { id, cwd, ...(options ?? {}) },
      });
    },
    /** Set message debounce time */
    debounce: async (id: string, ms?: string): Promise<AgentsDebounceReturn> => {
      return this.transport.call({
        groupSegments: ["agents"],
        command: "debounce",
        body: { id, ms },
      });
    },
    /** Show last turns of an agent session (what it received, what it responded) */
    debug: async (id: string, nameOrKey?: string, options?: {
      turns?: string;
    }): Promise<AgentsDebugReturn> => {
      return this.transport.call({
        groupSegments: ["agents"],
        command: "debug",
        body: { id, nameOrKey, ...(options ?? {}) },
      });
    },
    /** Delete an agent */
    delete: async (id: string, options?: {
      execute?: boolean;
    }): Promise<AgentsDeleteReturn> => {
      return this.transport.call({
        groupSegments: ["agents"],
        command: "delete",
        body: { id, ...(options ?? {}) },
      });
    },
    /** List agents on the organization's other Ravi machines that you can ask */
    directory: async (query?: string, options?: {
      project?: string;
    }): Promise<AgentsDirectoryReturn> => {
      return this.transport.call({
        groupSegments: ["agents"],
        command: "directory",
        body: { query, ...(options ?? {}) },
      });
    },
    /** Create a local agent from a Library agent definition. Requires --execute when it raises the permission profile or grants skills. */
    install: async (ref: string, options?: {
      cwd?: string;
      execute?: boolean;
      id?: string;
    }): Promise<AgentsInstallReturn> => {
      return this.transport.call({
        groupSegments: ["agents"],
        command: "install",
        body: { ref, ...(options ?? {}) },
      });
    },
    /** List all agents */
    list: async (options?: {
      fields?: string;
      limit?: string;
      offset?: string;
      tag?: string;
    }): Promise<AgentsListReturn> => {
      return this.transport.call({
        groupSegments: ["agents"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Show or set whether an agent appears in the organization's directory (on requires --execute) */
    listing: async (id: string, state?: string, options?: {
      execute?: boolean;
    }): Promise<AgentsListingReturn> => {
      return this.transport.call({
        groupSegments: ["agents"],
        command: "listing",
        body: { id, state, ...(options ?? {}) },
      });
    },
    /** Set or inspect an agent's generic model-broker profile */
    modelBroker: async (id: string, options?: {
      broker?: string;
      clear?: boolean;
      execute?: boolean;
      profile?: string;
      required?: string;
    }): Promise<AgentsModelBrokerReturn> => {
      return this.transport.call({
        groupSegments: ["agents"],
        command: "model-broker",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Set or show an agent runtime permission profile */
    permissions: async (id: string, profile?: string, options?: {
      capabilities?: string;
      clearCapabilities?: boolean;
      contactSandbox?: string;
      execute?: boolean;
    }): Promise<AgentsPermissionsReturn> => {
      return this.transport.call({
        groupSegments: ["agents"],
        command: "permissions",
        body: { id, profile, ...(options ?? {}) },
      });
    },
    /** Publish a local agent as a Library agent definition for the organization or one project (or --propose it). Requires --execute. */
    publish: async (id: string, options?: {
      description?: string;
      execute?: boolean;
      note?: string;
      propose?: boolean;
      scope?: string;
      slug?: string;
    }): Promise<AgentsPublishReturn> => {
      return this.transport.call({
        groupSegments: ["agents"],
        command: "publish",
        body: { id, ...(options ?? {}) },
      });
    },
    requests: {
      /** Cancel a request the asked agent has not taken yet */
      cancel: async (id: string): Promise<AgentsRequestsCancelReturn> => {
        return this.transport.call({
          groupSegments: ["agents","requests"],
          command: "cancel",
          body: { id },
        });
      },
      /** List this machine's requests (sent by default) */
      list: async (options?: {
        all?: boolean;
        limit?: string;
        offset?: string;
        received?: boolean;
      }): Promise<AgentsRequestsListReturn> => {
        return this.transport.call({
          groupSegments: ["agents","requests"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      }
    },
    /** Show or set whether an agent answers requests from other machines (on requires --execute) */
    requestsCommand: async (id: string, state?: string, options?: {
      execute?: boolean;
    }): Promise<AgentsRequestsReturn> => {
      return this.transport.call({
        groupSegments: ["agents"],
        command: "requests",
        body: { id, state, ...(options ?? {}) },
      });
    },
    /** Reset agent session */
    reset: async (id: string, nameOrKey?: string, options?: {
      execute?: boolean;
    }): Promise<AgentsResetReturn> => {
      return this.transport.call({
        groupSegments: ["agents"],
        command: "reset",
        body: { id, nameOrKey, ...(options ?? {}) },
      });
    },
    /** Search the Console Library for agent definitions to install */
    search: async (query?: string, options?: {
      limit?: string;
      project?: string;
    }): Promise<AgentsSearchReturn> => {
      return this.transport.call({
        groupSegments: ["agents"],
        command: "search",
        body: { query, ...(options ?? {}) },
      });
    },
    /** Show agent session status */
    session: async (id: string): Promise<AgentsSessionReturn> => {
      return this.transport.call({
        groupSegments: ["agents"],
        command: "session",
        body: { id },
      });
    },
    /** Set agent property; rematerialize no-override sessions when provider/model changes */
    set: async (id: string, key: string, value: string, options?: {
      clearSessionOverrides?: boolean;
      dryRun?: boolean;
      force?: boolean;
      model?: string;
    }): Promise<AgentsSetReturn> => {
      return this.transport.call({
        groupSegments: ["agents"],
        command: "set",
        body: { id, key, value, ...(options ?? {}) },
      });
    },
    /** Show agent details */
    show: async (id: string): Promise<AgentsShowReturn> => {
      return this.transport.call({
        groupSegments: ["agents"],
        command: "show",
        body: { id },
      });
    },
    /** Enable or disable spec mode for an agent */
    specMode: async (id: string, enabled?: string): Promise<AgentsSpecModeReturn> => {
      return this.transport.call({
        groupSegments: ["agents"],
        command: "spec-mode",
        body: { id, enabled },
      });
    },
    /** Migrate agent workspaces to AGENTS.md as the canonical file */
    syncInstructions: async (options?: {
      agent?: string;
      materializeMissing?: boolean;
    }): Promise<AgentsSyncInstructionsReturn> => {
      return this.transport.call({
        groupSegments: ["agents"],
        command: "sync-instructions",
        body: { ...(options ?? {}) },
      });
    },
    /** Update an agent installed from the Library to the latest version. Requires --execute when it raises the profile or grants skills. */
    update: async (id: string, options?: {
      execute?: boolean;
      keepLocal?: boolean;
      takeLibrary?: boolean;
    }): Promise<AgentsUpdateReturn> => {
      return this.transport.call({
        groupSegments: ["agents"],
        command: "update",
        body: { id, ...(options ?? {}) },
      });
    }
  };

  readonly apps = {
    /** Let one agent see and run a store app. From a turn it asks the installation owner, who approves on their channel; from the operator's terminal it applies */
    allow: async (id: string, options: {
      agent: string;
      execute?: boolean;
    }): Promise<AppsAllowReturn> => {
      return this.transport.call({
        groupSegments: ["apps"],
        command: "allow",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Validate Ravi app manifests without executing app code */
    check: async (id?: string): Promise<AppsCheckReturn> => {
      return this.transport.call({
        groupSegments: ["apps"],
        command: "check",
        body: { id },
      });
    },
    /** Delete scaffold-owned artifacts for a Ravi app */
    delete: async (id: string, options?: {
      dryRun?: boolean;
    }): Promise<AppsDeleteReturn> => {
      return this.transport.call({
        groupSegments: ["apps"],
        command: "delete",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Print agent guidance for discovering, scaffolding, and operating Ravi apps */
    guide: async (id?: string): Promise<AppsGuideReturn> => {
      return this.transport.call({
        groupSegments: ["apps"],
        command: "guide",
        body: { id },
      });
    },
    hooks: {
      /** List the app hooks switched on per agent and the apps that declare hooks */
      list: async (options?: {
        agent?: string;
        limit?: string;
        offset?: string;
      }): Promise<AppsHooksListReturn> => {
        return this.transport.call({
          groupSegments: ["apps","hooks"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Switch an app's hooks off (one agent or all). A prompt hook only takes power away and goes off at once from anywhere; a tool-before hook may be blocking calls, so from a turn it asks the installation owner */
      off: async (app: string, options?: {
        agent?: string;
        hook?: string;
      }): Promise<AppsHooksOffReturn> => {
        return this.transport.call({
          groupSegments: ["apps","hooks"],
          command: "off",
          body: { app, ...(options ?? {}) },
        });
      },
      /** Switch an app's prompt, tool-before or tool-after hook on for one agent. From the operator's terminal it applies; from a turn it asks the installation owner, who approves on their channel */
      on: async (app: string, options?: {
        agent?: string;
        execute?: boolean;
        hook?: string;
      }): Promise<AppsHooksOnReturn> => {
        return this.transport.call({
          groupSegments: ["apps","hooks"],
          command: "on",
          body: { app, ...(options ?? {}) },
        });
      }
    },
    /** Create a Ravi app draft from an existing CLI contract */
    importCli: async (command: string, options?: {
      description?: string;
      dryRun?: boolean;
      force?: boolean;
      id?: string;
      name?: string;
      skipSkill?: boolean;
      skipSpec?: boolean;
      skipUi?: boolean;
      source?: string;
    }): Promise<AppsImportCliReturn> => {
      return this.transport.call({
        groupSegments: ["apps"],
        command: "import-cli",
        body: { command, ...(options ?? {}) },
      });
    },
    index: {
      /** Sign keys.json, index.json or blocklist.json with an Ed25519 key file. From a turn it asks the installation owner, who approves on their channel; from the operator's terminal it applies */
      sign: async (file: string, options?: {
        execute?: boolean;
        key?: string;
      }): Promise<AppsIndexSignReturn> => {
        return this.transport.call({
          groupSegments: ["apps","index"],
          command: "sign",
          body: { file, ...(options ?? {}) },
        });
      }
    },
    /** Install an app from the official index, or from a folder with --from. From a turn, a folder install asks the installation owner, who approves in their channel */
    install: async (id?: string, options?: {
      allow?: string;
      allowCode?: boolean;
      execute?: boolean;
      from?: string;
      trust?: boolean;
      version?: string;
    }): Promise<AppsInstallReturn> => {
      return this.transport.call({
        groupSegments: ["apps"],
        command: "install",
        body: { id, ...(options ?? {}) },
      });
    },
    /** List discovered Ravi apps */
    list: async (options?: {
      limit?: string;
      offset?: string;
      source?: string;
    }): Promise<AppsListReturn> => {
      return this.transport.call({
        groupSegments: ["apps"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Print all built-in Ravi apps agent prompts */
    prompts: async (id?: string): Promise<AppsPromptsReturn> => {
      return this.transport.call({
        groupSegments: ["apps"],
        command: "prompts",
        body: { id },
      });
    },
    /** Fetch and verify the signed official index, keys and block list */
    refresh: async (): Promise<AppsRefreshReturn> => {
      return this.transport.call({
        groupSegments: ["apps"],
        command: "refresh",
        body: {},
      });
    },
    /** Hide a store app from one agent. It only takes power away, so a turn may run it too */
    revoke: async (id: string, options: {
      agent: string;
    }): Promise<AppsRevokeReturn> => {
      return this.transport.call({
        groupSegments: ["apps"],
        command: "revoke",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Go back to the previous installed version of a store app. From a turn it asks the installation owner, who approves on their channel; from the operator's terminal it applies */
    rollback: async (id: string, options?: {
      execute?: boolean;
    }): Promise<AppsRollbackReturn> => {
      return this.transport.call({
        groupSegments: ["apps"],
        command: "rollback",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Run a Ravi app operation through the runtime app router */
    run: async (id: string, operation?: string, args?: string[], options?: {
      execute?: boolean;
    }): Promise<AppsRunReturn> => {
      return this.transport.call({
        groupSegments: ["apps"],
        command: "run",
        body: { id, operation, args, ...(options ?? {}) },
      });
    },
    /** Create a Ravi app scaffold from the app contract */
    scaffold: async (id: string, options?: {
      command?: string;
      description?: string;
      dryRun?: boolean;
      force?: boolean;
      name?: string;
      skipSkill?: boolean;
      skipSpec?: boolean;
      skipUi?: boolean;
    }): Promise<AppsScaffoldReturn> => {
      return this.transport.call({
        groupSegments: ["apps"],
        command: "scaffold",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Search the official Ravi Apps index */
    search: async (query?: string, options?: {
      refresh?: boolean;
    }): Promise<AppsSearchReturn> => {
      return this.transport.call({
        groupSegments: ["apps"],
        command: "search",
        body: { query, ...(options ?? {}) },
      });
    },
    /** Show a Ravi app manifest */
    show: async (id: string): Promise<AppsShowReturn> => {
      return this.transport.call({
        groupSegments: ["apps"],
        command: "show",
        body: { id },
      });
    },
    /** Trust this exact app manifest for restricted turns. From the operator's terminal it applies; from a turn it asks the installation owner, who approves in their channel */
    trust: async (id: string, options?: {
      execute?: boolean;
    }): Promise<AppsTrustReturn> => {
      return this.transport.call({
        groupSegments: ["apps"],
        command: "trust",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Remove a store app for every agent (kept in the store's trash; only the operator restores it). It only takes power away, so a turn may run it too; a turn's uninstall publishes an audit event (ravi.audit.app_uninstall), and nobody is notified */
    uninstall: async (id: string): Promise<AppsUninstallReturn> => {
      return this.transport.call({
        groupSegments: ["apps"],
        command: "uninstall",
        body: { id },
      });
    },
    /** Revoke restricted-turn app trust. It only takes power away, so a turn may run it too */
    untrust: async (id: string): Promise<AppsUntrustReturn> => {
      return this.transport.call({
        groupSegments: ["apps"],
        command: "untrust",
        body: { id },
      });
    },
    /** Update an installed official app to the newest version. From a turn it asks the installation owner, who approves on their channel; from the operator's terminal it applies */
    update: async (id: string, options?: {
      execute?: boolean;
      now?: boolean;
      version?: string;
    }): Promise<AppsUpdateReturn> => {
      return this.transport.call({
        groupSegments: ["apps"],
        command: "update",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Check installed store apps against their receipts and the block list */
    verify: async (id?: string): Promise<AppsVerifyReturn> => {
      return this.transport.call({
        groupSegments: ["apps"],
        command: "verify",
        body: { id },
      });
    }
  };

  readonly artifacts = {
    /** Soft-archive an artifact */
    archive: async (id: string): Promise<ArtifactsArchiveReturn> => {
      return this.transport.call({
        groupSegments: ["artifacts"],
        command: "archive",
        body: { id },
      });
    },
    /** Attach an artifact to a task, session, message or any target */
    attach: async (id: string, targetType: string, targetId: string, options?: {
      metadata?: string;
      relation?: string;
    }): Promise<ArtifactsAttachReturn> => {
      return this.transport.call({
        groupSegments: ["artifacts"],
        command: "attach",
        body: { id, targetType, targetId, ...(options ?? {}) },
      });
    },
    /** Stream raw artifact bytes */
    blob: async (id: string): Promise<ArtifactsBlobReturn> => {
      return this.transport.call({
        groupSegments: ["artifacts"],
        command: "blob",
        body: { id },
        binary: true,
      });
    },
    /** Create a generic Ravi artifact record */
    create: async (options?: {
      assetBase?: string;
      basePath?: string;
      command?: string;
      costUsd?: string;
      durationMs?: string;
      entrypoint?: string;
      input?: string;
      inputTokens?: string;
      kind?: string;
      lineage?: string;
      message?: string;
      metadata?: string;
      metrics?: string;
      mime?: string;
      model?: string;
      output?: string;
      outputTokens?: string;
      path?: string;
      prompt?: string;
      provider?: string;
      session?: string;
      summary?: string;
      tags?: string;
      task?: string;
      title?: string;
      totalTokens?: string;
      uri?: string;
    }): Promise<ArtifactsCreateReturn> => {
      return this.transport.call({
        groupSegments: ["artifacts"],
        command: "create",
        body: { ...(options ?? {}) },
      });
    },
    /** Append an artifact lifecycle event */
    event: async (id: string, eventType: string, options?: {
      message?: string;
      payload?: string;
      source?: string;
      status?: string;
    }): Promise<ArtifactsEventReturn> => {
      return this.transport.call({
        groupSegments: ["artifacts"],
        command: "event",
        body: { id, eventType, ...(options ?? {}) },
      });
    },
    /** List artifact lifecycle events */
    events: async (id: string): Promise<ArtifactsEventsReturn> => {
      return this.transport.call({
        groupSegments: ["artifacts"],
        command: "events",
        body: { id },
      });
    },
    /** List artifacts */
    list: async (options?: {
      agent?: string;
      fields?: string;
      includeDeleted?: boolean;
      kind?: string;
      lifecycle?: string;
      limit?: string;
      offset?: string;
      orderBy?: string;
      rich?: boolean;
      session?: string;
      tag?: string;
      task?: string;
    }): Promise<ArtifactsListReturn> => {
      return this.transport.call({
        groupSegments: ["artifacts"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Upload a local artifact/file/directory to Console and optionally release it to Ravi Pages */
    publish: async (target: string, options?: {
      artifactVersion?: string;
      assetBase?: string;
      basePath?: string;
      console?: string;
      description?: string;
      entrypoint?: string;
      execute?: boolean;
      idempotencyKey?: string;
      name?: string;
      noActivate?: boolean;
      project?: string;
      reason?: string;
      replaceRelease?: boolean;
      route?: string;
      site?: string;
      slug?: string;
      uploadSession?: string;
      visibility?: string;
    }): Promise<ArtifactsPublishReturn> => {
      return this.transport.call({
        groupSegments: ["artifacts"],
        command: "publish",
        body: { target, ...(options ?? {}) },
      });
    },
    release: {
      /** Activate an existing Pages release for a local artifact */
      activate: async (id: string, options?: {
        console?: string;
        execute?: boolean;
        release?: string;
        site?: string;
        version?: string;
      }): Promise<ArtifactsReleaseActivateReturn> => {
        return this.transport.call({
          groupSegments: ["artifacts","release"],
          command: "activate",
          body: { id, ...(options ?? {}) },
        });
      }
    },
    /** Restore current artifact content from an immutable version */
    restore: async (id: string, options?: {
      message?: string;
      version?: string;
    }): Promise<ArtifactsRestoreReturn> => {
      return this.transport.call({
        groupSegments: ["artifacts"],
        command: "restore",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Show artifact details, links and events */
    show: async (id: string): Promise<ArtifactsShowReturn> => {
      return this.transport.call({
        groupSegments: ["artifacts"],
        command: "show",
        body: { id },
      });
    },
    /** Create an immutable version snapshot for an artifact */
    snapshot: async (id: string, options?: {
      label?: string;
      manifest?: string;
      message?: string;
      metadata?: string;
      source?: string;
      status?: string;
    }): Promise<ArtifactsSnapshotReturn> => {
      return this.transport.call({
        groupSegments: ["artifacts"],
        command: "snapshot",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Edit artifact metadata and high-level fields */
    update: async (id: string, options?: {
      command?: string;
      costUsd?: string;
      durationMs?: string;
      input?: string;
      inputTokens?: string;
      lineage?: string;
      message?: string;
      metadata?: string;
      metrics?: string;
      mime?: string;
      model?: string;
      output?: string;
      outputTokens?: string;
      path?: string;
      prompt?: string;
      provider?: string;
      session?: string;
      status?: string;
      summary?: string;
      tags?: string;
      task?: string;
      title?: string;
      totalTokens?: string;
      uri?: string;
    }): Promise<ArtifactsUpdateReturn> => {
      return this.transport.call({
        groupSegments: ["artifacts"],
        command: "update",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Show one immutable artifact version */
    version: async (id: string, options?: {
      version?: string;
    }): Promise<ArtifactsVersionReturn> => {
      return this.transport.call({
        groupSegments: ["artifacts"],
        command: "version",
        body: { id, ...(options ?? {}) },
      });
    },
    /** List immutable versions for an artifact */
    versions: async (id: string): Promise<ArtifactsVersionsReturn> => {
      return this.transport.call({
        groupSegments: ["artifacts"],
        command: "versions",
        body: { id },
      });
    }
  };

  readonly audio = {
    /** Return generated TTS audio bytes */
    blob: async (id: string): Promise<AudioBlobReturn> => {
      return this.transport.call({
        groupSegments: ["audio"],
        command: "blob",
        body: { id },
        binary: true,
      });
    },
    /** Generate speech from text using ElevenLabs TTS */
    generate: async (text?: string, options?: {
      caption?: string;
      execute?: boolean;
      format?: string;
      lang?: string;
      model?: string;
      output?: string;
      send?: boolean;
      speed?: string;
      textFile?: string;
      voice?: string;
    }): Promise<AudioGenerateReturn> => {
      return this.transport.call({
        groupSegments: ["audio"],
        command: "generate",
        body: { text, ...(options ?? {}) },
      });
    },
    /** List generated ravi.tts playback items waiting for extension playback */
    pending: async (options?: {
      agent?: string;
      chat?: string;
      clientId?: string;
      fields?: string;
      id?: string;
      includeFailed?: boolean;
      limit?: string;
      requestId?: string;
      session?: string;
      sessionKey?: string;
      since?: string;
    }): Promise<AudioPendingReturn> => {
      return this.transport.call({
        groupSegments: ["audio"],
        command: "pending",
        body: { ...(options ?? {}) },
      });
    },
    /** Publish a ravi.tts request for ElevenLabs generation and extension playback */
    tts: async (text: string, options?: {
      account?: string;
      agent?: string;
      channel?: string;
      chat?: string;
      clientId?: string;
      elevenlabs?: string;
      execute?: boolean;
      format?: string;
      id?: string;
      lang?: string;
      model?: string;
      noAutoplay?: boolean;
      session?: string;
      sessionKey?: string;
      speed?: string;
      voice?: string;
      voiceSettings?: string;
    }): Promise<AudioTtsReturn> => {
      return this.transport.call({
        groupSegments: ["audio"],
        command: "tts",
        body: { text, ...(options ?? {}) },
      });
    },
    /** List available ElevenLabs voices for picker UIs */
    voices: async (options?: {
      category?: string;
      fields?: string;
      limit?: string;
      search?: string;
      voiceType?: string;
    }): Promise<AudioVoicesReturn> => {
      return this.transport.call({
        groupSegments: ["audio"],
        command: "voices",
        body: { ...(options ?? {}) },
      });
    }
  };

  readonly authority = {
    /** Compare what each person active here can do today with what the authority document would give them (read-only) */
    parity: async (options?: {
      days?: string;
    }): Promise<AuthorityParityReturn> => {
      return this.transport.call({
        groupSegments: ["authority"],
        command: "parity",
        body: { ...(options ?? {}) },
      });
    },
    /** Show whether the daemon holds a valid authority document and how its reads go */
    status: async (): Promise<AuthorityStatusReturn> => {
      return this.transport.call({
        groupSegments: ["authority"],
        command: "status",
        body: {},
      });
    }
  };

  readonly bases = {
    /** Group and aggregate rows on the server (direct readers) */
    aggregate: async (base: string, options?: {
      agg?: string[];
      console?: string;
      filter?: string;
      groupBy?: string;
      project?: string;
    }): Promise<BasesAggregateReturn> => {
      return this.transport.call({
        groupSegments: ["bases"],
        command: "aggregate",
        body: { base, ...(options ?? {}) },
      });
    },
    /** Archive a base (read-only, hidden from lists) */
    archive: async (base: string, options?: {
      console?: string;
      execute?: boolean;
      expectedVersion?: string;
      project?: string;
    }): Promise<BasesArchiveReturn> => {
      return this.transport.call({
        groupSegments: ["bases"],
        command: "archive",
        body: { base, ...(options ?? {}) },
      });
    },
    charts: {
      /** Archive a chart */
      archive: async (base: string, chart: string, options?: {
        console?: string;
        execute?: boolean;
        expectedVersion?: string;
        project?: string;
      }): Promise<BasesChartsArchiveReturn> => {
        return this.transport.call({
          groupSegments: ["bases","charts"],
          command: "archive",
          body: { base, chart, ...(options ?? {}) },
        });
      },
      /** Create a chart on a view from a Vega-Lite subset spec */
      create: async (base: string, options?: {
        console?: string;
        idempotencyKey?: string;
        name?: string;
        project?: string;
        spec?: string;
        view?: string;
      }): Promise<BasesChartsCreateReturn> => {
        return this.transport.call({
          groupSegments: ["bases","charts"],
          command: "create",
          body: { base, ...(options ?? {}) },
        });
      },
      /** Fetch the aggregated data of a chart */
      data: async (base: string, chart: string, options?: {
        console?: string;
        project?: string;
      }): Promise<BasesChartsDataReturn> => {
        return this.transport.call({
          groupSegments: ["bases","charts"],
          command: "data",
          body: { base, chart, ...(options ?? {}) },
        });
      },
      /** List the charts you can read on a base */
      list: async (base: string, options?: {
        console?: string;
        fields?: string;
        limit?: string;
        offset?: string;
        project?: string;
      }): Promise<BasesChartsListReturn> => {
        return this.transport.call({
          groupSegments: ["bases","charts"],
          command: "list",
          body: { base, ...(options ?? {}) },
        });
      },
      /** Show a chart spec */
      show: async (base: string, chart: string, options?: {
        console?: string;
        project?: string;
      }): Promise<BasesChartsShowReturn> => {
        return this.transport.call({
          groupSegments: ["bases","charts"],
          command: "show",
          body: { base, chart, ...(options ?? {}) },
        });
      },
      /** Update a chart from a partial JSON spec */
      update: async (base: string, chart: string, options?: {
        console?: string;
        expectedVersion?: string;
        name?: string;
        project?: string;
        spec?: string;
      }): Promise<BasesChartsUpdateReturn> => {
        return this.transport.call({
          groupSegments: ["bases","charts"],
          command: "update",
          body: { base, chart, ...(options ?? {}) },
        });
      }
    },
    /** Create a base, optionally with an initial schema */
    create: async (name: string, options?: {
      console?: string;
      description?: string;
      icon?: string;
      idempotencyKey?: string;
      project?: string;
      schema?: string;
      slug?: string;
      timezone?: string;
    }): Promise<BasesCreateReturn> => {
      return this.transport.call({
        groupSegments: ["bases"],
        command: "create",
        body: { name, ...(options ?? {}) },
      });
    },
    /** List the bases of a Console project */
    list: async (options?: {
      console?: string;
      fields?: string;
      includeArchived?: boolean;
      limit?: string;
      offset?: string;
      project?: string;
    }): Promise<BasesListReturn> => {
      return this.transport.call({
        groupSegments: ["bases"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    props: {
      /** Add a property to a base */
      add: async (base: string, name: string, options?: {
        agent?: string;
        approvers?: string;
        config?: string;
        console?: string;
        description?: string;
        expectedSchemaVersion?: string;
        idempotencyKey?: string;
        inputs?: string;
        instructions?: string;
        key?: string;
        options?: string;
        output?: string;
        position?: string;
        project?: string;
        required?: boolean;
        resetOn?: string;
        type?: string;
      }): Promise<BasesPropsAddReturn> => {
        return this.transport.call({
          groupSegments: ["bases","props"],
          command: "add",
          body: { base, name, ...(options ?? {}) },
        });
      },
      /** Soft-delete a property; reports dependents unless --execute */
      delete: async (base: string, prop: string, options?: {
        console?: string;
        execute?: boolean;
        expectedSchemaVersion?: string;
        project?: string;
      }): Promise<BasesPropsDeleteReturn> => {
        return this.transport.call({
          groupSegments: ["bases","props"],
          command: "delete",
          body: { base, prop, ...(options ?? {}) },
        });
      },
      /** List the properties of a base */
      list: async (base: string, options?: {
        console?: string;
        fields?: string;
        includeDeleted?: boolean;
        limit?: string;
        offset?: string;
        project?: string;
      }): Promise<BasesPropsListReturn> => {
        return this.transport.call({
          groupSegments: ["bases","props"],
          command: "list",
          body: { base, ...(options ?? {}) },
        });
      },
      /** Restore a soft-deleted property while its key is free */
      restore: async (base: string, prop: string, options?: {
        console?: string;
        expectedSchemaVersion?: string;
        project?: string;
      }): Promise<BasesPropsRestoreReturn> => {
        return this.transport.call({
          groupSegments: ["bases","props"],
          command: "restore",
          body: { base, prop, ...(options ?? {}) },
        });
      },
      /** Update a property; type changes are dry-run unless --execute */
      update: async (base: string, prop: string, options?: {
        config?: string;
        console?: string;
        description?: string;
        execute?: boolean;
        expectedSchemaVersion?: string;
        key?: string;
        name?: string;
        options?: string;
        position?: string;
        project?: string;
        required?: string;
        type?: string;
      }): Promise<BasesPropsUpdateReturn> => {
        return this.transport.call({
          groupSegments: ["bases","props"],
          command: "update",
          body: { base, prop, ...(options ?? {}) },
        });
      }
    },
    /** Restore an archived base */
    restore: async (base: string, options?: {
      console?: string;
      execute?: boolean;
      expectedVersion?: string;
      project?: string;
    }): Promise<BasesRestoreReturn> => {
      return this.transport.call({
        groupSegments: ["bases"],
        command: "restore",
        body: { base, ...(options ?? {}) },
      });
    },
    rows: {
      /** Create a row (directly or through a view) */
      add: async (base: string, options?: {
        body?: string;
        bodyFile?: string;
        console?: string;
        idempotencyKey?: string;
        project?: string;
        set?: string[];
        values?: string;
        view?: string;
      }): Promise<BasesRowsAddReturn> => {
        return this.transport.call({
          groupSegments: ["bases","rows"],
          command: "add",
          body: { base, ...(options ?? {}) },
        });
      },
      /** Approve a row on an approval property (dry-run unless --execute) */
      approve: async (base: string, row: string, prop: string, options?: {
        console?: string;
        execute?: boolean;
        expectedVersion?: string;
        idempotencyKey?: string;
        note?: string;
        project?: string;
        view?: string;
      }): Promise<BasesRowsApproveReturn> => {
        return this.transport.call({
          groupSegments: ["bases","rows"],
          command: "approve",
          body: { base, row, prop, ...(options ?? {}) },
        });
      },
      /** Archive a row (restorable) */
      archive: async (base: string, row: string, options?: {
        console?: string;
        expectedVersion?: string;
        lastWriteWins?: boolean;
        project?: string;
        view?: string;
      }): Promise<BasesRowsArchiveReturn> => {
        return this.transport.call({
          groupSegments: ["bases","rows"],
          command: "archive",
          body: { base, row, ...(options ?? {}) },
        });
      },
      /** Export rows as CSV or JSON (follows every page) */
      export: async (base: string, options?: {
        console?: string;
        filter?: string;
        format?: string;
        includeBody?: boolean;
        maxRows?: string;
        out?: string;
        project?: string;
        sort?: string;
        view?: string;
      }): Promise<BasesRowsExportReturn> => {
        return this.transport.call({
          groupSegments: ["bases","rows"],
          command: "export",
          body: { base, ...(options ?? {}) },
        });
      },
      /** Store an agent column's value (or error) for the inputs you read */
      fill: async (base: string, row: string, prop: string, options?: {
        console?: string;
        error?: string;
        idempotencyKey?: string;
        inputsHash?: string;
        project?: string;
        value?: string;
      }): Promise<BasesRowsFillReturn> => {
        return this.transport.call({
          groupSegments: ["bases","rows"],
          command: "fill",
          body: { base, row, prop, ...(options ?? {}) },
        });
      },
      /** Read one row (with its body) */
      get: async (base: string, row: string, options?: {
        console?: string;
        includeArchived?: boolean;
        project?: string;
        view?: string;
      }): Promise<BasesRowsGetReturn> => {
        return this.transport.call({
          groupSegments: ["bases","rows"],
          command: "get",
          body: { base, row, ...(options ?? {}) },
        });
      },
      /** Show the ledger of a row (who changed what, when) */
      history: async (base: string, row: string, options?: {
        console?: string;
        cursor?: string;
        limit?: string;
        project?: string;
        view?: string;
      }): Promise<BasesRowsHistoryReturn> => {
        return this.transport.call({
          groupSegments: ["bases","rows"],
          command: "history",
          body: { base, row, ...(options ?? {}) },
        });
      },
      /** Import a CSV file as new rows in batches (dry-run unless --execute) */
      import: async (base: string, file: string, options?: {
        batch?: string;
        console?: string;
        execute?: boolean;
        map?: string[];
        project?: string;
      }): Promise<BasesRowsImportReturn> => {
        return this.transport.call({
          groupSegments: ["bases","rows"],
          command: "import",
          body: { base, file, ...(options ?? {}) },
        });
      },
      /** Hard-delete a row and its history (irreversible) */
      purge: async (base: string, row: string, options?: {
        console?: string;
        execute?: boolean;
        project?: string;
      }): Promise<BasesRowsPurgeReturn> => {
        return this.transport.call({
          groupSegments: ["bases","rows"],
          command: "purge",
          body: { base, row, ...(options ?? {}) },
        });
      },
      /** Query rows with the Query AST (directly or through a view) */
      query: async (base: string, options?: {
        all?: boolean;
        console?: string;
        cursor?: string;
        filter?: string;
        format?: string;
        includeArchived?: boolean;
        includeBody?: boolean;
        limit?: string;
        maxRows?: string;
        project?: string;
        sort?: string;
        view?: string;
      }): Promise<BasesRowsQueryReturn> => {
        return this.transport.call({
          groupSegments: ["bases","rows"],
          command: "query",
          body: { base, ...(options ?? {}) },
        });
      },
      /** Reject a row on an approval property (dry-run unless --execute) */
      reject: async (base: string, row: string, prop: string, options?: {
        console?: string;
        execute?: boolean;
        expectedVersion?: string;
        idempotencyKey?: string;
        note?: string;
        project?: string;
        view?: string;
      }): Promise<BasesRowsRejectReturn> => {
        return this.transport.call({
          groupSegments: ["bases","rows"],
          command: "reject",
          body: { base, row, prop, ...(options ?? {}) },
        });
      },
      /** Ask for a decision on an approval property (state pending) */
      requestApproval: async (base: string, row: string, prop: string, options?: {
        console?: string;
        expectedVersion?: string;
        idempotencyKey?: string;
        note?: string;
        project?: string;
        view?: string;
      }): Promise<BasesRowsRequestApprovalReturn> => {
        return this.transport.call({
          groupSegments: ["bases","rows"],
          command: "request-approval",
          body: { base, row, prop, ...(options ?? {}) },
        });
      },
      /** Ask the agent again for an agent column (state pending) */
      rerun: async (base: string, row: string, prop: string, options?: {
        console?: string;
        project?: string;
      }): Promise<BasesRowsRerunReturn> => {
        return this.transport.call({
          groupSegments: ["bases","rows"],
          command: "rerun",
          body: { base, row, prop, ...(options ?? {}) },
        });
      },
      /** Restore an archived row (direct writers) */
      restore: async (base: string, row: string, options?: {
        console?: string;
        expectedVersion?: string;
        lastWriteWins?: boolean;
        project?: string;
      }): Promise<BasesRowsRestoreReturn> => {
        return this.transport.call({
          groupSegments: ["bases","rows"],
          command: "restore",
          body: { base, row, ...(options ?? {}) },
        });
      },
      /** Patch a row; needs --expected-version or --last-write-wins */
      update: async (base: string, row: string, options?: {
        body?: string;
        bodyFile?: string;
        console?: string;
        expectedVersion?: string;
        idempotencyKey?: string;
        lastWriteWins?: boolean;
        project?: string;
        set?: string[];
        values?: string;
        view?: string;
      }): Promise<BasesRowsUpdateReturn> => {
        return this.transport.call({
          groupSegments: ["bases","rows"],
          command: "update",
          body: { base, row, ...(options ?? {}) },
        });
      }
    },
    /** Show a base: schema, views, and charts */
    show: async (base: string, options?: {
      console?: string;
      project?: string;
    }): Promise<BasesShowReturn> => {
      return this.transport.call({
        groupSegments: ["bases"],
        command: "show",
        body: { base, ...(options ?? {}) },
      });
    },
    /** Deliver this base's row events to this installation's inbox, optionally filtered and with a trigger */
    subscribe: async (base: string, options?: {
      agent?: string;
      console?: string;
      events?: string;
      message?: string;
      project?: string;
      props?: string;
      session?: string;
      trigger?: boolean;
      view?: string;
    }): Promise<BasesSubscribeReturn> => {
      return this.transport.call({
        groupSegments: ["bases"],
        command: "subscribe",
        body: { base, ...(options ?? {}) },
      });
    },
    /** List row-event subscriptions of a base */
    subscriptions: async (base: string, options?: {
      console?: string;
      project?: string;
    }): Promise<BasesSubscriptionsReturn> => {
      return this.transport.call({
        groupSegments: ["bases"],
        command: "subscriptions",
        body: { base, ...(options ?? {}) },
      });
    },
    /** Stop delivering this base's row events to an installation */
    unsubscribe: async (base: string, subscription: string, options?: {
      console?: string;
      project?: string;
    }): Promise<BasesUnsubscribeReturn> => {
      return this.transport.call({
        groupSegments: ["bases"],
        command: "unsubscribe",
        body: { base, subscription, ...(options ?? {}) },
      });
    },
    /** Update base metadata (name, slug, description, icon, timezone) */
    update: async (base: string, options?: {
      console?: string;
      description?: string;
      expectedVersion?: string;
      icon?: string;
      name?: string;
      project?: string;
      slug?: string;
      timezone?: string;
    }): Promise<BasesUpdateReturn> => {
      return this.transport.call({
        groupSegments: ["bases"],
        command: "update",
        body: { base, ...(options ?? {}) },
      });
    },
    views: {
      /** Archive a view (Pages and charts using it stop working) */
      archive: async (base: string, view: string, options?: {
        console?: string;
        execute?: boolean;
        expectedVersion?: string;
        project?: string;
      }): Promise<BasesViewsArchiveReturn> => {
        return this.transport.call({
          groupSegments: ["bases","views"],
          command: "archive",
          body: { base, view, ...(options ?? {}) },
        });
      },
      /** Bind a Library widget to a board, list, gallery or calendar view (layout.widget), or none to unbind */
      bind: async (base: string, view: string, widget: string, options?: {
        console?: string;
        field?: string[];
        project?: string;
        variant?: string;
      }): Promise<BasesViewsBindReturn> => {
        return this.transport.call({
          groupSegments: ["bases","views"],
          command: "bind",
          body: { base, view, widget, ...(options ?? {}) },
        });
      },
      /** Create a view from a JSON spec (columns, query, layout, access) */
      create: async (base: string, options?: {
        console?: string;
        idempotencyKey?: string;
        name?: string;
        project?: string;
        spec?: string;
      }): Promise<BasesViewsCreateReturn> => {
        return this.transport.call({
          groupSegments: ["bases","views"],
          command: "create",
          body: { base, ...(options ?? {}) },
        });
      },
      /** List the views you can use on a base */
      list: async (base: string, options?: {
        console?: string;
        fields?: string;
        limit?: string;
        offset?: string;
        project?: string;
      }): Promise<BasesViewsListReturn> => {
        return this.transport.call({
          groupSegments: ["bases","views"],
          command: "list",
          body: { base, ...(options ?? {}) },
        });
      },
      /** Query rows through a view (its filter and columns apply) */
      query: async (base: string, view: string, options?: {
        all?: boolean;
        console?: string;
        cursor?: string;
        filter?: string;
        format?: string;
        includeBody?: boolean;
        limit?: string;
        maxRows?: string;
        project?: string;
        sort?: string;
      }): Promise<BasesViewsQueryReturn> => {
        return this.transport.call({
          groupSegments: ["bases","views"],
          command: "query",
          body: { base, view, ...(options ?? {}) },
        });
      },
      /** Give a Ravi Pages site (every route of its host) read, and optionally write, access to a view */
      share: async (base: string, view: string, options?: {
        archive?: boolean;
        console?: string;
        create?: boolean;
        execute?: boolean;
        project?: string;
        site?: string;
        write?: string;
        writeOnly?: boolean;
      }): Promise<BasesViewsShareReturn> => {
        return this.transport.call({
          groupSegments: ["bases","views"],
          command: "share",
          body: { base, view, ...(options ?? {}) },
        });
      },
      /** Describe a view: columns, layout, your capabilities (and policy for managers) */
      show: async (base: string, view: string, options?: {
        console?: string;
        project?: string;
      }): Promise<BasesViewsShowReturn> => {
        return this.transport.call({
          groupSegments: ["bases","views"],
          command: "show",
          body: { base, view, ...(options ?? {}) },
        });
      },
      /** Update a view from a partial JSON spec */
      update: async (base: string, view: string, options?: {
        console?: string;
        expectedVersion?: string;
        name?: string;
        project?: string;
        spec?: string;
      }): Promise<BasesViewsUpdateReturn> => {
        return this.transport.call({
          groupSegments: ["bases","views"],
          command: "update",
          body: { base, view, ...(options ?? {}) },
        });
      }
    }
  };

  readonly bridge = {
    /** Pin the Console authority for a managed installation from a JSON file. From a turn it asks the installation owner, who approves on their channel; from the operator's terminal it applies */
    enroll: async (file: string, options?: {
      execute?: boolean;
    }): Promise<BridgeEnrollReturn> => {
      return this.transport.call({
        groupSegments: ["bridge"],
        command: "enroll",
        body: { file, ...(options ?? {}) },
      });
    },
    /** Create a local bridge identity and print only its public enrollment material. From a turn, creating it asks the installation owner; an existing identity is only read, never replaced */
    init: async (options?: {
      execute?: boolean;
    }): Promise<BridgeInitReturn> => {
      return this.transport.call({
        groupSegments: ["bridge"],
        command: "init",
        body: { ...(options ?? {}) },
      });
    },
    /** Disable an enrollment and expire its active human contexts. From a turn it asks the installation owner, who approves on their channel; from the operator's terminal it applies */
    revoke: async (id: string, options?: {
      execute?: boolean;
    }): Promise<BridgeRevokeReturn> => {
      return this.transport.call({
        groupSegments: ["bridge"],
        command: "revoke",
        body: { id, ...(options ?? {}) },
      });
    }
  };

  readonly bridges = {
    /** Create a Ravi MCP bridge URL for a Console project */
    create: async (options?: {
      allow?: string;
      console?: string;
      description?: string;
      name?: string;
      project?: string;
      session?: string;
    }): Promise<BridgesCreateReturn> => {
      return this.transport.call({
        groupSegments: ["bridges"],
        command: "create",
        body: { ...(options ?? {}) },
      });
    },
    /** List Ravi MCP bridges for a Console project */
    list: async (options?: {
      console?: string;
      fields?: string;
      limit?: string;
      offset?: string;
      project?: string;
    }): Promise<BridgesListReturn> => {
      return this.transport.call({
        groupSegments: ["bridges"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Revoke a Ravi MCP bridge and its client tokens */
    revoke: async (id: string, options?: {
      console?: string;
      execute?: boolean;
      yes?: boolean;
    }): Promise<BridgesRevokeReturn> => {
      return this.transport.call({
        groupSegments: ["bridges"],
        command: "revoke",
        body: { id, ...(options ?? {}) },
      });
    }
  };

  readonly bug = {
    /** Append sanitized follow-up evidence or a comment to an existing Console bug report (dry-run by default; requires --execute) */
    comment: async (id: string, options?: {
      console?: string;
      dossierFile?: string;
      dossierJson?: string;
      evidenceFile?: string;
      execute?: boolean;
      idempotencyKey?: string;
      text?: string;
    }): Promise<BugCommentReturn> => {
      return this.transport.call({
        groupSegments: ["bug"],
        command: "comment",
        body: { id, ...(options ?? {}) },
      });
    },
    /** List your Console bug reports */
    list: async (options?: {
      console?: string;
      fields?: string;
      limit?: string;
      offset?: string;
    }): Promise<BugListReturn> => {
      return this.transport.call({
        groupSegments: ["bug"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Collect a sanitized bug dossier and submit it to Console (dry-run by default; requires --execute) */
    report: async (options?: {
      console?: string;
      dossierFile?: string;
      dossierJson?: string;
      execute?: boolean;
      severity?: string;
      summary?: string;
      surface?: string;
      title?: string;
    }): Promise<BugReportReturn> => {
      return this.transport.call({
        groupSegments: ["bug"],
        command: "report",
        body: { ...(options ?? {}) },
      });
    },
    /** Show one of your Console bug reports */
    status: async (id: string, options?: {
      console?: string;
    }): Promise<BugStatusReturn> => {
      return this.transport.call({
        groupSegments: ["bug"],
        command: "status",
        body: { id, ...(options ?? {}) },
      });
    }
  };

  readonly calendars = {
    /** Return free/busy availability in a bounded time window */
    availability: async (options?: {
      calendar?: string;
      fields?: string;
      from?: string;
      limit?: string;
      to?: string;
    }): Promise<CalendarsAvailabilityReturn> => {
      return this.transport.call({
        groupSegments: ["calendars"],
        command: "availability",
        body: { ...(options ?? {}) },
      });
    },
    /** Create or update a local calendar projection */
    create: async (options?: {
      account?: string;
      color?: string;
      default?: boolean;
      description?: string;
      name?: string;
      owner?: string;
      providerCalendarId?: string;
      role?: string;
      timezone?: string;
      visibility?: string;
    }): Promise<CalendarsCreateReturn> => {
      return this.transport.call({
        groupSegments: ["calendars"],
        command: "create",
        body: { ...(options ?? {}) },
      });
    },
    /** Disable a local calendar projection */
    disable: async (calendar: string): Promise<CalendarsDisableReturn> => {
      return this.transport.call({
        groupSegments: ["calendars"],
        command: "disable",
        body: { calendar },
      });
    },
    events: {
      /** Cancel a local calendar event */
      cancel: async (event: string, options?: {
        execute?: boolean;
        idempotencyKey?: string;
      }): Promise<CalendarsEventsCancelReturn> => {
        return this.transport.call({
          groupSegments: ["calendars","events"],
          command: "cancel",
          body: { event, ...(options ?? {}) },
        });
      },
      /** Create a local calendar event and local outbox row */
      create: async (options?: {
        attendee?: string;
        calendar?: string;
        description?: string;
        end?: string;
        idempotencyKey?: string;
        location?: string;
        start?: string;
        timezone?: string;
        title?: string;
      }): Promise<CalendarsEventsCreateReturn> => {
        return this.transport.call({
          groupSegments: ["calendars","events"],
          command: "create",
          body: { ...(options ?? {}) },
        });
      },
      /** List local calendar events in a bounded time window */
      list: async (options?: {
        calendar?: string;
        fields?: string;
        from?: string;
        includeCancelled?: boolean;
        limit?: string;
        offset?: string;
        query?: string;
        status?: string;
        to?: string;
      }): Promise<CalendarsEventsListReturn> => {
        return this.transport.call({
          groupSegments: ["calendars","events"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Read one local calendar event */
      read: async (event: string): Promise<CalendarsEventsReadReturn> => {
        return this.transport.call({
          groupSegments: ["calendars","events"],
          command: "read",
          body: { event },
        });
      },
      /** Record an attendee response and enqueue provider delivery */
      respond: async (event: string, options?: {
        attendeeAgent?: string;
        attendeeEmail?: string;
        execute?: boolean;
        idempotencyKey?: string;
        status?: string;
      }): Promise<CalendarsEventsRespondReturn> => {
        return this.transport.call({
          groupSegments: ["calendars","events"],
          command: "respond",
          body: { event, ...(options ?? {}) },
        });
      },
      /** Update a local calendar event and enqueue provider delivery */
      update: async (event: string, options?: {
        busy?: string;
        description?: string;
        end?: string;
        idempotencyKey?: string;
        location?: string;
        start?: string;
        status?: string;
        title?: string;
        visibility?: string;
      }): Promise<CalendarsEventsUpdateReturn> => {
        return this.transport.call({
          groupSegments: ["calendars","events"],
          command: "update",
          body: { event, ...(options ?? {}) },
        });
      }
    },
    /** List local calendars visible to the current requester */
    list: async (options?: {
      account?: string;
      fields?: string;
      limit?: string;
      offset?: string;
      status?: string;
    }): Promise<CalendarsListReturn> => {
      return this.transport.call({
        groupSegments: ["calendars"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Grant a calendar relation to an agent/contact/system subject */
    share: async (calendar: string, options?: {
      execute?: boolean;
      expiresAt?: string;
      relation?: string;
      with?: string;
    }): Promise<CalendarsShareReturn> => {
      return this.transport.call({
        groupSegments: ["calendars"],
        command: "share",
        body: { calendar, ...(options ?? {}) },
      });
    },
    /** Show a local calendar */
    show: async (calendar: string, options?: {
      members?: boolean;
    }): Promise<CalendarsShowReturn> => {
      return this.transport.call({
        groupSegments: ["calendars"],
        command: "show",
        body: { calendar, ...(options ?? {}) },
      });
    }
  };

  readonly channels = {
    backend: {
      /** Accept one idempotent external channel message into a local agent session */
      ingress: async (agentId: string, request: {
  agentId: string;
  channelInstanceId: string;
  content: Array<({
    text: string;
    type: "text";
  }) | ({
    artifactId: string;
    mediaType?: string;
    name?: string;
    sizeBytes?: number;
    type: "artifact";
  })>;
  external: {
    channelKind: string;
    connectionId: string;
    conversationId: string;
    messageId: string;
    senderId: string;
  };
  idempotencyKey: string;
  localActorId: string;
  protocol: "ravi.channel.backend";
  receivedAt: string;
  requestId: string;
  schemaVersion: 1;
}): Promise<ChannelsBackendIngressReturn> => {
        return this.transport.call({
          groupSegments: ["channels","backend"],
          command: "ingress",
          body: { agentId, request },
        });
      },
      runtime: {
        /** Idempotently request interruption of an accepted channel turn */
        interrupt: async (agentId: string, request: {
  binding: {
    agentId: string;
    channelInstanceId: string;
    chatId: string;
    messageId: string;
    sessionId: string;
    turnId: string;
  };
  idempotencyKey: string;
  protocol: "ravi.channel.runtime-events";
  requestId: string;
  requestedAt: string;
  schemaVersion: 1;
}): Promise<ChannelsBackendRuntimeInterruptReturn> => {
          return this.transport.call({
            groupSegments: ["channels","backend","runtime"],
            command: "interrupt",
            body: { agentId, request },
          });
        },
        /** Read the provider-neutral state of an accepted channel turn */
        readback: async (agentId: string, request: {
  binding: {
    agentId: string;
    channelInstanceId: string;
    chatId: string;
    messageId: string;
    sessionId: string;
    turnId: string;
  };
  protocol: "ravi.channel.runtime-events";
  requestId: string;
  schemaVersion: 1;
}): Promise<ChannelsBackendRuntimeReadbackReturn> => {
          return this.transport.call({
            groupSegments: ["channels","backend","runtime"],
            command: "readback",
            body: { agentId, request },
          });
        }
      }
    },
    /** Create or update a native channel config */
    create: async (name: string, options?: {
      credentialConnection?: string;
      execute?: boolean;
      force?: boolean;
      mode?: string;
      provider?: string;
    }): Promise<ChannelsCreateReturn> => {
      return this.transport.call({
        groupSegments: ["channels"],
        command: "create",
        body: { name, ...(options ?? {}) },
      });
    },
    /** List configured native channels */
    list: async (options?: {
      fields?: string;
      limit?: string;
      offset?: string;
      provider?: string;
    }): Promise<ChannelsListReturn> => {
      return this.transport.call({
        groupSegments: ["channels"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Start channel runner infrastructure and print foreground status */
    probe: async (): Promise<ChannelsProbeReturn> => {
      return this.transport.call({
        groupSegments: ["channels"],
        command: "probe",
        body: {},
      });
    },
    /** Restart the channel runner */
    restart: async (options?: {
      build?: boolean;
    }): Promise<ChannelsRestartReturn> => {
      return this.transport.call({
        groupSegments: ["channels"],
        command: "restart",
        body: { ...(options ?? {}) },
      });
    },
    /** Set a native channel config property */
    set: async (name: string, key: string, value: string, options?: {
      execute?: boolean;
      force?: boolean;
    }): Promise<ChannelsSetReturn> => {
      return this.transport.call({
        groupSegments: ["channels"],
        command: "set",
        body: { name, key, value, ...(options ?? {}) },
      });
    },
    /** Compare what the native path and the reference path each saw for a channel in shadow mode */
    shadowReport: async (name: string, options?: {
      minGroups?: string;
      minMessages?: string;
      since?: string;
    }): Promise<ChannelsShadowReportReturn> => {
      return this.transport.call({
        groupSegments: ["channels"],
        command: "shadow-report",
        body: { name, ...(options ?? {}) },
      });
    },
    /** Show one configured native channel */
    show: async (name: string): Promise<ChannelsShowReturn> => {
      return this.transport.call({
        groupSegments: ["channels"],
        command: "show",
        body: { name },
      });
    },
    /** Start the channel runner via PM2 */
    start: async (options?: {
      build?: boolean;
    }): Promise<ChannelsStartReturn> => {
      return this.transport.call({
        groupSegments: ["channels"],
        command: "start",
        body: { ...(options ?? {}) },
      });
    },
    /** Show channel runner status */
    status: async (): Promise<ChannelsStatusReturn> => {
      return this.transport.call({
        groupSegments: ["channels"],
        command: "status",
        body: {},
      });
    },
    /** Stop the channel runner */
    stop: async (): Promise<ChannelsStopReturn> => {
      return this.transport.call({
        groupSegments: ["channels"],
        command: "stop",
        body: {},
      });
    }
  };

  readonly chats = {
    /** Backfill message provider timestamps from raw provenance */
    backfillProviderTimestamps: async (options?: {
      apply?: boolean;
      dryRun?: boolean;
      limit?: string;
    }): Promise<ChatsBackfillProviderTimestampsReturn> => {
      return this.transport.call({
        groupSegments: ["chats"],
        command: "backfill-provider-timestamps",
        body: { ...(options ?? {}) },
      });
    },
    /** Ensure one canonical direct chat between an actor and an agent */
    ensure: async (actorId: string, agentId: string, clientRequestId: string): Promise<ChatsEnsureReturn> => {
      return this.transport.call({
        groupSegments: ["chats"],
        command: "ensure",
        body: { actorId, agentId, clientRequestId },
      });
    },
    /** List recent canonical chats */
    list: async (options?: {
      agent?: string;
      channel?: string;
      contact?: string;
      fields?: string;
      includeRaw?: boolean;
      instance?: string;
      limit?: string;
      offset?: string;
      query?: string;
      type?: string;
    }): Promise<ChatsListReturn> => {
      return this.transport.call({
        groupSegments: ["chats"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    lists: {
      /** Add a chat to a reading list */
      add: async (list: string, chat: string, options?: {
        channel?: string;
        includeRaw?: boolean;
        instance?: string;
        owner?: string;
        priority?: string;
        reason?: string;
      }): Promise<ChatsListsAddReturn> => {
        return this.transport.call({
          groupSegments: ["chats","lists"],
          command: "add",
          body: { list, chat, ...(options ?? {}) },
        });
      },
      /** Create or restore a chat reading list */
      create: async (name: string, options?: {
        description?: string;
        mode?: string;
        owner?: string;
        visibility?: string;
      }): Promise<ChatsListsCreateReturn> => {
        return this.transport.call({
          groupSegments: ["chats","lists"],
          command: "create",
          body: { name, ...(options ?? {}) },
        });
      },
      /** Read what changed in a chat since this list reader cursor */
      delta: async (list: string, chat: string, options?: {
        channel?: string;
        includeRaw?: boolean;
        instance?: string;
        limit?: string;
        markRead?: boolean;
        owner?: string;
        reader?: string;
      }): Promise<ChatsListsDeltaReturn> => {
        return this.transport.call({
          groupSegments: ["chats","lists"],
          command: "delta",
          body: { list, chat, ...(options ?? {}) },
        });
      },
      /** List chat reading lists */
      list: async (options?: {
        fields?: string;
        includeArchived?: boolean;
        limit?: string;
        offset?: string;
        owner?: string;
      }): Promise<ChatsListsListReturn> => {
        return this.transport.call({
          groupSegments: ["chats","lists"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Explicitly advance one reading-list cursor */
      markRead: async (list: string, chat: string, options?: {
        channel?: string;
        includeRaw?: boolean;
        instance?: string;
        message?: string;
        owner?: string;
        reader?: string;
        reason?: string;
      }): Promise<ChatsListsMarkReadReturn> => {
        return this.transport.call({
          groupSegments: ["chats","lists"],
          command: "mark-read",
          body: { list, chat, ...(options ?? {}) },
        });
      },
      /** List chats in a reading list with unread counts */
      members: async (list: string, options?: {
        fields?: string;
        includeRaw?: boolean;
        limit?: string;
        offset?: string;
        owner?: string;
        reader?: string;
      }): Promise<ChatsListsMembersReturn> => {
        return this.transport.call({
          groupSegments: ["chats","lists"],
          command: "members",
          body: { list, ...(options ?? {}) },
        });
      },
      /** Validate a dynamic selector and preview membership diff without writes */
      preview: async (listId: string, options?: {
        owner?: string;
      }): Promise<ChatsListsPreviewReturn> => {
        return this.transport.call({
          groupSegments: ["chats","lists"],
          command: "preview",
          body: { listId, ...(options ?? {}) },
        });
      },
      /** Materialize dynamic reading-list selector membership */
      recompute: async (listId: string, options?: {
        owner?: string;
      }): Promise<ChatsListsRecomputeReturn> => {
        return this.transport.call({
          groupSegments: ["chats","lists"],
          command: "recompute",
          body: { listId, ...(options ?? {}) },
        });
      },
      /** Remove a chat from a reading list without deleting cursor history */
      remove: async (list: string, chat: string, options?: {
        channel?: string;
        instance?: string;
        owner?: string;
      }): Promise<ChatsListsRemoveReturn> => {
        return this.transport.call({
          groupSegments: ["chats","lists"],
          command: "remove",
          body: { list, chat, ...(options ?? {}) },
        });
      },
      /** Show one reading list and explain whether its selector is safe */
      show: async (listId: string, options?: {
        owner?: string;
      }): Promise<ChatsListsShowReturn> => {
        return this.transport.call({
          groupSegments: ["chats","lists"],
          command: "show",
          body: { listId, ...(options ?? {}) },
        });
      }
    },
    messages: {
      /** Create one idempotent actor-authored message in a canonical chat */
      create: async (chatId: string, actorId: string, clientMessageId: string, content: string): Promise<ChatsMessagesCreateReturn> => {
        return this.transport.call({
          groupSegments: ["chats","messages"],
          command: "create",
          body: { chatId, actorId, clientMessageId, content },
        });
      }
    },
    /** Read messages from one chat */
    read: async (chat: string, options?: {
      channel?: string;
      includeRaw?: boolean;
      instance?: string;
      limit?: string;
      offset?: string;
      order?: string;
      type?: string;
    }): Promise<ChatsReadReturn> => {
      return this.transport.call({
        groupSegments: ["chats"],
        command: "read",
        body: { chat, ...(options ?? {}) },
      });
    }
  };

  readonly cloud = {
    agents: {
      /** Approve a cloud agent's capability manifest (owner or admin). Requires --execute. */
      approve: async (agent: string, options?: {
        execute?: boolean;
        project?: string;
      }): Promise<CloudAgentsApproveReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","agents"],
          command: "approve",
          body: { agent, ...(options ?? {}) },
        });
      },
      /** Archive a cloud agent (no new runs; past runs stay readable) */
      archive: async (agent: string, options?: {
        project?: string;
      }): Promise<CloudAgentsArchiveReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","agents"],
          command: "archive",
          body: { agent, ...(options ?? {}) },
        });
      },
      /** Set a cloud agent's monthly cap in US$ (or none). Requires --execute when raising it. */
      cap: async (agent: string, usd: string, options?: {
        execute?: boolean;
        project?: string;
      }): Promise<CloudAgentsCapReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","agents"],
          command: "cap",
          body: { agent, usd, ...(options ?? {}) },
        });
      },
      /** Deploy a Library agent to the cloud for a project. Requires --execute. */
      deploy: async (agent: string, options?: {
        execute?: boolean;
        project?: string;
        version?: string;
      }): Promise<CloudAgentsDeployReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","agents"],
          command: "deploy",
          body: { agent, ...(options ?? {}) },
        });
      },
      /** List the cloud agents of a Console project */
      list: async (options?: {
        limit?: string;
        offset?: string;
        project?: string;
      }): Promise<CloudAgentsListReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","agents"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Archive a cloud agent's memory stores (its runs start with empty memory). Requires --execute. */
      memoryReset: async (agent: string, options?: {
        execute?: boolean;
        project?: string;
      }): Promise<CloudAgentsMemoryResetReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","agents"],
          command: "memory-reset",
          body: { agent, ...(options ?? {}) },
        });
      },
      /** Show one cloud agent (id, Library slug or name) */
      show: async (agent: string, options?: {
        project?: string;
      }): Promise<CloudAgentsShowReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","agents"],
          command: "show",
          body: { agent, ...(options ?? {}) },
        });
      }
    },
    catalog: {
      /** Install a catalog agent in a project. Requires --execute. */
      install: async (entry: string, options?: {
        execute?: boolean;
        project?: string;
      }): Promise<CloudCatalogInstallReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","catalog"],
          command: "install",
          body: { entry, ...(options ?? {}) },
        });
      },
      /** List the catalog's agents and packs */
      list: async (options?: {
        limit?: string;
        offset?: string;
        sector?: string;
      }): Promise<CloudCatalogListReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","catalog"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      packs: {
        /** Install every agent of a catalog pack in a project. Requires --execute. */
        install: async (pack: string, options?: {
          execute?: boolean;
          project?: string;
        }): Promise<CloudCatalogPacksInstallReturn> => {
          return this.transport.call({
            groupSegments: ["cloud","catalog","packs"],
            command: "install",
            body: { pack, ...(options ?? {}) },
          });
        }
      }
    },
    credits: {
      /** Show the credits balance, this month's spend and the latest entries */
      show: async (): Promise<CloudCreditsShowReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","credits"],
          command: "show",
          body: {},
        });
      },
      /** Add Ravi credits with a Pix charge (prints the link and code). Requires --execute. */
      topup: async (amount: string, options?: {
        execute?: boolean;
      }): Promise<CloudCreditsTopupReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","credits"],
          command: "topup",
          body: { amount, ...(options ?? {}) },
        });
      }
    },
    key: {
      /** Remove the organization's cloud agents key (runs stop starting) */
      remove: async (): Promise<CloudKeyRemoveReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","key"],
          command: "remove",
          body: {},
        });
      },
      /** Show whether the organization has a cloud agents key, and this month's cost */
      status: async (): Promise<CloudKeyStatusReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","key"],
          command: "status",
          body: {},
        });
      }
    },
    projects: {
      /** Create a project in Console */
      create: async (slug: string, options?: {
        console?: string;
        defaultPageSite?: string | true;
        description?: string;
        execute?: boolean;
        name?: string;
        visibility?: string;
      }): Promise<CloudProjectsCreateReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","projects"],
          command: "create",
          body: { slug, ...(options ?? {}) },
        });
      },
      /** List the organization's projects in Console */
      list: async (options?: {
        console?: string;
        fields?: string;
        limit?: string;
        offset?: string;
      }): Promise<CloudProjectsListReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","projects"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      }
    },
    runs: {
      /** Answer a question a cloud run asked its person (only that person can). Requires --execute. */
      answer: async (run: string, question: string, text: string, options?: {
        execute?: boolean;
      }): Promise<CloudRunsAnswerReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","runs"],
          command: "answer",
          body: { run, question, text, ...(options ?? {}) },
        });
      },
      /** Approve a write a cloud run is waiting on (only the run's person can). Requires --execute. */
      approve: async (run: string, approval: string, options?: {
        execute?: boolean;
      }): Promise<CloudRunsApproveReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","runs"],
          command: "approve",
          body: { run, approval, ...(options ?? {}) },
        });
      },
      /** Deny a write a cloud run is waiting on (applies at once) */
      deny: async (run: string, approval: string, options?: {
        reason?: string;
      }): Promise<CloudRunsDenyReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","runs"],
          command: "deny",
          body: { run, approval, ...(options ?? {}) },
        });
      },
      /** List cloud runs of a Console project */
      list: async (options?: {
        agent?: string;
        cursor?: string;
        limit?: string;
        project?: string;
        status?: string;
      }): Promise<CloudRunsListReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","runs"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** List a cloud run's output files, or download them with --download <dir> */
      outputs: async (run: string, options?: {
        download?: string;
      }): Promise<CloudRunsOutputsReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","runs"],
          command: "outputs",
          body: { run, ...(options ?? {}) },
        });
      },
      /** Send a follow-up message to a cloud run. Requires --execute. */
      reply: async (run: string, text: string, options?: {
        execute?: boolean;
      }): Promise<CloudRunsReplyReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","runs"],
          command: "reply",
          body: { run, text, ...(options ?? {}) },
        });
      },
      /** Show a cloud run: status, cost, approvals, outputs and result */
      show: async (run: string): Promise<CloudRunsShowReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","runs"],
          command: "show",
          body: { run },
        });
      },
      /** Start a paid cloud run of a Library agent. Requires --execute. */
      start: async (agent: string, prompt: string, options?: {
        bindThread?: boolean;
        budget?: string;
        execute?: boolean;
        file?: string[];
        idempotencyKey?: string;
        maxIterations?: string;
        noDeliver?: boolean;
        outcome?: string;
        project?: string;
        repo?: string[];
        rowsLimit?: string;
        rowsView?: string;
      }): Promise<CloudRunsStartReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","runs"],
          command: "start",
          body: { agent, prompt, ...(options ?? {}) },
        });
      },
      /** Stop a cloud run now (applies at once) */
      stop: async (run: string): Promise<CloudRunsStopReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","runs"],
          command: "stop",
          body: { run },
        });
      }
    },
    schedules: {
      /** Schedule cloud runs of an agent on a cron. Requires --execute unless --disabled. */
      add: async (agent: string, options?: {
        budget?: string;
        cron?: string;
        disabled?: boolean;
        execute?: boolean;
        noDeliver?: boolean;
        project?: string;
        prompt?: string;
        timezone?: string;
      }): Promise<CloudSchedulesAddReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","schedules"],
          command: "add",
          body: { agent, ...(options ?? {}) },
        });
      },
      /** List the cloud schedules of a Console project */
      list: async (options?: {
        limit?: string;
        offset?: string;
        project?: string;
      }): Promise<CloudSchedulesListReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","schedules"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Delete a cloud schedule (applies at once) */
      remove: async (id: string): Promise<CloudSchedulesRemoveReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","schedules"],
          command: "remove",
          body: { id },
        });
      },
      /** Change a cloud schedule. Requires --execute when it stays or becomes enabled. */
      update: async (id: string, options?: {
        budget?: string;
        cron?: string;
        disable?: boolean;
        enable?: boolean;
        execute?: boolean;
        heartbeat?: boolean;
        noDeliver?: boolean;
        project?: string;
        prompt?: string;
        timezone?: string;
      }): Promise<CloudSchedulesUpdateReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","schedules"],
          command: "update",
          body: { id, ...(options ?? {}) },
        });
      }
    },
    scope: {
      /** Clear a default Console project for a session, agent, workspace, or install */
      clear: async (options?: {
        agent?: string;
        console?: string;
        global?: boolean;
        session?: string;
        workspace?: string;
      }): Promise<CloudScopeClearReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","scope"],
          command: "clear",
          body: { ...(options ?? {}) },
        });
      },
      /** Explain how the effective Ravi Console scope is resolved */
      explain: async (options?: {
        console?: string;
        project?: string;
      }): Promise<CloudScopeExplainReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","scope"],
          command: "explain",
          body: { ...(options ?? {}) },
        });
      },
      /** Set a default Console project for a session, agent, workspace, or install */
      set: async (options?: {
        agent?: string;
        console?: string;
        global?: boolean;
        project?: string;
        session?: string;
        workspace?: string;
      }): Promise<CloudScopeSetReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","scope"],
          command: "set",
          body: { ...(options ?? {}) },
        });
      },
      /** Show the effective Ravi Console scope for this process */
      show: async (options?: {
        console?: string;
      }): Promise<CloudScopeShowReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","scope"],
          command: "show",
          body: { ...(options ?? {}) },
        });
      }
    },
    secrets: {
      /** List the organization's (or a project's) cloud secrets: names and hints */
      list: async (options?: {
        limit?: string;
        offset?: string;
        project?: string;
      }): Promise<CloudSecretsListReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","secrets"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Remove a cloud secret (runs that name it stop starting) */
      remove: async (secret: string, options?: {
        project?: string;
      }): Promise<CloudSecretsRemoveReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","secrets"],
          command: "remove",
          body: { secret, ...(options ?? {}) },
        });
      }
    },
    settings: {
      /** Change the billing mode or caps. Requires --execute when it can raise spending. */
      set: async (options?: {
        billingMode?: string;
        dailyEventRuns?: string;
        execute?: boolean;
        monthlyCap?: string;
      }): Promise<CloudSettingsSetReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","settings"],
          command: "set",
          body: { ...(options ?? {}) },
        });
      },
      /** Show the billing mode, caps, pause state and webhook status */
      show: async (): Promise<CloudSettingsShowReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","settings"],
          command: "show",
          body: {},
        });
      }
    },
    triggers: {
      /** Start cloud runs of an agent from Console events. Requires --execute unless --disabled. */
      create: async (agent: string, options?: {
        base?: string;
        batchWindow?: string;
        budget?: string;
        dailyCap?: string;
        dedupeWindow?: string;
        deliverTo?: string;
        disabled?: boolean;
        events?: string[];
        execute?: boolean;
        mailbox?: string;
        project?: string;
        prompt?: string;
        site?: string;
        source?: string;
        view?: string;
      }): Promise<CloudTriggersCreateReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","triggers"],
          command: "create",
          body: { agent, ...(options ?? {}) },
        });
      },
      /** List the cloud triggers of a Console project */
      list: async (options?: {
        limit?: string;
        offset?: string;
        project?: string;
      }): Promise<CloudTriggersListReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","triggers"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Delete a cloud trigger (applies at once) */
      remove: async (id: string): Promise<CloudTriggersRemoveReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","triggers"],
          command: "remove",
          body: { id },
        });
      },
      /** Show the prompt a trigger would send now (no run starts) */
      test: async (id: string): Promise<CloudTriggersTestReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","triggers"],
          command: "test",
          body: { id },
        });
      },
      /** Change a cloud trigger. Requires --execute when it stays or becomes enabled. */
      update: async (id: string, options?: {
        batchWindow?: string;
        budget?: string;
        dailyCap?: string;
        dedupeWindow?: string;
        deliverTo?: string;
        disable?: boolean;
        enable?: boolean;
        events?: string[];
        execute?: boolean;
        project?: string;
        prompt?: string;
      }): Promise<CloudTriggersUpdateReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","triggers"],
          command: "update",
          body: { id, ...(options ?? {}) },
        });
      }
    },
    webhook: {
      /** Remove the webhook signing secret (runs sync on the periodic pass) */
      remove: async (): Promise<CloudWebhookRemoveReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","webhook"],
          command: "remove",
          body: {},
        });
      },
      /** Show the webhook URL to register and whether a signing secret is set */
      show: async (): Promise<CloudWebhookShowReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","webhook"],
          command: "show",
          body: {},
        });
      }
    },
    worker: {
      /** Stop running cloud agents' tools on this machine (applies at once) */
      disable: async (): Promise<CloudWorkerDisableReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","worker"],
          command: "disable",
          body: {},
        });
      },
      key: {
        /** Delete a worker's stored environment key (its worker stops) */
        remove: async (workerId: string): Promise<CloudWorkerKeyRemoveReturn> => {
          return this.transport.call({
            groupSegments: ["cloud","worker","key"],
            command: "remove",
            body: { workerId },
          });
        }
      },
      /** List the workers assigned to this installation, with their key and the daemon's state */
      list: async (options?: {
        limit?: string;
        offset?: string;
      }): Promise<CloudWorkerListReturn> => {
        return this.transport.call({
          groupSegments: ["cloud","worker"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      }
    }
  };

  readonly commands = {
    /** List Ravi commands */
    list: async (options?: {
      agent?: string;
      fields?: string;
      limit?: string;
      offset?: string;
      tag?: string;
    }): Promise<CommandsListReturn> => {
      return this.transport.call({
        groupSegments: ["commands"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Render a Ravi command into its composed prompt */
    run: async (name: string, args?: string[], options?: {
      agent?: string;
    }): Promise<CommandsRunReturn> => {
      return this.transport.call({
        groupSegments: ["commands"],
        command: "run",
        body: { name, args, ...(options ?? {}) },
      });
    },
    /** Show one Ravi command */
    show: async (name: string, options?: {
      agent?: string;
    }): Promise<CommandsShowReturn> => {
      return this.transport.call({
        groupSegments: ["commands"],
        command: "show",
        body: { name, ...(options ?? {}) },
      });
    },
    /** Validate Ravi command files */
    validate: async (options?: {
      agent?: string;
    }): Promise<CommandsValidateReturn> => {
      return this.transport.call({
        groupSegments: ["commands"],
        command: "validate",
        body: { ...(options ?? {}) },
      });
    }
  };

  readonly connectors = {
    /** List your connections */
    list: async (options?: {
      fields?: string;
      limit?: string;
      offset?: string;
      project?: string;
      provider?: string;
    }): Promise<ConnectorsListReturn> => {
      return this.transport.call({
        groupSegments: ["connectors"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Show or set whose account an agent uses for a provider: owner, person-asking or shared */
    mode: async (agent: string, provider: string, mode?: "owner" | "person-asking" | "person_asking" | "shared", options?: {
      execute?: boolean;
    }): Promise<ConnectorsModeReturn> => {
      return this.transport.call({
        groupSegments: ["connectors"],
        command: "mode",
        body: { agent, provider, mode, ...(options ?? {}) },
      });
    },
    /** Disconnect one of your connections and delete its stored credentials */
    revoke: async (id: string, options?: {
      execute?: boolean;
      yes?: boolean;
    }): Promise<ConnectorsRevokeReturn> => {
      return this.transport.call({
        groupSegments: ["connectors"],
        command: "revoke",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Show details of one of your connections */
    show: async (id: string): Promise<ConnectorsShowReturn> => {
      return this.transport.call({
        groupSegments: ["connectors"],
        command: "show",
        body: { id },
      });
    }
  };

  readonly contacts = {
    /** Show session activity attributed to a contact */
    activity: async (contact: string, options?: {
      limit?: string;
      offset?: string;
      raw?: boolean;
    }): Promise<ContactsActivityReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "activity",
        body: { contact, ...(options ?? {}) },
      });
    },
    /** Add/allow a contact */
    add: async (identity: string, name?: string, options?: {
      agent?: string;
      channel?: string;
      instance?: string;
      kind?: string;
    }): Promise<ContactsAddReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "add",
        body: { identity, name, ...(options ?? {}) },
      });
    },
    /** Allow a contact */
    allow: async (contact: string): Promise<ContactsAllowReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "allow",
        body: { contact },
      });
    },
    /** Approve pending contact */
    approve: async (contact: string, mode?: string, options?: {
      agent?: string;
    }): Promise<ContactsApproveReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "approve",
        body: { contact, mode, ...(options ?? {}) },
      });
    },
    /** Backfill canonical contacts from captured chats */
    backfill: async (options?: {
      apply?: boolean;
      channel?: string;
      createList?: string;
      dryRun?: boolean;
      instance?: string;
      limit?: string;
      listOwner?: string;
      mode?: string;
    }): Promise<ContactsBackfillReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "backfill",
        body: { ...(options ?? {}) },
      });
    },
    /** Block a contact */
    block: async (contact: string, options?: {
      dryRun?: boolean;
    }): Promise<ContactsBlockReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "block",
        body: { contact, ...(options ?? {}) },
      });
    },
    /** Check contact status (alias for info) */
    check: async (contact: string): Promise<ContactsCheckReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "check",
        body: { contact },
      });
    },
    /** Find likely duplicate contacts */
    duplicates: async (): Promise<ContactsDuplicatesReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "duplicates",
        body: {},
      });
    },
    /** Find contacts by tag or search query */
    find: async (query: string, options?: {
      fields?: string;
      tag?: boolean;
    }): Promise<ContactsFindReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "find",
        body: { query, ...(options ?? {}) },
      });
    },
    /** Show canonical contact details */
    get: async (contact: string): Promise<ContactsGetReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "get",
        body: { contact },
      });
    },
    /** Show contact details with all identities */
    info: async (contact: string): Promise<ContactsInfoReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "info",
        body: { contact },
      });
    },
    /** Link a platform identity to a contact */
    link: async (contact: string, options?: {
      channel?: string;
      id?: string;
      instance?: string;
      reason?: string;
    }): Promise<ContactsLinkReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "link",
        body: { contact, ...(options ?? {}) },
      });
    },
    /** Link a platform identity to an agent (bot senders resolve to an agent actor) */
    linkAgent: async (agent: string, options?: {
      channel?: string;
      id?: string;
      instance?: string;
      name?: string;
      reason?: string;
    }): Promise<ContactsLinkAgentReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "link-agent",
        body: { agent, ...(options ?? {}) },
      });
    },
    /** List all contacts */
    list: async (options?: {
      fields?: string;
      limit?: string;
      offset?: string;
      status?: string;
    }): Promise<ContactsListReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Merge two contacts (move identities from source to target) */
    merge: async (source: string, target: string, options?: {
      execute?: boolean;
    }): Promise<ContactsMergeReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "merge",
        body: { source, target, ...(options ?? {}) },
      });
    },
    /** Show messages attributed to a contact */
    messages: async (contact: string, options?: {
      limit?: string;
      offset?: string;
    }): Promise<ContactsMessagesReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "messages",
        body: { contact, ...(options ?? {}) },
      });
    },
    metadata: {
      /** List current scoped metadata for a contact */
      list: async (contact: string, options?: {
        limit?: string;
        offset?: string;
        scope?: string;
      }): Promise<ContactsMetadataListReturn> => {
        return this.transport.call({
          groupSegments: ["contacts","metadata"],
          command: "list",
          body: { contact, ...(options ?? {}) },
        });
      },
      /** Remove scoped metadata from a contact */
      remove: async (contact: string, key: string, options?: {
        scope?: string;
        source?: string;
      }): Promise<ContactsMetadataRemoveReturn> => {
        return this.transport.call({
          groupSegments: ["contacts","metadata"],
          command: "remove",
          body: { contact, key, ...(options ?? {}) },
        });
      },
      /** Set scoped metadata for a contact */
      set: async (contact: string, key: string, value: string, options?: {
        scope?: string;
        source?: string;
      }): Promise<ContactsMetadataSetReturn> => {
        return this.transport.call({
          groupSegments: ["contacts","metadata"],
          command: "set",
          body: { contact, key, value, ...(options ?? {}) },
        });
      }
    },
    /** Append a note to a contact timeline */
    note: async (contact: string, text: string, options?: {
      scope?: string;
      source?: string;
    }): Promise<ContactsNoteReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "note",
        body: { contact, text, ...(options ?? {}) },
      });
    },
    /** List pending contacts */
    pending: async (options?: {
      account?: string;
    }): Promise<ContactsPendingReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "pending",
        body: { ...(options ?? {}) },
      });
    },
    /** Show a contact profile card */
    profile: async (contact: string, options?: {
      includeCrm?: boolean;
      limit?: string;
    }): Promise<ContactsProfileReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "profile",
        body: { contact, ...(options ?? {}) },
      });
    },
    /** Remove a contact */
    remove: async (contact: string, options?: {
      execute?: boolean;
    }): Promise<ContactsRemoveReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "remove",
        body: { contact, ...(options ?? {}) },
      });
    },
    /** Show session summaries attributed to a contact */
    sessions: async (contact: string, options?: {
      limit?: string;
      offset?: string;
    }): Promise<ContactsSessionsReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "sessions",
        body: { contact, ...(options ?? {}) },
      });
    },
    /** Set contact property */
    set: async (contact: string, key: string, value: string): Promise<ContactsSetReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "set",
        body: { contact, key, value },
      });
    },
    /** Add a tag to a contact */
    tag: async (contact: string, tag: string): Promise<ContactsTagReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "tag",
        body: { contact, tag },
      });
    },
    /** Show contact timeline events */
    timeline: async (contact: string, options?: {
      event?: string;
      limit?: string;
      offset?: string;
      scope?: string;
    }): Promise<ContactsTimelineReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "timeline",
        body: { contact, ...(options ?? {}) },
      });
    },
    /** Unlink a platform identity from its contact */
    unlink: async (platformIdentity: string, options?: {
      channel?: string;
      instance?: string;
      reason?: string;
    }): Promise<ContactsUnlinkReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "unlink",
        body: { platformIdentity, ...(options ?? {}) },
      });
    },
    /** Remove an agent-owned platform identity (operator terminal only; the number stops resolving as that agent) */
    unlinkAgent: async (platformIdentity: string, options?: {
      reason?: string;
    }): Promise<ContactsUnlinkAgentReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "unlink-agent",
        body: { platformIdentity, ...(options ?? {}) },
      });
    },
    /** Remove a tag from a contact */
    untag: async (contact: string, tag: string): Promise<ContactsUntagReturn> => {
      return this.transport.call({
        groupSegments: ["contacts"],
        command: "untag",
        body: { contact, tag },
      });
    }
  };

  readonly context = {
    /** Check a capability on the current runtime context: refused when missing, nobody is asked in a chat (a Console bridge turn may open a Console approval) */
    authorize: async (permission: string, objectType: string, objectId: string): Promise<ContextAuthorizeReturn> => {
      return this.transport.call({
        groupSegments: ["context"],
        command: "authorize",
        body: { permission, objectType, objectId },
      });
    },
    /** Authorize one Console bridge command, including an owner decision when eligible */
    bridgeToolHook: async (options?: {
      payload?: string;
    }): Promise<ContextBridgeToolHookReturn> => {
      return this.transport.call({
        groupSegments: ["context"],
        command: "bridge-tool-hook",
        body: { ...(options ?? {}) },
      });
    },
    /** List inherited capabilities for the current runtime context */
    capabilities: async (): Promise<ContextCapabilitiesReturn> => {
      return this.transport.call({
        groupSegments: ["context"],
        command: "capabilities",
        body: {},
      });
    },
    /** Check whether the current runtime context allows an action */
    check: async (permission: string, objectType: string, objectId: string): Promise<ContextCheckReturn> => {
      return this.transport.call({
        groupSegments: ["context"],
        command: "check",
        body: { permission, objectType, objectId },
      });
    },
    /** Dry-run or revoke stale agent-runtime contexts left by old turn-scoped issuance */
    cleanupAgentRuntime: async (options?: {
      agent?: string;
      olderThan?: string;
      reason?: string;
      revoke?: boolean;
      session?: string;
    }): Promise<ContextCleanupAgentRuntimeReturn> => {
      return this.transport.call({
        groupSegments: ["context"],
        command: "cleanup-agent-runtime",
        body: { ...(options ?? {}) },
      });
    },
    /** Evaluate a Codex PreToolUse Bash hook payload from stdin using the current Ravi context */
    codexBashHook: async (options?: {
      payload?: string;
    }): Promise<ContextCodexBashHookReturn> => {
      return this.transport.call({
        groupSegments: ["context"],
        command: "codex-bash-hook",
        body: { ...(options ?? {}) },
      });
    },
    credentials: {
      /** Add a runtime context-key to the local credentials store */
      add: async (contextKey: string, options?: {
        label?: string;
        setDefault?: boolean;
      }): Promise<ContextCredentialsAddReturn> => {
        return this.transport.call({
          groupSegments: ["context","credentials"],
          command: "add",
          body: { contextKey, ...(options ?? {}) },
        });
      },
      /** List entries in the local credentials store */
      list: async (options?: {
        fields?: string;
        limit?: string;
        offset?: string;
      }): Promise<ContextCredentialsListReturn> => {
        return this.transport.call({
          groupSegments: ["context","credentials"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Remove a stored context-key from the credentials store */
      remove: async (contextKey: string, options?: {
        execute?: boolean;
      }): Promise<ContextCredentialsRemoveReturn> => {
        return this.transport.call({
          groupSegments: ["context","credentials"],
          command: "remove",
          body: { contextKey, ...(options ?? {}) },
        });
      },
      /** Mark a stored context-key as the default */
      setDefault: async (contextKey: string): Promise<ContextCredentialsSetDefaultReturn> => {
        return this.transport.call({
          groupSegments: ["context","credentials"],
          command: "set-default",
          body: { contextKey },
        });
      }
    },
    /** Show full runtime context details without exposing the context key */
    info: async (contextId: string): Promise<ContextInfoReturn> => {
      return this.transport.call({
        groupSegments: ["context"],
        command: "info",
        body: { contextId },
      });
    },
    /** Issue a least-privilege child context for an external CLI */
    issue: async (cliName: string, options?: {
      allow?: string;
      asAgent?: string;
      asSessionKey?: string;
      asSessionName?: string;
      inherit?: boolean;
      ttl?: string;
      withSessionActor?: boolean;
    }): Promise<ContextIssueReturn> => {
      return this.transport.call({
        groupSegments: ["context"],
        command: "issue",
        body: { cliName, ...(options ?? {}) },
      });
    },
    /** Show ancestor chain and descendant tree for a runtime context */
    lineage: async (contextId: string): Promise<ContextLineageReturn> => {
      return this.transport.call({
        groupSegments: ["context"],
        command: "lineage",
        body: { contextId },
      });
    },
    /** List issued runtime contexts without exposing context keys */
    list: async (options?: {
      agent?: string;
      all?: boolean;
      fields?: string;
      kind?: string;
      limit?: string;
      offset?: string;
      session?: string;
    }): Promise<ContextListReturn> => {
      return this.transport.call({
        groupSegments: ["context"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Compact the context store by deleting inactive (revoked/expired) contexts */
    prune: async (options?: {
      apply?: boolean;
      confirm?: string;
      olderThan?: string;
    }): Promise<ContextPruneReturn> => {
      return this.transport.call({
        groupSegments: ["context"],
        command: "prune",
        body: { ...(options ?? {}) },
      });
    },
    /** Revoke a runtime context by context ID */
    revoke: async (contextId: string, options?: {
      noCascade?: boolean;
      reason?: string;
    }): Promise<ContextRevokeReturn> => {
      return this.transport.call({
        groupSegments: ["context"],
        command: "revoke",
        body: { contextId, ...(options ?? {}) },
      });
    },
    /** Show the current context session visibility */
    visibility: async (): Promise<ContextVisibilityReturn> => {
      return this.transport.call({
        groupSegments: ["context"],
        command: "visibility",
        body: {},
      });
    },
    /** Resolve the current runtime context */
    whoami: async (): Promise<ContextWhoamiReturn> => {
      return this.transport.call({
        groupSegments: ["context"],
        command: "whoami",
        body: {},
      });
    }
  };

  readonly costs = {
    /** Show detailed cost summary for one agent */
    agent: async (agentId: string, options?: {
      hours?: string;
    }): Promise<CostsAgentReturn> => {
      return this.transport.call({
        groupSegments: ["costs"],
        command: "agent",
        body: { agentId, ...(options ?? {}) },
      });
    },
    /** Show cost breakdown by agent */
    agents: async (options?: {
      fields?: string;
      hours?: string;
      limit?: string;
    }): Promise<CostsAgentsReturn> => {
      return this.transport.call({
        groupSegments: ["costs"],
        command: "agents",
        body: { ...(options ?? {}) },
      });
    },
    /** Audit pricing coverage for recent cost events */
    pricing: async (options?: {
      dryRun?: boolean;
      fields?: string;
      hours?: string;
      includePriced?: boolean;
      limit?: string;
      recompute?: boolean;
    }): Promise<CostsPricingReturn> => {
      return this.transport.call({
        groupSegments: ["costs"],
        command: "pricing",
        body: { ...(options ?? {}) },
      });
    },
    /** Show detailed cost summary for one session */
    session: async (nameOrKey: string): Promise<CostsSessionReturn> => {
      return this.transport.call({
        groupSegments: ["costs"],
        command: "session",
        body: { nameOrKey },
      });
    },
    /** Show total cost summary for a recent window */
    summary: async (options?: {
      hours?: string;
    }): Promise<CostsSummaryReturn> => {
      return this.transport.call({
        groupSegments: ["costs"],
        command: "summary",
        body: { ...(options ?? {}) },
      });
    },
    /** Show most expensive sessions */
    topSessions: async (options?: {
      fields?: string;
      hours?: string;
      limit?: string;
    }): Promise<CostsTopSessionsReturn> => {
      return this.transport.call({
        groupSegments: ["costs"],
        command: "top-sessions",
        body: { ...(options ?? {}) },
      });
    }
  };

  readonly credentials = {
    connections: {
      /** Disable a credential connection */
      disable: async (options?: {
        connection?: string;
        provider?: string;
      }): Promise<CredentialsConnectionsDisableReturn> => {
        return this.transport.call({
          groupSegments: ["credentials","connections"],
          command: "disable",
          body: { ...(options ?? {}) },
        });
      },
      /** Enable a credential connection */
      enable: async (options?: {
        connection?: string;
        provider?: string;
      }): Promise<CredentialsConnectionsEnableReturn> => {
        return this.transport.call({
          groupSegments: ["credentials","connections"],
          command: "enable",
          body: { ...(options ?? {}) },
        });
      },
      /** Metadata-only snapshot of up to 500 connections (active and disabled; `total` counts all): lifecycle, last use, backend version/times and recent audit. Never reads a secret value */
      inventory: async (options?: {
        auditLimit?: string;
        skipDescribe?: boolean;
      }): Promise<CredentialsConnectionsInventoryReturn> => {
        return this.transport.call({
          groupSegments: ["credentials","connections"],
          command: "inventory",
          body: { ...(options ?? {}) },
        });
      },
      /** List provider credential connections without secret values */
      list: async (options?: {
        all?: boolean;
        fields?: string;
        limit?: string;
        offset?: string;
        provider?: string;
        status?: string;
      }): Promise<CredentialsConnectionsListReturn> => {
        return this.transport.call({
          groupSegments: ["credentials","connections"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Show one credential connection without secret values */
      show: async (options?: {
        connection?: string;
        provider?: string;
      }): Promise<CredentialsConnectionsShowReturn> => {
        return this.transport.call({
          groupSegments: ["credentials","connections"],
          command: "show",
          body: { ...(options ?? {}) },
        });
      }
    },
    policies: {
      /** Explain capabilities required for a provider credential action */
      explain: async (options?: {
        action?: string;
        connection?: string;
        provider?: string;
      }): Promise<CredentialsPoliciesExplainReturn> => {
        return this.transport.call({
          groupSegments: ["credentials","policies"],
          command: "explain",
          body: { ...(options ?? {}) },
        });
      }
    },
    /** Ask a person to add an API credential privately (Slack modal or one-time Console link); accepts metadata only */
    request: async (target: string, options?: {
      backend?: string;
      execute?: boolean;
      label?: string;
      reason?: string;
      scopes?: string;
      user?: string;
    }): Promise<CredentialsRequestReturn> => {
      return this.transport.call({
        groupSegments: ["credentials"],
        command: "request",
        body: { target, ...(options ?? {}) },
      });
    },
    /** Read the outcome of a remote or link credential request without reading or resubmitting its secret */
    requestStatus: async (target: string, requestId: string): Promise<CredentialsRequestStatusReturn> => {
      return this.transport.call({
        groupSegments: ["credentials"],
        command: "request-status",
        body: { target, requestId },
      });
    }
  };

  readonly crm = {
    account: {
      /** Create a CRM account */
      create: async (name: string, options?: {
        contact?: string;
        domain?: string;
        idempotencyKey?: string;
        owner?: string;
      }): Promise<CrmAccountCreateReturn> => {
        return this.transport.call({
          groupSegments: ["crm","account"],
          command: "create",
          body: { name, ...(options ?? {}) },
        });
      },
      /** Link a contact to an account */
      linkContact: async (account: string, contact: string, options?: {
        primary?: boolean;
        role?: string;
      }): Promise<CrmAccountLinkContactReturn> => {
        return this.transport.call({
          groupSegments: ["crm","account"],
          command: "link-contact",
          body: { account, contact, ...(options ?? {}) },
        });
      },
      /** Show CRM account */
      show: async (account: string): Promise<CrmAccountShowReturn> => {
        return this.transport.call({
          groupSegments: ["crm","account"],
          command: "show",
          body: { account },
        });
      }
    },
    /** Show CRM account */
    accountCommand: async (account: string): Promise<CrmAccountReturn> => {
      return this.transport.call({
        groupSegments: ["crm"],
        command: "account",
        body: { account },
      });
    },
    /** Show open opportunity board */
    board: async (options?: {
      fields?: string;
      includeEmptyStages?: boolean;
      pipeline?: string;
    }): Promise<CrmBoardReturn> => {
      return this.transport.call({
        groupSegments: ["crm"],
        command: "board",
        body: { ...(options ?? {}) },
      });
    },
    contact: {
      /** Set one CRM contact profile field */
      set: async (contact: string, field: string, value: string, options?: {
        source?: string;
      }): Promise<CrmContactSetReturn> => {
        return this.transport.call({
          groupSegments: ["crm","contact"],
          command: "set",
          body: { contact, field, value, ...(options ?? {}) },
        });
      },
      /** Show CRM profile for one contact */
      show: async (contact: string): Promise<CrmContactShowReturn> => {
        return this.transport.call({
          groupSegments: ["crm","contact"],
          command: "show",
          body: { contact },
        });
      }
    },
    /** Show CRM profile for one contact */
    contactCommand: async (contact: string): Promise<CrmContactReturn> => {
      return this.transport.call({
        groupSegments: ["crm"],
        command: "contact",
        body: { contact },
      });
    },
    /** List CRM contact cards */
    contacts: async (options?: {
      fields?: string;
      limit?: string;
      offset?: string;
      owner?: string;
      status?: string;
    }): Promise<CrmContactsReturn> => {
      return this.transport.call({
        groupSegments: ["crm"],
        command: "contacts",
        body: { ...(options ?? {}) },
      });
    },
    fact: {
      /** Confirm a CRM fact */
      confirm: async (fact: string): Promise<CrmFactConfirmReturn> => {
        return this.transport.call({
          groupSegments: ["crm","fact"],
          command: "confirm",
          body: { fact },
        });
      },
      /** List CRM facts */
      list: async (options?: {
        account?: string;
        contact?: string;
        entity?: string;
        entityType?: string;
        key?: string;
        limit?: string;
        offset?: string;
        opportunity?: string;
        status?: string;
      }): Promise<CrmFactListReturn> => {
        return this.transport.call({
          groupSegments: ["crm","fact"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Propose or confirm a CRM fact */
      propose: async (entityType: string, entity: string, key: string, value: string, options?: {
        account?: string;
        confidence?: string;
        contact?: string;
        idempotencyKey?: string;
        opportunity?: string;
        status?: string;
      }): Promise<CrmFactProposeReturn> => {
        return this.transport.call({
          groupSegments: ["crm","fact"],
          command: "propose",
          body: { entityType, entity, key, value, ...(options ?? {}) },
        });
      },
      /** Reject a CRM fact */
      reject: async (fact: string): Promise<CrmFactRejectReturn> => {
        return this.transport.call({
          groupSegments: ["crm","fact"],
          command: "reject",
          body: { fact },
        });
      }
    },
    /** List open CRM next actions */
    next: async (options?: {
      account?: string;
      contact?: string;
      dueAfter?: string;
      dueBefore?: string;
      dueToday?: boolean;
      fields?: string;
      limit?: string;
      offset?: string;
      opportunity?: string;
      owner?: string;
      taskType?: string;
    }): Promise<CrmNextReturn> => {
      return this.transport.call({
        groupSegments: ["crm"],
        command: "next",
        body: { ...(options ?? {}) },
      });
    },
    opportunity: {
      /** List contacts linked to an opportunity */
      contacts: async (opportunity: string): Promise<CrmOpportunityContactsReturn> => {
        return this.transport.call({
          groupSegments: ["crm","opportunity"],
          command: "contacts",
          body: { opportunity },
        });
      },
      /** Create a CRM opportunity */
      create: async (title: string, options?: {
        account?: string;
        contact?: string;
        currency?: string;
        idempotencyKey?: string;
        owner?: string;
        pipeline?: string;
        stage?: string;
        value?: string;
      }): Promise<CrmOpportunityCreateReturn> => {
        return this.transport.call({
          groupSegments: ["crm","opportunity"],
          command: "create",
          body: { title, ...(options ?? {}) },
        });
      },
      /** Link a contact to an opportunity */
      linkContact: async (opportunity: string, contact: string, options?: {
        account?: string;
        primary?: boolean;
        role?: string;
      }): Promise<CrmOpportunityLinkContactReturn> => {
        return this.transport.call({
          groupSegments: ["crm","opportunity"],
          command: "link-contact",
          body: { opportunity, contact, ...(options ?? {}) },
        });
      },
      /** Move an opportunity to another stage */
      move: async (opportunity: string, stage: string, options?: {
        lostReason?: string;
      }): Promise<CrmOpportunityMoveReturn> => {
        return this.transport.call({
          groupSegments: ["crm","opportunity"],
          command: "move",
          body: { opportunity, stage, ...(options ?? {}) },
        });
      },
      /** Show CRM opportunity */
      show: async (opportunity: string): Promise<CrmOpportunityShowReturn> => {
        return this.transport.call({
          groupSegments: ["crm","opportunity"],
          command: "show",
          body: { opportunity },
        });
      }
    },
    /** Show CRM opportunity */
    opportunityCommand: async (opportunity: string): Promise<CrmOpportunityReturn> => {
      return this.transport.call({
        groupSegments: ["crm"],
        command: "opportunity",
        body: { opportunity },
      });
    },
    pipeline: {
      /** Create a CRM pipeline */
      create: async (name: string, options?: {
        analystAvoid?: string;
        analystMentions?: string;
        analystTone?: string;
        consumer?: string;
        default?: boolean;
        entityType?: string;
        hitlRequiredWhen?: string;
        idempotencyKey?: string;
        messagePrefix?: string;
        messageSuffix?: string;
        metadata?: string;
        objetivo?: string;
        priorityGlobal?: string;
        producer?: string;
        readingListId?: string;
        reguaTag?: string[];
        relatedCron?: string;
        relatedTrigger?: string;
        sendWindow?: string;
        versao?: string;
        vipGuardAction?: string;
        vipGuardLtv?: string;
        vipGuardTag?: string;
      }): Promise<CrmPipelineCreateReturn> => {
        return this.transport.call({
          groupSegments: ["crm","pipeline"],
          command: "create",
          body: { name, ...(options ?? {}) },
        });
      },
      /** List CRM pipelines */
      list: async (options?: {
        entityType?: string;
        fields?: string;
        includeArchived?: boolean;
        limit?: string;
        offset?: string;
      }): Promise<CrmPipelineListReturn> => {
        return this.transport.call({
          groupSegments: ["crm","pipeline"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      policy: {
        /** Evaluate metadata.hitl_required_when against a JSON context (decide if send needs human approval) */
        hitlCheck: async (pipeline: string, options?: {
          context?: string;
        }): Promise<CrmPipelinePolicyHitlCheckReturn> => {
          return this.transport.call({
            groupSegments: ["crm","pipeline","policy"],
            command: "hitl-check",
            body: { pipeline, ...(options ?? {}) },
          });
        },
        /** Evaluate metadata.send_window for a pipeline at a given instant (allow / releaseAt) */
        sendWindowCheck: async (pipeline: string, options?: {
          at?: string;
        }): Promise<CrmPipelinePolicySendWindowCheckReturn> => {
          return this.transport.call({
            groupSegments: ["crm","pipeline","policy"],
            command: "send-window-check",
            body: { pipeline, ...(options ?? {}) },
          });
        }
      },
      /** Review pipeline metadata against canonical schema (12 fields, ✓/⚠/✗ + suggestions) */
      review: async (pipeline: string): Promise<CrmPipelineReviewReturn> => {
        return this.transport.call({
          groupSegments: ["crm","pipeline"],
          command: "review",
          body: { pipeline },
        });
      },
      /** Set a CRM pipeline field (or patch metadata via structured flags) */
      set: async (pipeline: string, field: string, value: string, options?: {
        analystAvoid?: string;
        analystMentions?: string;
        analystTone?: string;
        consumer?: string;
        hitlRequiredWhen?: string;
        messagePrefix?: string;
        messageSuffix?: string;
        objetivo?: string;
        priorityGlobal?: string;
        producer?: string;
        readingListId?: string;
        reguaTag?: string[];
        relatedCron?: string;
        relatedTrigger?: string;
        sendWindow?: string;
        versao?: string;
        vipGuardAction?: string;
        vipGuardLtv?: string;
        vipGuardTag?: string;
      }): Promise<CrmPipelineSetReturn> => {
        return this.transport.call({
          groupSegments: ["crm","pipeline"],
          command: "set",
          body: { pipeline, field, value, ...(options ?? {}) },
        });
      },
      /** Show one CRM pipeline with stages and topics */
      show: async (pipeline: string, options?: {
        explain?: boolean;
      }): Promise<CrmPipelineShowReturn> => {
        return this.transport.call({
          groupSegments: ["crm","pipeline"],
          command: "show",
          body: { pipeline, ...(options ?? {}) },
        });
      },
      stage: {
        /** Add a stage to a CRM pipeline */
        add: async (pipeline: string, key: string, options?: {
          category?: string;
          idempotencyKey?: string;
          metadata?: string;
          name?: string;
          order?: string;
          probability?: string;
          terminal?: boolean;
        }): Promise<CrmPipelineStageAddReturn> => {
          return this.transport.call({
            groupSegments: ["crm","pipeline","stage"],
            command: "add",
            body: { pipeline, key, ...(options ?? {}) },
          });
        },
        /** Archive a CRM pipeline stage */
        archive: async (pipeline: string, stage: string): Promise<CrmPipelineStageArchiveReturn> => {
          return this.transport.call({
            groupSegments: ["crm","pipeline","stage"],
            command: "archive",
            body: { pipeline, stage },
          });
        },
        /** List stages in a CRM pipeline */
        list: async (pipeline: string, options?: {
          includeArchived?: boolean;
          limit?: string;
          offset?: string;
        }): Promise<CrmPipelineStageListReturn> => {
          return this.transport.call({
            groupSegments: ["crm","pipeline","stage"],
            command: "list",
            body: { pipeline, ...(options ?? {}) },
          });
        },
        /** Set a CRM pipeline stage field */
        set: async (pipeline: string, stage: string, field: string, value: string): Promise<CrmPipelineStageSetReturn> => {
          return this.transport.call({
            groupSegments: ["crm","pipeline","stage"],
            command: "set",
            body: { pipeline, stage, field, value },
          });
        },
        /** Show one CRM pipeline stage */
        show: async (pipeline: string, stage: string): Promise<CrmPipelineStageShowReturn> => {
          return this.transport.call({
            groupSegments: ["crm","pipeline","stage"],
            command: "show",
            body: { pipeline, stage },
          });
        },
        topic: {
          /** Add a topic to a CRM pipeline stage */
          add: async (pipeline: string, stage: string, key: string, options?: {
            description?: string;
            idempotencyKey?: string;
            metadata?: string;
            order?: string;
            title?: string;
            type?: string;
          }): Promise<CrmPipelineStageTopicAddReturn> => {
            return this.transport.call({
              groupSegments: ["crm","pipeline","stage","topic"],
              command: "add",
              body: { pipeline, stage, key, ...(options ?? {}) },
            });
          },
          /** Archive a CRM pipeline stage topic */
          archive: async (pipeline: string, stage: string, topic: string): Promise<CrmPipelineStageTopicArchiveReturn> => {
            return this.transport.call({
              groupSegments: ["crm","pipeline","stage","topic"],
              command: "archive",
              body: { pipeline, stage, topic },
            });
          },
          /** Set a CRM pipeline stage topic field */
          set: async (pipeline: string, stage: string, topic: string, field: string, value: string): Promise<CrmPipelineStageTopicSetReturn> => {
            return this.transport.call({
              groupSegments: ["crm","pipeline","stage","topic"],
              command: "set",
              body: { pipeline, stage, topic, field, value },
            });
          }
        },
        /** List topics configured for a CRM pipeline stage */
        topics: async (pipeline: string, stage: string, options?: {
          includeArchived?: boolean;
          limit?: string;
          offset?: string;
        }): Promise<CrmPipelineStageTopicsReturn> => {
          return this.transport.call({
            groupSegments: ["crm","pipeline","stage"],
            command: "topics",
            body: { pipeline, stage, ...(options ?? {}) },
          });
        }
      },
      /** Validate pipeline metadata against canonical JSON Schema (PASS/WARN/FAIL) */
      validate: async (pipeline?: string, options?: {
        schemaJson?: boolean;
      }): Promise<CrmPipelineValidateReturn> => {
        return this.transport.call({
          groupSegments: ["crm","pipeline"],
          command: "validate",
          body: { pipeline, ...(options ?? {}) },
        });
      }
    },
    task: {
      /** Cancel a CRM task */
      cancel: async (task: string, options?: {
        reason?: string;
      }): Promise<CrmTaskCancelReturn> => {
        return this.transport.call({
          groupSegments: ["crm","task"],
          command: "cancel",
          body: { task, ...(options ?? {}) },
        });
      },
      /** Create a CRM relationship task */
      create: async (title: string, options?: {
        account?: string;
        body?: string;
        confidence?: string;
        contact?: string;
        due?: string;
        evidence?: string;
        idempotencyKey?: string;
        metadata?: string;
        opportunity?: string;
        owner?: string;
        priority?: string;
        source?: string;
        taskType?: string;
      }): Promise<CrmTaskCreateReturn> => {
        return this.transport.call({
          groupSegments: ["crm","task"],
          command: "create",
          body: { title, ...(options ?? {}) },
        });
      },
      /** Complete a CRM task */
      done: async (task: string): Promise<CrmTaskDoneReturn> => {
        return this.transport.call({
          groupSegments: ["crm","task"],
          command: "done",
          body: { task },
        });
      },
      /** List CRM tasks (all statuses) */
      list: async (options?: {
        account?: string;
        contact?: string;
        dueAfter?: string;
        dueBefore?: string;
        dueToday?: boolean;
        limit?: string;
        offset?: string;
        opportunity?: string;
        owner?: string;
        status?: string;
        taskType?: string;
      }): Promise<CrmTaskListReturn> => {
        return this.transport.call({
          groupSegments: ["crm","task"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Show CRM task */
      show: async (task: string): Promise<CrmTaskShowReturn> => {
        return this.transport.call({
          groupSegments: ["crm","task"],
          command: "show",
          body: { task },
        });
      },
      /** Snooze a CRM task to a new due_at */
      snooze: async (task: string, options?: {
        reason?: string;
        until?: string;
      }): Promise<CrmTaskSnoozeReturn> => {
        return this.transport.call({
          groupSegments: ["crm","task"],
          command: "snooze",
          body: { task, ...(options ?? {}) },
        });
      }
    }
  };

  readonly cron = {
    /** Mark failed runs as reported without notifying the owner (dry-run by default) */
    ackFailures: async (options?: {
      execute?: boolean;
      job?: string;
    }): Promise<CronAckFailuresReturn> => {
      return this.transport.call({
        groupSegments: ["cron"],
        command: "ack-failures",
        body: { ...(options ?? {}) },
      });
    },
    /** Add a new scheduled job */
    add: async (name: string, options?: {
      account?: string;
      agent?: string;
      at?: string;
      cron?: string;
      deleteAfter?: boolean;
      description?: string;
      envFile?: string;
      every?: string;
      exec?: string;
      idempotencyKey?: string;
      isolated?: boolean;
      message?: string;
      onError?: string;
      reportTo?: string;
      shell?: string;
      thread?: boolean;
      timeout?: string;
      tz?: string;
      visible?: boolean;
    }): Promise<CronAddReturn> => {
      return this.transport.call({
        groupSegments: ["cron"],
        command: "add",
        body: { name, ...(options ?? {}) },
      });
    },
    /** Disable a job */
    disable: async (id: string): Promise<CronDisableReturn> => {
      return this.transport.call({
        groupSegments: ["cron"],
        command: "disable",
        body: { id },
      });
    },
    /** Enable a job */
    enable: async (id: string): Promise<CronEnableReturn> => {
      return this.transport.call({
        groupSegments: ["cron"],
        command: "enable",
        body: { id },
      });
    },
    /** List scheduled jobs (agent-scoped by default) */
    list: async (options?: {
      agent?: string;
      allAgents?: boolean;
      fields?: string;
      limit?: string;
      offset?: string;
      tag?: string;
    }): Promise<CronListReturn> => {
      return this.transport.call({
        groupSegments: ["cron"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Delete a job */
    rm: async (id: string, options?: {
      execute?: boolean;
    }): Promise<CronRmReturn> => {
      return this.transport.call({
        groupSegments: ["cron"],
        command: "rm",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Manually run a job (ignores schedule) */
    run: async (id: string, options?: {
      execute?: boolean;
    }): Promise<CronRunReturn> => {
      return this.transport.call({
        groupSegments: ["cron"],
        command: "run",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Set job property */
    set: async (id: string, key: string, value: string): Promise<CronSetReturn> => {
      return this.transport.call({
        groupSegments: ["cron"],
        command: "set",
        body: { id, key, value },
      });
    },
    /** Show job details */
    show: async (id: string): Promise<CronShowReturn> => {
      return this.transport.call({
        groupSegments: ["cron"],
        command: "show",
        body: { id },
      });
    }
  };

  readonly daemon = {
    /** Edit environment file (~/.ravi/.env) */
    env: async (): Promise<DaemonEnvReturn> => {
      return this.transport.call({
        groupSegments: ["daemon"],
        command: "env",
        body: {},
      });
    },
    /** Bootstrap the admin runtime context-key. Refuses to run if any live admin context already exists. */
    initAdminKey: async (options?: {
      fromEnv?: boolean;
      label?: string;
      noStore?: boolean;
      printOnly?: boolean;
    }): Promise<DaemonInitAdminKeyReturn> => {
      return this.transport.call({
        groupSegments: ["daemon"],
        command: "init-admin-key",
        body: { ...(options ?? {}) },
      });
    },
    /** Save PM2 process list and suggest startup */
    install: async (): Promise<DaemonInstallReturn> => {
      return this.transport.call({
        groupSegments: ["daemon"],
        command: "install",
        body: {},
      });
    },
    /** Show daemon logs (PM2) */
    logs: async (options?: {
      clear?: boolean;
      execute?: boolean;
      follow?: boolean;
      path?: boolean;
      tail?: string;
    }): Promise<DaemonLogsReturn> => {
      return this.transport.call({
        groupSegments: ["daemon"],
        command: "logs",
        body: { ...(options ?? {}) },
      });
    },
    /** Profile the daemon's main thread for a few seconds: event-loop lag, database time by statement and caller, and JavaScript sampling (native calls, and frames as sampled: function @ loaded file:line:column, not attributed to source files) */
    profile: async (options?: {
      for?: string;
    }): Promise<DaemonProfileReturn> => {
      return this.transport.call({
        groupSegments: ["daemon"],
        command: "profile",
        body: { ...(options ?? {}) },
      });
    },
    /** Restart the daemon */
    restart: async (options?: {
      build?: boolean;
      message?: string;
    }): Promise<DaemonRestartReturn> => {
      return this.transport.call({
        groupSegments: ["daemon"],
        command: "restart",
        body: { ...(options ?? {}) },
      });
    },
    /** Start the daemon via PM2 */
    start: async (): Promise<DaemonStartReturn> => {
      return this.transport.call({
        groupSegments: ["daemon"],
        command: "start",
        body: {},
      });
    },
    /** Show daemon and infrastructure status */
    status: async (): Promise<DaemonStatusReturn> => {
      return this.transport.call({
        groupSegments: ["daemon"],
        command: "status",
        body: {},
      });
    },
    /** Stop the daemon */
    stop: async (): Promise<DaemonStopReturn> => {
      return this.transport.call({
        groupSegments: ["daemon"],
        command: "stop",
        body: {},
      });
    },
    /** Remove ravi from PM2 and clean up */
    uninstall: async (): Promise<DaemonUninstallReturn> => {
      return this.transport.call({
        groupSegments: ["daemon"],
        command: "uninstall",
        body: {},
      });
    },
    /** Update Ravi from the operator's own turn: a detached worker installs the release and rebinds daemon and channels; the session that asked hears the outcome after the restart */
    update: async (options?: {
      expectedIntegrity?: string;
      next?: boolean;
      runningRelease?: string;
      stable?: boolean;
      version?: string;
    }): Promise<DaemonUpdateReturn> => {
      return this.transport.call({
        groupSegments: ["daemon"],
        command: "update",
        body: { ...(options ?? {}) },
      });
    }
  };

  readonly db = {
    /** Prune stale rows from session_events, session_trace_blobs, audit_log, cost_events, message_metadata. From a turn it asks the installation owner, who approves on their channel (it cannot be undone); from the operator's terminal it applies */
    prune: async (options?: {
      checkpoint?: boolean;
      dryRun?: boolean;
      execute?: boolean;
      vacuum?: boolean;
    }): Promise<DbPruneReturn> => {
      return this.transport.call({
        groupSegments: ["db"],
        command: "prune",
        body: { ...(options ?? {}) },
      });
    }
  };

  readonly decisions = {
    /** Record an immutable answer; thread answers resume the waiting work */
    answer: async (id: string, options?: {
      by?: string;
      chosen?: string;
      confirmRisk?: boolean;
      execute?: boolean;
      revision?: string;
      scope?: string;
      sourceMessage?: string;
      sourceQuote?: string;
      supersedes?: string;
      text?: string;
    }): Promise<DecisionsAnswerReturn> => {
      return this.transport.call({
        groupSegments: ["decisions"],
        command: "answer",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Ask or update one open question on an explicit origin */
    ask: async (options?: {
      ask?: string;
      blocks?: boolean;
      choiceJson?: string;
      execute?: boolean;
      key?: string;
      owner?: string;
      scope?: string;
      task?: string;
      thread?: string;
    }): Promise<DecisionsAskReturn> => {
      return this.transport.call({
        groupSegments: ["decisions"],
        command: "ask",
        body: { ...(options ?? {}) },
      });
    },
    /** Read visible decisions; open only unless --all */
    list: async (options?: {
      all?: boolean;
      answeredSince?: string;
      limit?: string;
      offset?: string;
      scope?: string;
      task?: string;
      thread?: string;
    }): Promise<DecisionsListReturn> => {
      return this.transport.call({
        groupSegments: ["decisions"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Local operator recovery of uncertain runtime admission using trace evidence */
    resolveDelivery: async (id: string, options?: {
      evidence?: string;
      execute?: boolean;
      outcome?: string;
    }): Promise<DecisionsResolveDeliveryReturn> => {
      return this.transport.call({
        groupSegments: ["decisions"],
        command: "resolve-delivery",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Retry a failed thread delivery without recording another answer */
    retry: async (id: string, options?: {
      execute?: boolean;
    }): Promise<DecisionsRetryReturn> => {
      return this.transport.call({
        groupSegments: ["decisions"],
        command: "retry",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Read a decision, its immutable history and delivery state */
    show: async (id: string): Promise<DecisionsShowReturn> => {
      return this.transport.call({
        groupSegments: ["decisions"],
        command: "show",
        body: { id },
      });
    },
    /** Replace an answered decision with a later answered one; the old leaves turn context, history stays */
    supersede: async (id: string, options?: {
      by?: string;
      execute?: boolean;
    }): Promise<DecisionsSupersedeReturn> => {
      return this.transport.call({
        groupSegments: ["decisions"],
        command: "supersede",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Withdraw an open thread question that lost its object, without an answer, so the thread can close; only the thread that asked it (not a question its parent asked on it), its parent session or the local operator's internal terminal role (not the default bootstrap credential); history keeps it */
    withdraw: async (id: string, options: {
      execute?: boolean;
      reason: string;
    }): Promise<DecisionsWithdrawReturn> => {
      return this.transport.call({
        groupSegments: ["decisions"],
        command: "withdraw",
        body: { id, ...(options ?? {}) },
      });
    }
  };

  readonly devin = {
    auth: {
      /** Validate Devin API credentials */
      check: async (): Promise<DevinAuthCheckReturn> => {
        return this.transport.call({
          groupSegments: ["devin","auth"],
          command: "check",
          body: {},
        });
      }
    },
    sessions: {
      /** Archive a Devin session */
      archive: async (session: string, options?: {
        execute?: boolean;
      }): Promise<DevinSessionsArchiveReturn> => {
        return this.transport.call({
          groupSegments: ["devin","sessions"],
          command: "archive",
          body: { session, ...(options ?? {}) },
        });
      },
      /** List and cache session attachments */
      attachments: async (session: string, options?: {
        cached?: boolean;
      }): Promise<DevinSessionsAttachmentsReturn> => {
        return this.transport.call({
          groupSegments: ["devin","sessions"],
          command: "attachments",
          body: { session, ...(options ?? {}) },
        });
      },
      /** Create a Devin session */
      create: async (options?: {
        advancedMode?: string;
        asUser?: string;
        attachmentUrl?: string[];
        bypassApproval?: boolean;
        childPlaybook?: string;
        devinId?: string;
        devinMode?: string;
        execute?: boolean;
        knowledge?: string[];
        maxAcu?: string;
        noMaxAcuLimit?: boolean;
        noResumable?: boolean;
        platform?: string;
        playbook?: string;
        project?: string;
        prompt?: string;
        promptFile?: string;
        proxRun?: string;
        repo?: string[];
        resumable?: boolean;
        secret?: string[];
        sessionLink?: string[];
        sessionSecret?: string[];
        structuredOutputRequired?: boolean;
        structuredOutputSchema?: string;
        tag?: string[];
        task?: string;
        title?: string;
      }): Promise<DevinSessionsCreateReturn> => {
        return this.transport.call({
          groupSegments: ["devin","sessions"],
          command: "create",
          body: { ...(options ?? {}) },
        });
      },
      /** Show Devin session insights/activity summary */
      insights: async (session: string, options?: {
        execute?: boolean;
        generate?: boolean;
      }): Promise<DevinSessionsInsightsReturn> => {
        return this.transport.call({
          groupSegments: ["devin","sessions"],
          command: "insights",
          body: { session, ...(options ?? {}) },
        });
      },
      /** List local or remote Devin sessions */
      list: async (options?: {
        fields?: string;
        limit?: string;
        offset?: string;
        remote?: boolean;
        status?: string;
        tag?: string;
      }): Promise<DevinSessionsListReturn> => {
        return this.transport.call({
          groupSegments: ["devin","sessions"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** List and cache session messages */
      messages: async (session: string, options?: {
        cached?: boolean;
      }): Promise<DevinSessionsMessagesReturn> => {
        return this.transport.call({
          groupSegments: ["devin","sessions"],
          command: "messages",
          body: { session, ...(options ?? {}) },
        });
      },
      /** Send a message to a Devin session */
      send: async (session: string, message: string, options?: {
        asUser?: string;
        execute?: boolean;
      }): Promise<DevinSessionsSendReturn> => {
        return this.transport.call({
          groupSegments: ["devin","sessions"],
          command: "send",
          body: { session, message, ...(options ?? {}) },
        });
      },
      /** Show one Devin session */
      show: async (session: string, options?: {
        sync?: boolean;
      }): Promise<DevinSessionsShowReturn> => {
        return this.transport.call({
          groupSegments: ["devin","sessions"],
          command: "show",
          body: { session, ...(options ?? {}) },
        });
      },
      /** Sync session status, messages and attachments */
      sync: async (session: string, options?: {
        artifacts?: boolean;
        insights?: boolean;
      }): Promise<DevinSessionsSyncReturn> => {
        return this.transport.call({
          groupSegments: ["devin","sessions"],
          command: "sync",
          body: { session, ...(options ?? {}) },
        });
      },
      /** Terminate a Devin session */
      terminate: async (session: string, options?: {
        archive?: boolean;
      }): Promise<DevinSessionsTerminateReturn> => {
        return this.transport.call({
          groupSegments: ["devin","sessions"],
          command: "terminate",
          body: { session, ...(options ?? {}) },
        });
      }
    }
  };

  readonly eval = {
    /** Run an eval task spec and persist artifacts */
    run: async (specPath: string, options?: {
      output?: string;
    }): Promise<EvalRunReturn> => {
      return this.transport.call({
        groupSegments: ["eval"],
        command: "run",
        body: { specPath, ...(options ?? {}) },
      });
    }
  };

  readonly feedback = {
    /** Submit structured feedback to Ravi Console (dry-run by default; requires --execute) */
    send: async (message: string[], options?: {
      console?: string;
      execute?: boolean;
      kind?: string;
      metadataJson?: string;
      project?: string;
      severity?: string;
      surface?: string;
      tag?: string;
      title?: string;
      url?: string;
    }): Promise<FeedbackSendReturn> => {
      return this.transport.call({
        groupSegments: ["feedback"],
        command: "send",
        body: { message, ...(options ?? {}) },
      });
    }
  };

  readonly gmail = {
    /** List messages in the connected Gmail mailbox */
    list: async (options?: {
      approval?: string;
      connector?: string;
      cursor?: string;
      label?: string;
      max?: string;
      q?: string;
      shared?: boolean;
    }): Promise<GmailListReturn> => {
      return this.transport.call({
        groupSegments: ["gmail"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Read a single Gmail message */
    read: async (id: string, options?: {
      approval?: string;
      connector?: string;
      format?: string;
      shared?: boolean;
    }): Promise<GmailReadReturn> => {
      return this.transport.call({
        groupSegments: ["gmail"],
        command: "read",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Send an email through Gmail */
    send: async (options?: {
      approval?: string;
      bcc?: string;
      body?: string;
      cc?: string;
      connector?: string;
      execute?: boolean;
      html?: string;
      inReplyTo?: string;
      shared?: boolean;
      subject?: string;
      to?: string;
    }): Promise<GmailSendReturn> => {
      return this.transport.call({
        groupSegments: ["gmail"],
        command: "send",
        body: { ...(options ?? {}) },
      });
    }
  };

  readonly heartbeat = {
    /** Disable heartbeat for an agent */
    disable: async (id: string): Promise<HeartbeatDisableReturn> => {
      return this.transport.call({
        groupSegments: ["heartbeat"],
        command: "disable",
        body: { id },
      });
    },
    /** Enable heartbeat for an agent */
    enable: async (id: string, interval?: string): Promise<HeartbeatEnableReturn> => {
      return this.transport.call({
        groupSegments: ["heartbeat"],
        command: "enable",
        body: { id, interval },
      });
    },
    /** Set heartbeat property */
    set: async (id: string, key: string, value: string): Promise<HeartbeatSetReturn> => {
      return this.transport.call({
        groupSegments: ["heartbeat"],
        command: "set",
        body: { id, key, value },
      });
    },
    /** Show heartbeat config for an agent */
    show: async (id: string): Promise<HeartbeatShowReturn> => {
      return this.transport.call({
        groupSegments: ["heartbeat"],
        command: "show",
        body: { id },
      });
    },
    /** Show heartbeat status for all agents */
    status: async (options?: {
      fields?: string;
    }): Promise<HeartbeatStatusReturn> => {
      return this.transport.call({
        groupSegments: ["heartbeat"],
        command: "status",
        body: { ...(options ?? {}) },
      });
    },
    /** Manually trigger a heartbeat */
    trigger: async (id: string, options?: {
      execute?: boolean;
    }): Promise<HeartbeatTriggerReturn> => {
      return this.transport.call({
        groupSegments: ["heartbeat"],
        command: "trigger",
        body: { id, ...(options ?? {}) },
      });
    }
  };

  readonly hooks = {
    /** Create a new runtime hook */
    create: async (name: string, options?: {
      action?: string;
      agent?: string;
      async?: boolean;
      barrier?: string;
      cooldown?: string;
      dedupeKey?: string;
      disabled?: boolean;
      event?: string;
      matcher?: string;
      message?: string;
      role?: string;
      scope?: string;
      session?: string;
      targetSession?: string;
      targetTask?: string;
      task?: string;
      workspace?: string;
    }): Promise<HooksCreateReturn> => {
      return this.transport.call({
        groupSegments: ["hooks"],
        command: "create",
        body: { name, ...(options ?? {}) },
      });
    },
    /** Disable a hook */
    disable: async (id: string): Promise<HooksDisableReturn> => {
      return this.transport.call({
        groupSegments: ["hooks"],
        command: "disable",
        body: { id },
      });
    },
    /** Enable a hook */
    enable: async (id: string): Promise<HooksEnableReturn> => {
      return this.transport.call({
        groupSegments: ["hooks"],
        command: "enable",
        body: { id },
      });
    },
    /** List configured hooks */
    list: async (options?: {
      fields?: string;
      limit?: string;
      offset?: string;
      tag?: string;
    }): Promise<HooksListReturn> => {
      return this.transport.call({
        groupSegments: ["hooks"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Delete a hook */
    rm: async (id: string, options?: {
      execute?: boolean;
    }): Promise<HooksRmReturn> => {
      return this.transport.call({
        groupSegments: ["hooks"],
        command: "rm",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Show hook details */
    show: async (id: string): Promise<HooksShowReturn> => {
      return this.transport.call({
        groupSegments: ["hooks"],
        command: "show",
        body: { id },
      });
    },
    /** Execute a hook once with a synthetic event */
    test: async (id: string, options?: {
      execute?: boolean;
    }): Promise<HooksTestReturn> => {
      return this.transport.call({
        groupSegments: ["hooks"],
        command: "test",
        body: { id, ...(options ?? {}) },
      });
    }
  };

  readonly identity = {
    /** Send the message author a private link to approve in the Console */
    link: async (): Promise<IdentityLinkReturn> => {
      return this.transport.call({
        groupSegments: ["identity"],
        command: "link",
        body: {},
      });
    },
    /** Remove the message author's Console link on this installation */
    unlink: async (): Promise<IdentityUnlinkReturn> => {
      return this.transport.call({
        groupSegments: ["identity"],
        command: "unlink",
        body: {},
      });
    }
  };

  readonly image = {
    atlas: {
      /** Split an image atlas/contact sheet into deterministic crop artifacts */
      split: async (input: string, options?: {
        account?: string;
        background?: string;
        caption?: string;
        channel?: string;
        cols?: string;
        execute?: boolean;
        fit?: string;
        fuzz?: string;
        mode?: string;
        names?: string;
        output?: string;
        pad?: string;
        parentArtifact?: string;
        rows?: string;
        send?: boolean;
        size?: string;
        threadId?: string;
        to?: string;
      }): Promise<ImageAtlasSplitReturn> => {
        return this.transport.call({
          groupSegments: ["image","atlas"],
          command: "split",
          body: { input, ...(options ?? {}) },
        });
      }
    },
    /** Generate an image from a text prompt */
    generate: async (prompt: string, options?: {
      artifactId?: string;
      aspect?: string;
      async?: boolean;
      asyncWorker?: boolean;
      background?: string;
      caption?: string;
      compression?: string;
      execute?: boolean;
      format?: string;
      mode?: string;
      model?: string;
      output?: string;
      provider?: string;
      quality?: string;
      send?: boolean;
      size?: string;
      source?: string;
      sync?: boolean;
    }): Promise<ImageGenerateReturn> => {
      return this.transport.call({
        groupSegments: ["image"],
        command: "generate",
        body: { prompt, ...(options ?? {}) },
      });
    }
  };

  readonly inbox = {
    /** Archive a local inbox item */
    archive: async (item: string): Promise<InboxArchiveReturn> => {
      return this.transport.call({
        groupSegments: ["inbox"],
        command: "archive",
        body: { item },
      });
    },
    /** Disable inbox polling for the current Console+org */
    disable: async (): Promise<InboxDisableReturn> => {
      return this.transport.call({
        groupSegments: ["inbox"],
        command: "disable",
        body: {},
      });
    },
    /** Mark a local inbox item done */
    done: async (item: string): Promise<InboxDoneReturn> => {
      return this.transport.call({
        groupSegments: ["inbox"],
        command: "done",
        body: { item },
      });
    },
    /** Enable inbox polling for the current Console+org */
    enable: async (): Promise<InboxEnableReturn> => {
      return this.transport.call({
        groupSegments: ["inbox"],
        command: "enable",
        body: {},
      });
    },
    /** List recently delivered inbox items in the local mirror */
    items: async (options?: {
      fields?: string;
      limit?: string;
    }): Promise<InboxItemsReturn> => {
      return this.transport.call({
        groupSegments: ["inbox"],
        command: "items",
        body: { ...(options ?? {}) },
      });
    },
    /** List local inbox items */
    list: async (options?: {
      fields?: string;
      includeArchived?: boolean;
      limit?: string;
      offset?: string;
      source?: string;
      status?: string;
    }): Promise<InboxListReturn> => {
      return this.transport.call({
        groupSegments: ["inbox"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Run a single inbox poll cycle (foreground) */
    poll: async (options?: {
      once?: boolean;
    }): Promise<InboxPollReturn> => {
      return this.transport.call({
        groupSegments: ["inbox"],
        command: "poll",
        body: { ...(options ?? {}) },
      });
    },
    /** Read one local inbox item and mark it seen */
    read: async (item: string): Promise<InboxReadReturn> => {
      return this.transport.call({
        groupSegments: ["inbox"],
        command: "read",
        body: { item },
      });
    },
    /** Republish a locally stored inbox item to NATS */
    replay: async (ref: string, options?: {
      execute?: boolean;
    }): Promise<InboxReplayReturn> => {
      return this.transport.call({
        groupSegments: ["inbox"],
        command: "replay",
        body: { ref, ...(options ?? {}) },
      });
    },
    /** Snooze a local inbox item until a timestamp */
    snooze: async (item: string, options?: {
      until?: string;
    }): Promise<InboxSnoozeReturn> => {
      return this.transport.call({
        groupSegments: ["inbox"],
        command: "snooze",
        body: { item, ...(options ?? {}) },
      });
    },
    /** List local inbox source domains */
    sources: async (): Promise<InboxSourcesReturn> => {
      return this.transport.call({
        groupSegments: ["inbox"],
        command: "sources",
        body: {},
      });
    },
    /** Show inbox poller status and subscriptions */
    status: async (): Promise<InboxStatusReturn> => {
      return this.transport.call({
        groupSegments: ["inbox"],
        command: "status",
        body: {},
      });
    }
  };

  readonly insights = {
    /** Create a new insight with lineage captured from the current runtime context */
    create: async (summary: string, options?: {
      agent?: string;
      artifact?: string;
      autoContext?: boolean;
      comment?: string;
      confidence?: string;
      detail?: string;
      importance?: string;
      kind?: string;
      linkId?: string;
      linkType?: string;
      profile?: string;
      session?: string;
      tag?: string[];
      task?: string;
    }): Promise<InsightsCreateReturn> => {
      return this.transport.call({
        groupSegments: ["insights"],
        command: "create",
        body: { summary, ...(options ?? {}) },
      });
    },
    /** List recent insights with optional filters */
    list: async (options?: {
      agent?: string;
      confidence?: string;
      fields?: string;
      importance?: string;
      kind?: string;
      limit?: string;
      offset?: string;
      profile?: string;
      query?: string;
      rich?: boolean;
      session?: string;
      tag?: string;
      task?: string;
    }): Promise<InsightsListReturn> => {
      return this.transport.call({
        groupSegments: ["insights"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Search insights by free text */
    search: async (text: string, options?: {
      fields?: string;
      limit?: string;
    }): Promise<InsightsSearchReturn> => {
      return this.transport.call({
        groupSegments: ["insights"],
        command: "search",
        body: { text, ...(options ?? {}) },
      });
    },
    /** Show one insight with lineage and comments */
    show: async (id: string): Promise<InsightsShowReturn> => {
      return this.transport.call({
        groupSegments: ["insights"],
        command: "show",
        body: { id },
      });
    }
  };

  readonly instances = {
    /** Create a new instance */
    create: async (name: string, options?: {
      agent?: string;
      channel?: string;
      contactIntakeMode?: string;
      dmPolicy?: string;
      groupPolicy?: string;
    }): Promise<InstancesCreateReturn> => {
      return this.transport.call({
        groupSegments: ["instances"],
        command: "create",
        body: { name, ...(options ?? {}) },
      });
    },
    /** Delete an instance (soft-delete, recoverable) */
    delete: async (name: string): Promise<InstancesDeleteReturn> => {
      return this.transport.call({
        groupSegments: ["instances"],
        command: "delete",
        body: { name },
      });
    },
    /** List soft-deleted instances */
    deleted: async (): Promise<InstancesDeletedReturn> => {
      return this.transport.call({
        groupSegments: ["instances"],
        command: "deleted",
        body: {},
      });
    },
    /** Disable an instance in Ravi without changing omni */
    disable: async (target: string): Promise<InstancesDisableReturn> => {
      return this.transport.call({
        groupSegments: ["instances"],
        command: "disable",
        body: { target },
      });
    },
    /** Disconnect an instance from omni */
    disconnect: async (name: string): Promise<InstancesDisconnectReturn> => {
      return this.transport.call({
        groupSegments: ["instances"],
        command: "disconnect",
        body: { name },
      });
    },
    /** Enable an instance in Ravi without changing omni */
    enable: async (target: string): Promise<InstancesEnableReturn> => {
      return this.transport.call({
        groupSegments: ["instances"],
        command: "enable",
        body: { target },
      });
    },
    /** Get an instance property */
    get: async (name: string, key: string): Promise<InstancesGetReturn> => {
      return this.transport.call({
        groupSegments: ["instances"],
        command: "get",
        body: { name, key },
      });
    },
    /** List all instances */
    list: async (options?: {
      fields?: string;
      limit?: string;
      offset?: string;
      tag?: string;
    }): Promise<InstancesListReturn> => {
      return this.transport.call({
        groupSegments: ["instances"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    pending: {
      /** Approve a pending contact or chat */
      approve: async (name: string, contact: string, options?: {
        agent?: string;
      }): Promise<InstancesPendingApproveReturn> => {
        return this.transport.call({
          groupSegments: ["instances","pending"],
          command: "approve",
          body: { name, contact, ...(options ?? {}) },
        });
      },
      /** List pending contacts and chats for an instance */
      list: async (name: string, options?: {
        limit?: string;
        offset?: string;
      }): Promise<InstancesPendingListReturn> => {
        return this.transport.call({
          groupSegments: ["instances","pending"],
          command: "list",
          body: { name, ...(options ?? {}) },
        });
      },
      /** Reject and remove a pending contact or chat */
      reject: async (name: string, contact: string, options?: {
        execute?: boolean;
      }): Promise<InstancesPendingRejectReturn> => {
        return this.transport.call({
          groupSegments: ["instances","pending"],
          command: "reject",
          body: { name, contact, ...(options ?? {}) },
        });
      }
    },
    /** Restore a soft-deleted instance */
    restore: async (name: string): Promise<InstancesRestoreReturn> => {
      return this.transport.call({
        groupSegments: ["instances"],
        command: "restore",
        body: { name },
      });
    },
    routes: {
      /** Add a route to an instance */
      add: async (name: string, pattern: string, agent: string, options?: {
        allowRuntimeMismatch?: boolean;
        channel?: string;
        dmScope?: string;
        policy?: string;
        priority?: string;
        session?: string;
      }): Promise<InstancesRoutesAddReturn> => {
        return this.transport.call({
          groupSegments: ["instances","routes"],
          command: "add",
          body: { name, pattern, agent, ...(options ?? {}) },
        });
      },
      /** List soft-deleted routes */
      deleted: async (name?: string): Promise<InstancesRoutesDeletedReturn> => {
        return this.transport.call({
          groupSegments: ["instances","routes"],
          command: "deleted",
          body: { name },
        });
      },
      /** List routes for an instance */
      list: async (name: string, options?: {
        limit?: string;
        offset?: string;
        tag?: string;
      }): Promise<InstancesRoutesListReturn> => {
        return this.transport.call({
          groupSegments: ["instances","routes"],
          command: "list",
          body: { name, ...(options ?? {}) },
        });
      },
      /** Remove a route (soft-delete, recoverable) */
      remove: async (name: string, pattern: string, options?: {
        allowRuntimeMismatch?: boolean;
      }): Promise<InstancesRoutesRemoveReturn> => {
        return this.transport.call({
          groupSegments: ["instances","routes"],
          command: "remove",
          body: { name, pattern, ...(options ?? {}) },
        });
      },
      /** Restore a soft-deleted route */
      restore: async (name: string, pattern: string, options?: {
        allowRuntimeMismatch?: boolean;
      }): Promise<InstancesRoutesRestoreReturn> => {
        return this.transport.call({
          groupSegments: ["instances","routes"],
          command: "restore",
          body: { name, pattern, ...(options ?? {}) },
        });
      },
      /** Set a route property */
      set: async (name: string, pattern: string, key: string, value: string, options?: {
        allowRuntimeMismatch?: boolean;
      }): Promise<InstancesRoutesSetReturn> => {
        return this.transport.call({
          groupSegments: ["instances","routes"],
          command: "set",
          body: { name, pattern, key, value, ...(options ?? {}) },
        });
      },
      /** Show route details */
      show: async (name: string, pattern: string): Promise<InstancesRoutesShowReturn> => {
        return this.transport.call({
          groupSegments: ["instances","routes"],
          command: "show",
          body: { name, pattern },
        });
      }
    },
    /** Set an instance property */
    set: async (name: string, key: string, value: string): Promise<InstancesSetReturn> => {
      return this.transport.call({
        groupSegments: ["instances"],
        command: "set",
        body: { name, key, value },
      });
    },
    /** Show instance details */
    show: async (name: string): Promise<InstancesShowReturn> => {
      return this.transport.call({
        groupSegments: ["instances"],
        command: "show",
        body: { name },
      });
    },
    /** Show connection status for an instance */
    status: async (name: string): Promise<InstancesStatusReturn> => {
      return this.transport.call({
        groupSegments: ["instances"],
        command: "status",
        body: { name },
      });
    },
    /** Explain which runtime, DB, and live instance this CLI would affect */
    target: async (name: string, options?: {
      channel?: string;
      pattern?: string;
    }): Promise<InstancesTargetReturn> => {
      return this.transport.call({
        groupSegments: ["instances"],
        command: "target",
        body: { name, ...(options ?? {}) },
      });
    }
  };

  readonly invites = {
    /** Create a single-use organization invite link */
    create: async (options?: {
      console?: string;
      email?: string;
      execute?: boolean;
      reason?: string;
      role?: string;
    }): Promise<InvitesCreateReturn> => {
      return this.transport.call({
        groupSegments: ["invites"],
        command: "create",
        body: { ...(options ?? {}) },
      });
    },
    /** List pending organization invites */
    list: async (options?: {
      console?: string;
      limit?: string;
      offset?: string;
    }): Promise<InvitesListReturn> => {
      return this.transport.call({
        groupSegments: ["invites"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Revoke a pending invite link */
    revoke: async (inviteId: string, options?: {
      console?: string;
    }): Promise<InvitesRevokeReturn> => {
      return this.transport.call({
        groupSegments: ["invites"],
        command: "revoke",
        body: { inviteId, ...(options ?? {}) },
      });
    }
  };

  readonly jobs = {
    /** Finish a detached job and deliver its outcome (internal: detach wrapper) */
    finish: async (options?: {
      exit?: string;
      id?: string;
      silent?: boolean;
    }): Promise<JobsFinishReturn> => {
      return this.transport.call({
        groupSegments: ["jobs"],
        command: "finish",
        body: { ...(options ?? {}) },
      });
    },
    /** Stop a running job */
    kill: async (id: string): Promise<JobsKillReturn> => {
      return this.transport.call({
        groupSegments: ["jobs"],
        command: "kill",
        body: { id },
      });
    },
    /** List jobs */
    list: async (options?: {
      all?: boolean;
      limit?: string;
      offset?: string;
      session?: string;
    }): Promise<JobsListReturn> => {
      return this.transport.call({
        groupSegments: ["jobs"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Register a job that is already running (internal: detach wrapper) */
    register: async (options?: {
      agent?: string;
      command?: string;
      cwd?: string;
      exit?: string;
      id?: string;
      log?: string;
      pid?: string;
      session?: string;
    }): Promise<JobsRegisterReturn> => {
      return this.transport.call({
        groupSegments: ["jobs"],
        command: "register",
        body: { ...(options ?? {}) },
      });
    },
    /** Start a long command in the background and return immediately */
    run: async (command: string[], options?: {
      agent?: string;
      cwd?: string;
      session?: string;
      wait?: boolean;
    }): Promise<JobsRunReturn> => {
      return this.transport.call({
        groupSegments: ["jobs"],
        command: "run",
        body: { command, ...(options ?? {}) },
      });
    },
    /** Show one job */
    show: async (id: string): Promise<JobsShowReturn> => {
      return this.transport.call({
        groupSegments: ["jobs"],
        command: "show",
        body: { id },
      });
    },
    /** Print the job log tail */
    tail: async (id: string, options?: {
      lines?: string;
    }): Promise<JobsTailReturn> => {
      return this.transport.call({
        groupSegments: ["jobs"],
        command: "tail",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Wait for a job to finish */
    wait: async (id: string, options?: {
      timeout?: string;
    }): Promise<JobsWaitReturn> => {
      return this.transport.call({
        groupSegments: ["jobs"],
        command: "wait",
        body: { id, ...(options ?? {}) },
      });
    }
  };

  readonly knowledge = {
    /** Archive or redact what Knowledge keeps */
    forget: async (id?: string, options?: {
      about?: string;
      execute?: boolean;
      redact?: boolean;
    }): Promise<KnowledgeForgetReturn> => {
      return this.transport.call({
        groupSegments: ["knowledge"],
        command: "forget",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Show which page routes are marked for clients */
    marks: async (options?: {
      url?: string;
    }): Promise<KnowledgeMarksReturn> => {
      return this.transport.call({
        groupSegments: ["knowledge"],
        command: "marks",
        body: { ...(options ?? {}) },
      });
    },
    /** Propose a note, answer, correction or transcript to the Console */
    propose: async (options?: {
      audience?: string;
      correction?: string;
      execute?: boolean;
      from?: string[];
      gap?: string;
      note?: string;
      project?: string;
      supersedes?: string;
      transcript?: string;
    }): Promise<KnowledgeProposeReturn> => {
      return this.transport.call({
        groupSegments: ["knowledge"],
        command: "propose",
        body: { ...(options ?? {}) },
      });
    },
    /** Show one result with its neighbours */
    read: async (ref: string, options?: {
      around?: string;
    }): Promise<KnowledgeReadReturn> => {
      return this.transport.call({
        groupSegments: ["knowledge"],
        command: "read",
        body: { ref, ...(options ?? {}) },
      });
    },
    /** Save a fact about a contact or chat */
    remember: async (text?: string, options?: {
      about?: string;
      agent?: string;
      confirm?: string;
      key?: string;
      kind?: string;
    }): Promise<KnowledgeRememberReturn> => {
      return this.transport.call({
        groupSegments: ["knowledge"],
        command: "remember",
        body: { text, ...(options ?? {}) },
      });
    },
    /** Search meetings, pages, notes and local history, with sources */
    search: async (query: string, options?: {
      about?: string;
      limit?: string;
      localOnly?: boolean;
      project?: string;
      since?: string;
      type?: string;
      who?: string;
    }): Promise<KnowledgeSearchReturn> => {
      return this.transport.call({
        groupSegments: ["knowledge"],
        command: "search",
        body: { query, ...(options ?? {}) },
      });
    },
    /** Show what Knowledge indexes and what is failing */
    sources: async (options?: {
      failing?: boolean;
    }): Promise<KnowledgeSourcesReturn> => {
      return this.transport.call({
        groupSegments: ["knowledge"],
        command: "sources",
        body: { ...(options ?? {}) },
      });
    },
    /** Show what a search returned and cited */
    why: async (options?: {
      last?: boolean;
      limit?: string;
      run?: string;
      session?: string;
    }): Promise<KnowledgeWhyReturn> => {
      return this.transport.call({
        groupSegments: ["knowledge"],
        command: "why",
        body: { ...(options ?? {}) },
      });
    }
  };

  readonly mail = {
    accounts: {
      /** Create or update a local mail provider account */
      create: async (options?: {
        credentialsRef?: string;
        id?: string;
        name?: string;
        provider?: string;
      }): Promise<MailAccountsCreateReturn> => {
        return this.transport.call({
          groupSegments: ["mail","accounts"],
          command: "create",
          body: { ...(options ?? {}) },
        });
      },
      /** List local mail accounts */
      list: async (options?: {
        fields?: string;
        limit?: string;
        offset?: string;
        provider?: string;
        status?: string;
      }): Promise<MailAccountsListReturn> => {
        return this.transport.call({
          groupSegments: ["mail","accounts"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Run one local provider sync tick for an account */
      sync: async (account: string, options?: {
        once?: boolean;
      }): Promise<MailAccountsSyncReturn> => {
        return this.transport.call({
          groupSegments: ["mail","accounts"],
          command: "sync",
          body: { account, ...(options ?? {}) },
        });
      }
    },
    domains: {
      /** Register a managed Ravi Mail domain in Console */
      create: async (domain: string, options?: {
        console?: string;
      }): Promise<MailDomainsCreateReturn> => {
        return this.transport.call({
          groupSegments: ["mail","domains"],
          command: "create",
          body: { domain, ...(options ?? {}) },
        });
      },
      /** List managed Ravi Mail domains through Console */
      list: async (options?: {
        console?: string;
        limit?: string;
        offset?: string;
      }): Promise<MailDomainsListReturn> => {
        return this.transport.call({
          groupSegments: ["mail","domains"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      }
    },
    mailboxes: {
      /** Create or update a local mailbox projection */
      create: async (address: string, options?: {
        account?: string;
        default?: boolean;
        name?: string;
        providerMailboxId?: string;
        role?: string;
      }): Promise<MailMailboxesCreateReturn> => {
        return this.transport.call({
          groupSegments: ["mail","mailboxes"],
          command: "create",
          body: { address, ...(options ?? {}) },
        });
      },
      /** Disable a local mailbox projection */
      disable: async (mailbox: string): Promise<MailMailboxesDisableReturn> => {
        return this.transport.call({
          groupSegments: ["mail","mailboxes"],
          command: "disable",
          body: { mailbox },
        });
      },
      /** List local mailboxes */
      list: async (options?: {
        account?: string;
        fields?: string;
        limit?: string;
        offset?: string;
        status?: string;
      }): Promise<MailMailboxesListReturn> => {
        return this.transport.call({
          groupSegments: ["mail","mailboxes"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Show a local mailbox */
      show: async (mailbox: string): Promise<MailMailboxesShowReturn> => {
        return this.transport.call({
          groupSegments: ["mail","mailboxes"],
          command: "show",
          body: { mailbox },
        });
      }
    },
    messages: {
      /** Import one normalized provider message into the local mailbox */
      import: async (options?: {
        body?: string;
        from?: string;
        mailbox?: string;
        provider?: string;
        providerMessageId?: string;
        providerThreadId?: string;
        rfcMessageId?: string;
        subject?: string;
        to?: string;
      }): Promise<MailMessagesImportReturn> => {
        return this.transport.call({
          groupSegments: ["mail","messages"],
          command: "import",
          body: { ...(options ?? {}) },
        });
      },
      /** List local mail messages */
      list: async (options?: {
        addresses?: boolean;
        fields?: string;
        limit?: string;
        mailbox?: string;
        offset?: string;
        query?: string;
        status?: string;
      }): Promise<MailMessagesListReturn> => {
        return this.transport.call({
          groupSegments: ["mail","messages"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Read a local mail message */
      read: async (message: string, options?: {
        addresses?: boolean;
      }): Promise<MailMessagesReadReturn> => {
        return this.transport.call({
          groupSegments: ["mail","messages"],
          command: "read",
          body: { message, ...(options ?? {}) },
        });
      },
      /** Search local mail messages */
      search: async (query: string, options?: {
        limit?: string;
        mailbox?: string;
      }): Promise<MailMessagesSearchReturn> => {
        return this.transport.call({
          groupSegments: ["mail","messages"],
          command: "search",
          body: { query, ...(options ?? {}) },
        });
      }
    },
    outbox: {
      /** Inspect a local outbox row */
      inspect: async (outbox: string): Promise<MailOutboxInspectReturn> => {
        return this.transport.call({
          groupSegments: ["mail","outbox"],
          command: "inspect",
          body: { outbox },
        });
      },
      /** List local outbox rows */
      list: async (options?: {
        fields?: string;
        limit?: string;
        mailbox?: string;
        offset?: string;
        status?: string;
      }): Promise<MailOutboxListReturn> => {
        return this.transport.call({
          groupSegments: ["mail","outbox"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Move a failed/dead local outbox row back to pending */
      retry: async (outbox: string): Promise<MailOutboxRetryReturn> => {
        return this.transport.call({
          groupSegments: ["mail","outbox"],
          command: "retry",
          body: { outbox },
        });
      },
      /** Show local mail outbox status */
      status: async (): Promise<MailOutboxStatusReturn> => {
        return this.transport.call({
          groupSegments: ["mail","outbox"],
          command: "status",
          body: {},
        });
      }
    },
    providers: {
      /** List known mail providers and local account counts */
      list: async (options?: {
        fields?: string;
        limit?: string;
        offset?: string;
      }): Promise<MailProvidersListReturn> => {
        return this.transport.call({
          groupSegments: ["mail","providers"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      raviMail: {
        mailboxes: {
          /** Create a Ravi Mail provider mailbox through Console */
          create: async (addressOrLocalPart: string, options?: {
            console?: string;
            domain?: string;
          }): Promise<MailProvidersRaviMailMailboxesCreateReturn> => {
            return this.transport.call({
              groupSegments: ["mail","providers","ravi-mail","mailboxes"],
              command: "create",
              body: { addressOrLocalPart, ...(options ?? {}) },
            });
          },
          /** Disable a managed Ravi Mail provider mailbox and active routes */
          disable: async (mailbox: string, options?: {
            console?: string;
          }): Promise<MailProvidersRaviMailMailboxesDisableReturn> => {
            return this.transport.call({
              groupSegments: ["mail","providers","ravi-mail","mailboxes"],
              command: "disable",
              body: { mailbox, ...(options ?? {}) },
            });
          },
          /** List Ravi Mail provider mailboxes through Console */
          list: async (options?: {
            console?: string;
            domain?: string;
            limit?: string;
            offset?: string;
          }): Promise<MailProvidersRaviMailMailboxesListReturn> => {
            return this.transport.call({
              groupSegments: ["mail","providers","ravi-mail","mailboxes"],
              command: "list",
              body: { ...(options ?? {}) },
            });
          },
          /** Show Ravi Mail provider mailbox metadata */
          show: async (mailbox: string, options?: {
            console?: string;
          }): Promise<MailProvidersRaviMailMailboxesShowReturn> => {
            return this.transport.call({
              groupSegments: ["mail","providers","ravi-mail","mailboxes"],
              command: "show",
              body: { mailbox, ...(options ?? {}) },
            });
          }
        },
        messages: {
          /** List Ravi Mail provider message metadata */
          list: async (options?: {
            addresses?: boolean;
            console?: string;
            limit?: string;
            mailbox?: string;
            offset?: string;
          }): Promise<MailProvidersRaviMailMessagesListReturn> => {
            return this.transport.call({
              groupSegments: ["mail","providers","ravi-mail","messages"],
              command: "list",
              body: { ...(options ?? {}) },
            });
          },
          /** Read one authorized Ravi Mail provider message body through Console */
          read: async (message: string, options?: {
            console?: string;
            payload?: string;
          }): Promise<MailProvidersRaviMailMessagesReadReturn> => {
            return this.transport.call({
              groupSegments: ["mail","providers","ravi-mail","messages"],
              command: "read",
              body: { message, ...(options ?? {}) },
            });
          },
          /** Show Ravi Mail provider message metadata */
          show: async (message: string, options?: {
            addresses?: boolean;
            console?: string;
          }): Promise<MailProvidersRaviMailMessagesShowReturn> => {
            return this.transport.call({
              groupSegments: ["mail","providers","ravi-mail","messages"],
              command: "show",
              body: { message, ...(options ?? {}) },
            });
          }
        },
        /** Send mail directly through Console Ravi Mail */
        send: async (options?: {
          body?: string;
          console?: string;
          execute?: boolean;
          from?: string;
          idempotencyKey?: string;
          subject?: string;
          to?: string;
        }): Promise<MailProvidersRaviMailSendReturn> => {
          return this.transport.call({
            groupSegments: ["mail","providers","ravi-mail"],
            command: "send",
            body: { ...(options ?? {}) },
          });
        }
      }
    },
    /** Queue a local reply in the outbox */
    reply: async (message: string, options?: {
      bcc?: string;
      body?: string;
      cc?: string;
      execute?: boolean;
      from?: string;
      idempotencyKey?: string;
      subject?: string;
      to?: string;
    }): Promise<MailReplyReturn> => {
      return this.transport.call({
        groupSegments: ["mail"],
        command: "reply",
        body: { message, ...(options ?? {}) },
      });
    },
    /** Queue mail in the local outbox */
    send: async (options?: {
      body?: string;
      execute?: boolean;
      from?: string;
      idempotencyKey?: string;
      subject?: string;
      to?: string;
    }): Promise<MailSendReturn> => {
      return this.transport.call({
        groupSegments: ["mail"],
        command: "send",
        body: { ...(options ?? {}) },
      });
    },
    threads: {
      /** Read a local mail thread and its safe message timeline */
      read: async (thread: string, options?: {
        addresses?: boolean;
      }): Promise<MailThreadsReadReturn> => {
        return this.transport.call({
          groupSegments: ["mail","threads"],
          command: "read",
          body: { thread, ...(options ?? {}) },
        });
      }
    }
  };

  readonly mcp = {
    /** Register an MCP server (http URL or stdio command); dry-run unless --execute */
    add: async (name: string, options?: {
      agent?: string[];
      arg?: string[];
      auth?: string;
      command?: string;
      env?: string[];
      execute?: boolean;
      protocol?: string;
      url?: string;
      urlStdin?: boolean;
    }): Promise<McpAddReturn> => {
      return this.transport.call({
        groupSegments: ["mcp"],
        command: "add",
        body: { name, ...(options ?? {}) },
      });
    },
    /** Attach a registered MCP server to an agent; dry-run unless --execute */
    attach: async (name: string, agent: string, options?: {
      execute?: boolean;
    }): Promise<McpAttachReturn> => {
      return this.transport.call({
        groupSegments: ["mcp"],
        command: "attach",
        body: { name, agent, ...(options ?? {}) },
      });
    },
    /** Call one tool of a registered MCP server for this turn; dry-run unless --execute */
    call: async (server: string, tool: string, options?: {
      agent?: string;
      execute?: boolean;
      input?: string;
      wait?: string;
    }): Promise<McpCallReturn> => {
      return this.transport.call({
        groupSegments: ["mcp"],
        command: "call",
        body: { server, tool, ...(options ?? {}) },
      });
    },
    calls: {
      /** Cancel a background MCP call (applies at once) */
      cancel: async (id: string): Promise<McpCallsCancelReturn> => {
        return this.transport.call({
          groupSegments: ["mcp","calls"],
          command: "cancel",
          body: { id },
        });
      },
      /** List background MCP calls (the operator sees all; a session sees its own) */
      list: async (options?: {
        limit?: string;
        offset?: string;
        server?: string;
        session?: string;
        state?: string;
      }): Promise<McpCallsListReturn> => {
        return this.transport.call({
          groupSegments: ["mcp","calls"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      }
    },
    /** Detach an MCP server from an agent (applies at once) */
    detach: async (name: string, agent: string): Promise<McpDetachReturn> => {
      return this.transport.call({
        groupSegments: ["mcp"],
        command: "detach",
        body: { name, agent },
      });
    },
    /** Disable an MCP server for every agent (applies at once) */
    disable: async (name: string): Promise<McpDisableReturn> => {
      return this.transport.call({
        groupSegments: ["mcp"],
        command: "disable",
        body: { name },
      });
    },
    /** Enable a disabled MCP server; dry-run unless --execute */
    enable: async (name: string, options?: {
      execute?: boolean;
    }): Promise<McpEnableReturn> => {
      return this.transport.call({
        groupSegments: ["mcp"],
        command: "enable",
        body: { name, ...(options ?? {}) },
      });
    },
    /** List registered MCP servers and the agents they are attached to */
    list: async (options?: {
      agent?: string;
      limit?: string;
      offset?: string;
    }): Promise<McpListReturn> => {
      return this.transport.call({
        groupSegments: ["mcp"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Forget the stored login of an MCP server, revoking an OAuth grant on its server first (applies at once) */
    logout: async (name: string): Promise<McpLogoutReturn> => {
      return this.transport.call({
        groupSegments: ["mcp"],
        command: "logout",
        body: { name },
      });
    },
    /** Remove an MCP server, its attachments and its stored secrets (applies at once) */
    remove: async (name: string): Promise<McpRemoveReturn> => {
      return this.transport.call({
        groupSegments: ["mcp"],
        command: "remove",
        body: { name },
      });
    },
    /** Change audience, uploads or protocol; widening is a dry-run unless --execute */
    set: async (name: string, options?: {
      agent?: string;
      audience?: string;
      execute?: boolean;
      protocol?: string;
      uploads?: string;
    }): Promise<McpSetReturn> => {
      return this.transport.call({
        groupSegments: ["mcp"],
        command: "set",
        body: { name, ...(options ?? {}) },
      });
    },
    /** Show one MCP server: status, era, extensions, tools, dropped tools and login state (never a token) */
    show: async (name: string): Promise<McpShowReturn> => {
      return this.transport.call({
        groupSegments: ["mcp"],
        command: "show",
        body: { name },
      });
    },
    skills: {
      /** List the skills an MCP server offers (manifests only) and check the pins against them */
      list: async (server: string, options?: {
        agent?: string;
        limit?: string;
        offset?: string;
      }): Promise<McpSkillsListReturn> => {
        return this.transport.call({
          groupSegments: ["mcp","skills"],
          command: "list",
          body: { server, ...(options ?? {}) },
        });
      },
      /** Pin a remote skill of an MCP server to an agent; dry-run unless --execute */
      pin: async (server: string, skill: string, options?: {
        agent?: string;
        digest?: string;
        execute?: boolean;
        external?: boolean;
      }): Promise<McpSkillsPinReturn> => {
        return this.transport.call({
          groupSegments: ["mcp","skills"],
          command: "pin",
          body: { server, skill, ...(options ?? {}) },
        });
      },
      /** Read a pinned remote skill (or one of its files), verified against its approved digest */
      read: async (id: string, options?: {
        agent?: string;
        file?: string;
      }): Promise<McpSkillsReadReturn> => {
        return this.transport.call({
          groupSegments: ["mcp","skills"],
          command: "read",
          body: { id, ...(options ?? {}) },
        });
      },
      /** Unpin a remote skill from an agent (applies at once) */
      unpin: async (id: string, options?: {
        agent?: string;
      }): Promise<McpSkillsUnpinReturn> => {
        return this.transport.call({
          groupSegments: ["mcp","skills"],
          command: "unpin",
          body: { id, ...(options ?? {}) },
        });
      }
    },
    /** List the MCP tools this turn may call (all attached servers, or one) */
    tools: async (server?: string, options?: {
      agent?: string;
      query?: string;
    }): Promise<McpToolsReturn> => {
      return this.transport.call({
        groupSegments: ["mcp"],
        command: "tools",
        body: { server, ...(options ?? {}) },
      });
    }
  };

  readonly media = {
    /** Send a media file (image, video, audio, document) */
    send: async (filePath: string, options?: {
      account?: string;
      caption?: string;
      channel?: string;
      execute?: boolean;
      ptt?: boolean;
      threadId?: string;
      to?: string;
    }): Promise<MediaSendReturn> => {
      return this.transport.call({
        groupSegments: ["media"],
        command: "send",
        body: { filePath, ...(options ?? {}) },
      });
    }
  };

  readonly meetings = {
    /** Download a finished cloud recording into a meeting.raw artifact */
    fetch: async (meetingId: string, options?: {
      noNotify?: boolean;
      out?: string;
      project?: string;
      video?: boolean;
    }): Promise<MeetingsFetchReturn> => {
      return this.transport.call({
        groupSegments: ["meetings"],
        command: "fetch",
        body: { meetingId, ...(options ?? {}) },
      });
    },
    /** Finalize a completed meeting recorder run into a Ravi meeting.raw artifact */
    finalize: async (options?: {
      noPostTranscribe?: boolean;
      runDir?: string;
      title?: string;
    }): Promise<MeetingsFinalizeReturn> => {
      return this.transport.call({
        groupSegments: ["meetings"],
        command: "finalize",
        body: { ...(options ?? {}) },
      });
    },
    /** Join a meeting through a native Ravi meeting provider */
    join: async (options?: {
      agent?: string;
      artifactId?: string;
      asyncWorker?: boolean;
      capture?: string;
      context?: string;
      dryRun?: boolean;
      duration?: string;
      emptyGrace?: string;
      includeSessionContext?: boolean;
      initialPrompt?: string;
      initialPromptDelay?: string;
      live?: boolean;
      local?: boolean;
      maxDuration?: string;
      name?: string;
      out?: string;
      profile?: string;
      profileDir?: string;
      project?: string;
      provider?: string;
      skipFinalize?: boolean;
      sync?: boolean;
      tools?: string;
      url?: string;
      voiceRuntime?: string;
    }): Promise<MeetingsJoinReturn> => {
      return this.transport.call({
        groupSegments: ["meetings"],
        command: "join",
        body: { ...(options ?? {}) },
      });
    },
    /** Ask a cloud meeting bot to leave the call now */
    leave: async (meetingId: string, options?: {
      project?: string;
    }): Promise<MeetingsLeaveReturn> => {
      return this.transport.call({
        groupSegments: ["meetings"],
        command: "leave",
        body: { meetingId, ...(options ?? {}) },
      });
    },
    /** List the project's cloud meeting bots */
    list: async (options?: {
      limit?: string;
      offset?: string;
      project?: string;
    }): Promise<MeetingsListReturn> => {
      return this.transport.call({
        groupSegments: ["meetings"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    profiles: {
      /** Create a reusable meeting profile scaffold */
      init: async (profileId: string, options?: {
        source?: string;
      }): Promise<MeetingsProfilesInitReturn> => {
        return this.transport.call({
          groupSegments: ["meetings","profiles"],
          command: "init",
          body: { profileId, ...(options ?? {}) },
        });
      },
      /** List resolved meeting profiles */
      list: async (options?: {
        fields?: string;
        limit?: string;
        offset?: string;
      }): Promise<MeetingsProfilesListReturn> => {
        return this.transport.call({
          groupSegments: ["meetings","profiles"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Show one resolved meeting profile */
      show: async (profileId: string): Promise<MeetingsProfilesShowReturn> => {
        return this.transport.call({
          groupSegments: ["meetings","profiles"],
          command: "show",
          body: { profileId },
        });
      },
      /** Validate one meeting profile or the whole catalog */
      validate: async (profileId?: string): Promise<MeetingsProfilesValidateReturn> => {
        return this.transport.call({
          groupSegments: ["meetings","profiles"],
          command: "validate",
          body: { profileId },
        });
      }
    },
    /** Read a Console meeting's transcript for this turn (operator only; nothing is saved) */
    read: async (meeting: string, options?: {
      maxChars?: string;
    }): Promise<MeetingsReadReturn> => {
      return this.transport.call({
        groupSegments: ["meetings"],
        command: "read",
        body: { meeting, ...(options ?? {}) },
      });
    },
    /** Show one cloud meeting bot */
    show: async (meetingId: string, options?: {
      project?: string;
    }): Promise<MeetingsShowReturn> => {
      return this.transport.call({
        groupSegments: ["meetings"],
        command: "show",
        body: { meetingId, ...(options ?? {}) },
      });
    },
    /** List meeting voice runtime candidates and current recommendation */
    voiceRuntimes: async (): Promise<MeetingsVoiceRuntimesReturn> => {
      return this.transport.call({
        groupSegments: ["meetings"],
        command: "voice-runtimes",
        body: {},
      });
    }
  };

  readonly metrics = {
    /** List dates that have already been rolled up */
    dates: async (): Promise<MetricsDatesReturn> => {
      return this.transport.call({
        groupSegments: ["metrics"],
        command: "dates",
        body: {},
      });
    },
    /** Aggregate cost_events + session_events into daily_metrics for a date range */
    rollup: async (options?: {
      since?: string;
      through?: string;
    }): Promise<MetricsRollupReturn> => {
      return this.transport.call({
        groupSegments: ["metrics"],
        command: "rollup",
        body: { ...(options ?? {}) },
      });
    },
    /** Display daily metrics rolled up to date */
    show: async (options?: {
      agent?: string;
      by?: string;
      days?: string;
      fields?: string;
      since?: string;
      through?: string;
    }): Promise<MetricsShowReturn> => {
      return this.transport.call({
        groupSegments: ["metrics"],
        command: "show",
        body: { ...(options ?? {}) },
      });
    }
  };

  readonly observers = {
    /** List session observer bindings */
    list: async (options?: {
      agent?: string;
      fields?: string;
      limit?: string;
      offset?: string;
      session?: string;
    }): Promise<ObserversListReturn> => {
      return this.transport.call({
        groupSegments: ["observers"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    profiles: {
      /** Create a Markdown observer profile scaffold */
      init: async (profileId: string, options?: {
        overwrite?: boolean;
        source?: string;
      }): Promise<ObserversProfilesInitReturn> => {
        return this.transport.call({
          groupSegments: ["observers","profiles"],
          command: "init",
          body: { profileId, ...(options ?? {}) },
        });
      },
      /** List observer profiles */
      list: async (options?: {
        fields?: string;
        limit?: string;
        offset?: string;
      }): Promise<ObserversProfilesListReturn> => {
        return this.transport.call({
          groupSegments: ["observers","profiles"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Render an observer profile preview */
      preview: async (profileId: string, options?: {
        event?: string;
      }): Promise<ObserversProfilesPreviewReturn> => {
        return this.transport.call({
          groupSegments: ["observers","profiles"],
          command: "preview",
          body: { profileId, ...(options ?? {}) },
        });
      },
      /** Show one observer profile */
      show: async (profileId: string): Promise<ObserversProfilesShowReturn> => {
        return this.transport.call({
          groupSegments: ["observers","profiles"],
          command: "show",
          body: { profileId },
        });
      },
      /** Validate observer profiles */
      validate: async (profileId?: string): Promise<ObserversProfilesValidateReturn> => {
        return this.transport.call({
          groupSegments: ["observers","profiles"],
          command: "validate",
          body: { profileId },
        });
      }
    },
    /** Apply observer rules to an existing source session */
    refresh: async (session: string, options?: {
      reconcile?: string;
    }): Promise<ObserversRefreshReturn> => {
      return this.transport.call({
        groupSegments: ["observers"],
        command: "refresh",
        body: { session, ...(options ?? {}) },
      });
    },
    rules: {
      /** Disable an observer rule */
      disable: async (id: string): Promise<ObserversRulesDisableReturn> => {
        return this.transport.call({
          groupSegments: ["observers","rules"],
          command: "disable",
          body: { id },
        });
      },
      /** Enable an observer rule */
      enable: async (id: string): Promise<ObserversRulesEnableReturn> => {
        return this.transport.call({
          groupSegments: ["observers","rules"],
          command: "enable",
          body: { id },
        });
      },
      /** Explain observer rule matching for a source session */
      explain: async (session: string): Promise<ObserversRulesExplainReturn> => {
        return this.transport.call({
          groupSegments: ["observers","rules"],
          command: "explain",
          body: { session },
        });
      },
      /** List observer rules */
      list: async (options?: {
        fields?: string;
        limit?: string;
        offset?: string;
      }): Promise<ObserversRulesListReturn> => {
        return this.transport.call({
          groupSegments: ["observers","rules"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Delete an observer rule */
      rm: async (id: string, options?: {
        execute?: boolean;
      }): Promise<ObserversRulesRmReturn> => {
        return this.transport.call({
          groupSegments: ["observers","rules"],
          command: "rm",
          body: { id, ...(options ?? {}) },
        });
      },
      /** Create or overwrite an observer rule */
      set: async (id: string, observerAgentId: string, options?: {
        delivery?: string;
        disabled?: boolean;
        events?: string;
        meta?: string;
        mode?: string;
        model?: string;
        permissions?: string;
        priority?: string;
        profile?: string;
        provider?: string;
        role?: string;
        scope?: string;
        selector?: string;
        sourceAgent?: string;
        sourceProfile?: string;
        sourceProject?: string;
        sourceSession?: string;
        sourceTask?: string;
        tag?: string;
        tagInherited?: boolean;
        tagTarget?: string;
      }): Promise<ObserversRulesSetReturn> => {
        return this.transport.call({
          groupSegments: ["observers","rules"],
          command: "set",
          body: { id, observerAgentId, ...(options ?? {}) },
        });
      },
      /** Show one observer rule */
      show: async (id: string): Promise<ObserversRulesShowReturn> => {
        return this.transport.call({
          groupSegments: ["observers","rules"],
          command: "show",
          body: { id },
        });
      },
      /** Validate observer rules */
      validate: async (): Promise<ObserversRulesValidateReturn> => {
        return this.transport.call({
          groupSegments: ["observers","rules"],
          command: "validate",
          body: {},
        });
      }
    },
    /** Show one observer binding */
    show: async (bindingId: string): Promise<ObserversShowReturn> => {
      return this.transport.call({
        groupSegments: ["observers"],
        command: "show",
        body: { bindingId },
      });
    }
  };

  readonly owner = {
    /** Create a one-time code that makes whoever sends it to the bot, in a direct message, the owner of an installation that has none (10 min, single use). From a chat, only a person who already holds admin can ask, and the code is theirs alone. */
    claim: async (options?: {
      execute?: boolean;
    }): Promise<OwnerClaimReturn> => {
      return this.transport.call({
        groupSegments: ["owner"],
        command: "claim",
        body: { ...(options ?? {}) },
      });
    }
  };

  readonly pages = {
    /** Show who was given access to a page's site, for what and until when */
    access: async (url: string, options?: {
      console?: string;
    }): Promise<PagesAccessReturn> => {
      return this.transport.call({
        groupSegments: ["pages"],
        command: "access",
        body: { url, ...(options ?? {}) },
      });
    },
    assertion: {
      audiences: {
        /** List viewer-assertion audiences registered on a Pages host */
        list: async (options?: {
          console?: string;
          limit?: string;
          offset?: string;
          project?: string;
          site?: string;
        }): Promise<PagesAssertionAudiencesListReturn> => {
          return this.transport.call({
            groupSegments: ["pages","assertion","audiences"],
            command: "list",
            body: { ...(options ?? {}) },
          });
        },
        /** Remove one viewer-assertion audience from a Pages host */
        remove: async (options?: {
          aud?: string;
          console?: string;
          execute?: boolean;
          project?: string;
          site?: string;
        }): Promise<PagesAssertionAudiencesRemoveReturn> => {
          return this.transport.call({
            groupSegments: ["pages","assertion","audiences"],
            command: "remove",
            body: { ...(options ?? {}) },
          });
        },
        /** Replace the https origins of this Pages site that may receive a viewer assertion for one audience */
        set: async (options?: {
          aud?: string;
          console?: string;
          execute?: boolean;
          origin?: string[];
          project?: string;
          site?: string;
        }): Promise<PagesAssertionAudiencesSetReturn> => {
          return this.transport.call({
            groupSegments: ["pages","assertion","audiences"],
            command: "set",
            body: { ...(options ?? {}) },
          });
        }
      }
    },
    chat: {
      /** Change a Pages site's Page Chat settings */
      set: async (site: string, options?: {
        clearInstructions?: boolean;
        clearName?: boolean;
        clearRaviAgent?: boolean;
        clearTextModel?: boolean;
        console?: string;
        enabled?: string;
        execute?: boolean;
        instructions?: string;
        language?: string;
        name?: string;
        project?: string;
        raviAgent?: string;
        replyPolicy?: string;
        text?: string;
        textModel?: string;
        voice?: string;
      }): Promise<PagesChatSetReturn> => {
        return this.transport.call({
          groupSegments: ["pages","chat"],
          command: "set",
          body: { site, ...(options ?? {}) },
        });
      },
      /** Show a Pages site's Page Chat settings */
      show: async (site: string, options?: {
        console?: string;
        project?: string;
      }): Promise<PagesChatShowReturn> => {
        return this.transport.call({
          groupSegments: ["pages","chat"],
          command: "show",
          body: { site, ...(options ?? {}) },
        });
      }
    },
    /** Advanced/compat: host-only Pages record; does not upload HTML. Prefer pages ship to get a URL */
    create: async (args: string[], options?: {
      console?: string;
      defaultSite?: boolean;
      execute?: boolean;
      project?: string;
      visibility?: string;
    }): Promise<PagesCreateReturn> => {
      return this.transport.call({
        groupSegments: ["pages"],
        command: "create",
        body: { args, ...(options ?? {}) },
      });
    },
    /** Bind custom hostnames to a Ravi Pages site */
    domains: async (args: string[], options?: {
      check?: boolean;
      console?: string;
      execute?: boolean;
      project?: string;
    }): Promise<PagesDomainsReturn> => {
      return this.transport.call({
        groupSegments: ["pages"],
        command: "domains",
        body: { args, ...(options ?? {}) },
      });
    },
    /** List Ravi Pages sites in a Console project */
    list: async (project?: string, options?: {
      console?: string;
      fields?: string;
      limit?: string;
      offset?: string;
    }): Promise<PagesListReturn> => {
      return this.transport.call({
        groupSegments: ["pages"],
        command: "list",
        body: { project, ...(options ?? {}) },
      });
    },
    /** List published routes shipped with an older theme, widget or page runtime */
    outdated: async (options?: {
      console?: string;
      project?: string;
    }): Promise<PagesOutdatedReturn> => {
      return this.transport.call({
        groupSegments: ["pages"],
        command: "outdated",
        body: { ...(options ?? {}) },
      });
    },
    password: {
      /** Remove a route password after activating an explicit replacement visibility */
      remove: async (args: string[], options?: {
        console?: string;
        execute?: boolean;
        project?: string;
        route?: string;
        visibility?: string;
      }): Promise<PagesPasswordRemoveReturn> => {
        return this.transport.call({
          groupSegments: ["pages","password"],
          command: "remove",
          body: { args, ...(options ?? {}) },
        });
      },
      /** Show safe route password status without revealing the password */
      status: async (args: string[], options?: {
        console?: string;
        project?: string;
        route?: string;
      }): Promise<PagesPasswordStatusReturn> => {
        return this.transport.call({
          groupSegments: ["pages","password"],
          command: "status",
          body: { args, ...(options ?? {}) },
        });
      }
    },
    /** Advanced/compat: upload to an existing host or local art_*; prefer pages ship unless the HTML is already art_* */
    publish: async (args: string[], options?: {
      artifactSlug?: string;
      artifactVersion?: string;
      assetBase?: string;
      basePath?: string;
      console?: string;
      description?: string;
      entrypoint?: string;
      execute?: boolean;
      idempotencyKey?: string;
      noActivate?: boolean;
      project?: string;
      reason?: string;
      replaceRelease?: boolean;
      route?: string;
      site?: string;
      title?: string;
      uploadSession?: string;
      visibility?: string;
    }): Promise<PagesPublishReturn> => {
      return this.transport.call({
        groupSegments: ["pages"],
        command: "publish",
        body: { args, ...(options ?? {}) },
      });
    },
    /** List published Ravi Pages URLs in a Console project */
    published: async (project?: string, options?: {
      console?: string;
      fields?: string;
      limit?: string;
      offset?: string;
    }): Promise<PagesPublishedReturn> => {
      return this.transport.call({
        groupSegments: ["pages"],
        command: "published",
        body: { project, ...(options ?? {}) },
      });
    },
    /** Read a published Ravi Page's content by URL */
    read: async (url: string, options?: {
      console?: string;
      cursor?: string;
      customDomain?: boolean;
      format?: string;
      maxChars?: string;
      out?: string;
    }): Promise<PagesReadReturn> => {
      return this.transport.call({
        groupSegments: ["pages"],
        command: "read",
        body: { url, ...(options ?? {}) },
      });
    },
    /** Give one person, by email, access to a private page (or its whole site with --site) */
    share: async (url: string, options?: {
      console?: string;
      execute?: boolean;
      expires?: string;
      reason?: string;
      site?: boolean;
      with?: string;
    }): Promise<PagesShareReturn> => {
      return this.transport.call({
        groupSegments: ["pages"],
        command: "share",
        body: { url, ...(options ?? {}) },
      });
    },
    /** One-shot: publish a route on the project default Pages host */
    ship: async (args?: string[], options?: {
      body?: string;
      console?: string;
      dir?: string;
      entrypoint?: string;
      execute?: boolean;
      html?: string;
      membersBestEffort?: boolean;
      project?: string;
      route?: string;
      theme?: string;
      title?: string;
      uses?: string[];
      visibility?: string;
    }): Promise<PagesShipReturn> => {
      return this.transport.call({
        groupSegments: ["pages"],
        command: "ship",
        body: { args, ...(options ?? {}) },
      });
    },
    /** Remove one person's access to a page or site (applies immediately) */
    unshare: async (url?: string, options?: {
      console?: string;
      grant?: string;
      site?: boolean;
      with?: string;
    }): Promise<PagesUnshareReturn> => {
      return this.transport.call({
        groupSegments: ["pages"],
        command: "unshare",
        body: { url, ...(options ?? {}) },
      });
    },
    /** Update a Ravi Pages site in a Console project */
    update: async (args: string[], options?: {
      console?: string;
      execute?: boolean;
      project?: string;
      visibility?: string;
    }): Promise<PagesUpdateReturn> => {
      return this.transport.call({
        groupSegments: ["pages"],
        command: "update",
        body: { args, ...(options ?? {}) },
      });
    },
    /** Set a Ravi Pages site default visibility, or one route with --route */
    visibility: async (args: string[], options?: {
      console?: string;
      execute?: boolean;
      project?: string;
      route?: string;
    }): Promise<PagesVisibilityReturn> => {
      return this.transport.call({
        groupSegments: ["pages"],
        command: "visibility",
        body: { args, ...(options ?? {}) },
      });
    }
  };

  readonly permissions = {
    /** Plan or apply a provider-owned permission profile to subjects */
    allow: async (profile: string, options?: {
      agent?: string;
      apply?: boolean;
      capabilities?: string;
      chat?: string;
      chatTag?: string;
      description?: string;
      force?: boolean;
      label?: string;
      to?: string;
    }): Promise<PermissionsAllowReturn> => {
      return this.transport.call({
        groupSegments: ["permissions"],
        command: "allow",
        body: { profile, ...(options ?? {}) },
      });
    },
    /** Evaluate a provider-runtime permission request */
    check: async (options?: {
      localOperator?: boolean;
      objectId?: string;
      objectType?: string;
      permission?: string;
    }): Promise<PermissionsCheckReturn> => {
      return this.transport.call({
        groupSegments: ["permissions"],
        command: "check",
        body: { ...(options ?? {}) },
      });
    },
    /** Plan or revoke a contact permission profile grant in a chat scope */
    deny: async (profile: string, options?: {
      apply?: boolean;
      chat?: string;
      chatTag?: string;
      force?: boolean;
      to?: string;
    }): Promise<PermissionsDenyReturn> => {
      return this.transport.call({
        groupSegments: ["permissions"],
        command: "deny",
        body: { profile, ...(options ?? {}) },
      });
    },
    /** Replay the permission source over recent person turns and list the ones whose permission would change */
    diff: async (options?: {
      days?: string;
      replay?: boolean;
    }): Promise<PermissionsDiffReturn> => {
      return this.transport.call({
        groupSegments: ["permissions"],
        command: "diff",
        body: { ...(options ?? {}) },
      });
    },
    /** Count what this installation holds in permissions (data) and where code still decides (--code) */
    inventory: async (options?: {
      code?: boolean;
      root?: string;
    }): Promise<PermissionsInventoryReturn> => {
      return this.transport.call({
        groupSegments: ["permissions"],
        command: "inventory",
        body: { ...(options ?? {}) },
      });
    },
    /** List contact permission profile grants in a chat scope */
    list: async (options?: {
      chat?: string;
      chatTag?: string;
      force?: boolean;
      limit?: string;
      offset?: string;
      profile?: string;
      to?: string;
    }): Promise<PermissionsListReturn> => {
      return this.transport.call({
        groupSegments: ["permissions"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Materialize provider-runtime capabilities for a subject */
    materialize: async (options?: {
      subjectId?: string;
      subjectType?: string;
    }): Promise<PermissionsMaterializeReturn> => {
      return this.transport.call({
        groupSegments: ["permissions"],
        command: "materialize",
        body: { ...(options ?? {}) },
      });
    },
    /** Ask, on any channel that can reach them, for full access: for one contact in one chat or for an agent's own profile; only the installation owner approves; applies only when approved */
    request: async (profile: string, options: {
      agent: string;
      chat?: string;
      execute?: boolean;
      to?: string;
    } | {
      agent?: string;
      chat: string;
      execute?: boolean;
      to?: string;
    } | {
      agent?: string;
      chat?: string;
      execute?: boolean;
      to: string;
    }): Promise<PermissionsRequestReturn> => {
      return this.transport.call({
        groupSegments: ["permissions"],
        command: "request",
        body: { profile, ...(options ?? {}) },
      });
    },
    /** Show the state of a full-access request made with `permissions request` */
    requestStatus: async (requestId: string): Promise<PermissionsRequestStatusReturn> => {
      return this.transport.call({
        groupSegments: ["permissions"],
        command: "request-status",
        body: { requestId },
      });
    },
    /** Plan or apply a provider-owned fix for a recorded permission denial */
    resolve: async (denialId: string, options?: {
      apply?: boolean;
      capabilities?: string;
      chat?: string;
      chatTag?: string;
      force?: boolean;
      profile?: string;
    }): Promise<PermissionsResolveReturn> => {
      return this.transport.call({
        groupSegments: ["permissions"],
        command: "resolve",
        body: { denialId, ...(options ?? {}) },
      });
    },
    /** Say what a person gets in a chat with an agent, in one sentence, with where it comes from */
    show: async (contact: string, options?: {
      agent?: string;
      chat?: string;
    }): Promise<PermissionsShowReturn> => {
      return this.transport.call({
        groupSegments: ["permissions"],
        command: "show",
        body: { contact, ...(options ?? {}) },
      });
    },
    /** Show the active provider-runtime permission chain */
    status: async (): Promise<PermissionsStatusReturn> => {
      return this.transport.call({
        groupSegments: ["permissions"],
        command: "status",
        body: {},
      });
    }
  };

  readonly pr = {
    /** Upload the current branch, publish a ready PR and verify CI follow */
    publish: async (options?: {
      base?: string;
      bodyFile?: string;
      dryRun?: boolean;
      execute?: boolean;
      expectSha?: string;
      replySession?: string;
      repo?: string;
      title?: string;
    }): Promise<PrPublishReturn> => {
      return this.transport.call({
        groupSegments: ["pr"],
        command: "publish",
        body: { ...(options ?? {}) },
      });
    }
  };

  readonly projects = {
    /** Create a project in Console */
    create: async (slug: string, options?: {
      console?: string;
      defaultPageSite?: string | true;
      description?: string;
      execute?: boolean;
      name?: string;
      visibility?: string;
    }): Promise<ProjectsCreateReturn> => {
      return this.transport.call({
        groupSegments: ["projects"],
        command: "create",
        body: { slug, ...(options ?? {}) },
      });
    },
    /** List the organization's projects in Console */
    list: async (options?: {
      console?: string;
      fields?: string;
      limit?: string;
      offset?: string;
    }): Promise<ProjectsListReturn> => {
      return this.transport.call({
        groupSegments: ["projects"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    }
  };

  readonly prox = {
    calls: {
      /** Cancel a pending call request */
      cancel: async (callRequestId: string, options?: {
        reason?: string;
      }): Promise<ProxCallsCancelReturn> => {
        return this.transport.call({
          groupSegments: ["prox","calls"],
          command: "cancel",
          body: { "call_request_id": callRequestId, ...(options ?? {}) },
        });
      },
      /** Show event timeline for a call request */
      events: async (callRequestId: string): Promise<ProxCallsEventsReturn> => {
        return this.transport.call({
          groupSegments: ["prox","calls"],
          command: "events",
          body: { "call_request_id": callRequestId },
        });
      },
      profiles: {
        /** Configure a call profile's provider settings */
        configure: async (profileId: string, options?: {
          agentId?: string;
          dynamicPlaceholder?: string[];
          execute?: boolean;
          firstMessage?: string;
          language?: string;
          prompt?: string;
          provider?: string;
          skipProviderSync?: boolean;
          systemPromptPath?: string;
          twilioNumberId?: string;
          voicemailPolicy?: string;
        }): Promise<ProxCallsProfilesConfigureReturn> => {
          return this.transport.call({
            groupSegments: ["prox","calls","profiles"],
            command: "configure",
            body: { "profile_id": profileId, ...(options ?? {}) },
          });
        },
        /** List available call profiles */
        list: async (options?: {
          fields?: string;
          limit?: string;
          offset?: string;
          tag?: string;
        }): Promise<ProxCallsProfilesListReturn> => {
          return this.transport.call({
            groupSegments: ["prox","calls","profiles"],
            command: "list",
            body: { ...(options ?? {}) },
          });
        },
        /** Show a call profile by ID */
        show: async (profileId: string): Promise<ProxCallsProfilesShowReturn> => {
          return this.transport.call({
            groupSegments: ["prox","calls","profiles"],
            command: "show",
            body: { "profile_id": profileId },
          });
        }
      },
      /** Request a call to a person */
      request: async (options?: {
        execute?: boolean;
        force?: boolean;
        person?: string;
        phone?: string;
        priority?: string;
        profile?: string;
        reason?: string;
        skipOriginNotify?: boolean;
        var?: string[];
      }): Promise<ProxCallsRequestReturn> => {
        return this.transport.call({
          groupSegments: ["prox","calls"],
          command: "request",
          body: { ...(options ?? {}) },
        });
      },
      /** Show active call rules */
      rules: async (options?: {
        scope?: string;
      }): Promise<ProxCallsRulesReturn> => {
        return this.transport.call({
          groupSegments: ["prox","calls"],
          command: "rules",
          body: { ...(options ?? {}) },
        });
      },
      /** Show details of a call request */
      show: async (callRequestId: string): Promise<ProxCallsShowReturn> => {
        return this.transport.call({
          groupSegments: ["prox","calls"],
          command: "show",
          body: { "call_request_id": callRequestId },
        });
      },
      tools: {
        /** Bind a tool to a profile */
        bind: async (profileId: string, toolId: string, options?: {
          providerToolName?: string;
          required?: boolean;
          toolPrompt?: string;
        }): Promise<ProxCallsToolsBindReturn> => {
          return this.transport.call({
            groupSegments: ["prox","calls","tools"],
            command: "bind",
            body: { "profile_id": profileId, "tool_id": toolId, ...(options ?? {}) },
          });
        },
        /** Configure a call tool */
        configure: async (toolId: string, options?: {
          enabled?: string;
          timeoutMs?: string;
        }): Promise<ProxCallsToolsConfigureReturn> => {
          return this.transport.call({
            groupSegments: ["prox","calls","tools"],
            command: "configure",
            body: { "tool_id": toolId, ...(options ?? {}) },
          });
        },
        /** Create a new call tool */
        create: async (toolId: string, options?: {
          description?: string;
          executor?: string;
          inputSchema?: string;
          name?: string;
          outputSchema?: string;
          sideEffect?: string;
        }): Promise<ProxCallsToolsCreateReturn> => {
          return this.transport.call({
            groupSegments: ["prox","calls","tools"],
            command: "create",
            body: { "tool_id": toolId, ...(options ?? {}) },
          });
        },
        /** List call tools */
        list: async (options?: {
          fields?: string;
          limit?: string;
          offset?: string;
          profile?: string;
          tag?: string;
        }): Promise<ProxCallsToolsListReturn> => {
          return this.transport.call({
            groupSegments: ["prox","calls","tools"],
            command: "list",
            body: { ...(options ?? {}) },
          });
        },
        /** Execute a tool (dry-run validates without side effects) */
        run: async (toolId: string, options?: {
          dryRun?: boolean;
          input?: string;
          profile?: string;
        }): Promise<ProxCallsToolsRunReturn> => {
          return this.transport.call({
            groupSegments: ["prox","calls","tools"],
            command: "run",
            body: { "tool_id": toolId, ...(options ?? {}) },
          });
        },
        /** List tool runs for a call request */
        runs: async (callRequestId: string): Promise<ProxCallsToolsRunsReturn> => {
          return this.transport.call({
            groupSegments: ["prox","calls","tools"],
            command: "runs",
            body: { "call_request_id": callRequestId },
          });
        },
        /** Show a call tool by ID */
        show: async (toolId: string): Promise<ProxCallsToolsShowReturn> => {
          return this.transport.call({
            groupSegments: ["prox","calls","tools"],
            command: "show",
            body: { "tool_id": toolId },
          });
        },
        /** Unbind a tool from a profile */
        unbind: async (profileId: string, toolId: string): Promise<ProxCallsToolsUnbindReturn> => {
          return this.transport.call({
            groupSegments: ["prox","calls","tools"],
            command: "unbind",
            body: { "profile_id": profileId, "tool_id": toolId },
          });
        }
      },
      /** Show call transcript, syncing provider state when needed */
      transcript: async (callRequestId: string, options?: {
        sync?: boolean;
      }): Promise<ProxCallsTranscriptReturn> => {
        return this.transport.call({
          groupSegments: ["prox","calls"],
          command: "transcript",
          body: { "call_request_id": callRequestId, ...(options ?? {}) },
        });
      },
      voiceAgents: {
        /** Bind a tool to a voice agent */
        bindTool: async (voiceAgentId: string, toolId: string, options?: {
          providerToolName?: string;
        }): Promise<ProxCallsVoiceAgentsBindToolReturn> => {
          return this.transport.call({
            groupSegments: ["prox","calls","voice-agents"],
            command: "bind-tool",
            body: { "voice_agent_id": voiceAgentId, "tool_id": toolId, ...(options ?? {}) },
          });
        },
        /** Configure a voice agent */
        configure: async (voiceAgentId: string, options?: {
          firstMessage?: string;
          providerAgentId?: string;
          systemPromptPath?: string;
          voiceId?: string;
        }): Promise<ProxCallsVoiceAgentsConfigureReturn> => {
          return this.transport.call({
            groupSegments: ["prox","calls","voice-agents"],
            command: "configure",
            body: { "voice_agent_id": voiceAgentId, ...(options ?? {}) },
          });
        },
        /** Create a new voice agent */
        create: async (voiceAgentId: string, options?: {
          name?: string;
          provider?: string;
          systemPromptPath?: string;
          voiceId?: string;
        }): Promise<ProxCallsVoiceAgentsCreateReturn> => {
          return this.transport.call({
            groupSegments: ["prox","calls","voice-agents"],
            command: "create",
            body: { "voice_agent_id": voiceAgentId, ...(options ?? {}) },
          });
        },
        /** List voice agents */
        list: async (options?: {
          fields?: string;
          limit?: string;
          offset?: string;
          tag?: string;
        }): Promise<ProxCallsVoiceAgentsListReturn> => {
          return this.transport.call({
            groupSegments: ["prox","calls","voice-agents"],
            command: "list",
            body: { ...(options ?? {}) },
          });
        },
        /** Show a voice agent by ID */
        show: async (voiceAgentId: string): Promise<ProxCallsVoiceAgentsShowReturn> => {
          return this.transport.call({
            groupSegments: ["prox","calls","voice-agents"],
            command: "show",
            body: { "voice_agent_id": voiceAgentId },
          });
        },
        /** Sync voice agent to provider (dry-run by default) */
        sync: async (voiceAgentId: string, options?: {
          dryRun?: boolean;
          provider?: boolean;
        }): Promise<ProxCallsVoiceAgentsSyncReturn> => {
          return this.transport.call({
            groupSegments: ["prox","calls","voice-agents"],
            command: "sync",
            body: { "voice_agent_id": voiceAgentId, ...(options ?? {}) },
          });
        },
        /** Unbind a tool from a voice agent */
        unbindTool: async (voiceAgentId: string, toolId: string): Promise<ProxCallsVoiceAgentsUnbindToolReturn> => {
          return this.transport.call({
            groupSegments: ["prox","calls","voice-agents"],
            command: "unbind-tool",
            body: { "voice_agent_id": voiceAgentId, "tool_id": toolId },
          });
        }
      }
    }
  };

  readonly react = {
    /** Send an emoji reaction to a message */
    send: async (messageId: string, emoji: string): Promise<ReactSendReturn> => {
      return this.transport.call({
        groupSegments: ["react"],
        command: "send",
        body: { messageId, emoji },
      });
    }
  };

  readonly routes = {
    /** Explain how a pattern resolves in config and the live router */
    explain: async (name: string, pattern: string, options?: {
      channel?: string;
    }): Promise<RoutesExplainReturn> => {
      return this.transport.call({
        groupSegments: ["routes"],
        command: "explain",
        body: { name, pattern, ...(options ?? {}) },
      });
    },
    /** List routes across all instances or for one instance */
    list: async (name?: string, options?: {
      fields?: string;
      limit?: string;
      offset?: string;
      tag?: string;
    }): Promise<RoutesListReturn> => {
      return this.transport.call({
        groupSegments: ["routes"],
        command: "list",
        body: { name, ...(options ?? {}) },
      });
    },
    /** Show route details */
    show: async (name: string, pattern: string): Promise<RoutesShowReturn> => {
      return this.transport.call({
        groupSegments: ["routes"],
        command: "show",
        body: { name, pattern },
      });
    }
  };

  readonly rules = {
    /** Import provider rules into .ravi/rules/imported (dry-run without --write) */
    import: async (source?: string, options?: {
      cwd?: string;
      force?: boolean;
      includeUser?: boolean;
      write?: boolean;
    }): Promise<RulesImportReturn> => {
      return this.transport.call({
        groupSegments: ["rules"],
        command: "import",
        body: { source, ...(options ?? {}) },
      });
    },
    /** List importable provider rule sources */
    sources: async (source?: string, options?: {
      cwd?: string;
      fields?: string;
      includeUser?: boolean;
    }): Promise<RulesSourcesReturn> => {
      return this.transport.call({
        groupSegments: ["rules"],
        command: "sources",
        body: { source, ...(options ?? {}) },
      });
    }
  };

  readonly runtime = {
    credentials: {
      /** Add a managed runtime provider credential */
      add: async (options?: {
        agents?: string;
        authMethod?: string;
        authProfile?: string;
        label?: string;
        models?: string;
        notes?: string;
        priority?: string;
        provider?: string;
        readOnly?: boolean;
        remoteForward?: boolean;
        secretEnv?: string;
        targetEnv?: string;
        taskProfiles?: string;
        upstream?: string;
      }): Promise<RuntimeCredentialsAddReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","credentials"],
          command: "add",
          body: { ...(options ?? {}) },
        });
      },
      /** Classify a provider failure for credential fallback */
      classify: async (options?: {
        credential?: string;
        headers?: string;
        message?: string;
        provider?: string;
        providerCode?: string;
        providerType?: string;
        record?: boolean;
        status?: string;
        upstream?: string;
      }): Promise<RuntimeCredentialsClassifyReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","credentials"],
          command: "classify",
          body: { ...(options ?? {}) },
        });
      },
      /** Disable a runtime credential immediately */
      disable: async (id: string): Promise<RuntimeCredentialsDisableReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","credentials"],
          command: "disable",
          body: { id },
        });
      },
      /** Enable a runtime credential */
      enable: async (id: string): Promise<RuntimeCredentialsEnableReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","credentials"],
          command: "enable",
          body: { id },
        });
      },
      /** Import/reference an existing provider-native credential source */
      import: async (options?: {
        fromClaudeCode?: boolean;
        fromCodexHome?: string;
        label?: string;
        managedRefresh?: boolean;
        provider?: string;
      }): Promise<RuntimeCredentialsImportReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","credentials"],
          command: "import",
          body: { ...(options ?? {}) },
        });
      },
      /** List runtime provider credentials */
      list: async (options?: {
        all?: boolean;
        fields?: string;
        limit?: string;
        offset?: string;
        provider?: string;
        status?: string;
        upstream?: string;
      }): Promise<RuntimeCredentialsListReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","credentials"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Refresh or recover credential health before pool selection */
      refresh: async (id?: string, options?: {
        agent?: string;
        force?: boolean;
        model?: string;
        provider?: string;
        taskProfile?: string;
        upstream?: string;
      }): Promise<RuntimeCredentialsRefreshReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","credentials"],
          command: "refresh",
          body: { id, ...(options ?? {}) },
        });
      },
      /** Change only the display label of a runtime credential (dry run unless --execute) */
      rename: async (id: string, label: string, options?: {
        execute?: boolean;
      }): Promise<RuntimeCredentialsRenameReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","credentials"],
          command: "rename",
          body: { id, label, ...(options ?? {}) },
        });
      },
      /** Clear cooldown/error state for a credential */
      resetHealth: async (id: string): Promise<RuntimeCredentialsResetHealthReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","credentials"],
          command: "reset-health",
          body: { id },
        });
      },
      /** Preview which credential the pool would select */
      select: async (options?: {
        agent?: string;
        model?: string;
        provider?: string;
        taskProfile?: string;
        upstream?: string;
      }): Promise<RuntimeCredentialsSelectReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","credentials"],
          command: "select",
          body: { ...(options ?? {}) },
        });
      },
      /** Show credential health and provider health as the pool knows them (account usage from the provider: runtime credentials usage) */
      status: async (id?: string): Promise<RuntimeCredentialsStatusReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","credentials"],
          command: "status",
          body: { id },
        });
      },
      /** Ask the provider how much of each usage window is spent and when it resets (Claude subscription tokens today; Codex answers unsupported). Uses the stored credential against the provider's account endpoint; never spends model quota */
      usage: async (id?: string): Promise<RuntimeCredentialsUsageReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","credentials"],
          command: "usage",
          body: { id },
        });
      }
    },
    env: {
      /** Show whether an allowlisted env key is set; secret values are redacted */
      get: async (key: string): Promise<RuntimeEnvGetReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","env"],
          command: "get",
          body: { key },
        });
      },
      /** Atomically set one allowlisted key in the Ravi env file */
      set: async (key: string, options?: {
        stdin?: boolean;
        value?: string;
      }): Promise<RuntimeEnvSetReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","env"],
          command: "set",
          body: { key, ...(options ?? {}) },
        });
      },
      /** Remove one allowlisted key from the Ravi env file */
      unset: async (key: string): Promise<RuntimeEnvUnsetReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","env"],
          command: "unset",
          body: { key },
        });
      }
    },
    presets: {
      /** Create a runtime model preset */
      create: async (id: string, options?: {
        description?: string;
        disabled?: boolean;
        model?: string;
        provider?: string;
      }): Promise<RuntimePresetsCreateReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","presets"],
          command: "create",
          body: { id, ...(options ?? {}) },
        });
      },
      /** Delete an unreferenced runtime model preset */
      delete: async (id: string, options?: {
        dryRun?: boolean;
      }): Promise<RuntimePresetsDeleteReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","presets"],
          command: "delete",
          body: { id, ...(options ?? {}) },
        });
      },
      /** Disable an unreferenced runtime model preset */
      disable: async (id: string, options?: {
        dryRun?: boolean;
      }): Promise<RuntimePresetsDisableReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","presets"],
          command: "disable",
          body: { id, ...(options ?? {}) },
        });
      },
      /** Enable a runtime model preset */
      enable: async (id: string, options?: {
        dryRun?: boolean;
      }): Promise<RuntimePresetsEnableReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","presets"],
          command: "enable",
          body: { id, ...(options ?? {}) },
        });
      },
      /** Show agents/sessions affected by a preset */
      impact: async (id: string, options?: {
        limit?: string;
        offset?: string;
      }): Promise<RuntimePresetsImpactReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","presets"],
          command: "impact",
          body: { id, ...(options ?? {}) },
        });
      },
      /** List runtime model presets */
      list: async (options?: {
        disabled?: boolean;
        enabled?: boolean;
        fields?: string;
        limit?: string;
        offset?: string;
        provider?: string;
      }): Promise<RuntimePresetsListReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","presets"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Update a runtime model preset field (model) */
      set: async (id: string, field: string, value: string, options?: {
        dryRun?: boolean;
      }): Promise<RuntimePresetsSetReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","presets"],
          command: "set",
          body: { id, field, value, ...(options ?? {}) },
        });
      },
      /** Show a runtime model preset */
      show: async (id: string): Promise<RuntimePresetsShowReturn> => {
        return this.transport.call({
          groupSegments: ["runtime","presets"],
          command: "show",
          body: { id },
        });
      }
    },
    providers: {
      claude: {
        /** Set CLAUDE_CODE_OAUTH_TOKEN and attach a claude-oauth runtime credential */
        configure: async (options?: {
          agents?: string;
          label?: string;
          setProvider?: boolean;
          stdin?: boolean;
          token?: string;
        }): Promise<RuntimeProvidersClaudeConfigureReturn> => {
          return this.transport.call({
            groupSegments: ["runtime","providers","claude"],
            command: "configure",
            body: { ...(options ?? {}) },
          });
        }
      },
      codex: {
        login: {
          /** Cancel a pending Codex device login */
          cancel: async (id?: string): Promise<RuntimeProvidersCodexLoginCancelReturn> => {
            return this.transport.call({
              groupSegments: ["runtime","providers","codex","login"],
              command: "cancel",
              body: { id },
            });
          },
          /** Import Codex CODEX_HOME after the human authorizes */
          complete: async (id?: string, options?: {
            agents?: string;
            label?: string;
            setProvider?: boolean;
          }): Promise<RuntimeProvidersCodexLoginCompleteReturn> => {
            return this.transport.call({
              groupSegments: ["runtime","providers","codex","login"],
              command: "complete",
              body: { id, ...(options ?? {}) },
            });
          },
          /** Start Codex device-code login and return URL + user code */
          start: async (): Promise<RuntimeProvidersCodexLoginStartReturn> => {
            return this.transport.call({
              groupSegments: ["runtime","providers","codex","login"],
              command: "start",
              body: {},
            });
          },
          /** Poll a Codex device login */
          status: async (id?: string): Promise<RuntimeProvidersCodexLoginStatusReturn> => {
            return this.transport.call({
              groupSegments: ["runtime","providers","codex","login"],
              command: "status",
              body: { id },
            });
          }
        }
      },
      grok: {
        login: {
          /** Cancel a pending Grok device login */
          cancel: async (id?: string): Promise<RuntimeProvidersGrokLoginCancelReturn> => {
            return this.transport.call({
              groupSegments: ["runtime","providers","grok","login"],
              command: "cancel",
              body: { id },
            });
          },
          /** Import the Grok auth profile after the human authorizes */
          complete: async (id?: string, options?: {
            agents?: string;
            label?: string;
            setProvider?: boolean;
          }): Promise<RuntimeProvidersGrokLoginCompleteReturn> => {
            return this.transport.call({
              groupSegments: ["runtime","providers","grok","login"],
              command: "complete",
              body: { id, ...(options ?? {}) },
            });
          },
          /** Start Grok device-code login and return URL + user code */
          start: async (): Promise<RuntimeProvidersGrokLoginStartReturn> => {
            return this.transport.call({
              groupSegments: ["runtime","providers","grok","login"],
              command: "start",
              body: {},
            });
          },
          /** Poll a Grok device login */
          status: async (id?: string): Promise<RuntimeProvidersGrokLoginStatusReturn> => {
            return this.transport.call({
              groupSegments: ["runtime","providers","grok","login"],
              command: "status",
              body: { id },
            });
          }
        }
      }
    }
  };

  readonly sdk = {
    client: {
      /** Compare on-disk @ravi-os/sdk sources to a fresh emit; exit 1 on drift */
      check: async (options?: {
        out?: string;
        version?: string;
      }): Promise<SdkClientCheckReturn> => {
        return this.transport.call({
          groupSegments: ["sdk","client"],
          command: "check",
          body: { ...(options ?? {}) },
        });
      },
      /** Generate the four @ravi-os/sdk source files from the live registry */
      generate: async (options?: {
        out?: string;
        stamp?: boolean;
        version?: string;
      }): Promise<SdkClientGenerateReturn> => {
        return this.transport.call({
          groupSegments: ["sdk","client"],
          command: "generate",
          body: { ...(options ?? {}) },
        });
      }
    },
    dart: {
      /** Compare on-disk Ravi Dart SDK sources to a fresh emit; exit 1 on drift */
      check: async (options?: {
        out?: string;
        version?: string;
      }): Promise<SdkDartCheckReturn> => {
        return this.transport.call({
          groupSegments: ["sdk","dart"],
          command: "check",
          body: { ...(options ?? {}) },
        });
      },
      /** Generate the Ravi Dart SDK source files from the live registry */
      generate: async (options?: {
        out?: string;
        stamp?: boolean;
        version?: string;
      }): Promise<SdkDartGenerateReturn> => {
        return this.transport.call({
          groupSegments: ["sdk","dart"],
          command: "generate",
          body: { ...(options ?? {}) },
        });
      }
    },
    openapi: {
      /** Diff a stored OpenAPI spec against the live registry */
      check: async (options?: {
        against?: string;
      }): Promise<SdkOpenapiCheckReturn> => {
        return this.transport.call({
          groupSegments: ["sdk","openapi"],
          command: "check",
          body: { ...(options ?? {}) },
        });
      },
      /** Emit OpenAPI 3.1 spec from the CLI registry */
      emit: async (options?: {
        out?: string;
        stdout?: boolean;
      }): Promise<SdkOpenapiEmitReturn> => {
        return this.transport.call({
          groupSegments: ["sdk","openapi"],
          command: "emit",
          body: { ...(options ?? {}) },
        });
      }
    },
    swift: {
      /** Compare on-disk Ravi Swift SDK sources to a fresh emit; exit 1 on drift */
      check: async (options?: {
        out?: string;
        version?: string;
      }): Promise<SdkSwiftCheckReturn> => {
        return this.transport.call({
          groupSegments: ["sdk","swift"],
          command: "check",
          body: { ...(options ?? {}) },
        });
      },
      /** Generate the Ravi Swift SDK source files from the live registry */
      generate: async (options?: {
        out?: string;
        stamp?: boolean;
        version?: string;
      }): Promise<SdkSwiftGenerateReturn> => {
        return this.transport.call({
          groupSegments: ["sdk","swift"],
          command: "generate",
          body: { ...(options ?? {}) },
        });
      }
    }
  };

  readonly security = {
    /** Read-only audit of sensitive-data risks: .env and broker secret files, secrets in plain text, what agent shells can read, egress, HTTP bind, break-glass grants. Never prints a secret value. */
    audit: async (): Promise<SecurityAuditReturn> => {
      return this.transport.call({
        groupSegments: ["security"],
        command: "audit",
        body: {},
      });
    }
  };

  readonly self = {
    /** Show the current chat binding and participants */
    chat: async (options?: {
      depth?: string;
    }): Promise<SelfChatReturn> => {
      return this.transport.call({
        groupSegments: ["self"],
        command: "chat",
        body: { ...(options ?? {}) },
      });
    },
    /** Show the full current self-context packet */
    context: async (options?: {
      depth?: string;
      fields?: string;
      limit?: string;
    }): Promise<SelfContextReturn> => {
      return this.transport.call({
        groupSegments: ["self"],
        command: "context",
        body: { ...(options ?? {}) },
      });
    },
    /** Explain how Ravi resolved the current self-context */
    explain: async (): Promise<SelfExplainReturn> => {
      return this.transport.call({
        groupSegments: ["self"],
        command: "explain",
        body: {},
      });
    },
    /** Show current knowledge integration status for this context */
    knowledge: async (): Promise<SelfKnowledgeReturn> => {
      return this.transport.call({
        groupSegments: ["self"],
        command: "knowledge",
        body: {},
      });
    },
    /** Show capabilities inherited by the current context */
    permissions: async (): Promise<SelfPermissionsReturn> => {
      return this.transport.call({
        groupSegments: ["self"],
        command: "permissions",
        body: {},
      });
    },
    /** Show bounded recent message metadata for the current chat */
    recent: async (options?: {
      limit?: string;
    }): Promise<SelfRecentReturn> => {
      return this.transport.call({
        groupSegments: ["self"],
        command: "recent",
        body: { ...(options ?? {}) },
      });
    },
    /** Show route information that led to the current session */
    route: async (): Promise<SelfRouteReturn> => {
      return this.transport.call({
        groupSegments: ["self"],
        command: "route",
        body: {},
      });
    },
    /** Show the current agent/session identity */
    whoami: async (): Promise<SelfWhoamiReturn> => {
      return this.transport.call({
        groupSegments: ["self"],
        command: "whoami",
        body: {},
      });
    }
  };

  readonly sessions = {
    /** Show available chat actions and recent own messages for a session */
    actions: async (nameOrKey?: string, options?: {
      limit?: string;
    }): Promise<SessionsActionsReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "actions",
        body: { nameOrKey, ...(options ?? {}) },
      });
    },
    /** Answer a question from another session (fire-and-forget) */
    answer: async (target: string, message: string, sender?: string, options?: {
      barrier?: string;
      channel?: string;
      immediate?: boolean;
      steer?: boolean;
      to?: string;
    }): Promise<SessionsAnswerReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "answer",
        body: { target, message, sender, ...(options ?? {}) },
      });
    },
    /** Ask a question to another session (fire-and-forget) */
    ask: async (target: string, message: string, sender?: string, options?: {
      barrier?: string;
      channel?: string;
      immediate?: boolean;
      steer?: boolean;
      to?: string;
    }): Promise<SessionsAskReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "ask",
        body: { target, message, sender, ...(options ?? {}) },
      });
    },
    /** Attach a chat as the session output target and input source */
    attach: async (nameOrKey: string, options?: {
      chat?: string;
      reason?: string;
    }): Promise<SessionsAttachReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "attach",
        body: { nameOrKey, ...(options ?? {}) },
      });
    },
    /** Clone a session into a new chat with the chosen name: same agent, new session, then an attempt to publish the recap to it (clone.seedDelivered says whether it was confirmed); dry-run unless --execute */
    clone: async (name: string, options?: {
      execute?: boolean;
      invite?: string;
      messages?: string;
      session?: string;
    }): Promise<SessionsCloneReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "clone",
        body: { name, ...(options ?? {}) },
      });
    },
    /** Close the current Slack thread session, optionally returning a result to its parent */
    closeThread: async (thread?: string, options?: {
      return?: string;
      session?: string;
    }): Promise<SessionsCloseThreadReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "close-thread",
        body: { thread, ...(options ?? {}) },
      });
    },
    conversations: {
      /** agents.list in the authorized private session store */
      agents: async (projectId: string, requestId: string, createdAt: number): Promise<SessionsConversationsAgentsReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","conversations"],
          command: "agents",
          body: { projectId, requestId, createdAt },
        });
      },
      /** turns.cancel in the authorized private session store */
      cancel: async (projectId: string, requestId: string, createdAt: number, conversationId: string, turnId: string): Promise<SessionsConversationsCancelReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","conversations"],
          command: "cancel",
          body: { projectId, requestId, createdAt, conversationId, turnId },
        });
      },
      /** conversations.create in the authorized private session store */
      create: async (projectId: string, requestId: string, createdAt: number, agentId: string): Promise<SessionsConversationsCreateReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","conversations"],
          command: "create",
          body: { projectId, requestId, createdAt, agentId },
        });
      },
      /** approvals.decide in the authorized private session store */
      decide: async (projectId: string, requestId: string, createdAt: number, conversationId: string, approvalId: string, decision: "approve" | "reject", expectedVersion: number, actionDigest: string): Promise<SessionsConversationsDecideReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","conversations"],
          command: "decide",
          body: { projectId, requestId, createdAt, conversationId, approvalId, decision, expectedVersion, actionDigest },
        });
      },
      /** events.read in the authorized private session store */
      events: async (projectId: string, requestId: string, createdAt: number, conversationId: string, cursor: string | null): Promise<SessionsConversationsEventsReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","conversations"],
          command: "events",
          body: { projectId, requestId, createdAt, conversationId, cursor },
        });
      },
      /** messages.list in the authorized private session store */
      history: async (projectId: string, requestId: string, createdAt: number, conversationId: string, before: string | null): Promise<SessionsConversationsHistoryReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","conversations"],
          command: "history",
          body: { projectId, requestId, createdAt, conversationId, before },
        });
      },
      /** conversations.list in the authorized private session store */
      list: async (projectId: string, requestId: string, createdAt: number, options?: {
        limit?: number;
        offset?: number;
      }): Promise<SessionsConversationsListReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","conversations"],
          command: "list",
          body: { projectId, requestId, createdAt, ...(options ?? {}) },
        });
      },
      /** conversations.open in the authorized private session store */
      open: async (projectId: string, requestId: string, createdAt: number, conversationId: string): Promise<SessionsConversationsOpenReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","conversations"],
          command: "open",
          body: { projectId, requestId, createdAt, conversationId },
        });
      },
      /** requests.get in the authorized private session store */
      receipt: async (projectId: string, requestId: string, createdAt: number, targetRequestId: string): Promise<SessionsConversationsReceiptReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","conversations"],
          command: "receipt",
          body: { projectId, requestId, createdAt, targetRequestId },
        });
      },
      /** lease.renew in the authorized private session store */
      renew: async (projectId: string, requestId: string, createdAt: number, conversationId: string): Promise<SessionsConversationsRenewReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","conversations"],
          command: "renew",
          body: { projectId, requestId, createdAt, conversationId },
        });
      },
      /** messages.send in the authorized private session store */
      send: async (projectId: string, requestId: string, createdAt: number, conversationId: string, text: string, expectedVersion: number): Promise<SessionsConversationsSendReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","conversations"],
          command: "send",
          body: { projectId, requestId, createdAt, conversationId, text, expectedVersion },
        });
      }
    },
    /** Create a native Slack thread and start a child session in it */
    createThread: async (message: string, options?: {
      agent?: string;
      cleanContext?: boolean;
      effort?: string;
      from?: string;
      idempotencyKey?: string;
      model?: string;
      provider?: string;
      session?: string;
      thinking?: string;
    }): Promise<SessionsCreateThreadReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "create-thread",
        body: { message, ...(options ?? {}) },
      });
    },
    /** Delete a session permanently */
    delete: async (nameOrKey: string, options?: {
      execute?: boolean;
    }): Promise<SessionsDeleteReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "delete",
        body: { nameOrKey, ...(options ?? {}) },
      });
    },
    /** Delete one of this session agent's own channel messages */
    deleteMessage: async (sessionOrMessage: string, messageRef?: string, options?: {
      execute?: boolean;
    }): Promise<SessionsDeleteMessageReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "delete-message",
        body: { sessionOrMessage, messageRef, ...(options ?? {}) },
      });
    },
    /** Detach a chat/output target from a session */
    detach: async (nameOrKey: string, options?: {
      chat?: string;
    }): Promise<SessionsDetachReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "detach",
        body: { nameOrKey, ...(options ?? {}) },
      });
    },
    /** Edit one of this session agent's own text channel messages */
    editMessage: async (sessionOrMessage: string, messageOrText?: string, textArg?: string, options?: {
      execute?: boolean;
      text?: string;
    }): Promise<SessionsEditMessageReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "edit-message",
        body: { sessionOrMessage, messageOrText, textArg, ...(options ?? {}) },
      });
    },
    /** Send an execute command to another session (fire-and-forget) */
    execute: async (target: string, message: string, options?: {
      barrier?: string;
      channel?: string;
      immediate?: boolean;
      steer?: boolean;
      to?: string;
    }): Promise<SessionsExecuteReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "execute",
        body: { target, message, ...(options ?? {}) },
      });
    },
    /** Extend an ephemeral session's TTL */
    extend: async (nameOrKey: string, duration?: string): Promise<SessionsExtendReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "extend",
        body: { nameOrKey, duration },
      });
    },
    followups: {
      /** Create a session followup cadence */
      add: async (name: string, options?: {
        at?: string;
        barrier?: string;
        cron?: string;
        description?: string;
        disabled?: boolean;
        every?: string;
        message?: string;
        owner?: string;
        step?: string[];
        targetChat?: string;
        targetList?: string;
        targetSession?: string;
        timezone?: string;
      }): Promise<SessionsFollowupsAddReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","followups"],
          command: "add",
          body: { name, ...(options ?? {}) },
        });
      },
      /** Inspect one session followup cadence and recent runs */
      inspect: async (id: string, options?: {
        runs?: string;
      }): Promise<SessionsFollowupsInspectReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","followups"],
          command: "inspect",
          body: { id, ...(options ?? {}) },
        });
      },
      /** List session followup cadences */
      list: async (options?: {
        includeDisabled?: boolean;
        limit?: string;
        offset?: string;
        targetType?: string;
      }): Promise<SessionsFollowupsListReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","followups"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Pause a followup cadence */
      pause: async (id: string): Promise<SessionsFollowupsPauseReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","followups"],
          command: "pause",
          body: { id },
        });
      },
      /** Resume a followup cadence and recalculate next run */
      resume: async (id: string): Promise<SessionsFollowupsResumeReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","followups"],
          command: "resume",
          body: { id },
        });
      },
      /** Retry failed/dead followup runs */
      retry: async (run?: string, options?: {
        cadence?: string;
      }): Promise<SessionsFollowupsRetryReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","followups"],
          command: "retry",
          body: { run, ...(options ?? {}) },
        });
      },
      /** Run a followup cadence now without consuming its next scheduled time */
      run: async (id: string): Promise<SessionsFollowupsRunReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","followups"],
          command: "run",
          body: { id },
        });
      },
      /** List session followup runs */
      runs: async (options?: {
        cadence?: string;
        limit?: string;
        offset?: string;
        status?: string;
      }): Promise<SessionsFollowupsRunsReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","followups"],
          command: "runs",
          body: { ...(options ?? {}) },
        });
      },
      /** Snooze a followup cadence until a timestamp */
      snooze: async (id: string, options?: {
        until?: string;
      }): Promise<SessionsFollowupsSnoozeReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","followups"],
          command: "snooze",
          body: { id, ...(options ?? {}) },
        });
      },
      /** Update a session followup cadence without recreating it */
      update: async (id: string, options?: {
        barrier?: string;
        description?: string;
        message?: string;
        name?: string;
        recalculateNext?: boolean;
        step?: string[];
      }): Promise<SessionsFollowupsUpdateReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","followups"],
          command: "update",
          body: { id, ...(options ?? {}) },
        });
      }
    },
    /** Control the runtime native goal and refresh its confirmed session snapshot */
    goal: async (action: string, nameOrKey: string, objective?: string, options?: {
      budget?: string;
      project?: string;
      reason?: string;
      seconds?: string;
      task?: string;
      tokens?: string;
    }): Promise<SessionsGoalReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "goal",
        body: { action, nameOrKey, objective, ...(options ?? {}) },
      });
    },
    /** Mark a thread's open handoff as handled by the parent (for actions that do not message the thread) */
    handoffAck: async (handoff: string, options?: {
      reason?: string;
    }): Promise<SessionsHandoffAckReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "handoff-ack",
        body: { handoff, ...(options ?? {}) },
      });
    },
    /** List what threads are waiting for their parent session to do (open handoffs) */
    handoffs: async (options?: {
      all?: boolean;
      audit?: boolean;
      session?: string;
    }): Promise<SessionsHandoffsReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "handoffs",
        body: { ...(options ?? {}) },
      });
    },
    /** Show unified session inspection details */
    info: async (nameOrKey: string): Promise<SessionsInfoReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "info",
        body: { nameOrKey },
      });
    },
    /** Send an informational message to another session (fire-and-forget) */
    inform: async (target: string, message: string, options?: {
      barrier?: string;
      channel?: string;
      immediate?: boolean;
      steer?: boolean;
      to?: string;
    }): Promise<SessionsInformReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "inform",
        body: { target, message, ...(options ?? {}) },
      });
    },
    /** Make an ephemeral session permanent */
    keep: async (nameOrKey: string): Promise<SessionsKeepReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "keep",
        body: { nameOrKey },
      });
    },
    /** List all sessions */
    list: async (options?: {
      agent?: string;
      ephemeral?: boolean;
      fields?: string;
      limit?: string;
      live?: boolean;
      offset?: string;
      tag?: string;
    }): Promise<SessionsListReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Watch another session and get a short notice in this one when something is wrong (or on every turn) */
    observe: async (source: string, options?: {
      follow?: boolean;
      to?: string;
      when?: string;
    }): Promise<SessionsObserveReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "observe",
        body: { source, ...(options ?? {}) },
      });
    },
    /** List the observations started with 'ravi sessions observe' that you can see */
    observing: async (): Promise<SessionsObservingReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "observing",
        body: {},
      });
    },
    /** Prune sessions inactive for a duration (dry-run by default) */
    prune: async (options?: {
      agent?: string;
      ephemeral?: boolean;
      execute?: boolean;
      inactiveFor?: string;
      namePrefix?: string;
    }): Promise<SessionsPruneReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "prune",
        body: { ...(options ?? {}) },
      });
    },
    /** Show the runtime pool and every session that is running, queued (no slot, no credential, behind its own turn) or waiting (CI, review, decision, parent). Read-only */
    queue: async (session?: string): Promise<SessionsQueueReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "queue",
        body: { session },
      });
    },
    /** Read message history of a session (normalized) */
    read: async (nameOrKey?: string, options?: {
      count?: string;
      messageId?: string;
      visibility?: boolean;
      workspace?: boolean;
    }): Promise<SessionsReadReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "read",
        body: { nameOrKey, ...(options ?? {}) },
      });
    },
    /** Compute a bounded recap of a session (identity, goal, recent tail) */
    recap: async (nameOrKey?: string, options?: {
      count?: string;
    }): Promise<SessionsRecapReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "recap",
        body: { nameOrKey, ...(options ?? {}) },
      });
    },
    /** Rename canonical session name */
    rename: async (nameOrKey: string, newName: string): Promise<SessionsRenameReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "rename",
        body: { nameOrKey, newName },
      });
    },
    /** Report progress or the result from a Slack thread to its parent session. Without --awaiting, a report that ends the turn with nothing waited on closes the thread by itself about 2 min later */
    report: async (message: string, options?: {
      ask?: string;
      awaiting?: string;
      choiceJson?: string;
      options?: string;
      pr?: string;
      recommend?: string;
      ref?: string;
      session?: string;
    }): Promise<SessionsReportReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "report",
        body: { message, ...(options ?? {}) },
      });
    },
    /** Reset a session (fresh start) */
    reset: async (nameOrKey: string, options?: {
      execute?: boolean;
    }): Promise<SessionsResetReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "reset",
        body: { nameOrKey, ...(options ?? {}) },
      });
    },
    retained: {
      /** List saved capacity refusals and what the daemon will do with each */
      list: async (options?: {
        limit?: string;
        offset?: string;
      }): Promise<SessionsRetainedListReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","retained"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Put one saved request back on its session's prompt queue (dry-run unless --execute) */
      resume: async (item: string, options?: {
        execute?: boolean;
        force?: boolean;
      }): Promise<SessionsRetainedResumeReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","retained"],
          command: "resume",
          body: { item, ...(options ?? {}) },
        });
      }
    },
    runtime: {
      /** Queue a follow-up after the active runtime turn */
      followUp: async (session: string, text: string, options?: {
        execute?: boolean;
        expectedTurn?: string;
        thread?: string;
        turn?: string;
      }): Promise<SessionsRuntimeFollowUpReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","runtime"],
          command: "follow-up",
          body: { session, text, ...(options ?? {}) },
        });
      },
      /** Fork a runtime thread if the provider supports it */
      fork: async (session: string, threadId?: string, options?: {
        cwd?: string;
        execute?: boolean;
        path?: string;
      }): Promise<SessionsRuntimeForkReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","runtime"],
          command: "fork",
          body: { session, threadId, ...(options ?? {}) },
        });
      },
      /** Interrupt the active runtime turn */
      interrupt: async (session: string, options?: {
        thread?: string;
        turn?: string;
      }): Promise<SessionsRuntimeInterruptReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","runtime"],
          command: "interrupt",
          body: { session, ...(options ?? {}) },
        });
      },
      /** List runtime threads through an active session */
      list: async (session: string, options?: {
        archived?: boolean;
        cursor?: string;
        cwd?: string;
        limit?: string;
        search?: string;
      }): Promise<SessionsRuntimeListReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","runtime"],
          command: "list",
          body: { session, ...(options ?? {}) },
        });
      },
      /** Read a runtime thread through an active session */
      read: async (session: string, threadId?: string, options?: {
        summaryOnly?: boolean;
      }): Promise<SessionsRuntimeReadReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","runtime"],
          command: "read",
          body: { session, threadId, ...(options ?? {}) },
        });
      },
      /** Rollback completed runtime turns */
      rollback: async (session: string, turns?: string, options?: {
        execute?: boolean;
        thread?: string;
      }): Promise<SessionsRuntimeRollbackReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","runtime"],
          command: "rollback",
          body: { session, turns, ...(options ?? {}) },
        });
      },
      /** Steer the active runtime turn */
      steer: async (session: string, text: string, options?: {
        expectedTurn?: string;
        thread?: string;
        turn?: string;
      }): Promise<SessionsRuntimeSteerReturn> => {
        return this.transport.call({
          groupSegments: ["sessions","runtime"],
          command: "steer",
          body: { session, text, ...(options ?? {}) },
        });
      }
    },
    /** Send a prompt to a session (fire-and-forget). Use -w to wait for response, -i for interactive. */
    send: async (nameOrKey: string, prompt?: string, options?: {
      agent?: string;
      barrier?: string;
      channel?: string;
      effort?: string;
      immediate?: boolean;
      interactive?: boolean;
      raw?: boolean;
      steer?: boolean;
      thread?: string;
      threadOwner?: string;
      threadScope?: string;
      threadSummary?: string;
      threadTitle?: string;
      to?: string;
      wait?: boolean;
    }): Promise<SessionsSendReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "send",
        body: { nameOrKey, prompt, ...(options ?? {}) },
      });
    },
    /** Set session display label */
    setDisplay: async (nameOrKey: string, displayName: string): Promise<SessionsSetDisplayReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "set-display",
        body: { nameOrKey, displayName },
      });
    },
    /** Set session reasoning effort override */
    setEffort: async (nameOrKey: string, level: string): Promise<SessionsSetEffortReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "set-effort",
        body: { nameOrKey, level },
      });
    },
    /** Set session model override */
    setModel: async (nameOrKey: string, model: string, options?: {
      propagate?: boolean;
    }): Promise<SessionsSetModelReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "set-model",
        body: { nameOrKey, model, ...(options ?? {}) },
      });
    },
    /** Set session runtime provider override */
    setProvider: async (nameOrKey: string, provider: string, options?: {
      model?: string;
      propagate?: boolean;
    }): Promise<SessionsSetProviderReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "set-provider",
        body: { nameOrKey, provider, ...(options ?? {}) },
      });
    },
    /** Set session thinking level */
    setThinking: async (nameOrKey: string, level: string): Promise<SessionsSetThinkingReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "set-thinking",
        body: { nameOrKey, level },
      });
    },
    /** Make a session ephemeral with a TTL */
    setTtl: async (nameOrKey: string, duration: string): Promise<SessionsSetTtlReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "set-ttl",
        body: { nameOrKey, duration },
      });
    },
    /** List chats attached to a session */
    subscriptions: async (nameOrKey: string): Promise<SessionsSubscriptionsReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "subscriptions",
        body: { nameOrKey },
      });
    },
    /** Configure runtime options for a Slack thread owned by this parent session */
    threadConfigure: async (thread: string, options: {
      effort: string;
      model?: string;
      provider?: string;
      session?: string;
      thinking?: string;
    } | {
      effort?: string;
      model: string;
      provider?: string;
      session?: string;
      thinking?: string;
    } | {
      effort?: string;
      model?: string;
      provider: string;
      session?: string;
      thinking?: string;
    } | {
      effort?: string;
      model?: string;
      provider?: string;
      session?: string;
      thinking: string;
    }): Promise<SessionsThreadConfigureReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "thread-configure",
        body: { thread, ...(options ?? {}) },
      });
    },
    /** Send new instructions to one of this session's Slack threads */
    threadSend: async (thread: string, message: string, options?: {
      barrier?: string;
      continue?: boolean;
      idempotencyKey?: string;
      immediate?: boolean;
      session?: string;
      steer?: boolean;
    }): Promise<SessionsThreadSendReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "thread-send",
        body: { thread, message, ...(options ?? {}) },
      });
    },
    /** List the Slack threads this session opened or owns */
    threads: async (options?: {
      all?: boolean;
      audit?: boolean;
      limit?: string;
      offset?: string;
      session?: string;
      state?: string;
    }): Promise<SessionsThreadsReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "threads",
        body: { ...(options ?? {}) },
      });
    },
    /** Read the SQLite session trace timeline */
    trace: async (nameOrKey: string, options?: {
      correlation?: string;
      explain?: boolean;
      includeStream?: boolean;
      limit?: string;
      message?: string;
      only?: string;
      raw?: boolean;
      run?: string;
      showSystemPrompt?: boolean;
      showUserPrompt?: boolean;
      since?: string;
      turn?: string;
      until?: string;
    }): Promise<SessionsTraceReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "trace",
        body: { nameOrKey, ...(options ?? {}) },
      });
    },
    /** Stop watching a session started with 'ravi sessions observe' */
    unobserve: async (source: string, options?: {
      to?: string;
    }): Promise<SessionsUnobserveReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "unobserve",
        body: { source, ...(options ?? {}) },
      });
    },
    /** Atomically update session provider/model/effort/thinking, prove the result with a live provider turn, and roll back on failure */
    update: async (nameOrKey: string, options?: {
      effort?: string;
      model?: string;
      probeTimeout?: string;
      provider?: string;
      skipProbe?: boolean;
      thinking?: string;
    }): Promise<SessionsUpdateReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "update",
        body: { nameOrKey, ...(options ?? {}) },
      });
    },
    /** Show runtime session visibility state */
    visibility: async (nameOrKey: string): Promise<SessionsVisibilityReturn> => {
      return this.transport.call({
        groupSegments: ["sessions"],
        command: "visibility",
        body: { nameOrKey },
      });
    }
  };

  readonly settings = {
    /** Delete a setting (dry-run by default; requires --execute) */
    delete: async (key: string, options?: {
      execute?: boolean;
    }): Promise<SettingsDeleteReturn> => {
      return this.transport.call({
        groupSegments: ["settings"],
        command: "delete",
        body: { key, ...(options ?? {}) },
      });
    },
    /** Get a setting value */
    get: async (key: string): Promise<SettingsGetReturn> => {
      return this.transport.call({
        groupSegments: ["settings"],
        command: "get",
        body: { key },
      });
    },
    /** List live settings (legacy account.* hidden by default) */
    list: async (options?: {
      fields?: string;
      legacy?: boolean;
      limit?: string;
      offset?: string;
    }): Promise<SettingsListReturn> => {
      return this.transport.call({
        groupSegments: ["settings"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Set a setting value */
    set: async (key: string, value: string): Promise<SettingsSetReturn> => {
      return this.transport.call({
        groupSegments: ["settings"],
        command: "set",
        body: { key, value },
      });
    }
  };

  readonly signals = {
    /** Acknowledge a signal */
    ack: async (idOrKey: string, options?: {
      by?: string;
      note?: string;
    }): Promise<SignalsAckReturn> => {
      return this.transport.call({
        groupSegments: ["signals"],
        command: "ack",
        body: { idOrKey, ...(options ?? {}) },
      });
    },
    /** Show the daily surface budget */
    budget: async (): Promise<SignalsBudgetReturn> => {
      return this.transport.call({
        groupSegments: ["signals"],
        command: "budget",
        body: {},
      });
    },
    /** Explain why a signal is or is not visible */
    explain: async (idOrKey: string): Promise<SignalsExplainReturn> => {
      return this.transport.call({
        groupSegments: ["signals"],
        command: "explain",
        body: { idOrKey },
      });
    },
    /** List signals */
    list: async (options?: {
      key?: string;
      limit?: string;
      offset?: string;
      scope?: string;
      state?: string;
    }): Promise<SignalsListReturn> => {
      return this.transport.call({
        groupSegments: ["signals"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Mute a signal for a duration */
    mute: async (idOrKey: string, options?: {
      by?: string;
      for?: string;
      reason?: string;
    }): Promise<SignalsMuteReturn> => {
      return this.transport.call({
        groupSegments: ["signals"],
        command: "mute",
        body: { idOrKey, ...(options ?? {}) },
      });
    },
    /** Mute a key across reopenings */
    muteKey: async (key: string, options?: {
      for?: string;
      reason?: string;
    }): Promise<SignalsMuteKeyReturn> => {
      return this.transport.call({
        groupSegments: ["signals"],
        command: "mute-key",
        body: { key, ...(options ?? {}) },
      });
    },
    /** Raise or refresh a signal */
    raise: async (key: string, options?: {
      clearDecay?: string;
      clearExpr?: string;
      clearManual?: boolean;
      clearMetric?: string;
      clearProbe?: string;
      clearProducerResolve?: boolean;
      cooldown?: string;
      dedupeKey?: string;
      detail?: string;
      escalateAfter?: string;
      evidence?: string;
      grace?: string;
      kind?: string;
      maxSurfaces?: string;
      recheck?: string;
      renotifyAfter?: string;
      reopenAfter?: string;
      scope?: string;
      severity?: string;
      source?: string;
      subject?: string;
      targetSession?: string;
      title?: string;
      ttl?: string;
    }): Promise<SignalsRaiseReturn> => {
      return this.transport.call({
        groupSegments: ["signals"],
        command: "raise",
        body: { key, ...(options ?? {}) },
      });
    },
    /** Resolve a signal with a reason */
    resolve: async (idOrKey: string, options?: {
      by?: string;
      reason?: string;
    }): Promise<SignalsResolveReturn> => {
      return this.transport.call({
        groupSegments: ["signals"],
        command: "resolve",
        body: { idOrKey, ...(options ?? {}) },
      });
    },
    /** Show one signal */
    show: async (idOrKey: string): Promise<SignalsShowReturn> => {
      return this.transport.call({
        groupSegments: ["signals"],
        command: "show",
        body: { idOrKey },
      });
    },
    /** Evaluate signals and escalate due ones (dry-run unless --execute) */
    tick: async (options?: {
      execute?: boolean;
    }): Promise<SignalsTickReturn> => {
      return this.transport.call({
        groupSegments: ["signals"],
        command: "tick",
        body: { ...(options ?? {}) },
      });
    },
    /** Unmute a signal */
    unmute: async (idOrKey: string): Promise<SignalsUnmuteReturn> => {
      return this.transport.call({
        groupSegments: ["signals"],
        command: "unmute",
        body: { idOrKey },
      });
    },
    /** Unmute a key */
    unmuteKey: async (key: string): Promise<SignalsUnmuteKeyReturn> => {
      return this.transport.call({
        groupSegments: ["signals"],
        command: "unmute-key",
        body: { key },
      });
    },
    /** Update a non-terminal signal */
    update: async (idOrKey: string, options?: {
      by?: string;
      detail?: string;
      evidence?: string;
      severity?: string;
      title?: string;
    }): Promise<SignalsUpdateReturn> => {
      return this.transport.call({
        groupSegments: ["signals"],
        command: "update",
        body: { idOrKey, ...(options ?? {}) },
      });
    }
  };

  readonly skillGates = {
    /** Disable a skill gate rule */
    disable: async (id: string): Promise<SkillGatesDisableReturn> => {
      return this.transport.call({
        groupSegments: ["skill-gates"],
        command: "disable",
        body: { id },
      });
    },
    /** Enable a configured skill gate rule */
    enable: async (id: string): Promise<SkillGatesEnableReturn> => {
      return this.transport.call({
        groupSegments: ["skill-gates"],
        command: "enable",
        body: { id },
      });
    },
    /** List skill gate rules */
    list: async (options?: {
      fields?: string;
      limit?: string;
      offset?: string;
      tag?: string;
    }): Promise<SkillGatesListReturn> => {
      return this.transport.call({
        groupSegments: ["skill-gates"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Delete a configured override and restore the default behavior. Dry-run by default; pass --execute to write. */
    reset: async (id: string, options?: {
      execute?: boolean;
    }): Promise<SkillGatesResetReturn> => {
      return this.transport.call({
        groupSegments: ["skill-gates"],
        command: "reset",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Remove a custom gate or disable a default gate. Dry-run by default; pass --execute to write. */
    rm: async (id: string, options?: {
      execute?: boolean;
    }): Promise<SkillGatesRmReturn> => {
      return this.transport.call({
        groupSegments: ["skill-gates"],
        command: "rm",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Create or overwrite a skill gate rule */
    set: async (id: string, skill: string, options?: {
      command?: string;
      commandPrefix?: string;
      commandRegex?: string;
      groupRegex?: string;
      pattern?: string;
      tool?: string;
      toolPrefix?: string;
      toolRegex?: string;
    }): Promise<SkillGatesSetReturn> => {
      return this.transport.call({
        groupSegments: ["skill-gates"],
        command: "set",
        body: { id, skill, ...(options ?? {}) },
      });
    },
    /** Show one skill gate rule */
    show: async (id: string): Promise<SkillGatesShowReturn> => {
      return this.transport.call({
        groupSegments: ["skill-gates"],
        command: "show",
        body: { id },
      });
    }
  };

  readonly skills = {
    /** Grant a catalog, installed or Library skill (org/<slug>, <project>/<slug>) to an agent (per-agent visibility). Catalog skills need no install; use:skill:<name> capabilities work too. */
    grant: async (agent: string, skill: string, options?: {
      note?: string;
    }): Promise<SkillsGrantReturn> => {
      return this.transport.call({
        groupSegments: ["skills"],
        command: "grant",
        body: { agent, skill, ...(options ?? {}) },
      });
    },
    /** Grant skills to agents in bulk. Reuses the per-agent grant mechanism across many (agent, skill) pairs in one call. Idempotent (upsert). Use --dry-run to preview. */
    grantBatch: async (options?: {
      agent?: string;
      allAgents?: boolean;
      allSkills?: boolean;
      dryRun?: boolean;
      note?: string;
      skill?: string;
    }): Promise<SkillsGrantBatchReturn> => {
      return this.transport.call({
        groupSegments: ["skills"],
        command: "grant-batch",
        body: { ...(options ?? {}) },
      });
    },
    /** Show the resolved per-agent skill allowlist (baseline ∪ permission-derived ∪ grants) */
    inspect: async (agent: string): Promise<SkillsInspectReturn> => {
      return this.transport.call({
        groupSegments: ["skills"],
        command: "inspect",
        body: { agent },
      });
    },
    /** Install Ravi catalog skills or skills from an explicit source. Git sources and overwrites require --execute. */
    install: async (name?: string, options?: {
      all?: boolean;
      execute?: boolean;
      overwrite?: boolean;
      plugin?: string;
      skill?: string;
      skipCodexSync?: boolean;
      source?: string;
    }): Promise<SkillsInstallReturn> => {
      return this.transport.call({
        groupSegments: ["skills"],
        command: "install",
        body: { name, ...(options ?? {}) },
      });
    },
    /** List Ravi catalog skills, installed skills or source skills */
    list: async (options?: {
      codex?: boolean;
      fields?: string;
      installed?: boolean;
      limit?: string;
      offset?: string;
      source?: string;
      tag?: string;
    }): Promise<SkillsListReturn> => {
      return this.transport.call({
        groupSegments: ["skills"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Pin a Library skill to an agent of this installation: it loads natively and is authorized for it. Requires --execute. */
    pin: async (ref: string, options?: {
      agent?: string;
      execute?: boolean;
    }): Promise<SkillsPinReturn> => {
      return this.transport.call({
        groupSegments: ["skills"],
        command: "pin",
        body: { ref, ...(options ?? {}) },
      });
    },
    /** List Library skills pinned to this installation's agents, or (<ref>) where one item is pinned */
    pins: async (ref?: string, options?: {
      agent?: string;
    }): Promise<SkillsPinsReturn> => {
      return this.transport.call({
        groupSegments: ["skills"],
        command: "pins",
        body: { ref, ...(options ?? {}) },
      });
    },
    /** Show one proposal of a Library skill: status, files and review comments */
    proposal: async (ref: string, number: string): Promise<SkillsProposalReturn> => {
      return this.transport.call({
        groupSegments: ["skills"],
        command: "proposal",
        body: { ref, number },
      });
    },
    /** List proposals of Library skills: one item's (<ref>) or every one you can see */
    proposals: async (ref?: string, options?: {
      mine?: boolean;
      project?: string;
      state?: string;
    }): Promise<SkillsProposalsReturn> => {
      return this.transport.call({
        groupSegments: ["skills"],
        command: "proposals",
        body: { ref, ...(options ?? {}) },
      });
    },
    /** Propose a new version of a Library skill for review instead of publishing it (agents use this). Requires --execute. */
    propose: async (dir: string, options?: {
      draft?: boolean;
      execute?: boolean;
      external?: boolean;
      name?: string;
      note?: string;
      rebase?: boolean;
      scope?: string;
      slug?: string;
      update?: string;
    }): Promise<SkillsProposeReturn> => {
      return this.transport.call({
        groupSegments: ["skills"],
        command: "propose",
        body: { dir, ...(options ?? {}) },
      });
    },
    /** Publish a skill folder to the Console Library for the organization (--scope org) or one project. Requires --execute. */
    publish: async (dir: string, options?: {
      execute?: boolean;
      external?: boolean;
      name?: string;
      note?: string;
      scope?: string;
      slug?: string;
    }): Promise<SkillsPublishReturn> => {
      return this.transport.call({
        groupSegments: ["skills"],
        command: "publish",
        body: { dir, ...(options ?? {}) },
      });
    },
    /** Revoke a skill grant from an agent */
    revoke: async (agent: string, skill: string): Promise<SkillsRevokeReturn> => {
      return this.transport.call({
        groupSegments: ["skills"],
        command: "revoke",
        body: { agent, skill },
      });
    },
    /** Revoke skill grants from agents in bulk — the retirement counterpart of grant-batch. Same axes (--agent/--all-agents × --skill/--all-skills). Use --dry-run to preview. */
    revokeBatch: async (options?: {
      agent?: string;
      allAgents?: boolean;
      allSkills?: boolean;
      dryRun?: boolean;
      skill?: string;
    }): Promise<SkillsRevokeBatchReturn> => {
      return this.transport.call({
        groupSegments: ["skills"],
        command: "revoke-batch",
        body: { ...(options ?? {}) },
      });
    },
    /** Search local skills and the Console Library by words (case and accent insensitive) */
    search: async (query: string, options?: {
      limit?: string;
      local?: boolean;
      project?: string;
    }): Promise<SkillsSearchReturn> => {
      return this.transport.call({
        groupSegments: ["skills"],
        command: "search",
        body: { query, ...(options ?? {}) },
      });
    },
    /** Show a Ravi catalog skill, installed skill, source skill or Library skill (org/<slug> or <project>/<slug>) */
    show: async (name: string, options?: {
      file?: string;
      installed?: boolean;
      project?: string;
      raw?: boolean;
      source?: string;
    }): Promise<SkillsShowReturn> => {
      return this.transport.call({
        groupSegments: ["skills"],
        command: "show",
        body: { name, ...(options ?? {}) },
      });
    },
    /** Sync Ravi plugin skills into the Codex skills directory */
    sync: async (): Promise<SkillsSyncReturn> => {
      return this.transport.call({
        groupSegments: ["skills"],
        command: "sync",
        body: {},
      });
    },
    /** Unpin a Library skill from an agent of this installation (runs immediately: it reduces authority) */
    unpin: async (ref: string, options?: {
      agent?: string;
    }): Promise<SkillsUnpinReturn> => {
      return this.transport.call({
        groupSegments: ["skills"],
        command: "unpin",
        body: { ref, ...(options ?? {}) },
      });
    },
    /** List agents currently granted a skill (or list all grants for an agent with --agent) */
    who: async (skill?: string, options?: {
      agent?: string;
      fields?: string;
    }): Promise<SkillsWhoReturn> => {
      return this.transport.call({
        groupSegments: ["skills"],
        command: "who",
        body: { skill, ...(options ?? {}) },
      });
    }
  };

  readonly slack = {
    /** Send a Slack Block Kit message; dry-run unless --execute is set */
    blocksSend: async (channel: string, file: string, options?: {
      connection?: string;
      ephemeralUser?: string;
      execute?: boolean;
      text?: string;
      threadTs?: string;
    }): Promise<SlackBlocksSendReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "blocks-send",
        body: { channel, file, ...(options ?? {}) },
      });
    },
    /** Send a Slack Block Kit showcase; dry-run unless --execute is set */
    blocksShowcase: async (channel: string, options?: {
      execute?: boolean;
      threadTs?: string;
    }): Promise<SlackBlocksShowcaseReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "blocks-showcase",
        body: { channel, ...(options ?? {}) },
      });
    },
    /** Update a Slack message with Block Kit; dry-run unless --execute is set */
    blocksUpdate: async (channel: string, ts: string, file: string, options?: {
      execute?: boolean;
      text?: string;
    }): Promise<SlackBlocksUpdateReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "blocks-update",
        body: { channel, ts, file, ...(options ?? {}) },
      });
    },
    /** Validate Slack Block Kit JSON with Slack blocks.validate */
    blocksValidate: async (file: string, options?: {
      channel?: string;
      target?: string;
    }): Promise<SlackBlocksValidateReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "blocks-validate",
        body: { file, ...(options ?? {}) },
      });
    },
    /** Revoke Slack standalone canvas access; dry-run unless --execute is set */
    canvasAccessDelete: async (canvas: string, options?: {
      channel?: string;
      channels?: string;
      execute?: boolean;
      users?: string;
    }): Promise<SlackCanvasAccessDeleteReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "canvas-access-delete",
        body: { canvas, ...(options ?? {}) },
      });
    },
    /** Set Slack standalone canvas access; dry-run unless --execute is set */
    canvasAccessSet: async (canvas: string, access: string, options?: {
      channel?: string;
      channels?: string;
      execute?: boolean;
      users?: string;
    }): Promise<SlackCanvasAccessSetReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "canvas-access-set",
        body: { canvas, access, ...(options ?? {}) },
      });
    },
    /** Compatibility helper for publishing Markdown to Slack Canvas; prefer native canvas-create/channel-create/edit --artifact */
    canvasArtifactPublish: async (artifactOrFile: string, options?: {
      canvas?: string;
      channel?: string;
      execute?: boolean;
      skipRefresh?: boolean;
      slackChannel?: string;
      title?: string;
    }): Promise<SlackCanvasArtifactPublishReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "canvas-artifact-publish",
        body: { artifactOrFile, ...(options ?? {}) },
      });
    },
    /** Show local Slack Canvas publish status for a Ravi artifact */
    canvasArtifactStatus: async (artifact: string): Promise<SlackCanvasArtifactStatusReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "canvas-artifact-status",
        body: { artifact },
      });
    },
    /** Create a Slack channel canvas; dry-run unless --execute is set */
    canvasChannelCreate: async (channel: string, options?: {
      artifact?: string;
      ensure?: boolean;
      execute?: boolean;
      markdown?: string;
      markdownFile?: string;
      skipRefresh?: boolean;
      title?: string;
    }): Promise<SlackCanvasChannelCreateReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "canvas-channel-create",
        body: { channel, ...(options ?? {}) },
      });
    },
    /** Create or reuse a channel canvas and publish the Ravi showcase; dry-run unless --execute is set */
    canvasChannelShowcase: async (channel: string, options?: {
      execute?: boolean;
      title?: string;
    }): Promise<SlackCanvasChannelShowcaseReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "canvas-channel-showcase",
        body: { channel, ...(options ?? {}) },
      });
    },
    /** Create a Slack standalone canvas; dry-run unless --execute is set */
    canvasCreate: async (options?: {
      artifact?: string;
      channel?: string;
      execute?: boolean;
      markdown?: string;
      markdownFile?: string;
      skipRefresh?: boolean;
      slackChannel?: string;
      title?: string;
    }): Promise<SlackCanvasCreateReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "canvas-create",
        body: { ...(options ?? {}) },
      });
    },
    /** Delete a Slack standalone canvas; dry-run unless --execute is set */
    canvasDelete: async (canvas: string, options?: {
      channel?: string;
      execute?: boolean;
    }): Promise<SlackCanvasDeleteReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "canvas-delete",
        body: { canvas, ...(options ?? {}) },
      });
    },
    /** Edit a Slack canvas section or title; dry-run unless --execute is set */
    canvasEdit: async (canvas: string, operation: string, options?: {
      artifact?: string;
      channel?: string;
      execute?: boolean;
      markdown?: string;
      markdownFile?: string;
      sectionId?: string;
      skipRefresh?: boolean;
      title?: string;
    }): Promise<SlackCanvasEditReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "canvas-edit",
        body: { canvas, operation, ...(options ?? {}) },
      });
    },
    /** Lookup Slack canvas section IDs */
    canvasSectionsLookup: async (canvas: string, options?: {
      channel?: string;
      containsText?: string;
      fields?: string;
      sectionTypes?: string;
    }): Promise<SlackCanvasSectionsLookupReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "canvas-sections-lookup",
        body: { canvas, ...(options ?? {}) },
      });
    },
    /** Publish the Ravi Slack Canvas showcase into an existing canvas; dry-run unless --execute is set */
    canvasShowcase: async (canvas: string, options?: {
      channel?: string;
      execute?: boolean;
      slackChannel?: string;
      title?: string;
    }): Promise<SlackCanvasShowcaseReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "canvas-showcase",
        body: { canvas, ...(options ?? {}) },
      });
    },
    /** Create a Slack channel; dry-run unless --execute is set */
    channelsCreate: async (name: string, options?: {
      agent?: string;
      agentCwd?: string;
      agentModel?: string;
      agentProvider?: string;
      channel?: string;
      createAgent?: boolean;
      execute?: boolean;
      invite?: string;
      private?: boolean;
    }): Promise<SlackChannelsCreateReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "channels-create",
        body: { name, ...(options ?? {}) },
      });
    },
    /** Read Slack conversation history */
    channelsHistory: async (channel: string, options?: {
      cursor?: string;
      fields?: string;
      inclusive?: boolean;
      latest?: string;
      limit?: string;
      oldest?: string;
    }): Promise<SlackChannelsHistoryReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "channels-history",
        body: { channel, ...(options ?? {}) },
      });
    },
    /** Show Slack conversation metadata */
    channelsInfo: async (channel: string): Promise<SlackChannelsInfoReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "channels-info",
        body: { channel },
      });
    },
    /** Invite Slack users to a channel; dry-run unless --execute is set */
    channelsInvite: async (channel: string, users: string, options?: {
      connection?: string;
      execute?: boolean;
    }): Promise<SlackChannelsInviteReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "channels-invite",
        body: { channel, users, ...(options ?? {}) },
      });
    },
    /** List Slack conversations visible to the configured bot */
    channelsList: async (options?: {
      channel?: string;
      cursor?: string;
      fields?: string;
      includeArchived?: boolean;
      limit?: string;
      types?: string;
    }): Promise<SlackChannelsListReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "channels-list",
        body: { ...(options ?? {}) },
      });
    },
    /** Rename a Slack channel; dry-run unless --execute is set */
    channelsRename: async (channel: string, name: string, options?: {
      execute?: boolean;
    }): Promise<SlackChannelsRenameReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "channels-rename",
        body: { channel, name, ...(options ?? {}) },
      });
    },
    /** List Slack files visible to the configured bot */
    filesList: async (options?: {
      channel?: string;
      cursor?: string;
      fields?: string;
      limit?: string;
      slackChannel?: string;
      user?: string;
    }): Promise<SlackFilesListReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "files-list",
        body: { ...(options ?? {}) },
      });
    },
    /** Read one Slack file or canvas by ID or slack.com link: metadata, plus the text when it is text */
    filesRead: async (ref: string, options?: {
      channel?: string;
      maxBytes?: string;
    }): Promise<SlackFilesReadReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "files-read",
        body: { ref, ...(options ?? {}) },
      });
    },
    /** Respond to a Slack interaction response handle; dry-run unless --execute is set */
    interactionsRespond: async (responseUrlId: string, file: string, options?: {
      channel?: string;
      execute?: boolean;
    }): Promise<SlackInteractionsRespondReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "interactions-respond",
        body: { responseUrlId, file, ...(options ?? {}) },
      });
    },
    /** List Slack conversation members */
    membersList: async (channel: string, options?: {
      cursor?: string;
      limit?: string;
    }): Promise<SlackMembersListReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "members-list",
        body: { channel, ...(options ?? {}) },
      });
    },
    /** Inspect whether a Slack message exists in Slack and Ravi */
    messagesInspect: async (channel: string, ts: string): Promise<SlackMessagesInspectReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "messages-inspect",
        body: { channel, ts },
      });
    },
    /** Replay a Slack message through the native Ravi channel pipeline */
    messagesReplay: async (channel: string, ts: string, options?: {
      execute?: boolean;
      force?: boolean;
    }): Promise<SlackMessagesReplayReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "messages-replay",
        body: { channel, ts, ...(options ?? {}) },
      });
    },
    /** Send a Slack message; dry-run unless --execute is set */
    messagesSend: async (channel: string, text: string, options?: {
      ephemeralUser?: string;
      execute?: boolean;
      threadTs?: string;
    }): Promise<SlackMessagesSendReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "messages-send",
        body: { channel, text, ...(options ?? {}) },
      });
    },
    /** Open a Slack modal from an interaction trigger_id; dry-run unless --execute is set */
    modalsOpen: async (triggerId: string, file: string, options?: {
      channel?: string;
      execute?: boolean;
    }): Promise<SlackModalsOpenReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "modals-open",
        body: { triggerId, file, ...(options ?? {}) },
      });
    },
    /** Push a Slack modal view onto an existing modal stack; dry-run unless --execute is set */
    modalsPush: async (triggerId: string, file: string, options?: {
      channel?: string;
      execute?: boolean;
    }): Promise<SlackModalsPushReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "modals-push",
        body: { triggerId, file, ...(options ?? {}) },
      });
    },
    /** Update a Slack modal view; dry-run unless --execute is set */
    modalsUpdate: async (view: string, file: string, options?: {
      channel?: string;
      execute?: boolean;
      externalId?: boolean;
      hash?: string;
    }): Promise<SlackModalsUpdateReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "modals-update",
        body: { view, file, ...(options ?? {}) },
      });
    },
    /** List OAuth scopes granted to the configured Slack bot token */
    permissionsList: async (options?: {
      channel?: string;
    }): Promise<SlackPermissionsListReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "permissions-list",
        body: { ...(options ?? {}) },
      });
    },
    /** Show Slack channels and Ravi route/session ownership */
    topology: async (options?: {
      channel?: string;
      cursor?: string;
      includeArchived?: boolean;
      limit?: string;
      types?: string;
    }): Promise<SlackTopologyReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "topology",
        body: { ...(options ?? {}) },
      });
    },
    /** Present Slack native Work Object flexpane details; dry-run unless --execute is set */
    workObjectsPresentDetails: async (triggerId: string, file: string, options?: {
      channel?: string;
      connection?: string;
      execute?: boolean;
    }): Promise<SlackWorkObjectsPresentDetailsReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "work-objects-present-details",
        body: { triggerId, file, ...(options ?? {}) },
      });
    },
    /** Send Slack native Work Object metadata with chat.postMessage; dry-run unless --execute is set */
    workObjectsSend: async (channel: string, file: string, options?: {
      connection?: string;
      execute?: boolean;
      text?: string;
      threadTs?: string;
    }): Promise<SlackWorkObjectsSendReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "work-objects-send",
        body: { channel, file, ...(options ?? {}) },
      });
    },
    /** Attach Slack native Work Object metadata with chat.unfurl; dry-run unless --execute is set */
    workObjectsUnfurl: async (channel: string, ts: string, url: string, file: string, options?: {
      connection?: string;
      execute?: boolean;
    }): Promise<SlackWorkObjectsUnfurlReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "work-objects-unfurl",
        body: { channel, ts, url, file, ...(options ?? {}) },
      });
    },
    /** Validate Slack native Work Object metadata JSON */
    workObjectsValidate: async (file: string, options?: {
      target?: string;
    }): Promise<SlackWorkObjectsValidateReturn> => {
      return this.transport.call({
        groupSegments: ["slack"],
        command: "work-objects-validate",
        body: { file, ...(options ?? {}) },
      });
    }
  };

  readonly specs = {
    /** Get inherited spec context */
    get: async (id: string, options?: {
      mode?: string;
    }): Promise<SpecsGetReturn> => {
      return this.transport.call({
        groupSegments: ["specs"],
        command: "get",
        body: { id, ...(options ?? {}) },
      });
    },
    /** List specs from .ravi/specs */
    list: async (options?: {
      domain?: string;
      fields?: string;
      kind?: string;
      limit?: string;
      offset?: string;
    }): Promise<SpecsListReturn> => {
      return this.transport.call({
        groupSegments: ["specs"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Create a new spec under .ravi/specs */
    new: async (id: string, options?: {
      full?: boolean;
      kind?: string;
      title?: string;
    }): Promise<SpecsNewReturn> => {
      return this.transport.call({
        groupSegments: ["specs"],
        command: "new",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Rebuild the specs SQLite index from Markdown */
    sync: async (): Promise<SpecsSyncReturn> => {
      return this.transport.call({
        groupSegments: ["specs"],
        command: "sync",
        body: {},
      });
    }
  };

  readonly stickers = {
    /** Add or update a sticker catalog entry */
    add: async (id: string, mediaPath: string, options?: {
      agents?: string;
      avoid?: string;
      channels?: string;
      description?: string;
      disabled?: boolean;
      label?: string;
      overwrite?: boolean;
    }): Promise<StickersAddReturn> => {
      return this.transport.call({
        groupSegments: ["stickers"],
        command: "add",
        body: { id, mediaPath, ...(options ?? {}) },
      });
    },
    /** List stickers in the typed catalog */
    list: async (options?: {
      fields?: string;
      limit?: string;
      offset?: string;
    }): Promise<StickersListReturn> => {
      return this.transport.call({
        groupSegments: ["stickers"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Remove a sticker catalog entry */
    remove: async (id: string, options?: {
      execute?: boolean;
    }): Promise<StickersRemoveReturn> => {
      return this.transport.call({
        groupSegments: ["stickers"],
        command: "remove",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Send a sticker to the current WhatsApp chat */
    send: async (id: string, options?: {
      account?: string;
      channel?: string;
      execute?: boolean;
      session?: string;
      to?: string;
    }): Promise<StickersSendReturn> => {
      return this.transport.call({
        groupSegments: ["stickers"],
        command: "send",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Show one sticker catalog entry */
    show: async (id: string): Promise<StickersShowReturn> => {
      return this.transport.call({
        groupSegments: ["stickers"],
        command: "show",
        body: { id },
      });
    }
  };

  readonly sync = {
    /** Inspect a sync outbox/inbox row by id */
    inspect: async (id: string): Promise<SyncInspectReturn> => {
      return this.transport.call({
        groupSegments: ["sync"],
        command: "inspect",
        body: { id },
      });
    },
    /** Download a bounded remote event batch from Console */
    pull: async (options?: {
      domain?: string;
      execute?: boolean;
      limit?: string;
      project?: string;
      projectId?: string;
      projectRef?: string;
      scope?: string;
    }): Promise<SyncPullReturn> => {
      return this.transport.call({
        groupSegments: ["sync"],
        command: "pull",
        body: { ...(options ?? {}) },
      });
    },
    /** Upload a bounded outbox batch to Console */
    push: async (options?: {
      domain?: string;
      execute?: boolean;
      limit?: string;
      maxBytes?: string;
      project?: string;
      projectId?: string;
      projectRef?: string;
      scope?: string;
      traces?: boolean;
    }): Promise<SyncPushReturn> => {
      return this.transport.call({
        groupSegments: ["sync"],
        command: "push",
        body: { ...(options ?? {}) },
      });
    },
    /** Move failed sync outbox rows back to pending */
    retry: async (options?: {
      dead?: boolean;
      id?: string;
    }): Promise<SyncRetryReturn> => {
      return this.transport.call({
        groupSegments: ["sync"],
        command: "retry",
        body: { ...(options ?? {}) },
      });
    },
    /** Show local sync status */
    status: async (): Promise<SyncStatusReturn> => {
      return this.transport.call({
        groupSegments: ["sync"],
        command: "status",
        body: {},
      });
    }
  };

  readonly tagRules = {
    /** Evaluate a rule against a target asset */
    evaluate: async (ruleId: string, options?: {
      apply?: boolean;
      file?: string;
      target?: string;
    }): Promise<TagRulesEvaluateReturn> => {
      return this.transport.call({
        groupSegments: ["tag-rules"],
        command: "evaluate",
        body: { ruleId, ...(options ?? {}) },
      });
    },
    /** Explain which rules currently match a target asset (dry-run) */
    explain: async (options?: {
      target?: string;
    }): Promise<TagRulesExplainReturn> => {
      return this.transport.call({
        groupSegments: ["tag-rules"],
        command: "explain",
        body: { ...(options ?? {}) },
      });
    },
    /** List loaded tag rules from .ravi/tag-rules */
    list: async (options?: {
      fields?: string;
      limit?: string;
      offset?: string;
    }): Promise<TagRulesListReturn> => {
      return this.transport.call({
        groupSegments: ["tag-rules"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Show a single rule definition */
    show: async (id: string): Promise<TagRulesShowReturn> => {
      return this.transport.call({
        groupSegments: ["tag-rules"],
        command: "show",
        body: { id },
      });
    },
    /** Run all rules against all contacts (use for cron/periodic schedules) */
    tick: async (options?: {
      apply?: boolean;
      limit?: string;
    }): Promise<TagRulesTickReturn> => {
      return this.transport.call({
        groupSegments: ["tag-rules"],
        command: "tick",
        body: { ...(options ?? {}) },
      });
    },
    /** Validate all rule files without applying */
    validate: async (): Promise<TagRulesValidateReturn> => {
      return this.transport.call({
        groupSegments: ["tag-rules"],
        command: "validate",
        body: {},
      });
    }
  };

  readonly tags = {
    /** Attach a tag to a Ravi asset */
    attach: async (slug: string, options?: {
      agent?: string;
      artifact?: string;
      callProfile?: string;
      callRequest?: string;
      callTool?: string;
      callVoiceAgent?: string;
      chat?: string;
      command?: string;
      contact?: string;
      cronJob?: string;
      devinSession?: string;
      hook?: string;
      insight?: string;
      instance?: string;
      meta?: string;
      profile?: string;
      project?: string;
      route?: string;
      session?: string;
      skill?: string;
      skillGateRule?: string;
      source?: string;
      target?: string;
      task?: string;
      taskAutomation?: string;
      trigger?: string;
      workflowNode?: string;
      workflowRun?: string;
      workflowSpec?: string;
    }): Promise<TagsAttachReturn> => {
      return this.transport.call({
        groupSegments: ["tags"],
        command: "attach",
        body: { slug, ...(options ?? {}) },
      });
    },
    /** Create a new tag definition */
    create: async (slug: string, options?: {
      description?: string;
      kind?: string;
      label?: string;
      meta?: string;
      source?: string;
    }): Promise<TagsCreateReturn> => {
      return this.transport.call({
        groupSegments: ["tags"],
        command: "create",
        body: { slug, ...(options ?? {}) },
      });
    },
    /** Detach a tag from a Ravi asset */
    detach: async (slug: string, options?: {
      agent?: string;
      artifact?: string;
      callProfile?: string;
      callRequest?: string;
      callTool?: string;
      callVoiceAgent?: string;
      chat?: string;
      command?: string;
      contact?: string;
      cronJob?: string;
      devinSession?: string;
      hook?: string;
      insight?: string;
      instance?: string;
      profile?: string;
      project?: string;
      route?: string;
      session?: string;
      skill?: string;
      skillGateRule?: string;
      source?: string;
      target?: string;
      task?: string;
      taskAutomation?: string;
      trigger?: string;
      workflowNode?: string;
      workflowRun?: string;
      workflowSpec?: string;
    }): Promise<TagsDetachReturn> => {
      return this.transport.call({
        groupSegments: ["tags"],
        command: "detach",
        body: { slug, ...(options ?? {}) },
      });
    },
    /** Read-only health report: unused tags, orphan bindings, tags without consumer, tags that grant power */
    doctor: async (options?: {
      limit?: string;
    }): Promise<TagsDoctorReturn> => {
      return this.transport.call({
        groupSegments: ["tags"],
        command: "doctor",
        body: { ...(options ?? {}) },
      });
    },
    /** List tag definitions */
    list: async (options?: {
      cursor?: string;
      fields?: string;
      kind?: string;
      limit?: string;
      order?: string;
      query?: string;
      sort?: string;
      source?: string;
    }): Promise<TagsListReturn> => {
      return this.transport.call({
        groupSegments: ["tags"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Search bindings by tag or asset */
    search: async (options?: {
      agent?: string;
      artifact?: string;
      callProfile?: string;
      callRequest?: string;
      callTool?: string;
      callVoiceAgent?: string;
      chat?: string;
      command?: string;
      contact?: string;
      cronJob?: string;
      cursor?: string;
      devinSession?: string;
      fields?: string;
      hook?: string;
      insight?: string;
      instance?: string;
      kind?: string;
      limit?: string;
      order?: string;
      profile?: string;
      project?: string;
      route?: string;
      session?: string;
      skill?: string;
      skillGateRule?: string;
      sort?: string;
      source?: string;
      tag?: string;
      target?: string;
      task?: string;
      taskAutomation?: string;
      trigger?: string;
      workflowNode?: string;
      workflowRun?: string;
      workflowSpec?: string;
    }): Promise<TagsSearchReturn> => {
      return this.transport.call({
        groupSegments: ["tags"],
        command: "search",
        body: { ...(options ?? {}) },
      });
    },
    /** Set tag definition metadata */
    set: async (slug: string, key: string, value: string): Promise<TagsSetReturn> => {
      return this.transport.call({
        groupSegments: ["tags"],
        command: "set",
        body: { slug, key, value },
      });
    },
    /** Show one tag and its bindings */
    show: async (slug: string): Promise<TagsShowReturn> => {
      return this.transport.call({
        groupSegments: ["tags"],
        command: "show",
        body: { slug },
      });
    }
  };

  readonly tasks = {
    /** Archive a task without changing its execution status */
    archive: async (taskId: string, options?: {
      reason?: string;
    }): Promise<TasksArchiveReturn> => {
      return this.transport.call({
        groupSegments: ["tasks"],
        command: "archive",
        body: { taskId, ...(options ?? {}) },
      });
    },
    /** Deterministic read of open decisions waiting on humans, agents or nobody */
    attention: async (options?: {
      agent?: string;
      owner?: string;
      task?: string;
    }): Promise<TasksAttentionReturn> => {
      return this.transport.call({
        groupSegments: ["tasks"],
        command: "attention",
        body: { ...(options ?? {}) },
      });
    },
    automations: {
      /** Create a new task automation */
      add: async (name: string, options?: {
        agent?: string;
        checkpoint?: string;
        detached?: boolean;
        disabled?: boolean;
        filter?: string;
        freshCheckpoint?: boolean;
        freshReportEvents?: boolean;
        freshReportTo?: boolean;
        freshWorktree?: boolean;
        input?: string[];
        instructions?: string;
        on?: string;
        priority?: string;
        profile?: string;
        reportEvents?: string;
        reportTo?: string;
        session?: string;
        title?: string;
      }): Promise<TasksAutomationsAddReturn> => {
        return this.transport.call({
          groupSegments: ["tasks","automations"],
          command: "add",
          body: { name, ...(options ?? {}) },
        });
      },
      /** Disable a task automation */
      disable: async (id: string): Promise<TasksAutomationsDisableReturn> => {
        return this.transport.call({
          groupSegments: ["tasks","automations"],
          command: "disable",
          body: { id },
        });
      },
      /** Enable a task automation */
      enable: async (id: string): Promise<TasksAutomationsEnableReturn> => {
        return this.transport.call({
          groupSegments: ["tasks","automations"],
          command: "enable",
          body: { id },
        });
      },
      /** List configured task automations */
      list: async (options?: {
        limit?: string;
        offset?: string;
        tag?: string;
      }): Promise<TasksAutomationsListReturn> => {
        return this.transport.call({
          groupSegments: ["tasks","automations"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Delete a task automation (dry-run by default; --execute writes) */
      rm: async (id: string, options?: {
        execute?: boolean;
      }): Promise<TasksAutomationsRmReturn> => {
        return this.transport.call({
          groupSegments: ["tasks","automations"],
          command: "rm",
          body: { id, ...(options ?? {}) },
        });
      },
      /** Show one task automation and its recent runs */
      show: async (id: string): Promise<TasksAutomationsShowReturn> => {
        return this.transport.call({
          groupSegments: ["tasks","automations"],
          command: "show",
          body: { id },
        });
      }
    },
    /** Mark a task as blocked */
    block: async (taskId: string, options?: {
      idempotencyKey?: string;
      reason?: string;
    }): Promise<TasksBlockReturn> => {
      return this.transport.call({
        groupSegments: ["tasks"],
        command: "block",
        body: { taskId, ...(options ?? {}) },
      });
    },
    /** Add a comment to a task and steer the assignee if it is active */
    comment: async (taskId: string, body: string, options?: {
      idempotencyKey?: string;
    }): Promise<TasksCommentReturn> => {
      return this.transport.call({
        groupSegments: ["tasks"],
        command: "comment",
        body: { taskId, body, ...(options ?? {}) },
      });
    },
    /** Create a tracked task; unresolved dependencies arm launch plans instead of dispatching early */
    create: async (title: string, options?: {
      agent?: string;
      assignee?: string;
      checkpoint?: string;
      dependsOn?: string[];
      effort?: string;
      idempotencyKey?: string;
      input?: string[];
      instructions?: string;
      model?: string;
      parent?: string;
      priority?: string;
      profile?: string;
      reportEvents?: string;
      reportTo?: string;
      session?: string;
      tag?: string[];
      thinking?: string;
      worktreeBranch?: string;
      worktreeMode?: string;
      worktreePath?: string;
    }): Promise<TasksCreateReturn> => {
      return this.transport.call({
        groupSegments: ["tasks"],
        command: "create",
        body: { title, ...(options ?? {}) },
      });
    },
    deps: {
      /** Add one gating dependency to a task */
      add: async (taskId: string, dependencyTaskId: string): Promise<TasksDepsAddReturn> => {
        return this.transport.call({
          groupSegments: ["tasks","deps"],
          command: "add",
          body: { taskId, dependencyTaskId },
        });
      },
      /** List gating dependencies and dependents for a task */
      ls: async (taskId: string, options?: {
        limit?: string;
        offset?: string;
      }): Promise<TasksDepsLsReturn> => {
        return this.transport.call({
          groupSegments: ["tasks","deps"],
          command: "ls",
          body: { taskId, ...(options ?? {}) },
        });
      },
      /** Remove one gating dependency from a task (dry-run by default; --execute writes) */
      rm: async (taskId: string, dependencyTaskId: string, options?: {
        execute?: boolean;
      }): Promise<TasksDepsRmReturn> => {
        return this.transport.call({
          groupSegments: ["tasks","deps"],
          command: "rm",
          body: { taskId, dependencyTaskId, ...(options ?? {}) },
        });
      }
    },
    /** Dispatch a task now, or arm a launch plan if dependencies still gate start */
    dispatch: async (taskId: string, options?: {
      actorSession?: string;
      agent?: string;
      budget?: string;
      checkpoint?: string;
      cloud?: boolean;
      effort?: string;
      execute?: boolean;
      model?: string;
      project?: string;
      reportEvents?: string;
      reportTo?: string;
      session?: string;
      thinking?: string;
    }): Promise<TasksDispatchReturn> => {
      return this.transport.call({
        groupSegments: ["tasks"],
        command: "dispatch",
        body: { taskId, ...(options ?? {}) },
      });
    },
    /** Mark a task as done */
    done: async (taskId: string, options?: {
      idempotencyKey?: string;
      summary?: string;
    }): Promise<TasksDoneReturn> => {
      return this.transport.call({
        groupSegments: ["tasks"],
        command: "done",
        body: { taskId, ...(options ?? {}) },
      });
    },
    /** Mark a task as failed */
    fail: async (taskId: string, options?: {
      idempotencyKey?: string;
      reason?: string;
    }): Promise<TasksFailReturn> => {
      return this.transport.call({
        groupSegments: ["tasks"],
        command: "fail",
        body: { taskId, ...(options ?? {}) },
      });
    },
    /** List tasks */
    list: async (options?: {
      agent?: string;
      all?: boolean;
      allTime?: boolean;
      archived?: boolean;
      cursor?: string;
      fields?: string;
      last?: string;
      limit?: string;
      mine?: boolean;
      order?: string;
      parent?: string;
      profile?: string;
      root?: string;
      roots?: boolean;
      session?: string;
      since?: string;
      sort?: string;
      status?: string;
      tag?: string;
      text?: string;
      until?: string;
    }): Promise<TasksListReturn> => {
      return this.transport.call({
        groupSegments: ["tasks"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    profiles: {
      /** Create a profile scaffold in the workspace or user catalog */
      init: async (profileId: string, options?: {
        preset?: string;
        source?: string;
      }): Promise<TasksProfilesInitReturn> => {
        return this.transport.call({
          groupSegments: ["tasks","profiles"],
          command: "init",
          body: { profileId, ...(options ?? {}) },
        });
      },
      /** List resolved task profiles from all catalog sources */
      list: async (options?: {
        limit?: string;
        offset?: string;
      }): Promise<TasksProfilesListReturn> => {
        return this.transport.call({
          groupSegments: ["tasks","profiles"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Render a profile preview with the resolved template context */
      preview: async (profileId: string, options?: {
        agent?: string;
        input?: string[];
        instructions?: string;
        session?: string;
        title?: string;
        worktreeBranch?: string;
        worktreeMode?: string;
        worktreePath?: string;
      }): Promise<TasksProfilesPreviewReturn> => {
        return this.transport.call({
          groupSegments: ["tasks","profiles"],
          command: "preview",
          body: { profileId, ...(options ?? {}) },
        });
      },
      /** Show the resolved manifest for one task profile */
      show: async (profileId: string): Promise<TasksProfilesShowReturn> => {
        return this.transport.call({
          groupSegments: ["tasks","profiles"],
          command: "show",
          body: { profileId },
        });
      },
      /** Validate one profile or the whole resolved catalog */
      validate: async (profileId?: string): Promise<TasksProfilesValidateReturn> => {
        return this.transport.call({
          groupSegments: ["tasks","profiles"],
          command: "validate",
          body: { profileId },
        });
      }
    },
    /** Report task progress from a CLI or agent session */
    report: async (taskId: string, options?: {
      checklist?: string;
      idempotencyKey?: string;
      message?: string;
      progress?: string;
    }): Promise<TasksReportReturn> => {
      return this.transport.call({
        groupSegments: ["tasks"],
        command: "report",
        body: { taskId, ...(options ?? {}) },
      });
    },
    /** Show task details and history */
    show: async (taskId: string, options?: {
      last?: string;
    }): Promise<TasksShowReturn> => {
      return this.transport.call({
        groupSegments: ["tasks"],
        command: "show",
        body: { taskId, ...(options ?? {}) },
      });
    },
    /** Restore an archived task to the default list */
    unarchive: async (taskId: string): Promise<TasksUnarchiveReturn> => {
      return this.transport.call({
        groupSegments: ["tasks"],
        command: "unarchive",
        body: { taskId },
      });
    }
  };

  readonly themes = {
    /** Show the org's and the project's active theme and the effective one */
    active: async (options?: {
      project?: string;
    }): Promise<ThemesActiveReturn> => {
      return this.transport.call({
        groupSegments: ["themes"],
        command: "active",
        body: { ...(options ?? {}) },
      });
    },
    /** Check a theme folder with the Console: compile errors and WCAG contrast (exit 2 on errors) */
    check: async (dir: string): Promise<ThemesCheckReturn> => {
      return this.transport.call({
        groupSegments: ["themes"],
        command: "check",
        body: { dir },
      });
    },
    /** Write the Console's default theme files into a folder to start a theme */
    init: async (dir: string, options?: {
      force?: boolean;
    }): Promise<ThemesInitReturn> => {
      return this.transport.call({
        groupSegments: ["themes"],
        command: "init",
        body: { dir, ...(options ?? {}) },
      });
    },
    /** Show one proposal of a Library theme: status, files and review comments */
    proposal: async (ref: string, number: string): Promise<ThemesProposalReturn> => {
      return this.transport.call({
        groupSegments: ["themes"],
        command: "proposal",
        body: { ref, number },
      });
    },
    /** List proposals of Library themes: one item's (<ref>) or every one you can see */
    proposals: async (ref?: string, options?: {
      mine?: boolean;
      project?: string;
      state?: string;
    }): Promise<ThemesProposalsReturn> => {
      return this.transport.call({
        groupSegments: ["themes"],
        command: "proposals",
        body: { ref, ...(options ?? {}) },
      });
    },
    /** Propose a new version of a Library theme for review instead of publishing it (agents use this). Requires --execute. */
    propose: async (dir: string, options?: {
      draft?: boolean;
      execute?: boolean;
      name?: string;
      note?: string;
      rebase?: boolean;
      scope?: string;
      slug?: string;
      update?: string;
    }): Promise<ThemesProposeReturn> => {
      return this.transport.call({
        groupSegments: ["themes"],
        command: "propose",
        body: { dir, ...(options ?? {}) },
      });
    },
    /** Publish a theme folder to the Console Library for the organization (--scope org) or one project. Requires --execute. */
    publish: async (dir: string, options?: {
      execute?: boolean;
      name?: string;
      note?: string;
      scope?: string;
      slug?: string;
    }): Promise<ThemesPublishReturn> => {
      return this.transport.call({
        groupSegments: ["themes"],
        command: "publish",
        body: { dir, ...(options ?? {}) },
      });
    },
    /** Search the Library's themes (org and the caller's project) by words */
    search: async (query?: string, options?: {
      limit?: string;
      project?: string;
    }): Promise<ThemesSearchReturn> => {
      return this.transport.call({
        groupSegments: ["themes"],
        command: "search",
        body: { query, ...(options ?? {}) },
      });
    },
    /** Show a Library theme (org/<slug>, <project>/<slug> or a slug): version and files */
    show: async (ref: string, options?: {
      project?: string;
      version?: string;
    }): Promise<ThemesShowReturn> => {
      return this.transport.call({
        groupSegments: ["themes"],
        command: "show",
        body: { ref, ...(options ?? {}) },
      });
    },
    /** Set the active theme of the organization or a project (none clears it); the plan lists the Pages hosts it reaches. Requires --execute. */
    use: async (ref: string, options?: {
      execute?: boolean;
      project?: string;
    }): Promise<ThemesUseReturn> => {
      return this.transport.call({
        groupSegments: ["themes"],
        command: "use",
        body: { ref, ...(options ?? {}) },
      });
    }
  };

  readonly threads = {
    /** Render the bounded thread brief used for handoff */
    brief: async (thread: string, options?: {
      scope?: string;
    }): Promise<ThreadsBriefReturn> => {
      return this.transport.call({
        groupSegments: ["threads"],
        command: "brief",
        body: { thread, ...(options ?? {}) },
      });
    },
    /** Close a thread */
    close: async (thread: string, options?: {
      reason?: string;
      scope?: string;
    }): Promise<ThreadsCloseReturn> => {
      return this.transport.call({
        groupSegments: ["threads"],
        command: "close",
        body: { thread, ...(options ?? {}) },
      });
    },
    /** Append a comment to a thread */
    comment: async (thread: string, body: string, options?: {
      scope?: string;
      visibility?: string;
    }): Promise<ThreadsCommentReturn> => {
      return this.transport.call({
        groupSegments: ["threads"],
        command: "comment",
        body: { thread, body, ...(options ?? {}) },
      });
    },
    /** Create a Ravi-owned thread */
    create: async (slug: string, options?: {
      defaultAgent?: string;
      owner?: string;
      scope?: string;
      status?: string;
      summary?: string;
      title?: string;
    }): Promise<ThreadsCreateReturn> => {
      return this.transport.call({
        groupSegments: ["threads"],
        command: "create",
        body: { slug, ...(options ?? {}) },
      });
    },
    /** List thread entries */
    entries: async (thread: string, options?: {
      limit?: string;
      offset?: string;
      scope?: string;
    }): Promise<ThreadsEntriesReturn> => {
      return this.transport.call({
        groupSegments: ["threads"],
        command: "entries",
        body: { thread, ...(options ?? {}) },
      });
    },
    /** Link a thread to another Ravi object */
    link: async (thread: string, target: string, options?: {
      label?: string;
      role?: string;
      scope?: string;
      visibility?: string;
    }): Promise<ThreadsLinkReturn> => {
      return this.transport.call({
        groupSegments: ["threads"],
        command: "link",
        body: { thread, target, ...(options ?? {}) },
      });
    },
    /** List Ravi threads */
    list: async (options?: {
      fields?: string;
      limit?: string;
      offset?: string;
      owner?: string;
      scope?: string;
      search?: string;
      status?: string;
    }): Promise<ThreadsListReturn> => {
      return this.transport.call({
        groupSegments: ["threads"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Append a note to a thread */
    note: async (thread: string, body: string, options?: {
      scope?: string;
      visibility?: string;
    }): Promise<ThreadsNoteReturn> => {
      return this.transport.call({
        groupSegments: ["threads"],
        command: "note",
        body: { thread, body, ...(options ?? {}) },
      });
    },
    /** Show one thread with links and recent entries */
    show: async (thread: string, options?: {
      entries?: string;
      scope?: string;
    }): Promise<ThreadsShowReturn> => {
      return this.transport.call({
        groupSegments: ["threads"],
        command: "show",
        body: { thread, ...(options ?? {}) },
      });
    }
  };

  readonly tools = {
    /** Execute a tool handler (real execution with full authorization) */
    invoke: async (name: string, args?: string): Promise<ToolsInvokeReturn> => {
      return this.transport.call({
        groupSegments: ["tools"],
        command: "invoke",
        body: { name, args },
      });
    },
    /** List all available CLI tools */
    list: async (options?: {
      limit?: string;
      offset?: string;
    }): Promise<ToolsListReturn> => {
      return this.transport.call({
        groupSegments: ["tools"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Export tools as JSON manifest */
    manifest: async (): Promise<ToolsManifestReturn> => {
      return this.transport.call({
        groupSegments: ["tools"],
        command: "manifest",
        body: {},
      });
    },
    /** Export tools as JSON Schema */
    schema: async (): Promise<ToolsSchemaReturn> => {
      return this.transport.call({
        groupSegments: ["tools"],
        command: "schema",
        body: {},
      });
    },
    /** Search tools by intent, name, description, or metadata */
    search: async (query: string, options?: {
      limit?: string;
    }): Promise<ToolsSearchReturn> => {
      return this.transport.call({
        groupSegments: ["tools"],
        command: "search",
        body: { query, ...(options ?? {}) },
      });
    },
    /** Show details for a specific tool */
    show: async (name: string): Promise<ToolsShowReturn> => {
      return this.transport.call({
        groupSegments: ["tools"],
        command: "show",
        body: { name },
      });
    },
    /** Dry-run plan for a tool (does not execute the handler) */
    test: async (name: string, args?: string): Promise<ToolsTestReturn> => {
      return this.transport.call({
        groupSegments: ["tools"],
        command: "test",
        body: { name, args },
      });
    }
  };

  readonly transcribe = {
    /** Transcribe a local audio file */
    file: async (path: string, options?: {
      lang?: string;
    }): Promise<TranscribeFileReturn> => {
      return this.transport.call({
        groupSegments: ["transcribe"],
        command: "file",
        body: { path, ...(options ?? {}) },
      });
    }
  };

  readonly triggers = {
    /** Add a new event trigger */
    add: async (name: string, options?: {
      account?: string;
      agent?: string;
      cooldown?: string;
      debounce?: string;
      envFile?: string;
      exec?: string;
      filter?: string;
      message?: string;
      onError?: string;
      replySession?: string;
      reportTo?: string;
      session?: string;
      shell?: string;
      thread?: boolean;
      timeout?: string;
      topic?: string;
      visible?: boolean;
    }): Promise<TriggersAddReturn> => {
      return this.transport.call({
        groupSegments: ["triggers"],
        command: "add",
        body: { name, ...(options ?? {}) },
      });
    },
    /** Disable a trigger */
    disable: async (id: string): Promise<TriggersDisableReturn> => {
      return this.transport.call({
        groupSegments: ["triggers"],
        command: "disable",
        body: { id },
      });
    },
    /** Enable a trigger */
    enable: async (id: string): Promise<TriggersEnableReturn> => {
      return this.transport.call({
        groupSegments: ["triggers"],
        command: "enable",
        body: { id },
      });
    },
    /** List all event triggers */
    list: async (options?: {
      fields?: string;
      limit?: string;
      offset?: string;
      tag?: string;
    }): Promise<TriggersListReturn> => {
      return this.transport.call({
        groupSegments: ["triggers"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Delete a trigger */
    rm: async (id: string, options?: {
      execute?: boolean;
    }): Promise<TriggersRmReturn> => {
      return this.transport.call({
        groupSegments: ["triggers"],
        command: "rm",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Set trigger property */
    set: async (id: string, key: string, value: string): Promise<TriggersSetReturn> => {
      return this.transport.call({
        groupSegments: ["triggers"],
        command: "set",
        body: { id, key, value },
      });
    },
    /** Show trigger details */
    show: async (id: string): Promise<TriggersShowReturn> => {
      return this.transport.call({
        groupSegments: ["triggers"],
        command: "show",
        body: { id },
      });
    },
    /** Test trigger with fake event data */
    test: async (id: string, options?: {
      execute?: boolean;
    }): Promise<TriggersTestReturn> => {
      return this.transport.call({
        groupSegments: ["triggers"],
        command: "test",
        body: { id, ...(options ?? {}) },
      });
    },
    /** List trigger-ready NATS topics */
    topics: async (): Promise<TriggersTopicsReturn> => {
      return this.transport.call({
        groupSegments: ["triggers"],
        command: "topics",
        body: {},
      });
    }
  };

  readonly video = {
    /** Analyze a video (YouTube URL or local file) and save to markdown */
    analyze: async (url: string, options?: {
      forceAnalyze?: boolean;
      output?: string;
      prompt?: string;
      strategy?: string;
    }): Promise<VideoAnalyzeReturn> => {
      return this.transport.call({
        groupSegments: ["video"],
        command: "analyze",
        body: { url, ...(options ?? {}) },
      });
    }
  };

  readonly voice = {
    calls: {
      /** Tell the call whether the person is talking (holds when_idle speech until they stop) */
      activity: async (call: string, state: "speaking" | "quiet"): Promise<VoiceCallsActivityReturn> => {
        return this.transport.call({
          groupSegments: ["voice","calls"],
          command: "activity",
          body: { call, state },
        });
      },
      /** Approve a request shown in the call (tap only; dry-run by default; requires --execute) */
      approve: async (call: string, approval: string, options?: {
        digest?: string;
        execute?: boolean;
        version?: string;
      }): Promise<VoiceCallsApproveReturn> => {
        return this.transport.call({
          groupSegments: ["voice","calls"],
          command: "approve",
          body: { call, approval, ...(options ?? {}) },
        });
      },
      /** Fetch a synthesized clip of the call */
      audio: async (call: string, item: string, options?: {
        out?: string;
      }): Promise<VoiceCallsAudioReturn> => {
        return this.transport.call({
          groupSegments: ["voice","calls"],
          command: "audio",
          body: { call, item, ...(options ?? {}) },
        });
      },
      /** Cancel one of this call's turns (never other work) */
      cancelTurn: async (call: string, options?: {
        turn?: string;
      }): Promise<VoiceCallsCancelTurnReturn> => {
        return this.transport.call({
          groupSegments: ["voice","calls"],
          command: "cancel-turn",
          body: { call, ...(options ?? {}) },
        });
      },
      /** (Re)connect the call's media: a new WebRTC offer or a fresh room token */
      connect: async (call: string, options?: {
        offer?: string;
      }): Promise<VoiceCallsConnectReturn> => {
        return this.transport.call({
          groupSegments: ["voice","calls"],
          command: "connect",
          body: { call, ...(options ?? {}) },
        });
      },
      /** Deny a request shown in the call */
      deny: async (call: string, approval: string): Promise<VoiceCallsDenyReturn> => {
        return this.transport.call({
          groupSegments: ["voice","calls"],
          command: "deny",
          body: { call, approval },
        });
      },
      /** End the call (work already running keeps going in the session) */
      end: async (call: string): Promise<VoiceCallsEndReturn> => {
        return this.transport.call({
          groupSegments: ["voice","calls"],
          command: "end",
          body: { call },
        });
      },
      /** Stored call events after a sequence number */
      events: async (call: string, options?: {
        after?: string;
        limit?: string;
      }): Promise<VoiceCallsEventsReturn> => {
        return this.transport.call({
          groupSegments: ["voice","calls"],
          command: "events",
          body: { call, ...(options ?? {}) },
        });
      },
      /** List voice calls */
      list: async (options?: {
        active?: boolean;
        limit?: string;
        offset?: string;
      }): Promise<VoiceCallsListReturn> => {
        return this.transport.call({
          groupSegments: ["voice","calls"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Push-to-talk: send one recorded clip to the call */
      push: async (call: string, options?: {
        audio?: string;
        audioData?: string;
        mime?: string;
      }): Promise<VoiceCallsPushReturn> => {
        return this.transport.call({
          groupSegments: ["voice","calls"],
          command: "push",
          body: { call, ...(options ?? {}) },
        });
      },
      /** Type into the call (or, for the voice worker, what it heard) */
      send: async (call: string, text: string[], options?: {
        guest?: string;
      }): Promise<VoiceCallsSendReturn> => {
        return this.transport.call({
          groupSegments: ["voice","calls"],
          command: "send",
          body: { call, text, ...(options ?? {}) },
        });
      },
      /** Show one call, its engine and open approvals */
      show: async (call: string): Promise<VoiceCallsShowReturn> => {
        return this.transport.call({
          groupSegments: ["voice","calls"],
          command: "show",
          body: { call },
        });
      },
      /** Stop speaking now (work keeps running) */
      silence: async (call: string): Promise<VoiceCallsSilenceReturn> => {
        return this.transport.call({
          groupSegments: ["voice","calls"],
          command: "silence",
          body: { call },
        });
      },
      /** Open a voice call on an existing session */
      start: async (session: string, options?: {
        language?: string;
        liveVoice?: string;
        mode?: string;
        offer?: string;
        profile?: string;
        ttsModel?: string;
        voice?: string;
      }): Promise<VoiceCallsStartReturn> => {
        return this.transport.call({
          groupSegments: ["voice","calls"],
          command: "start",
          body: { session, ...(options ?? {}) },
        });
      },
      /** What was said in the call */
      transcript: async (call: string): Promise<VoiceCallsTranscriptReturn> => {
        return this.transport.call({
          groupSegments: ["voice","calls"],
          command: "transcript",
          body: { call },
        });
      }
    },
    devices: {
      /** List paired devices (never their keys) */
      list: async (options?: {
        all?: boolean;
        limit?: string;
        offset?: string;
      }): Promise<VoiceDevicesListReturn> => {
        return this.transport.call({
          groupSegments: ["voice","devices"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Pair a device for one person and issue its key (dry-run by default; requires --execute) */
      pair: async (options?: {
        contact?: string;
        execute?: boolean;
        label?: string;
        profiles?: string;
        session?: string;
        worker?: boolean;
      }): Promise<VoiceDevicesPairReturn> => {
        return this.transport.call({
          groupSegments: ["voice","devices"],
          command: "pair",
          body: { ...(options ?? {}) },
        });
      },
      /** Revoke a device key and end its calls */
      revoke: async (device: string): Promise<VoiceDevicesRevokeReturn> => {
        return this.transport.call({
          groupSegments: ["voice","devices"],
          command: "revoke",
          body: { device },
        });
      }
    },
    engines: {
      /** Show what each engine is missing (no vendor calls) */
      check: async (): Promise<VoiceEnginesCheckReturn> => {
        return this.transport.call({
          groupSegments: ["voice","engines"],
          command: "check",
          body: {},
        });
      },
      /** List voice engines and their capabilities */
      list: async (options?: {
        limit?: string;
        offset?: string;
      }): Promise<VoiceEnginesListReturn> => {
        return this.transport.call({
          groupSegments: ["voice","engines"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      }
    },
    profiles: {
      /** Make a profile the default for one session's calls */
      bind: async (id: string, session: string): Promise<VoiceProfilesBindReturn> => {
        return this.transport.call({
          groupSegments: ["voice","profiles"],
          command: "bind",
          body: { id, session },
        });
      },
      /** Create a voice profile */
      create: async (id: string, options?: {
        allowGuests?: boolean;
        allowedVoices?: string;
        delivery?: string;
        label?: string;
        language?: string;
        liveModel?: string;
        liveVoice?: string;
        maxCallCost?: string;
        maxCallMinutes?: string;
        maxDailyCost?: string;
        mode?: string;
        overridable?: string;
        sttLanguage?: string;
        sttModel?: string;
        sttProvider?: string;
        ttsModel?: string;
        voice?: string;
      }): Promise<VoiceProfilesCreateReturn> => {
        return this.transport.call({
          groupSegments: ["voice","profiles"],
          command: "create",
          body: { id, ...(options ?? {}) },
        });
      },
      /** Delete a voice profile */
      delete: async (id: string): Promise<VoiceProfilesDeleteReturn> => {
        return this.transport.call({
          groupSegments: ["voice","profiles"],
          command: "delete",
          body: { id },
        });
      },
      /** List voice profiles */
      list: async (options?: {
        limit?: string;
        offset?: string;
      }): Promise<VoiceProfilesListReturn> => {
        return this.transport.call({
          groupSegments: ["voice","profiles"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Show one voice profile */
      show: async (id: string): Promise<VoiceProfilesShowReturn> => {
        return this.transport.call({
          groupSegments: ["voice","profiles"],
          command: "show",
          body: { id },
        });
      },
      /** Remove a session's default profile */
      unbind: async (session: string): Promise<VoiceProfilesUnbindReturn> => {
        return this.transport.call({
          groupSegments: ["voice","profiles"],
          command: "unbind",
          body: { session },
        });
      },
      /** Update a voice profile */
      update: async (id: string, options?: {
        allowGuests?: boolean;
        allowedVoices?: string;
        delivery?: string;
        label?: string;
        language?: string;
        liveModel?: string;
        liveVoice?: string;
        maxCallCost?: string;
        maxCallMinutes?: string;
        maxDailyCost?: string;
        mode?: string;
        noGuests?: boolean;
        overridable?: string;
        sttLanguage?: string;
        sttModel?: string;
        sttProvider?: string;
        ttsModel?: string;
        voice?: string;
      }): Promise<VoiceProfilesUpdateReturn> => {
        return this.transport.call({
          groupSegments: ["voice","profiles"],
          command: "update",
          body: { id, ...(options ?? {}) },
        });
      }
    },
    targets: {
      /** List sessions this caller can open a voice call on */
      list: async (options?: {
        limit?: string;
        offset?: string;
      }): Promise<VoiceTargetsListReturn> => {
        return this.transport.call({
          groupSegments: ["voice","targets"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      }
    },
    voices: {
      /** List ElevenLabs voices for push-to-talk and hands-free */
      list: async (options?: {
        limit?: string;
        offset?: string;
        search?: string;
      }): Promise<VoiceVoicesListReturn> => {
        return this.transport.call({
          groupSegments: ["voice","voices"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      }
    }
  };

  readonly watch = {
    /** List available watch connectors and event types */
    connectors: async (options?: {
      provider?: string;
    }): Promise<WatchConnectorsReturn> => {
      return this.transport.call({
        groupSegments: ["watch"],
        command: "connectors",
        body: { ...(options ?? {}) },
      });
    },
    /** Create a watch */
    create: async (provider: string, resource: string, options?: {
      event?: string;
      installation?: string;
      name?: string;
      placement?: string;
      project?: string;
      resourceId?: string;
    }): Promise<WatchCreateReturn> => {
      return this.transport.call({
        groupSegments: ["watch"],
        command: "create",
        body: { provider, resource, ...(options ?? {}) },
      });
    },
    /** Disable a watch */
    disable: async (id: string): Promise<WatchDisableReturn> => {
      return this.transport.call({
        groupSegments: ["watch"],
        command: "disable",
        body: { id },
      });
    },
    /** Enable a watch */
    enable: async (id: string): Promise<WatchEnableReturn> => {
      return this.transport.call({
        groupSegments: ["watch"],
        command: "enable",
        body: { id },
      });
    },
    /** Show trigger-ready event subjects for a watch */
    events: async (id: string): Promise<WatchEventsReturn> => {
      return this.transport.call({
        groupSegments: ["watch"],
        command: "events",
        body: { id },
      });
    },
    /** List watches */
    list: async (options?: {
      fields?: string;
      limit?: string;
      offset?: string;
      provider?: string;
      status?: string;
    }): Promise<WatchListReturn> => {
      return this.transport.call({
        groupSegments: ["watch"],
        command: "list",
        body: { ...(options ?? {}) },
      });
    },
    /** Remove a watch */
    rm: async (id: string, options?: {
      execute?: boolean;
    }): Promise<WatchRmReturn> => {
      return this.transport.call({
        groupSegments: ["watch"],
        command: "rm",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Show watch details */
    show: async (id: string): Promise<WatchShowReturn> => {
      return this.transport.call({
        groupSegments: ["watch"],
        command: "show",
        body: { id },
      });
    },
    /** Create a trigger for a watch event in the current chat */
    trigger: async (id: string, options?: {
      account?: string;
      agent?: string;
      cooldown?: string;
      event?: string;
      execute?: boolean;
      message?: string;
      session?: string;
    }): Promise<WatchTriggerReturn> => {
      return this.transport.call({
        groupSegments: ["watch"],
        command: "trigger",
        body: { id, ...(options ?? {}) },
      });
    }
  };

  readonly whatsapp = {
    dm: {
      /** Send read receipt (blue ticks) for a specific message */
      ack: async (contact: string, messageId: string, options?: {
        account?: string;
        execute?: boolean;
      }): Promise<WhatsappDmAckReturn> => {
        return this.transport.call({
          groupSegments: ["whatsapp","dm"],
          command: "ack",
          body: { contact, messageId, ...(options ?? {}) },
        });
      },
      /** Read recent messages from a DM chat */
      read: async (contact: string, options?: {
        account?: string;
        fields?: string;
        last?: string;
        noAck?: boolean;
      }): Promise<WhatsappDmReadReturn> => {
        return this.transport.call({
          groupSegments: ["whatsapp","dm"],
          command: "read",
          body: { contact, ...(options ?? {}) },
        });
      },
      /** Send a direct message to a contact */
      send: async (contact: string, message: string, options?: {
        account?: string;
        execute?: boolean;
      }): Promise<WhatsappDmSendReturn> => {
        return this.transport.call({
          groupSegments: ["whatsapp","dm"],
          command: "send",
          body: { contact, message, ...(options ?? {}) },
        });
      }
    },
    group: {
      /** Add participants to a group */
      add: async (groupId: string, participants: string, options?: {
        account?: string;
        execute?: boolean;
      }): Promise<WhatsappGroupAddReturn> => {
        return this.transport.call({
          groupSegments: ["whatsapp","group"],
          command: "add",
          body: { groupId, participants, ...(options ?? {}) },
        });
      },
      /** Create a new group */
      create: async (name: string, participants?: string, options?: {
        account?: string;
        admin?: string[];
        admins?: string[];
        agent?: string;
        agentCwd?: string;
        agentModel?: string;
        agentProvider?: string;
        createAgent?: boolean;
        execute?: boolean;
        skipTaggedAdmins?: boolean;
      }): Promise<WhatsappGroupCreateReturn> => {
        return this.transport.call({
          groupSegments: ["whatsapp","group"],
          command: "create",
          body: { name, participants, ...(options ?? {}) },
        });
      },
      /** Demote participants from admin */
      demote: async (groupId: string, participants: string, options?: {
        account?: string;
      }): Promise<WhatsappGroupDemoteReturn> => {
        return this.transport.call({
          groupSegments: ["whatsapp","group"],
          command: "demote",
          body: { groupId, participants, ...(options ?? {}) },
        });
      },
      /** Update group description */
      description: async (groupId: string, text: string, options?: {
        account?: string;
        execute?: boolean;
      }): Promise<WhatsappGroupDescriptionReturn> => {
        return this.transport.call({
          groupSegments: ["whatsapp","group"],
          command: "description",
          body: { groupId, text, ...(options ?? {}) },
        });
      },
      /** Show group metadata */
      info: async (groupId: string, options?: {
        account?: string;
      }): Promise<WhatsappGroupInfoReturn> => {
        return this.transport.call({
          groupSegments: ["whatsapp","group"],
          command: "info",
          body: { groupId, ...(options ?? {}) },
        });
      },
      /** Get group invite link */
      invite: async (groupId: string, options?: {
        account?: string;
      }): Promise<WhatsappGroupInviteReturn> => {
        return this.transport.call({
          groupSegments: ["whatsapp","group"],
          command: "invite",
          body: { groupId, ...(options ?? {}) },
        });
      },
      /** Join a group via invite link/code */
      join: async (code: string, options?: {
        account?: string;
        execute?: boolean;
      }): Promise<WhatsappGroupJoinReturn> => {
        return this.transport.call({
          groupSegments: ["whatsapp","group"],
          command: "join",
          body: { code, ...(options ?? {}) },
        });
      },
      /** Leave a group */
      leave: async (groupId: string, options?: {
        account?: string;
        execute?: boolean;
      }): Promise<WhatsappGroupLeaveReturn> => {
        return this.transport.call({
          groupSegments: ["whatsapp","group"],
          command: "leave",
          body: { groupId, ...(options ?? {}) },
        });
      },
      /** List all groups the bot participates in */
      list: async (options?: {
        account?: string;
        fields?: string;
        limit?: string;
        offset?: string;
      }): Promise<WhatsappGroupListReturn> => {
        return this.transport.call({
          groupSegments: ["whatsapp","group"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Promote participants to admin */
      promote: async (groupId: string, participants: string, options?: {
        account?: string;
        execute?: boolean;
      }): Promise<WhatsappGroupPromoteReturn> => {
        return this.transport.call({
          groupSegments: ["whatsapp","group"],
          command: "promote",
          body: { groupId, participants, ...(options ?? {}) },
        });
      },
      /** Remove participants from a group */
      remove: async (groupId: string, participants: string, options?: {
        account?: string;
        execute?: boolean;
      }): Promise<WhatsappGroupRemoveReturn> => {
        return this.transport.call({
          groupSegments: ["whatsapp","group"],
          command: "remove",
          body: { groupId, participants, ...(options ?? {}) },
        });
      },
      /** Rename a group */
      rename: async (groupId: string, name: string, options?: {
        account?: string;
        execute?: boolean;
      }): Promise<WhatsappGroupRenameReturn> => {
        return this.transport.call({
          groupSegments: ["whatsapp","group"],
          command: "rename",
          body: { groupId, name, ...(options ?? {}) },
        });
      },
      /** Revoke current invite link */
      revokeInvite: async (groupId: string, options?: {
        account?: string;
        execute?: boolean;
      }): Promise<WhatsappGroupRevokeInviteReturn> => {
        return this.transport.call({
          groupSegments: ["whatsapp","group"],
          command: "revoke-invite",
          body: { groupId, ...(options ?? {}) },
        });
      },
      /** Send a message to a WhatsApp group */
      send: async (groupId: string, message: string, options?: {
        account?: string;
        execute?: boolean;
        mention?: string[];
      }): Promise<WhatsappGroupSendReturn> => {
        return this.transport.call({
          groupSegments: ["whatsapp","group"],
          command: "send",
          body: { groupId, message, ...(options ?? {}) },
        });
      },
      /** Update group settings (announcement, not_announcement, locked, unlocked) */
      settings: async (groupId: string, setting: string, options?: {
        account?: string;
        execute?: boolean;
      }): Promise<WhatsappGroupSettingsReturn> => {
        return this.transport.call({
          groupSegments: ["whatsapp","group"],
          command: "settings",
          body: { groupId, setting, ...(options ?? {}) },
        });
      }
    },
    /** Link a native WhatsApp account from the operator's own turn: opens a phone-code pairing window and shows the code only to the operator */
    link: async (account: string, options?: {
      phone?: string;
    }): Promise<WhatsappLinkReturn> => {
      return this.transport.call({
        groupSegments: ["whatsapp"],
        command: "link",
        body: { account, ...(options ?? {}) },
      });
    }
  };

  readonly widgets = {
    /** Print the Console's widget catalog for agents: pieces, filters, field types, the org's widgets */
    catalog: async (options?: {
      project?: string;
    }): Promise<WidgetsCatalogReturn> => {
      return this.transport.call({
        groupSegments: ["widgets"],
        command: "catalog",
        body: { ...(options ?? {}) },
      });
    },
    /** Check a widget folder with the Console: template and accessibility errors (exit 2 on errors) */
    check: async (dir: string): Promise<WidgetsCheckReturn> => {
      return this.transport.call({
        groupSegments: ["widgets"],
        command: "check",
        body: { dir },
      });
    },
    /** Write a widget folder from the Console's scaffold (fields from a Bases view with --from-view) */
    init: async (dir: string, options?: {
      force?: boolean;
      fromView?: string;
      project?: string;
      slug?: string;
    }): Promise<WidgetsInitReturn> => {
      return this.transport.call({
        groupSegments: ["widgets"],
        command: "init",
        body: { dir, ...(options ?? {}) },
      });
    },
    /** Render a widget folder to a standalone HTML file (every variant, light and dark) through the Console */
    preview: async (dir: string, options?: {
      data?: string;
      out?: string;
      theme?: string;
    }): Promise<WidgetsPreviewReturn> => {
      return this.transport.call({
        groupSegments: ["widgets"],
        command: "preview",
        body: { dir, ...(options ?? {}) },
      });
    },
    /** Show one proposal of a Library widget: status, files and review comments */
    proposal: async (ref: string, number: string): Promise<WidgetsProposalReturn> => {
      return this.transport.call({
        groupSegments: ["widgets"],
        command: "proposal",
        body: { ref, number },
      });
    },
    /** List proposals of Library widgets: one item's (<ref>) or every one you can see */
    proposals: async (ref?: string, options?: {
      mine?: boolean;
      project?: string;
      state?: string;
    }): Promise<WidgetsProposalsReturn> => {
      return this.transport.call({
        groupSegments: ["widgets"],
        command: "proposals",
        body: { ref, ...(options ?? {}) },
      });
    },
    /** Propose a new version of a Library widget for review instead of publishing it (agents use this). Requires --execute. */
    propose: async (dir: string, options?: {
      draft?: boolean;
      execute?: boolean;
      name?: string;
      note?: string;
      rebase?: boolean;
      scope?: string;
      slug?: string;
      update?: string;
    }): Promise<WidgetsProposeReturn> => {
      return this.transport.call({
        groupSegments: ["widgets"],
        command: "propose",
        body: { dir, ...(options ?? {}) },
      });
    },
    /** Publish a widget folder to the Console Library for the organization (--scope org) or one project. Requires --execute. */
    publish: async (dir: string, options?: {
      execute?: boolean;
      name?: string;
      note?: string;
      scope?: string;
      slug?: string;
    }): Promise<WidgetsPublishReturn> => {
      return this.transport.call({
        groupSegments: ["widgets"],
        command: "publish",
        body: { dir, ...(options ?? {}) },
      });
    },
    /** Search the Library's widgets (org and the caller's project) by words and field names */
    search: async (query?: string, options?: {
      limit?: string;
      project?: string;
    }): Promise<WidgetsSearchReturn> => {
      return this.transport.call({
        groupSegments: ["widgets"],
        command: "search",
        body: { query, ...(options ?? {}) },
      });
    },
    /** Show a Library widget (org/<slug>, <project>/<slug> or a slug): version and files */
    show: async (ref: string, options?: {
      project?: string;
      version?: string;
    }): Promise<WidgetsShowReturn> => {
      return this.transport.call({
        groupSegments: ["widgets"],
        command: "show",
        body: { ref, ...(options ?? {}) },
      });
    }
  };

  readonly workObjects = {
    /** Execute one Work Object action */
    action: async (type: string, id: string, actionId: string, options?: {
      execute?: boolean;
      value?: string;
    }): Promise<WorkObjectsActionReturn> => {
      return this.transport.call({
        groupSegments: ["work-objects"],
        command: "action",
        body: { type, id, actionId, ...(options ?? {}) },
      });
    },
    /** Resolve a Work Object by URL or external reference */
    resolve: async (target?: string, options?: {
      id?: string;
      type?: string;
      url?: string;
    }): Promise<WorkObjectsResolveReturn> => {
      return this.transport.call({
        groupSegments: ["work-objects"],
        command: "resolve",
        body: { target, ...(options ?? {}) },
      });
    },
    /** Suggest selectable options for a Work Object field */
    suggest: async (type: string, id: string, fieldId: string, options?: {
      query?: string;
    }): Promise<WorkObjectsSuggestReturn> => {
      return this.transport.call({
        groupSegments: ["work-objects"],
        command: "suggest",
        body: { type, id, fieldId, ...(options ?? {}) },
      });
    },
    /** Apply a structured patch to a Work Object */
    update: async (type: string, id: string, options?: {
      revision?: string;
      values?: string;
    }): Promise<WorkObjectsUpdateReturn> => {
      return this.transport.call({
        groupSegments: ["work-objects"],
        command: "update",
        body: { type, id, ...(options ?? {}) },
      });
    }
  };

  readonly workflows = {
    runs: {
      /** Archive one node run from workflow aggregate state */
      archiveNode: async (runId: string, nodeKey: string, options?: {
        execute?: boolean;
      }): Promise<WorkflowsRunsArchiveNodeReturn> => {
        return this.transport.call({
          groupSegments: ["workflows","runs"],
          command: "archive-node",
          body: { runId, nodeKey, ...(options ?? {}) },
        });
      },
      /** Cancel one workflow node run */
      cancel: async (runId: string, nodeKey: string): Promise<WorkflowsRunsCancelReturn> => {
        return this.transport.call({
          groupSegments: ["workflows","runs"],
          command: "cancel",
          body: { runId, nodeKey },
        });
      },
      /** List workflow runs */
      list: async (options?: {
        fields?: string;
        limit?: string;
        offset?: string;
      }): Promise<WorkflowsRunsListReturn> => {
        return this.transport.call({
          groupSegments: ["workflows","runs"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Release a manual node transition or gate */
      release: async (runId: string, nodeKey: string): Promise<WorkflowsRunsReleaseReturn> => {
        return this.transport.call({
          groupSegments: ["workflows","runs"],
          command: "release",
          body: { runId, nodeKey },
        });
      },
      /** Show one workflow run with node state */
      show: async (runId: string): Promise<WorkflowsRunsShowReturn> => {
        return this.transport.call({
          groupSegments: ["workflows","runs"],
          command: "show",
          body: { runId },
        });
      },
      /** Skip one optional workflow node */
      skip: async (runId: string, nodeKey: string): Promise<WorkflowsRunsSkipReturn> => {
        return this.transport.call({
          groupSegments: ["workflows","runs"],
          command: "skip",
          body: { runId, nodeKey },
        });
      },
      /** Instantiate one workflow run from a spec */
      start: async (specId: string, options?: {
        execute?: boolean;
        runId?: string;
      }): Promise<WorkflowsRunsStartReturn> => {
        return this.transport.call({
          groupSegments: ["workflows","runs"],
          command: "start",
          body: { specId, ...(options ?? {}) },
        });
      },
      /** Attach an existing task to a workflow task node */
      taskAttach: async (runId: string, nodeKey: string, taskId: string): Promise<WorkflowsRunsTaskAttachReturn> => {
        return this.transport.call({
          groupSegments: ["workflows","runs"],
          command: "task-attach",
          body: { runId, nodeKey, taskId },
        });
      },
      /** Create a new task attempt for one workflow task node */
      taskCreate: async (runId: string, nodeKey: string, options?: {
        agent?: string;
        instructions?: string;
        priority?: string;
        profile?: string;
        session?: string;
        title?: string;
      }): Promise<WorkflowsRunsTaskCreateReturn> => {
        return this.transport.call({
          groupSegments: ["workflows","runs"],
          command: "task-create",
          body: { runId, nodeKey, ...(options ?? {}) },
        });
      }
    },
    specs: {
      /** Create one workflow spec from narrow JSON definition */
      create: async (specId: string, options?: {
        definition?: string;
        file?: string;
      }): Promise<WorkflowsSpecsCreateReturn> => {
        return this.transport.call({
          groupSegments: ["workflows","specs"],
          command: "create",
          body: { specId, ...(options ?? {}) },
        });
      },
      /** List workflow specs */
      list: async (options?: {
        fields?: string;
        limit?: string;
        offset?: string;
      }): Promise<WorkflowsSpecsListReturn> => {
        return this.transport.call({
          groupSegments: ["workflows","specs"],
          command: "list",
          body: { ...(options ?? {}) },
        });
      },
      /** Show one workflow spec */
      show: async (specId: string): Promise<WorkflowsSpecsShowReturn> => {
        return this.transport.call({
          groupSegments: ["workflows","specs"],
          command: "show",
          body: { specId },
        });
      }
    }
  };

  readonly yt = {
    /** Break down recent views and watch time by country */
    analyticsCountries: async (options?: {
      connection?: string;
      days?: string;
      limit?: string;
    }): Promise<YtAnalyticsCountriesReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "analytics-countries",
        body: { ...(options ?? {}) },
      });
    },
    /** Break down viewer percentage by age group and gender */
    analyticsDemographics: async (options?: {
      connection?: string;
      days?: string;
    }): Promise<YtAnalyticsDemographicsReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "analytics-demographics",
        body: { ...(options ?? {}) },
      });
    },
    /** Break down recent views and watch time by device type */
    analyticsDevices: async (options?: {
      connection?: string;
      days?: string;
    }): Promise<YtAnalyticsDevicesReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "analytics-devices",
        body: { ...(options ?? {}) },
      });
    },
    /** Return aggregate channel engagement metrics for a recent period */
    analyticsOverview: async (options?: {
      connection?: string;
      days?: string;
    }): Promise<YtAnalyticsOverviewReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "analytics-overview",
        body: { ...(options ?? {}) },
      });
    },
    /** Return a daily time series for one approved YouTube Analytics metric */
    analyticsSeries: async (options?: {
      connection?: string;
      days?: string;
      metric?: "views" | "estimatedMinutesWatched" | "averageViewDuration" | "subscribersGained" | "likes" | "comments" | "shares";
    }): Promise<YtAnalyticsSeriesReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "analytics-series",
        body: { ...(options ?? {}) },
      });
    },
    /** Rank channel videos by views for a recent period */
    analyticsTop: async (options?: {
      connection?: string;
      days?: string;
      limit?: string;
    }): Promise<YtAnalyticsTopReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "analytics-top",
        body: { ...(options ?? {}) },
      });
    },
    /** Break down recent views and watch time by traffic-source type */
    analyticsTraffic: async (options?: {
      connection?: string;
      days?: string;
    }): Promise<YtAnalyticsTrafficReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "analytics-traffic",
        body: { ...(options ?? {}) },
      });
    },
    /** Download one caption track as text */
    captionDownload: async (captionId: string, options?: {
      connection?: string;
      format?: "srt" | "vtt" | "ttml";
      language?: string;
    }): Promise<YtCaptionDownloadReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "caption-download",
        body: { captionId, ...(options ?? {}) },
      });
    },
    /** List caption tracks for one video */
    captions: async (videoId: string, options?: {
      connection?: string;
    }): Promise<YtCaptionsReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "captions",
        body: { videoId, ...(options ?? {}) },
      });
    },
    /** List top-level comment threads for a video */
    comments: async (videoId: string, options?: {
      connection?: string;
      fields?: string;
      limit?: string;
      page?: string;
    }): Promise<YtCommentsReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "comments",
        body: { videoId, ...(options ?? {}) },
      });
    },
    /** Inspect YouTube credential metadata without resolving a secret or calling Google */
    health: async (options?: {
      connection?: string;
    }): Promise<YtHealthReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "health",
        body: { ...(options ?? {}) },
      });
    },
    /** Return metadata and lifetime counters for the authenticated channel */
    info: async (options?: {
      connection?: string;
    }): Promise<YtInfoReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "info",
        body: { ...(options ?? {}) },
      });
    },
    /** List videos and playlist-item IDs from one playlist */
    playlist: async (playlistId: string, options?: {
      connection?: string;
      fields?: string;
      limit?: string;
      page?: string;
    }): Promise<YtPlaylistReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "playlist",
        body: { playlistId, ...(options ?? {}) },
      });
    },
    /** Add one video to a YouTube playlist */
    playlistAdd: async (playlistId: string, videoId: string, options?: {
      connection?: string;
      execute?: boolean;
    }): Promise<YtPlaylistAddReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "playlist-add",
        body: { playlistId, videoId, ...(options ?? {}) },
      });
    },
    /** Create a YouTube playlist */
    playlistCreate: async (title: string, options?: {
      connection?: string;
      description?: string;
      execute?: boolean;
      privacy?: "public" | "private" | "unlisted";
    }): Promise<YtPlaylistCreateReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "playlist-create",
        body: { title, ...(options ?? {}) },
      });
    },
    /** Permanently delete a YouTube playlist without deleting its videos */
    playlistDelete: async (playlistId: string, options?: {
      connection?: string;
      execute?: boolean;
    }): Promise<YtPlaylistDeleteReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "playlist-delete",
        body: { playlistId, ...(options ?? {}) },
      });
    },
    /** Remove one playlist item without deleting the video */
    playlistRemove: async (playlistItemId: string, options?: {
      connection?: string;
      execute?: boolean;
    }): Promise<YtPlaylistRemoveReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "playlist-remove",
        body: { playlistItemId, ...(options ?? {}) },
      });
    },
    /** List playlists owned by the authenticated channel */
    playlists: async (options?: {
      connection?: string;
      fields?: string;
      limit?: string;
      page?: string;
    }): Promise<YtPlaylistsReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "playlists",
        body: { ...(options ?? {}) },
      });
    },
    /** Publish a reply to a top-level YouTube comment */
    reply: async (commentId: string, text: string, options?: {
      connection?: string;
      execute?: boolean;
    }): Promise<YtReplyReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "reply",
        body: { commentId, text, ...(options ?? {}) },
      });
    },
    /** Search videos in the authenticated channel */
    search: async (query: string, options?: {
      connection?: string;
      fields?: string;
      limit?: string;
      page?: string;
    }): Promise<YtSearchReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "search",
        body: { query, ...(options ?? {}) },
      });
    },
    /** Calculate lifetime video counters, age and average views per day */
    stats: async (id: string, options?: {
      connection?: string;
    }): Promise<YtStatsReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "stats",
        body: { id, ...(options ?? {}) },
      });
    },
    /** List channels followed by the authenticated channel */
    subscriptions: async (options?: {
      connection?: string;
      fields?: string;
      limit?: string;
      page?: string;
    }): Promise<YtSubscriptionsReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "subscriptions",
        body: { ...(options ?? {}) },
      });
    },
    /** List recent comment threads with zero replies */
    unanswered: async (videoId: string, options?: {
      connection?: string;
      fields?: string;
      limit?: string;
      page?: string;
    }): Promise<YtUnansweredReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "unanswered",
        body: { videoId, ...(options ?? {}) },
      });
    },
    /** Get one video by YouTube video ID */
    video: async (id: string, options?: {
      connection?: string;
    }): Promise<YtVideoReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "video",
        body: { id, ...(options ?? {}) },
      });
    },
    /** List assignable YouTube video categories for a region */
    videoCategories: async (options?: {
      connection?: string;
      region?: string;
    }): Promise<YtVideoCategoriesReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "video-categories",
        body: { ...(options ?? {}) },
      });
    },
    /** Permanently delete an owned YouTube video */
    videoDelete: async (id: string, options?: {
      connection?: string;
      execute?: boolean;
    }): Promise<YtVideoDeleteReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "video-delete",
        body: { id, ...(options ?? {}) },
      });
    },
    /** Update selected metadata on an owned YouTube video */
    videoUpdate: async (id: string, options?: {
      category?: string;
      connection?: string;
      description?: string;
      execute?: boolean;
      privacy?: "public" | "private" | "unlisted";
      tags?: string;
      title?: string;
    }): Promise<YtVideoUpdateReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "video-update",
        body: { id, ...(options ?? {}) },
      });
    },
    /** List videos from the authenticated channel uploads playlist */
    videos: async (options?: {
      connection?: string;
      fields?: string;
      limit?: string;
      page?: string;
    }): Promise<YtVideosReturn> => {
      return this.transport.call({
        groupSegments: ["yt"],
        command: "videos",
        body: { ...(options ?? {}) },
      });
    }
  };
}
