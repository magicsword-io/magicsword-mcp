import { listOrganizationMembersTool, listOrganizationInvitationsTool, inviteOrganizationMemberTool } from './organization_members.js';
import { whoamiTool } from './whoami.js';
import { listEndpointsTool } from './list_endpoints.js';
import { findAlertsTool } from './find_alerts.js';
import { listEventsTool } from './list_events.js';
import { listAuditLogsTool } from './list_audit_logs.js';
import { listIntelSourcesTool } from './list_intel_sources.js';
import { triageAlertTool } from './triage_alert.js';
import { listPoliciesTool } from './list_policies.js';
import { createPolicyTool } from './create_policy.js';
import { clonePolicyTool } from './clone_policy.js';
import { listEndpointGroupsTool } from './list_endpoint_groups.js';
import { showPolicyTool } from './show_policy.js';
import { downloadPolicyTool } from './download_policy.js';
import { managePolicyRulesTool } from './manage_policy_rules.js';
import { applyPolicyToEndpointsTool } from './apply_policy_to_endpoints.js';
import { flipToEnforcingTool } from './flip_to_enforcing.js';
import { mintEnrollmentTokenTool } from './mint_enrollment_token.js';
import { agentInstallInstructionsTool } from './agent_install_instructions.js';
import { listCustomerIntelFeedsTool } from './list_customer_intel_feeds.js';
import { manageCustomerIntelFeedTool } from './manage_customer_intel_feed.js';
import { manageCustomerIntelItemTool } from './manage_customer_intel_item.js';
import { upsertCustomerIntelItemsTool } from './upsert_customer_intel_items.js';
import { managePolicyIntelSourcesTool } from './manage_policy_intel_sources.js';
import { upgradeEndpointsTool } from './upgrade_endpoints.js';
import { requestEndpointCheckinTool } from './request_endpoint_checkin.js';
import { showEndpointTool } from './show_endpoint.js';
import { listAgentReleasesTool } from './list_agent_releases.js';
import { listOrgsTool } from './list_orgs.js';
import type { ToolAnnotations } from '@modelcontextprotocol/server';

/** Tools that act on one org and take the `org` profile argument. */
export const orgTools = [
  listOrganizationMembersTool,
  listOrganizationInvitationsTool,
  inviteOrganizationMemberTool,
  whoamiTool,
  listEndpointsTool,
  listEndpointGroupsTool,
  showEndpointTool,
  listAgentReleasesTool,
  findAlertsTool,
  listEventsTool,
  listAuditLogsTool,
  triageAlertTool,
  listPoliciesTool,
  createPolicyTool,
  clonePolicyTool,
  showPolicyTool,
  downloadPolicyTool,
  managePolicyRulesTool,
  applyPolicyToEndpointsTool,
  flipToEnforcingTool,
  listCustomerIntelFeedsTool,
  listIntelSourcesTool,
  manageCustomerIntelFeedTool,
  manageCustomerIntelItemTool,
  upsertCustomerIntelItemsTool,
  managePolicyIntelSourcesTool,
  upgradeEndpointsTool,
  requestEndpointCheckinTool,
  mintEnrollmentTokenTool,
  agentInstallInstructionsTool,
];

export { listOrgsTool };

/** Every registered tool, for name and count checks. */
export const allTools = [...orgTools, listOrgsTool];

const READ_ONLY_TOOLS = new Set([
  'list_orgs',
  'list_organization_members',
  'list_organization_invitations',
  'whoami',
  'list_endpoints',
  'list_endpoint_groups',
  'show_endpoint',
  'list_agent_releases',
  'find_alerts',
  'list_events',
  'list_audit_logs',
  'list_policies',
  'show_policy',
  'list_customer_intel_feeds',
  'list_intel_sources',
  'agent_install_instructions',
]);

const DESTRUCTIVE_TOOLS = new Set([
  'invite_organization_member',
  'triage_alert',
  'manage_policy_rules',
  'apply_policy_to_endpoints',
  'flip_to_enforcing',
  'manage_customer_intel_feed',
  'manage_customer_intel_item',
  'manage_policy_intel_sources',
  'upgrade_endpoints',
]);

export function isReadOnlyTool(name: string): boolean {
  return READ_ONLY_TOOLS.has(name);
}

export function annotationsForTool(name: string): ToolAnnotations {
  const readOnly = READ_ONLY_TOOLS.has(name);
  return {
    readOnlyHint: readOnly,
    destructiveHint: readOnly ? false : DESTRUCTIVE_TOOLS.has(name),
    idempotentHint: readOnly,
    openWorldHint: name === 'invite_organization_member',
  };
}
