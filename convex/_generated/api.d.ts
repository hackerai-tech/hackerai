/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as abuseCases from "../abuseCases.js";
import type * as abuseIntake from "../abuseIntake.js";
import type * as abuseNotificationActions from "../abuseNotificationActions.js";
import type * as abuseNotifications from "../abuseNotifications.js";
import type * as abuseResponse from "../abuseResponse.js";
import type * as accountIdentities from "../accountIdentities.js";
import type * as activeTasks from "../activeTasks.js";
import type * as agentAutoReviewActions from "../agentAutoReviewActions.js";
import type * as agentGoals from "../agentGoals.js";
import type * as agentLocalAutoContinues from "../agentLocalAutoContinues.js";
import type * as agentSteers from "../agentSteers.js";
import type * as billingOperations from "../billingOperations.js";
import type * as browserHandoffs from "../browserHandoffs.js";
import type * as cancellationReasons from "../cancellationReasons.js";
import type * as chatHistoryAccess from "../chatHistoryAccess.js";
import type * as chatStreams from "../chatStreams.js";
import type * as chats from "../chats.js";
import type * as checkoutRecovery from "../checkoutRecovery.js";
import type * as checkoutRecoveryActions from "../checkoutRecoveryActions.js";
import type * as cloudNetwork from "../cloudNetwork.js";
import type * as cloudNetworkValidators from "../cloudNetworkValidators.js";
import type * as constants from "../constants.js";
import type * as crons from "../crons.js";
import type * as deletions from "../deletions.js";
import type * as engagementScopeValidators from "../engagementScopeValidators.js";
import type * as evidenceHolds from "../evidenceHolds.js";
import type * as extraUsage from "../extraUsage.js";
import type * as extraUsageActions from "../extraUsageActions.js";
import type * as extraUsageBundles from "../extraUsageBundles.js";
import type * as feedback from "../feedback.js";
import type * as fileActions from "../fileActions.js";
import type * as fileAggregate from "../fileAggregate.js";
import type * as fileStorage from "../fileStorage.js";
import type * as findingAgentRetestValidators from "../findingAgentRetestValidators.js";
import type * as findingAgentRetests from "../findingAgentRetests.js";
import type * as findingBountyReportValidators from "../findingBountyReportValidators.js";
import type * as findingBountyReports from "../findingBountyReports.js";
import type * as findingHuntValidators from "../findingHuntValidators.js";
import type * as findingHunts from "../findingHunts.js";
import type * as findingRetestValidators from "../findingRetestValidators.js";
import type * as findingRetests from "../findingRetests.js";
import type * as findingIndependentCheckValidators from "../findingIndependentCheckValidators.js";
import type * as findingIndependentChecks from "../findingIndependentChecks.js";
import type * as findingReportValidators from "../findingReportValidators.js";
import type * as findingReports from "../findingReports.js";
import type * as findingValidators from "../findingValidators.js";
import type * as findings from "../findings.js";
import type * as influencerAnalytics from "../influencerAnalytics.js";
import type * as influencerValidators from "../influencerValidators.js";
import type * as influencers from "../influencers.js";
import type * as involuntaryChurn from "../involuntaryChurn.js";
import type * as lib_abuseQueue from "../lib/abuseQueue.js";
import type * as lib_abuseResponse from "../lib/abuseResponse.js";
import type * as lib_abuseValidators from "../lib/abuseValidators.js";
import type * as lib_activeRunSteps from "../lib/activeRunSteps.js";
import type * as lib_agentSteers from "../lib/agentSteers.js";
import type * as lib_branchedChatTitle from "../lib/branchedChatTitle.js";
import type * as lib_browserHandoffState from "../lib/browserHandoffState.js";
import type * as lib_chatAccessSuspensions from "../lib/chatAccessSuspensions.js";
import type * as lib_chatHistoryAccess from "../lib/chatHistoryAccess.js";
import type * as lib_contentDeletionGuard from "../lib/contentDeletionGuard.js";
import type * as lib_evidenceHolds from "../lib/evidenceHolds.js";
import type * as lib_extraUsageBundleCap from "../lib/extraUsageBundleCap.js";
import type * as lib_extraUsagePricing from "../lib/extraUsagePricing.js";
import type * as lib_extraUsageValidation from "../lib/extraUsageValidation.js";
import type * as lib_fileDeletion from "../lib/fileDeletion.js";
import type * as lib_goalInputTiming from "../lib/goalInputTiming.js";
import type * as lib_goalValidators from "../lib/goalValidators.js";
import type * as lib_influencerAnalytics from "../lib/influencerAnalytics.js";
import type * as lib_lifecycleEmail from "../lib/lifecycleEmail.js";
import type * as lib_localAutoContinueValidators from "../lib/localAutoContinueValidators.js";
import type * as lib_localSandboxHeartbeat from "../lib/localSandboxHeartbeat.js";
import type * as lib_logger from "../lib/logger.js";
import type * as lib_newPayerEnforcementValidators from "../lib/newPayerEnforcementValidators.js";
import type * as lib_newPayerReportAuth from "../lib/newPayerReportAuth.js";
import type * as lib_nextActionsState from "../lib/nextActionsState.js";
import type * as lib_ownedChat from "../lib/ownedChat.js";
import type * as lib_paymentRiskShadowValidators from "../lib/paymentRiskShadowValidators.js";
import type * as lib_personalCredits from "../lib/personalCredits.js";
import type * as lib_queuedMessageSettings from "../lib/queuedMessageSettings.js";
import type * as lib_queuedMessages from "../lib/queuedMessages.js";
import type * as lib_retainedTail from "../lib/retainedTail.js";
import type * as lib_reviewMessageExcerpt from "../lib/reviewMessageExcerpt.js";
import type * as lib_savedLoginCascade from "../lib/savedLoginCascade.js";
import type * as lib_savedLoginEnvelope from "../lib/savedLoginEnvelope.js";
import type * as lib_savedLoginFields from "../lib/savedLoginFields.js";
import type * as lib_savedLoginOrigin from "../lib/savedLoginOrigin.js";
import type * as lib_serviceFunctions from "../lib/serviceFunctions.js";
import type * as lib_settlementAction from "../lib/settlementAction.js";
import type * as lib_settlementReceiptValidators from "../lib/settlementReceiptValidators.js";
import type * as lib_settlementReceipts from "../lib/settlementReceipts.js";
import type * as lib_sharedChatSnapshot from "../lib/sharedChatSnapshot.js";
import type * as lib_sidebarChatAttention from "../lib/sidebarChatAttention.js";
import type * as lib_subscriptionPauseResume from "../lib/subscriptionPauseResume.js";
import type * as lib_suspensionGuards from "../lib/suspensionGuards.js";
import type * as lib_suspensionNotices from "../lib/suspensionNotices.js";
import type * as lib_userDeletionFence from "../lib/userDeletionFence.js";
import type * as lib_userInputQuestions from "../lib/userInputQuestions.js";
import type * as lib_userResearchAuth from "../lib/userResearchAuth.js";
import type * as lib_utils from "../lib/utils.js";
import type * as localSandbox from "../localSandbox.js";
import type * as messages from "../messages.js";
import type * as newPayerEnforcement from "../newPayerEnforcement.js";
import type * as newPayerEnforcementReport from "../newPayerEnforcementReport.js";
import type * as newPayerReviews from "../newPayerReviews.js";
import type * as newPayerRisk from "../newPayerRisk.js";
import type * as nextActions from "../nextActions.js";
import type * as noteMigrations from "../noteMigrations.js";
import type * as notes from "../notes.js";
import type * as operatingCosts from "../operatingCosts.js";
import type * as paymentRiskShadow from "../paymentRiskShadow.js";
import type * as platformCosts from "../platformCosts.js";
import type * as projects from "../projects.js";
import type * as queuedMessages from "../queuedMessages.js";
import type * as rateLimitStatus from "../rateLimitStatus.js";
import type * as redisPubsub from "../redisPubsub.js";
import type * as referrals from "../referrals.js";
import type * as renewalSwitchEmailActions from "../renewalSwitchEmailActions.js";
import type * as renewalSwitchEmails from "../renewalSwitchEmails.js";
import type * as runtimeHealth from "../runtimeHealth.js";
import type * as s3Actions from "../s3Actions.js";
import type * as s3Cleanup from "../s3Cleanup.js";
import type * as s3Utils from "../s3Utils.js";
import type * as savedLogins from "../savedLogins.js";
import type * as settlementReceipts from "../settlementReceipts.js";
import type * as sharedChats from "../sharedChats.js";
import type * as subagents from "../subagents.js";
import type * as subscriptionPauses from "../subscriptionPauses.js";
import type * as supportFraudActions from "../supportFraudActions.js";
import type * as suspensionNoticeActions from "../suspensionNoticeActions.js";
import type * as suspensionNotices from "../suspensionNotices.js";
import type * as taskOutcomeSurveys from "../taskOutcomeSurveys.js";
import type * as taskOutcomeValidators from "../taskOutcomeValidators.js";
import type * as teamExtraUsage from "../teamExtraUsage.js";
import type * as teamExtraUsageActions from "../teamExtraUsageActions.js";
import type * as teamExtraUsageRevenue from "../teamExtraUsageRevenue.js";
import type * as termsAcceptances from "../termsAcceptances.js";
import type * as topCustomerEmailActions from "../topCustomerEmailActions.js";
import type * as topCustomerEmails from "../topCustomerEmails.js";
import type * as unitEconomics from "../unitEconomics.js";
import type * as unitEconomicsLib from "../unitEconomicsLib.js";
import type * as usageLogs from "../usageLogs.js";
import type * as userCustomization from "../userCustomization.js";
import type * as userDeletion from "../userDeletion.js";
import type * as userResearch from "../userResearch.js";
import type * as userResearchValidators from "../userResearchValidators.js";
import type * as userSuspensions from "../userSuspensions.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  abuseCases: typeof abuseCases;
  abuseIntake: typeof abuseIntake;
  abuseNotificationActions: typeof abuseNotificationActions;
  abuseNotifications: typeof abuseNotifications;
  abuseResponse: typeof abuseResponse;
  accountIdentities: typeof accountIdentities;
  activeTasks: typeof activeTasks;
  agentAutoReviewActions: typeof agentAutoReviewActions;
  agentGoals: typeof agentGoals;
  agentLocalAutoContinues: typeof agentLocalAutoContinues;
  agentSteers: typeof agentSteers;
  billingOperations: typeof billingOperations;
  browserHandoffs: typeof browserHandoffs;
  cancellationReasons: typeof cancellationReasons;
  chatHistoryAccess: typeof chatHistoryAccess;
  chatStreams: typeof chatStreams;
  chats: typeof chats;
  checkoutRecovery: typeof checkoutRecovery;
  checkoutRecoveryActions: typeof checkoutRecoveryActions;
  cloudNetwork: typeof cloudNetwork;
  cloudNetworkValidators: typeof cloudNetworkValidators;
  constants: typeof constants;
  crons: typeof crons;
  deletions: typeof deletions;
  engagementScopeValidators: typeof engagementScopeValidators;
  evidenceHolds: typeof evidenceHolds;
  extraUsage: typeof extraUsage;
  extraUsageActions: typeof extraUsageActions;
  extraUsageBundles: typeof extraUsageBundles;
  feedback: typeof feedback;
  fileActions: typeof fileActions;
  fileAggregate: typeof fileAggregate;
  fileStorage: typeof fileStorage;
  findingAgentRetestValidators: typeof findingAgentRetestValidators;
  findingAgentRetests: typeof findingAgentRetests;
  findingBountyReportValidators: typeof findingBountyReportValidators;
  findingBountyReports: typeof findingBountyReports;
  findingHuntValidators: typeof findingHuntValidators;
  findingHunts: typeof findingHunts;
  findingRetestValidators: typeof findingRetestValidators;
  findingRetests: typeof findingRetests;
  findingIndependentCheckValidators: typeof findingIndependentCheckValidators;
  findingIndependentChecks: typeof findingIndependentChecks;
  findingReportValidators: typeof findingReportValidators;
  findingReports: typeof findingReports;
  findingValidators: typeof findingValidators;
  findings: typeof findings;
  influencerAnalytics: typeof influencerAnalytics;
  influencerValidators: typeof influencerValidators;
  influencers: typeof influencers;
  involuntaryChurn: typeof involuntaryChurn;
  "lib/abuseQueue": typeof lib_abuseQueue;
  "lib/abuseResponse": typeof lib_abuseResponse;
  "lib/abuseValidators": typeof lib_abuseValidators;
  "lib/activeRunSteps": typeof lib_activeRunSteps;
  "lib/agentSteers": typeof lib_agentSteers;
  "lib/branchedChatTitle": typeof lib_branchedChatTitle;
  "lib/browserHandoffState": typeof lib_browserHandoffState;
  "lib/chatAccessSuspensions": typeof lib_chatAccessSuspensions;
  "lib/chatHistoryAccess": typeof lib_chatHistoryAccess;
  "lib/contentDeletionGuard": typeof lib_contentDeletionGuard;
  "lib/evidenceHolds": typeof lib_evidenceHolds;
  "lib/extraUsageBundleCap": typeof lib_extraUsageBundleCap;
  "lib/extraUsagePricing": typeof lib_extraUsagePricing;
  "lib/extraUsageValidation": typeof lib_extraUsageValidation;
  "lib/fileDeletion": typeof lib_fileDeletion;
  "lib/goalInputTiming": typeof lib_goalInputTiming;
  "lib/goalValidators": typeof lib_goalValidators;
  "lib/influencerAnalytics": typeof lib_influencerAnalytics;
  "lib/lifecycleEmail": typeof lib_lifecycleEmail;
  "lib/localAutoContinueValidators": typeof lib_localAutoContinueValidators;
  "lib/localSandboxHeartbeat": typeof lib_localSandboxHeartbeat;
  "lib/logger": typeof lib_logger;
  "lib/newPayerEnforcementValidators": typeof lib_newPayerEnforcementValidators;
  "lib/newPayerReportAuth": typeof lib_newPayerReportAuth;
  "lib/nextActionsState": typeof lib_nextActionsState;
  "lib/ownedChat": typeof lib_ownedChat;
  "lib/paymentRiskShadowValidators": typeof lib_paymentRiskShadowValidators;
  "lib/personalCredits": typeof lib_personalCredits;
  "lib/queuedMessageSettings": typeof lib_queuedMessageSettings;
  "lib/queuedMessages": typeof lib_queuedMessages;
  "lib/retainedTail": typeof lib_retainedTail;
  "lib/reviewMessageExcerpt": typeof lib_reviewMessageExcerpt;
  "lib/savedLoginCascade": typeof lib_savedLoginCascade;
  "lib/savedLoginEnvelope": typeof lib_savedLoginEnvelope;
  "lib/savedLoginFields": typeof lib_savedLoginFields;
  "lib/savedLoginOrigin": typeof lib_savedLoginOrigin;
  "lib/serviceFunctions": typeof lib_serviceFunctions;
  "lib/settlementAction": typeof lib_settlementAction;
  "lib/settlementReceiptValidators": typeof lib_settlementReceiptValidators;
  "lib/settlementReceipts": typeof lib_settlementReceipts;
  "lib/sharedChatSnapshot": typeof lib_sharedChatSnapshot;
  "lib/sidebarChatAttention": typeof lib_sidebarChatAttention;
  "lib/subscriptionPauseResume": typeof lib_subscriptionPauseResume;
  "lib/suspensionGuards": typeof lib_suspensionGuards;
  "lib/suspensionNotices": typeof lib_suspensionNotices;
  "lib/userDeletionFence": typeof lib_userDeletionFence;
  "lib/userInputQuestions": typeof lib_userInputQuestions;
  "lib/userResearchAuth": typeof lib_userResearchAuth;
  "lib/utils": typeof lib_utils;
  localSandbox: typeof localSandbox;
  messages: typeof messages;
  newPayerEnforcement: typeof newPayerEnforcement;
  newPayerEnforcementReport: typeof newPayerEnforcementReport;
  newPayerReviews: typeof newPayerReviews;
  newPayerRisk: typeof newPayerRisk;
  nextActions: typeof nextActions;
  noteMigrations: typeof noteMigrations;
  notes: typeof notes;
  operatingCosts: typeof operatingCosts;
  paymentRiskShadow: typeof paymentRiskShadow;
  platformCosts: typeof platformCosts;
  projects: typeof projects;
  queuedMessages: typeof queuedMessages;
  rateLimitStatus: typeof rateLimitStatus;
  redisPubsub: typeof redisPubsub;
  referrals: typeof referrals;
  renewalSwitchEmailActions: typeof renewalSwitchEmailActions;
  renewalSwitchEmails: typeof renewalSwitchEmails;
  runtimeHealth: typeof runtimeHealth;
  s3Actions: typeof s3Actions;
  s3Cleanup: typeof s3Cleanup;
  s3Utils: typeof s3Utils;
  savedLogins: typeof savedLogins;
  settlementReceipts: typeof settlementReceipts;
  sharedChats: typeof sharedChats;
  subagents: typeof subagents;
  subscriptionPauses: typeof subscriptionPauses;
  supportFraudActions: typeof supportFraudActions;
  suspensionNoticeActions: typeof suspensionNoticeActions;
  suspensionNotices: typeof suspensionNotices;
  taskOutcomeSurveys: typeof taskOutcomeSurveys;
  taskOutcomeValidators: typeof taskOutcomeValidators;
  teamExtraUsage: typeof teamExtraUsage;
  teamExtraUsageActions: typeof teamExtraUsageActions;
  teamExtraUsageRevenue: typeof teamExtraUsageRevenue;
  termsAcceptances: typeof termsAcceptances;
  topCustomerEmailActions: typeof topCustomerEmailActions;
  topCustomerEmails: typeof topCustomerEmails;
  unitEconomics: typeof unitEconomics;
  unitEconomicsLib: typeof unitEconomicsLib;
  usageLogs: typeof usageLogs;
  userCustomization: typeof userCustomization;
  userDeletion: typeof userDeletion;
  userResearch: typeof userResearch;
  userResearchValidators: typeof userResearchValidators;
  userSuspensions: typeof userSuspensions;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  fileCountByUser: import("@convex-dev/aggregate/_generated/component.js").ComponentApi<"fileCountByUser">;
};
