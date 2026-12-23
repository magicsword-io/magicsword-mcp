import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { zipSync } from 'fflate';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const policyId = id(101), endpointId = id(201), alertId = id(301), eventId = id(401), feedId = id(501), itemId = id(601);
const policy = { id: policyId, platform: 'windows', current_version: {
  id: id(102), name: 'Test Workstations', version: 1, status: 'audit', policy_mode: 'blocklist',
} };
const endpoint = { id: endpointId, computer_name: 'test-win-01', platform: 'windows', policy_id: policyId };
const alert = { id: alertId, severity: 'high', title: 'Fixture alert', created_at: '2026-10-19T00:00:00Z' };
const page = (key, value) => ({ [key]: [value], total: 1, limit: 1, offset: 0 });
const expectedTools = [
  'list_organization_members', 'list_organization_invitations', 'invite_organization_member',
  'whoami', 'list_endpoint_groups', 'clone_policy', 'list_endpoints', 'show_endpoint', 'list_agent_releases', 'find_alerts', 'list_events', 'list_audit_logs',
  'triage_alert', 'list_policies', 'create_policy', 'show_policy', 'download_policy', 'manage_policy_rules', 'apply_policy_to_endpoints',
  'flip_to_enforcing', 'list_customer_intel_feeds', 'list_intel_sources', 'manage_customer_intel_feed', 'manage_customer_intel_item',
  'upsert_customer_intel_items', 'manage_policy_intel_sources', 'upgrade_endpoints', 'request_endpoint_checkin',
  'mint_enrollment_token', 'agent_install_instructions', 'list_orgs',
];

for (const mode of ['auto', 'legacy']) {
  test(`all tools use the expected HTTP contracts and confirmation flows (${mode} stdio)`, { timeout: 30000 }, async () => {
    const outputDirectory = await mkdtemp(join(tmpdir(), 'mcp-download-stdio-'));
    const pending = [];
    const exercised = new Set();
    const failures = [];
    let httpCalls = 0;
    const server = createServer(async (request, response) => {
      response.setHeader('content-type', 'application/json');
      try {
        httpCalls++;
        let raw = '';
        for await (const chunk of request) raw += chunk;
        const expected = pending.shift();
        assert.ok(expected, `Unexpected HTTP request: ${request.method} ${request.url}`);
        assert.equal(request.headers.authorization, 'Bearer msk_test_all_tools_1234567890');
        const url = new URL(request.url, 'http://localhost');
        assert.equal(request.method, expected.method);
        assert.equal(url.pathname, `/api/public/v1${expected.path}`);
        assert.deepEqual(Object.fromEntries(url.searchParams), expected.query ?? {});
        assert.deepEqual(raw ? JSON.parse(raw) : undefined, expected.body);
        if (expected.disconnect) { request.socket.destroy(); return; }
        response.statusCode = expected.status ?? 200;
        if (expected.headers) for (const [name, value] of Object.entries(expected.headers)) response.setHeader(name, value);
        response.end(expected.binary ?? JSON.stringify(expected.result));
      } catch (error) {
        failures.push(error);
        response.statusCode = 500;
        response.end(JSON.stringify({ error: String(error) }));
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const client = new Client({ name: 'all-tools-contract', version: '1.0.0' }, { versionNegotiation: { mode } });
    const transport = new StdioClientTransport({
      command: process.execPath, args: [join(process.cwd(), 'dist/index.js')],
      env: { ...process.env, MAGICSWORD_API_KEY: 'msk_test_all_tools_1234567890',
        MAGICSWORD_BASE_URL: `http://127.0.0.1:${server.address().port}`,
        MAGICSWORD_CONFIG: join(tmpdir(), 'magicsword-all-tools-missing.json') },
    });
    const get = (path, result, query) => ({ method: 'GET', path, result, query });
    const write = (method, path, body, result = { success: true }) => ({ method, path, body, result });
    async function call(name, args, expected = [], error = false) {
      assert.equal(pending.length, 0);
      const before = httpCalls;
      pending.push(...expected);
      const result = await client.callTool({ name, arguments: args });
      if (failures.length) throw failures[0];
      assert.equal(Boolean(result.isError), error, `${name}: ${result.content[0]?.text}`);
      assert.equal(pending.length, 0, `${name} omitted an expected API request`);
      assert.equal(httpCalls - before, expected.length, `${name} sent unexpected HTTP calls`);
      exercised.add(name);
      return result;
    }
    try {
      await client.connect(transport);
      assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(), [...expectedTools].sort());
      const discovered = (await client.listTools()).tools;
      for (const name of ['list_organization_members', 'list_organization_invitations']) {
        assert.equal(discovered.find(t => t.name === name).annotations.readOnlyHint, true);
      }
      assert.deepEqual(discovered.find(t => t.name === 'invite_organization_member').annotations,
        { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
      const member = { id: id(901), email: 'person@example.com', role: 'viewer' };
      const invitation = { ...member, status: 'pending', created_at: '2026-12-01T00:00:00Z', expires_at: '2026-12-08T00:00:00Z' };
      for (const [name, path, key, item] of [
        ['list_organization_members', '/organization/members', 'members', member],
        ['list_organization_invitations', '/organization/invitations', 'invitations', invitation],
      ]) {
        const clean = { [key]: [item], total: 1, limit: 50, offset: 0 };
        const output = await call(name, {}, [get(path, { ...clean, secret: 'SECRET', [key]: [{ ...item, token: 'SECRET', accept_url: 'SECRET' }] }, { limit: '50', offset: '0' })]);
        assert.deepEqual(output.structuredContent, clean);
        assert.ok(!JSON.stringify(output).includes('SECRET'));
        await call(name, { limit: 100, offset: 1000000 }, [get(path, { ...clean, limit: 100, offset: 1000000 }, { limit: '100', offset: '1000000' })]);
        for (const args of [{ organization_id: id(1) }, { limit: 0 }, { limit: 101 }, { offset: -1 }, { offset: 1000001 }, { offset: 0.5 }]) await call(name, args, [], true);
        for (const status of [401, 403]) {
          const denied = await call(name, {}, [{ ...get(path, { error: 'SECRET' }, { limit: '50', offset: '0' }), status }], true);
          assert.ok(!JSON.stringify(denied).includes('SECRET'));
        }
      }
      const inviteToken = 'msic_' + 'a'.repeat(43);
      const inviteArgs = { email: member.email, role: 'viewer' };
      const invitePreview = { ...inviteArgs, organization: { id: id(1), name: 'Fixture' }, requires_confirmation: true,
        confirmation: { token: inviteToken, expires_at: '2100-01-01T00:00:00Z', action: 'organization.invite' } };
      const previewInvite = await call('invite_organization_member', inviteArgs, [write('POST', '/organization/invitations/preview', inviteArgs, { ...invitePreview, accept_url: 'SECRET' })]);
      assert.deepEqual(previewInvite.structuredContent, invitePreview);
      assert.match(previewInvite.content[0].text, /explicitly confirm/);
      for (const args of [{}, { email: member.email }, { role: 'viewer' }, { ...inviteArgs, role: 'admin' }, { ...inviteArgs, confirm: true }, { ...inviteArgs, organization_id: id(2) }, { ...inviteArgs, confirmation_token: inviteToken }, { confirmation_token: 'bad' }]) {
        await call('invite_organization_member', args, [], true);
      }
      for (const status of [201, 401, 403, 503]) {
        const failed = await call('invite_organization_member', inviteArgs, [{ ...write('POST', '/organization/invitations/preview', inviteArgs, { ...invitePreview, error: 'SECRET' }), status }], true);
        assert.ok(!JSON.stringify(failed).includes('SECRET'));
      }
      await call('list_organization_invitations', {}, [get('/organization/invitations', { invitations: [{ ...invitation, created_at: null, expires_at: null }], total: 1, limit: 50, offset: 0 }, { limit: '50', offset: '0' })]);
      const commitArgs = { confirmation_token: inviteToken };
      const disconnected = await call('invite_organization_member', commitArgs, [{ ...write('POST', '/organization/invitations', commitArgs), disconnect: true }], true);
      assert.match(disconnected.content[0].text, /Do not automatically retry/);

      for (const email_delivery of ['accepted', 'unconfirmed']) {
        const output = await call('invite_organization_member', commitArgs, [{ ...write('POST', '/organization/invitations', commitArgs, { invitation: { ...invitation, token: 'SECRET' }, email_delivery, accept_url: 'SECRET' }), status: 201 }]);
        assert.deepEqual(output.structuredContent, { invitation, email_delivery });
        assert.ok(!JSON.stringify(output).includes('SECRET'));
        if (email_delivery === 'unconfirmed') assert.match(output.content[0].text, /Do not automatically retry/);
      }
      for (const status of [200, 202, 302, 401, 403, 409, 410, 429, 500, 503]) {
        const failed = await call('invite_organization_member', commitArgs, [{ ...write('POST', '/organization/invitations', commitArgs, { invitation, email_delivery: 'accepted', error: 'SECRET' }), status }], true);
        assert.ok(!JSON.stringify(failed).includes('SECRET'));
      }
      for (const malformed of [{}, { invitation, email_delivery: 'sent' }]) {
        await call('invite_organization_member', commitArgs, [{ ...write('POST', '/organization/invitations', commitArgs, malformed), status: 201 }], true);
      }
      for (const malformed of [{ ...invitePreview, role: 'editor' }, { ...invitePreview, confirmation: { ...invitePreview.confirmation, token: 'SECRET' } }]) {
        await call('invite_organization_member', inviteArgs, [write('POST', '/organization/invitations/preview', inviteArgs, malformed)], true);
      }
      await call('whoami', {}, [get('/me', { org: { id: id(1), name: 'Fixture' }, key_id: 'fixture-key', scopes: ['policies:read'] })]);
      // A single legacy key keeps working unchanged: it is the "default" org, results are not relabeled,
      // and naming it explicitly is accepted.
      const legacyWhoami = await call('whoami', { org: 'default' }, [get('/me', { org: { id: id(1), name: 'Fixture' }, key_id: 'fixture-key', scopes: ['policies:read'] })]);
      assert.match(legacyWhoami.content[0].text, /^Org: Fixture/);
      assert.equal(legacyWhoami.structuredContent.magicsword_org, undefined);
      await call('whoami', { org: 'someone-else' }, [], true);
      const orgs = await call('list_orgs', {}, []);
      assert.deepEqual(orgs.structuredContent.profiles.map(row => [row.name, row.default]), [['default', true]]);
      assert.ok(!JSON.stringify(orgs).includes('msk_'));
      for (const format of ['wdac', 'applocker']) {
        const xml = Buffer.from(format === 'wdac' ? '<SiPolicy xmlns="urn:schemas-microsoft-com:sipolicy"/>' : '<AppLockerPolicy Version="1"/>');
        const bytes = format === 'wdac' ? Buffer.from(zipSync({ 'base.xml': xml })) : xml;
        const downloaded = await call('download_policy', { policy_id: policyId, format, output_directory: outputDirectory }, [{
          ...get(`/policies/${policyId}/download`, undefined, { format }), binary: bytes,
          headers: { 'content-type': format === 'wdac' ? 'application/zip' : 'application/xml',
            'x-magicsword-policy-version-id': id(102), 'x-magicsword-policy-xml-file-count': '1',
            'x-magicsword-applocker-projection-summary': '{"totalRules":1}' },
        }]);
        assert.deepEqual(await readFile(downloaded.structuredContent.path), bytes);
      }
      const endpoints = page('endpoints', endpoint);
      await call('list_endpoints', { platform: 'windows', status: 'active', hostname_pattern: 'test-*', limit: 1, offset: 0 }, [get('/endpoints', endpoints, { platform: 'windows', status: 'active', hostname_pattern: 'test-*', limit: '1', offset: '0' })]);
      await call('show_endpoint', { endpoint_id: endpointId }, [get(`/endpoints/${endpointId}`, { endpoint })]);
      await call('list_agent_releases', { platform: 'windows', latest: true }, [get('/agent-releases', { releases: [{ id: id(701), version: '1.0.0', created_at: '2026-10-19' }] }, { platform: 'windows', latest: 'true' })]);
      await call('find_alerts', { severity: 'high', acknowledged: false, hostname: 'test-*', mitre_technique: 'T1059', limit: 1 }, [get('/alerts', page('alerts', alert), { severity: 'high', acknowledged: 'false', hostname_pattern: 'test-*', mitre_technique: 'T1059', limit: '1' })]);
      await call('list_events', { hours: 24, status: 'audited,blocked', policy_id: policyId, limit: 1 }, [get('/events', { ...page('events', { id: eventId, name: 'test.exe', type: 'filename', status: 'audited' }), since: '2026-10-18' }, { hours: '24', status: 'audited,blocked', policy_id: policyId, limit: '1' })]);
      const auditArgs = { since: '2026-11-01', before: '2026-11-20', action: 'policy_assigned', actor_id: id(1), limit: 1, offset: 0 };
      const auditPage = {
        ...page('audit_logs', { id: '27', action: 'policy_assigned', timestamp: '2026-11-19T00:00:00Z', actor_id: id(1), details: { policy_id: policyId } }),
        since: auditArgs.since,
        before: auditArgs.before,
      };
      const audit = await call('list_audit_logs', auditArgs, [get('/audit-logs', auditPage, { ...auditArgs, limit: '1', offset: '0' })]);
      assert.deepEqual(audit.structuredContent, auditPage);
      await call('list_audit_logs', { organization_id: id(2) }, [], true);
      const disabledAudit = await call('list_audit_logs', {}, [
        { ...get('/audit-logs', { error: 'Enterprise required', feature: 'auditReporting' }), status: 403 },
      ], true);
      assert.match(disabledAudit.content[0].text, /Enterprise/);
      await call('triage_alert', { alert_id: alertId }, [get(`/alerts/${alertId}`, { alert })]);
      await call('triage_alert', { alert_id: alertId, ack: true, ack_comment: 'Fixture acknowledgement' }, [get(`/alerts/${alertId}`, { alert }), write('POST', `/alerts/${alertId}/acknowledge`, { comment: 'Fixture acknowledgement' })]);
      await call('triage_alert', { alert_id: alertId, dismiss: true, dismiss_reason: 'Fixture dismissal' }, [get(`/alerts/${alertId}`, { alert }), write('POST', `/alerts/${alertId}/dismiss`, { reason: 'Fixture dismissal' })]);
      await call('triage_alert', { alert_id: alertId, ack: true, dismiss: true }, [get(`/alerts/${alertId}`, { alert })], true);
      await call('list_intel_sources', { platform: 'windows', is_enabled: false, limit: 1, offset: 0 }, [get('/intel/sources', page('sources', { id: feedId, name: 'Fixture source', scope: 'global', is_enabled: false, is_premium: false }), { platform: 'windows', is_enabled: 'false', limit: '1', offset: '0' })]);
      await call('list_events', { type: 'filename', status: 'audited', file_name: 'image_(1).png', q: 'image', limit: 1, offset: 0 }, [get('/events', { ...page('events', { id: eventId, file_name: 'image_(1).png', type: 'filename', status: 'audited' }), since: '2026-10-18' }, { type: 'filename', status: 'audited', file_name: 'image_(1).png', q: 'image', limit: '1', offset: '0' })]);
      await call('list_events', { file_name: '' }, [], true);
      const selectedSearch = await call('list_events', { q: 'Contoso, Inc. (R&D) "工具" 100%_*', hours: 168 }, [get('/events', {
        events: [
          { id: eventId, name: 'selected.exe', file_name: 'selected.exe', type: 'filename', status: 'audited', publisher: 'Contoso, Inc. (R&D) "工具" 100%_*' },
          { id: id(402), name: 'unselected.exe', file_name: 'unselected.exe', type: 'filename', status: 'audited' },
        ], total: 2, limit: 100, offset: 0, since: '2026-10-14',
      }, { q: 'Contoso, Inc. (R&D) "工具" 100%_*', hours: '168' })]);
      assert.deepEqual(selectedSearch.structuredContent.events.map(event => event.id), [eventId, id(402)]);
      await call('manage_policy_rules', { action: 'add', policy_id: policyId, event_ids: [eventId], status: 'blocked', type: 'filename' }, [
        write('POST', `/policies/${policyId}/rules`, { policy_id: policyId, event_ids: [eventId], status: 'blocked', type: 'filename' }, { added_count: 1, updated_count: 0, duplicate_count: 0 }),
      ]);
      for (const q of ['bad\nquery', 'bad\u0000query', 'bad\u0085query', 'x'.repeat(121)]) {
        await call('list_events', { q }, [], true);
      }
      await call('list_intel_sources', { platform: 'plan9' }, [], true);
      await call('list_policies', { platform: 'windows' }, [get('/policies', { policies: [policy] }, { platform: 'windows' })]);
      const createdPolicy = { ...policy, created_at: '2026-10-29', updated_at: '2026-10-29',
        current_version: { ...policy.current_version, policy_id: policyId } };
      const created = await call('create_policy', { name: '  Test Workstations  ', platform: 'windows' }, [
        write('POST', '/policies', { name: 'Test Workstations', platform: 'windows', policy_mode: 'blocklist' }, { policy: createdPolicy }),
      ]);
      assert.equal(created.structuredContent.policy.id, policyId);
      await call('create_policy', { name: 'Bad mode', platform: 'linux', policy_mode: 'strict' }, [], true);
      for (const extra of [{ organization_id: id(1) }, { status: 'enforcing' }, { rules: [] }]) {
        await call('create_policy', { name: 'Bad input', platform: 'windows', ...extra }, [], true);
      }
      await call('create_policy', { name: 'Transient failure', platform: 'windows' }, [
        { ...write('POST', '/policies', { name: 'Transient failure', platform: 'windows', policy_mode: 'blocklist' }, { error: 'Unavailable' }), status: 503 },
      ], true);
      await call('show_policy', { policy_id: policyId }, [get(`/policies/${policyId}`, { policy })]);
      const rules = [{ type: 'filename', value: 'rustdesk.exe', status: 'blocked' }];
      await call('manage_policy_rules', { action: 'add', policy_id: policyId, rules }, [write('POST', `/policies/${policyId}/rules`, { policy_id: policyId, rules }, { success: true, added_count: 1, updated_count: 0, duplicate_count: 0, version: 2 })]);
      await call('manage_policy_rules', { action: 'list', policy_id: policyId, limit: 1 }, [get(`/policies/${policyId}/rules`, page('rules', rules[0]), { limit: '1' })]);
      const groups = { groups: [{ id: id(701), name: 'Workstations', parent_group_id: null, description: null }], total: 1, limit: 1, offset: 0 };
      await call('list_endpoint_groups', { limit: 1 }, [get('/endpoint-groups', groups, { limit: '1' })]);
      const cloned = { policy: { ...createdPolicy, id: id(111), current_version: { ...createdPolicy.current_version, id: id(112), policy_id: id(111), parent_version_id: null, name: 'Test clone' } },
        cloned_from: { policy_id: policyId, version_id: id(102) }, copied: { rules: 1001, intelligence_sources: 2, analytics_collections: 1 } };
      await call('clone_policy', { policy_id: policyId, name: '  Test clone  ' }, [write('POST', `/policies/${policyId}/clone`, { name: 'Test clone' }, cloned)]);
      await call('clone_policy', { policy_id: policyId, name: 'Bad clone', status: 'enforcing' }, [], true);
      const assignment = { policy_id: policyId, endpoint_ids: [endpointId] };
      const assignmentToken = 'msac_' + 'a'.repeat(43);
      const assignmentPreview = { policy_id: policyId, current_version_id: id(102), platform: 'windows', status: 'audit', policy_mode: 'blocklist',
        endpoint_count: 1, would_assign: [{ ...endpoint, desired_policy_ids: [policyId] }], requires_confirmation: true,
        confirmation: { token: assignmentToken, expires_at: '2100-01-01T00:00:00Z', action: 'policy.assign' } };
      const preview = await call('apply_policy_to_endpoints', assignment, [write('POST', `/policies/${policyId}/assignment-preview`, { endpoint_ids: [endpointId] }, assignmentPreview)]);
      assert.equal(preview.structuredContent.requires_confirmation, true);
      await call('apply_policy_to_endpoints', { policy_id: policyId, group_ids: [id(701)] }, [write('POST', `/policies/${policyId}/assignment-preview`, { group_ids: [id(701)], include_descendants: true }, assignmentPreview)]);
      await call('apply_policy_to_endpoints', { policy_id: policyId, hostname_pattern: 'test-*', platform: 'windows' }, [write('POST', `/policies/${policyId}/assignment-preview`, { hostname_pattern: 'test-*', platform: 'windows' }, assignmentPreview)]);
      await call('apply_policy_to_endpoints', { ...assignment, confirm: true }, [], true);
      await call('apply_policy_to_endpoints', { policy_id: policyId, confirmation_token: assignmentToken }, [write('POST', `/policies/${policyId}/assign`, { confirmation_token: assignmentToken },
        { success: true, policy_id: policyId, current_version_id: id(102), updated: 1, endpoint_ids: [endpointId], assignment_status: 'pending_checkin' })]);
      const enforcement = await call('flip_to_enforcing', { policy_id: policyId }, [write('POST', `/policies/${policyId}/enforce-preview`, { acknowledge_blockers: false }, { can_enforce: true, preflight: { endpoint_count: 1 }, confirmation: { token: 'test-confirm-token', expires_at: '2026-10-19T01:00:00Z' }, blockers: [] })]);
      assert.match(enforcement.content[0].text, /test-confirm-token/);
      await call('flip_to_enforcing', { policy_id: policyId, confirmation_token: 'test-confirm-token' }, [write('POST', `/policies/${policyId}/enforce`, { confirmation_token: 'test-confirm-token' }, { ok: true, policy_id: policyId, new_version_id: id(103) })]);
      for (const response of [{}, { ok: false }, { ok: true, policy_id: id(999), new_version_id: id(103) }]) {
        const invalid = await call('flip_to_enforcing', { policy_id: policyId, confirmation_token: 'test-confirm-token' }, [write('POST', `/policies/${policyId}/enforce`, { confirmation_token: 'test-confirm-token' }, response)], true);
        assert.match(invalid.content[0].text, /show_policy/);
      }
      const partialEvents = await call('manage_policy_rules', { action: 'add', policy_id: policyId, event_ids: [eventId, id(402), id(403)] }, [write('POST', `/policies/${policyId}/rules`, { policy_id: policyId, event_ids: [eventId, id(402), id(403)] }, { added_count: 1, updated_count: 0, duplicate_count: 0, version: 9 })], true);
      assert.match(partialEvents.content[0].text, /1 of 3 unique events/);
      assert.equal(partialEvents.structuredContent.version, 9);
      const feed = { id: feedId, name: 'Fixture feed', item_count: 1 };
      await call('list_customer_intel_feeds', { limit: 1 }, [get('/intel/feeds', page('feeds', feed), { limit: '1' })]);
      await call('list_customer_intel_feeds', { feed_id: feedId, limit: 1 }, [get(`/intel/feeds/${feedId}/items`, page('items', { id: itemId, data: { filename: 'fixture.exe' } }), { limit: '1' })]);
      await call('manage_customer_intel_feed', { action: 'create', name: 'Fixture feed', platforms: ['windows'], is_enabled: false }, [write('POST', '/intel/feeds', { name: 'Fixture feed', platforms: ['windows'], is_enabled: false }, { feed })]);
      await call('manage_customer_intel_feed', { action: 'update', feed_id: feedId, description: 'Fixture updated' }, [write('PATCH', `/intel/feeds/${feedId}`, { description: 'Fixture updated' }, { feed })]);
      const deleteFeed = await call('manage_customer_intel_feed', { action: 'delete', feed_id: feedId });
      assert.equal(deleteFeed.structuredContent.requires_confirmation, true);
      const items = [{ filename: 'fixture.exe', description: 'Fixture indicator' }];
      await call('upsert_customer_intel_items', { feed_id: feedId, items }, [write('POST', `/intel/feeds/${feedId}/items`, { items }, { created: 1, updated: 0, restored: 0 })]);
      const item = { filename: 'fixture-updated.exe' };
      await call('manage_customer_intel_item', { action: 'update', feed_id: feedId, item_id: itemId, item }, [write('PATCH', `/intel/feeds/${feedId}/items/${itemId}`, item)]);
      assert.equal((await call('manage_customer_intel_item', { action: 'delete', feed_id: feedId, item_id: itemId })).structuredContent.requires_confirmation, true);
      await call('manage_customer_intel_item', { action: 'delete', feed_id: feedId, item_id: itemId, confirm: true }, [write('DELETE', `/intel/feeds/${feedId}/items/${itemId}`, undefined)]);
      await call('manage_policy_intel_sources', { action: 'list', policy_id: policyId }, [get(`/policies/${policyId}/intel-sources`, { sources: [] })]);
      await call('manage_policy_intel_sources', { action: 'attach', policy_id: policyId, source_ids: [feedId] }, [write('POST', `/policies/${policyId}/intel-sources`, { source_ids: [feedId] }, { success: true, result: { sourcesAttached: 1, skippedAlreadyAttached: 0 } })]);
      const unchangedSources = await call('manage_policy_intel_sources', { action: 'attach', policy_id: policyId, source_ids: [feedId] }, [write('POST', `/policies/${policyId}/intel-sources`, { source_ids: [feedId] }, { success: true, result: { sourcesAttached: 0, skippedAlreadyAttached: 1 } })]);
      assert.match(unchangedSources.content[0].text, /No changes needed: 1 intel source\(s\) already attached/);
      await call('manage_policy_intel_sources', { action: 'attach', policy_id: policyId, source_ids: [feedId] }, [write('POST', `/policies/${policyId}/intel-sources`, { source_ids: [feedId] }, {})], true);
      await call('manage_policy_intel_sources', { action: 'detach', policy_id: policyId, source_id: feedId }, [write('DELETE', `/policies/${policyId}/intel-sources/${feedId}`, undefined)]);
      await call('manage_customer_intel_feed', { action: 'delete', feed_id: feedId, confirm: true }, [write('DELETE', `/intel/feeds/${feedId}`, undefined)]);
      assert.equal((await call('upgrade_endpoints', { endpoint_id: endpointId })).structuredContent.requires_confirmation, true);
      await call('upgrade_endpoints', { endpoint_id: endpointId, target_version: '1.0.0', confirm: true }, [write('POST', `/endpoints/${endpointId}/upgrade`, { target_version: '1.0.0' })]);
      await call('upgrade_endpoints', { endpoint_ids: [endpointId], confirm: true }, [write('POST', '/endpoints/bulk-upgrade', { endpoint_ids: [endpointId], target_version: 'latest', update_all_outdated: true, all: false })]);
      await call('request_endpoint_checkin', { endpoint_id: endpointId }, [write('POST', `/endpoints/${endpointId}/commands/checkin`, {})]);
      const minted = await call('mint_enrollment_token', { ttl_seconds: 300 }, [write('POST', '/enrollment-tokens', { ttl_seconds: 300 }, { token: 'test-enrollment-token', org_id: id(1), expires_at: '2026-10-19', ttl_seconds: 300 })]);
      assert.equal(minted.structuredContent.token, 'test-enrollment-token');
      for (const platform of ['windows', 'macos', 'linux']) {
        const install = await call('agent_install_instructions', { platform });
        assert.match(install.content[0].text, /https:\/\/www.magicsword.io\/install\.(ps1|sh)/);
      }
      const denied = get('/me', { error: 'test key missing scope' });
      denied.status = 403;
      await call('whoami', {}, [denied], true);
      assert.deepEqual([...exercised].sort(), [...expectedTools].sort());
    } finally {
      await rm(outputDirectory, { recursive: true, force: true });
      await client.close();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });
}
