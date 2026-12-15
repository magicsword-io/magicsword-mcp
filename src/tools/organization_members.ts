import { z } from 'zod';
import { MagicSwordApiError } from '../client.js';
import { defineTool, textError, textOk } from './shared.js';

const pagination = {
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().min(0).max(1_000_000).default(0),
};
const page = { total: z.number().int().nonnegative(), limit: z.number().int().min(1).max(100), offset: z.number().int().nonnegative() };
const member = z.object({ id: z.string(), email: z.string(), role: z.string() });
const invitation = z.object({ id: z.string(), email: z.string(), role: z.string(), status: z.string(), created_at: z.string(), expires_at: z.string() });
const listedInvitation = invitation.extend({ created_at: z.string().nullable(), expires_at: z.string().nullable() });
const token = z.string().regex(/^msic_[A-Za-z0-9_-]{43}$/);
const previewSchema = z.object({
  email: z.string(), role: z.enum(['viewer', 'editor']), organization: z.object({ id: z.string(), name: z.string() }),
  requires_confirmation: z.literal(true), confirmation: z.object({ token, expires_at: z.string(), action: z.literal('organization.invite') }),
});
const resultSchema = z.object({ invitation, email_delivery: z.enum(['accepted', 'unconfirmed']) });

// Never relay backend error text, which can contain internal details or invite URLs.
function safeError(error: unknown, commit = false) {
  if (error instanceof MagicSwordApiError && [401, 403].includes(error.status)) {
    return textError('Organization access denied. Check the API key scopes and that its creator is still an organization admin.');
  }
  return textError(commit
    ? 'Invitation outcome could not be confirmed. Do not automatically retry. Check list_organization_invitations before taking further action.'
    : 'Organization request failed or returned an invalid response. Check permissions and request details.');
}

export const listOrganizationMembersTool = defineTool({
  name: 'list_organization_members', title: 'List organization members',
  description: 'List members of the API key organization. Requires members:read and a current organization admin key creator.',
  strictInput: true, inputSchema: pagination,
  async handler(args, { client }) {
    try {
      const data = z.object({ members: z.array(member), ...page }).parse(await client.organizationMembers(args));
      return textOk(JSON.stringify(data), data);
    } catch (error) { return safeError(error); }
  },
});

export const listOrganizationInvitationsTool = defineTool({
  name: 'list_organization_invitations', title: 'List organization invitations',
  description: 'List invitations in the API key organization without acceptance tokens or links. Requires members:read and a current organization admin key creator.',
  strictInput: true, inputSchema: pagination,
  async handler(args, { client }) {
    try {
      const data = z.object({ invitations: z.array(listedInvitation), ...page }).parse(await client.organizationInvitations(args));
      return textOk(JSON.stringify(data), data);
    } catch (error) { return safeError(error); }
  },
});

export const inviteOrganizationMemberTool = defineTool({
  name: 'invite_organization_member', title: 'Invite organization member',
  description: 'Requires members:invite and a current organization admin key creator. First call with email and viewer/editor role to preview. Show the exact organization, email and role to the human and obtain explicit confirmation before a separate call with ONLY confirmation_token. That call sends an invitation email. Never auto-confirm or automatically retry; unconfirmed delivery does not mean failure. No admin invites, role changes, removals or organization selector.',
  strictInput: true,
  inputSchema: { email: z.string().trim().email().max(254).optional(), role: z.enum(['viewer', 'editor']).optional(), confirmation_token: token.optional() },
  async handler(args, { client }) {
    const commit = args.confirmation_token !== undefined;
    if (commit ? args.email !== undefined || args.role !== undefined : args.email === undefined || args.role === undefined) {
      return textError('Use exactly email and role to preview, or only confirmation_token after explicit human confirmation.');
    }
    try {
      if (commit) {
        const data = resultSchema.parse(await client.inviteOrganizationMember(args.confirmation_token!));
        return textOk(`${JSON.stringify(data)}\n${data.email_delivery === 'accepted' ? 'Email delivery was accepted; inbox receipt is not guaranteed.' : 'Email delivery is unconfirmed. Do not automatically retry. Check the invitation list.'}`, data);
      }
      const data = previewSchema.parse(await client.previewOrganizationInvitation({ email: args.email!, role: args.role! }));
      if (data.email.toLowerCase() !== args.email!.toLowerCase() || data.role !== args.role) throw new Error('Preview mismatch');
      return textOk(`${JSON.stringify(data)}\nAsk the human to explicitly confirm this organization, email and role before calling again with only confirmation_token.`, data);
    } catch (error) { return safeError(error, commit); }
  },
});
