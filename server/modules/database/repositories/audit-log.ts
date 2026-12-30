/**
 * Audit log repository.
 *
 * Append-only store of security-relevant auth events (login success/failure,
 * invite created/accepted/revoked, bootstrap, user disabled, etc.).
 *
 * IMPORTANT: never pass passwords, JWTs, or raw PII into `metadata`. Callers
 * must sanitize before recording. `metadata` is stored as a JSON string.
 */

import type Database from 'better-sqlite3';

import { getConnection } from '@/modules/database/connection.js';

export type AuditAction =
  // ADR-266 (B-855): a scheduled database backup failed (status and code only).
  | 'db_backup_failed'
  | 'db_backup_succeeded'
  | `harness_${'live' | 'local'}_${'start' | 'resume' | 'tools' | 'permissions'}_${'failed' | 'restored'}`
  | `resource_${'cpu' | 'memory' | 'storage'}_${'high' | 'restored'}`
  | 'harness_runtime_failed'
  | 'harness_runtime_resumed'
  // ADR-219 S1 (T-2072): cross-session relay decisions (no message text).
  | 'peer_relay_intake_failed'
  | 'peer_relay_unregistered_agent_send'
  // ADR-219 P2: answers to a delivery turn's prompts; the P2d loop guard (ids only, no message text).
  // The P2a-min hold actions (peer_relay_hold_*) left with the holds (T-2212); old rows keep them.
  | 'peer_relay_prompt_decided'
  | 'peer_relay_settings_updated'
  | 'peer_relay_loop_guard'
  // ADR-280 R4: a harness process's one-time relay secret was presented twice; its access ended.
  | 'peer_relay_enrolment_replayed'
  | 'local_models_settings_updated'
  | 'local_model_server_changed'
  | 'document_share_created'
  | 'document_share_updated'
  | 'document_share_revoked'
  // ADR-172: project membership changes. Metadata carries ids only.
  | 'project.member.add'
  | 'project.member.remove'
  | 'session_permanently_deleted'
  | 'project_permanently_deleted'
  // ADR-241 D7: text-free purge evidence, kept past the 90-day prune (RETAINED_AUDIT_ACTIONS).
  | 'session_content_purged_after_absence'
  | 'session_rolled_back'
  | 'session_orphans_purged'
  // ADR-259: the policy sweep (metadata as ADR-241 D7 plus retentionDays; retained like D7),
  // a star that appeared mid-delete (R9), a starred row lost to a vanished transcript (D9),
  // the owner's arm/disarm of the sweep and a restored engine pin. Counts and ids only.
  | 'session_retention_expired'
  | 'starred_during_delete'
  | 'starred_session_transcript_lost'
  | 'retention_sweep_armed'
  | 'retention_sweep_disarmed'
  | 'engine_retention_pin_restored'
  | 'project_manually_readded'
  | 'login_success'
  | 'login_failure'
  // T-2035: a per-identifier lock began. Metadata { lockSeconds, lockCount };
  // userId only when the account exists, never the identifier.
  | 'login_lockout'
  // T-2035 owner break-glass: metadata { targetUserId, cleared, via: 'api'|'cli' }.
  | 'login_unlocked'
  | 'logout'
  | 'auth_rejected'
  | 'token_refresh'
  | 'bootstrap_owner'
  | 'invite_created'
  | 'invite_accepted'
  | 'invite_revoked'
  | 'invite_rejected'
  | 'user_disabled'
  | 'user_enabled'
  | 'user_deleted'
  | 'role_changed'
  | 'insufficient_role'
  | 'participants_backfilled'
  | 'user_dirs_provisioned'
  | 'password_changed'
  | 'username_changed'
  | 'password_reset'
  | 'avatar_updated'
  | 'admin_provider_sharing_update'
  // ADR-152 A1 (T-2083): the one-time retirement of the install-wide sharing
  // policy, and the owner's acknowledgement of its notice. Retained past the
  // 90-day prune (RETAINED_AUDIT_ACTIONS).
  | 'provider_sharing_retired'
  | 'provider_sharing_notice_acknowledged'
  // T-1675: user-to-user credential delegation. A grant lets another member
  // spend the owner's subscription, so both ends of its life are recorded —
  // who offered it to whom, and who ended it. Metadata carries ids only.
  | 'credential_grant_created'
  | 'credential_grant_revoked'
  | 'credential_grant_declined'
  | 'credential_grant_accepted'
  // T-2159: first turn per grantee per session on a grantor's credential.
  // Metadata { provider, ownerUserId, sessionId } — ids only, never content.
  | 'credential_grant_used'
  // ADR-273 S9: the life of a named credential. Metadata carries ids and units only,
  // never a name, an email or a key; the reconcile row carries counts only.
  | 'credential_created'
  | 'credential_renamed'
  | 'credential_linked'
  | 'credential_unlinked'
  | 'credential_removed'
  | 'credential_default_set'
  | 'credential_migration_reconciled'
  // ADR-273 §3.3: a chat was pinned to a credential (ids only; `source`: turn, switch or fork).
  | 'session_credential_pinned'
  // B-1915: a rotated Claude refresh token kept in the sidecar because the
  // credential file held another one. Critical; metadata { reason, sidecar } only.
  | 'claude_refresh_token_preserved'
  // ADR-269 G3: the installed Claude CLI file no longer names the refresh locks
  // Nassaj mirrors; it refreshed anyway under the known locks (owner choice a).
  // Once per CLI file; metadata { missing, cliFile } only, never a token.
  | 'refresh_lock_protocol_unverified'
  | 'system_restart_triggered'
  | 'server_action_requested'
  | 'server_action_dismiss'
  // ADR-156 WI-2 (ت-2): an update job was refused a restart row because one on
  // the same build fingerprint belongs to someone else. The boolean the
  // updater sees cannot say WHICH conflict it was, and "restart_queue_failed"
  // with no further detail is what made B-1056 take manual forensics; the
  // distinct code lives here. Metadata carries ids only.
  | 'server_action_queue_refused'
  // ADR-216: the owner's release-branch re-attach. Metadata: operation id, tag,
  // branch, commit, shallow, receipt basename, steps or the refusal code.
  | 'source_attach_requested'
  | 'source_attach_succeeded'
  | 'source_attach_refused'
  | 'source_attach_failed'
  | 'command_board_config_updated'
  | 'command_board_custom_updated'
  | 'command_board_raw_exec'
  | 'passkey_registered'
  | 'passkey_removed'
  // T-1939 slice 6A (B-1407): passkey enrollment refused for a missing or
  // failed step-up proof. Metadata { method, code } only — never the evidence.
  | 'passkey_registration_denied'
  // T-1903 (ADR-190): mid-turn steering. Policy/consent changes carry the new
  // value only; an injection carries ids, a text hash and the ingress
  // clientMsgId — the full text lives in its message_coordination_ingress row.
  | 'session_steer_policy_updated'
  | 'session_steer_consent_updated'
  | 'session_steer_injection'
  // ADR-254 (T-2209): an agent's control_sessions call, one row per target session.
  // Metadata: action, session_id, via_session_id, reason (the agent's short text), result code.
  | 'agent_session_control'
  | 'agent_session_creation'
  // ADR-187: internal team-chat room grants. Who can read a team room is the
  // question asked later; metadata carries ids and roles only, never text.
  | 'internal_chat_room_created'
  | 'internal_chat_room_revalidated'
  | 'internal_chat_member_added'
  | 'internal_chat_member_removed'
  // ADR-098 (T-1228): external platform connectors. A connector's key is
  // nassaj-wide, so the questions asked afterwards are "who added this
  // platform" and "when was the key last rotated" — rotation being the only
  // effective revocation. Metadata carries the connector id and service only,
  // never key material.
  | 'connector_created'
  | 'connector_key_set'
  | 'connector_removed'
  | 'connector_reconcile_requested'
  // ADR-098 rev3: an OAuth connector linked through the browser. Recorded
  // because the grant is a standing permission on the member's own platform
  // account — "when did I authorise nassaj" is the question a member asks when
  // they see it listed in Canva's connected-apps screen. Metadata carries the
  // connector id only; the tokens never come near this log.
  | 'connector_oauth_linked'
  // ADR-102 (T-1242): the owner opening or closing programmatic access
  // (`POST /api/agent`). That surface runs an agent with bypassPermissions
  // behind a permanent key, so the flip itself is a security event — metadata
  // carries the new boolean only, never a key.
  | 'external_api_toggled'
  // ADR-093 §4 (T-1197): ربط محرّك بمادة حوكمة نسّاج من الواجهة. كتابةٌ على
  // مادةٍ يقرؤها حارس الإطلاق الحاجب، فتُسجَّل بمن فعلها وأي مزوّد وأي نطاق.
  | 'governance_link'
  | 'reference_material_create_intent'
  | 'reference_material_update_intent'
  | 'reference_material_created'
  | 'reference_material_updated'
  // Owner decision 2026-08-08: the per-engine governance switch. `granted` is
  // the security event proper — an owner/admin removed nassaj's instructions
  // from one member's engine home, so that member's turns now run in the
  // vendor's default posture, and the deleted material leaves NO trace on disk
  // by design. Without this row the change is unreconstructable. `revoked` is
  // recorded too, and not for symmetry: it is what proves an engine was put
  // BACK under governance at a given moment, which is the question asked after
  // an incident ("was this session governed when it ran?"). Metadata carries
  // the engine id, the affected member, the actor's role and the material paths
  // touched — never file content.
  | 'governance_exemption_granted'
  | 'governance_exemption_revoked'
  // ADR-203 (T-2003): shared vs private skills. Both are written STRICTLY in
  // the same transaction as the change they describe. `member_policy_changed`
  // is the owner/admin workspace switch, metadata { from, to, role,
  // affectedMembers }; `mode_changed` is one user's own choice, metadata
  // { from, to, effective, role }. Never a path or file content.
  | 'harness_files_member_policy_changed'
  | 'harness_files_mode_changed'
  // ADR-233 (T-2123): owner's project visibility switch. `mode_changed` is
  // STRICT, in the transaction: { from, to, seededCount, planHash,
  // expectedLossPairs }; `sweep_completed` follows the post-commit live sweep
  // with its actual counts. Ids and counts only. `change_refused` (B-1823b) is
  // non-strict: a 403/409 refused PUT, metadata { reason, attemptedMode } and
  // the caller's id; no network identifiers.
  | 'project_visibility_mode_changed'
  | 'project_visibility_sweep_completed'
  | 'project_visibility_change_refused'
  // ADR-282: the one-time record of people who had started chats without being added (ids only).
  | 'project_unadded_launchers_recorded'
  // ADR-088 engine-pin decisions (B-258): a deliberate widening of this table
  // beyond auth events — routing a user's payload to a provider they did not
  // choose IS security-relevant. Metadata carries session id, stored/client
  // engine ids and the decision only; NEVER a key, token, or base URL.
  | 'engine_pin_decision'
  // MCP registrations (T-1177): a definition is executable, and members may now
  // register one on a per-user provider. Metadata carries provider/scope/name and
  // the command+args that make it security-relevant — never `env` or `headers`,
  // which hold tokens.
  | 'mcp_server_upsert'
  | 'mcp_server_remove'
  // B-421: a resume replayed a transcript block whose id the Anthropic API
  // rejects, written by a vendor engine using ITS id convention. The repair is
  // silent by design (fail-open), so WITHOUT this row a second occurrence under
  // a different field would again be discovered only by a user's dead session.
  // Metadata carries the engine id, block types and tool names — never content.
  | 'transcript_block_repaired'
  // ADR-173 rev.3 P3: a shared writer's turn reached the conversation's one recorded
  // transcript (same tree or through bridge links). Metadata: session id, link mode,
  // links created now — never paths or content.
  | 'shared_write_turn'
  // ADR-269 G1: after a shared writer's turn the writer's transcript link was no longer a
  // link to the recorded file (a CLI writing by rename). The stray node was kept aside and
  // the link restored. Metadata: session id, strayKept, linkRestored, recordedKept, and
  // phase 'turn_start' when repaired at the next turn's start — no paths.
  | 'shared_write_link_replaced'
  // ADR-269 G2 (qa item 1): scripts/prove-local-engine.mjs saw a vendor credential reach the
  // local server and switched that binary off. Metadata: body, version, digest, probe, findings.
  | 'local_engine_leak_observed'
  // ADR-269 G5: with NASSAJ_VENDOR_BINARY_PIN armed, a spawned vendor binary was not the pinned
  // build (or could not be read). It ran anyway. Metadata: vendorId, reason, pinnedVersion,
  // actualSha256 — no path. One row per build per process.
  | 'vendor_binary_unpinned'
  // ADR-173 rev.3 P5: a member other than the turn starter answered a tool prompt of
  // the turn, or anyone answered an external-identity (mcp__*) prompt. Metadata:
  // session id, request id, tool name, admitted/allow, deny-text sha256 — never the text.
  | 'shared_turn_approval'
  // ADR-173 rev.3 P5: a member other than the starter asked to stop a turn. Metadata:
  // session id, starter id, role (privileged | stuck_writer), allowed, stuck.
  | 'shared_turn_stop'
  // ADR-099/T-1237: the session owner re-stamped the engine mid-conversation.
  // This row is the ONLY durable proof that the export acknowledgement was given
  // before a vendor-pinned history was replayed to a different company — the
  // decision to allow the switch at all rests on that consent, so a consent that
  // leaves no trace would leave the decision unauditable. Metadata carries the
  // from/to engine ids, the turn count exported and the ack flag — never content.
  | 'engine_restamped'
  // ADR-101/T-1374: personal Qwen Coding Plan execution gate. Metadata records
  // only the execution class, owner bindings, gesture age and decision; never
  // the gesture token, API key, prompt, response or environment.
  | 'qwen_execution_allowed'
  | 'qwen_execution_rejected'
  // ADR-200 S8: a Moonshot / DeepSeek turn carried by OpenCode was launched or
  // refused. Metadata { engine, vendor, model, code? }; never the key or prompt.
  | 'spawn_vendor_execution_allowed'
  | 'spawn_vendor_execution_rejected'
  // ADR-221 I1: the OpenCode parity plugin dir was not intact; quarantined and re-staged.
  | 'opencode_parity_plugin_quarantined'
  // ADR-280 R4: the same, for the Antigravity relay plugin dir.
  | 'agy_relay_plugin_quarantined'
  // ADR-226 L4: NASSAJ_PROVIDER_CAGE is set but no longer wraps OpenCode (once per server process).
  | 'opencode_provider_cage_not_applied'
  | 'qwen_credential_set'
  | 'qwen_credential_deleted'
  // ADR-200 S4: a member switched a harness between subscription and API key.
  // Metadata carries the harness, from/to modes, the outcome and the grantee
  // count the grantor confirmed; never a key or token.
  | 'link_mode_switched'
  // ADR-200 S5: vendor-key migration. Adoption = a key found in a harness file
  // or the AES store taken into the unified record; purge = a migration backup
  // deleted 30 days after verification (D8). Metadata carries vendor, harness,
  // target and key version only — never a key or a fingerprint.
  | 'vendor_key_adopted'
  | 'vendor_key_backup_purged'
  | 'vendor_key_backup_restored'
  | 'vendor_key_conflict_resolved'
  // ADR-200 S6: a vendor key saved (fan-out) or deleted. Metadata carries the
  // vendor and the per-slot outcome (provider, target, outcome) only.
  | 'vendor_key_saved'
  | 'vendor_key_deleted'
  // ADR-200 S4 / G1 M-4: a member removed their stored `claude setup-token`
  // (settings.json only). Metadata: provider and target; never the token.
  | 'claude_setup_token_deleted'
  // Cross-home Codex continuation: records parent/child lineage and bounded
  // context counts only; conversation content is never written to the audit log.
  | 'codex_session_branch'
  // ADR-103/T-1246: accurate voice transcription (Whisper) behind the operator's
  // own key. Three security-relevant facts and nothing else: who moved the
  // install-wide switch or endpoint, whose key was stored/removed and at which
  // SCOPE (system = every member spends it), and that a transcription happened.
  // Metadata NEVER carries the key, the audio, or the transcribed text.
  | 'voice_transcription_settings_updated'
  | 'voice_transcription_key_set'
  | 'voice_transcription_key_removed'
  | 'voice_transcription_used'
  // ADR-214/T-2066: a member stored or removed their own Anthropic Admin key
  // (month-to-date spend). Metadata { provider[, removed] } — never the key.
  | 'anthropic_admin_key_set'
  | 'anthropic_admin_key_removed'
  // OIDC Relying Party flow (P-IDP-3, ADR-046).
  | 'oidc_login'
  | 'oidc_backchannel_logout'
  // Historical only since B-1410 removed the admin link route; kept so old
  // rows still type-check when read back.
  | 'oidc_identity_linked'
  | 'oidc_identity_unlinked'
  // B-1410: the owner removing SSO links from their own account (password
  // re-checked). Metadata carries a reason code only, never the password.
  | 'oidc_identity_self_unlinked'
  | 'oidc_identity_self_unlink_failed'
  // T-1939 slice 5: a member linked their OWN account (password + fresh IdP
  // sign-in). Metadata { provider, identityId } or { reason } — ids and reason
  // codes only, never the subject or the password.
  | 'oidc_identity_self_linked'
  | 'oidc_identity_self_link_failed'
  // T-1939 slice 5: the owner self-linked (also a WARN and an owner alert).
  | 'oidc_owner_account_linked'
  // T-1939 slice 4: just-in-time SSO-only accounts. Provisioned metadata is
  // { provider, identityId, role }; refused is { provider, reason }; capped is
  // { provider }. Ids, roles and reason codes only — never subject or username.
  | 'oidc_user_provisioned'
  | 'oidc_provision_refused'
  | 'oidc_provision_capped'
  // T-1939 slices 4–5: owners alerted about a member self-link or a JIT
  // account. Metadata { provider, kind, ownerCount }.
  | 'oidc_owner_alerted'
  // T-1939 slice 5: legacy duplicate (user, issuer) links. Detected at boot
  // with { duplicateUsers } only; an affected SSO login is refused.
  | 'oidc_duplicate_links_detected'
  | 'oidc_login_blocked_duplicate_links'
  // Local role changed by an external attestation (ADR-069 mapper). Metadata is
  // { provider, from, to } only — never the subject or the raw claim.
  | 'external_role_synced'
  // T-1939: an SSO login without a recognized project role is refused (never
  // downgraded). Metadata is { provider, reason } only.
  | 'oidc_access_denied_no_role'
  // T-1939: a local-credential entry point refused because the account (or,
  // for invites, the install) signs in through SSO. Metadata { entry } only.
  | 'sso_required_denied'
  // ADR-194 D1 (T-1962): SSO enforcement ended by the owner. Metadata
  // { linkedRevoked, fromState, keptSessions } only.
  | 'sso_disabled'
  // ADR-194 D1: NASSAJ_SSO_FORCE_OFF applied once at boot (same revocation as
  // an owner disable). Metadata { linkedRevoked, fromState } only.
  | 'sso_force_off_applied'
  // ADR-194 D1: boot found an enabled active row and a stale disabled record
  // (inconsistent restore) and removed the record. No metadata.
  | 'sso_disabled_record_cleared'
  // ADR-194 D3: the owner pre-filled the SSO draft from legacy OIDC_* env.
  // Metadata { warnings } (fixed codes) only.
  | 'sso_legacy_env_imported'
  // ADR-194 D2/D8 (T-1962 S3): an owner test sign-in against the draft ended.
  // Metadata { passed, diagnostics } (fixed codes) only; never claim values.
  | 'sso_test_sign_in'
  // ADR-194 D8 (T-1962 S4): the owner saved the SSO draft. Metadata
  // { draftVersion, secretChanged, privateNetwork, issuerPortSet } only.
  | 'sso_draft_saved'
  // ADR-194 D8: owner test-discovery on the draft. Metadata { passed, failure,
  // warnings } (fixed codes) only; never the discovery body or an OAuth error.
  | 'sso_discovery_tested'
  // ADR-194 D9: the draft was applied to the active slot. Metadata counts and
  // flags only ({ version, mappingChanged, reattestRequired, issuerChanged,
  // orphaned, revoked, keysRevoked, jitForcedOff, enabled }).
  | 'sso_config_applied'
  // ADR-194 D1/D8: the owner enabled SSO (disabled record removed). Metadata
  // { disabledRecordCleared } only.
  | 'sso_enabled'
  // ADR-194 D3: a runtime fault (e.g. discovery_endpoint_changed) was persisted
  // on the active row, making SSO unavailable. Metadata { fault } only.
  | 'sso_runtime_fault_recorded'
  // ADR-194 I6: an IdP identity linked to an owner was refused for login or
  // self-link. Metadata { purpose } and, for login (A1), { reason }.
  | 'oidc_owner_sign_in_refused'
  // ADR-194 A1: an owner signed in through SSO with a fresh passkey.
  // Metadata { provider, identityId, signInId, amr, authAgeSec } only; never
  // the subject or a token.
  | 'oidc_owner_sign_in'
  // ADR-194 D3/ADR-193: the owner confirmed the installation origin on a node
  // without the connector origin store. Metadata { replaced } only.
  | 'installation_origin_confirmed'
  // T-1939 slice 3: every API key of a member was deleted because the IdP
  // withdrew their grant or signed them out. Metadata { trigger, count } only.
  | 'api_keys_revoked_sso'
  // T-1946: every API key of a member was deleted because the owner suspended
  // or deleted the account. Metadata { trigger, targetUserId, count } only.
  // ADR-240 D4 adds the triggers password_changed and password_reset_by_admin.
  | 'api_keys_revoked'
  // T-2146: on a self-service password change the user unticked "revoke my API
  // keys", so they were kept. Metadata { trigger, targetUserId, count } only.
  | 'api_keys_kept'
  // ADR-240 D5: one API key was created, deleted or switched on/off, strictly in
  // the write's transaction. Metadata { apiKeyId } (toggle adds isActive) only;
  // never the key name or prefix.
  | 'api_key_created'
  | 'api_key_deleted'
  | 'api_key_toggled'
  // ADR-240 D6 (T-2144): an API-key create or re-enable refused for a missing
  // or failed step-up proof. Metadata { action, method, code } only, never the
  // evidence.
  | 'api_key_step_up_denied'
  // T-1946: the owner changed the SSO attestation window (days) after which a
  // linked member's API keys stop working. Metadata { from, to } only.
  | 'api_key_sso_window_changed'
  // T-1939 slice 3: live connections of a linked member closed because their
  // SSO attestation aged out. Metadata { closedSockets, endedInteractiveSessions }.
  | 'sso_attestation_expired'
  // T-1939 slice 6B: connector recent-auth step-up. Metadata { method } on
  // success, { method, reason } on failure — never the evidence itself.
  | 'connector_step_up_success'
  | 'connector_step_up_failure'
  // T-1939 slice 6B: IdP step-up of an SSO-linked member. Metadata
  // { provider, audience } or { provider, reason } only — never the subject.
  | 'oidc_step_up_started'
  | 'oidc_step_up_verified'
  | 'oidc_step_up_failed'
  | 'scheduled_message_created'
  | 'scheduled_message_updated'
  | 'scheduled_message_cancelled'
  | 'scheduled_message_dispatched'
  | 'scheduled_message_failed'
  // B-1390: an accepted scheduled turn ended in failure. Metadata carries the
  // bounded error code only, never message content.
  | 'scheduled_message_turn_failed'
  // ADR-258 (T-2231): the owner's harness switch, STRICT in the transaction with the
  // row. Metadata { from, to }: each the stored { disabled, defaultHarness, revision } or null.
  | 'harness_availability_changed'
  // B-2038 stage 3: the owner's Codex transport switch, STRICT in the transaction with the
  // row. Metadata { from, to }: each 'app-server' | 'sdk' (from = the value in effect before).
  | 'codex_transport_changed'
  | 'harness_update_started'
  | 'harness_update_succeeded'
  | 'harness_update_failed'
  // T-1871: installed harness version changed without a Nassaj update job
  // (vendor auto-updater or manual shell update). Metadata { provider, from, to }.
  | 'harness_version_drift'
  | 'harness_hold_clear'
  | 'harness_contract_checked'
  | 'harness_contract_changed'
  | 'harness_contract_unavailable'
  | 'harness_monitor_unavailable'
  | 'harness_monitor_restored'
  | 'harness_monitor_available'
  | 'retention_review_due'
  // T-1871 stage 3 snapshot/rollback. Metadata: provider, jobId, versions,
  // counts and bytes only — never a path or a member id.
  | 'harness_update_noop'
  // B-1474: a manual run refused by the live-session gate. Metadata: provider,
  // kind, leg, cause (short codes only).
  | 'harness_update_skipped'
  | 'harness_update_rolled_back'
  | 'harness_update_rollback_failed'
  | 'harness_snapshot_pruned'
  | 'harness_snapshot_aside_pruned'
  | 'harness_store_set_aside'
  | 'harness_recovery_acknowledged'
  | 'harness_reconcile_resolved'
  // T-2062 owner CLI install. Metadata: provider, sha256, exitCode, cause.
  | 'harness_install_started'
  | 'harness_install_succeeded'
  | 'harness_install_failed'
  // T-1910 S4: a session writer acknowledged-and-lifted a session-scoped permission fence.
  | 'permission_fence_acknowledged'
  // B-1593: a project secret file (.env*, SQLite) was read, downloaded or saved
  // after explicit confirmation. Metadata: projectId, relative path, access.
  | 'project_secret_file_accessed'
  // ADR-244 (T-2161): read-only browsing of a protected project root.
  // `unlocked` is STRICT (no row, no grant), metadata { projectId, method,
  // expiresAt }; `unlock_denied` is a real failure only, metadata
  // { projectId, code, method }; `locked` is a lock-now that ended a live
  // grant, metadata { projectId }. Never the evidence.
  | 'protected_root_unlocked'
  | 'protected_root_unlock_denied'
  | 'protected_root_locked'
  // ADR-236 (T-1801): model-input secret redaction. `switch_changed` is the owner
  // switch, STRICT in the transaction, metadata { from, to }. `provisioned`,
  // `marker_restored` and `key_replaced` are host-set lifecycle events, metadata
  // { reason } only. Never a value, a fingerprint or a key.
  | 'model_redaction_switch_changed'
  | 'model_redaction_provisioned'
  | 'model_redaction_marker_restored'
  | 'model_redaction_key_replaced'
  // M5: a session ran while secrets could reach the model (best-effort or
  // unenforced harness, unprovisioned/stale/MAC failure, unverified Claude).
  // Metadata { provider, sessionId, warnings }; once per session and warning set.
  | 'model_redaction_session_warning'
  // T-2128 item 3 (ADR-236 decision 3): a Codex or agy session started while some of its tool
  // input runs with no nassaj guard check. Metadata { provider, sessionId, gaps }; once per session.
  | 'harness_guard_gap'
  // T-2147 (ADR-236 Addendum U3): the server found its deployed redaction bundle changed and
  // replaced it. Metadata { bundleId }.
  | 'redaction_bundle_restored'
  // T-2273: this node's redaction check for Claude passed (metadata { reason }), so from now on a
  // chat whose check fails is refused; and one such refusal, metadata { problems, repairs,
  // sessionId }, codes only.
  | 'model_redaction_armed'
  | 'model_redaction_start_refused';

/**
 * Hard cap on the stored User-Agent string (T-182). UA headers can be long and
 * are attacker-controlled, so we truncate to bound the row size; the prefix is
 * sufficient for forensic correlation.
 */
const MAX_USER_AGENT_LEN = 512;

type AuditLogRow = {
  id: number;
  user_id: number | null;
  action: string;
  metadata: string | null;
  ip_address: string | null;
  user_agent: string | null;
  created_at: string;
};

type AuditOptions = {
  userId?: number | null;
  metadata?: Record<string, unknown>;
  ipAddress?: string | null;
  userAgent?: string | null;
};

const insertAuditEvent = (action: AuditAction, options: AuditOptions, db: Database.Database = getConnection()): void => {
  const metadataJson = options.metadata === undefined ? null : JSON.stringify(options.metadata);
  const userAgent = typeof options.userAgent === 'string'
    ? options.userAgent.slice(0, MAX_USER_AGENT_LEN)
    : null;
  db.prepare(
    'INSERT INTO audit_log (user_id, action, metadata, ip_address, user_agent) VALUES (?, ?, ?, ?, ?)'
  ).run(options.userId ?? null, action, metadataJson, options.ipAddress ?? null, userAgent);
};

export const auditLogDb = {
  /**
   * Records an audit event. Never throws — auditing must not break the request
   * path. `metadata` is JSON-stringified; pass only non-sensitive fields.
   */
  record(
    action: AuditAction,
    options: AuditOptions = {}
  ): void {
    try {
      insertAuditEvent(action, options);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('Failed to write audit log', { action, error: message });
    }
  },

  /**
   * Security-sensitive pre-commit audit. Unlike `record`, a storage failure is
   * propagated so the caller can refuse the filesystem mutation. Use only when
   * an unaudited successful write is worse than a failed request.
   */
  recordStrict(action: AuditAction, options: AuditOptions = {}): void {
    insertAuditEvent(action, options);
  },

  /** Returns the most recent audit entries (newest first), capped by limit. */
  recent(limit = 100): AuditLogRow[] {
    const db = getConnection();
    const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 1000);
    return db
      .prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?')
      .all(safeLimit) as AuditLogRow[];
  },
};

/** Strict audit on the caller's exact synchronous transaction; never opens another connection. */
export function recordStrictAuditOnConnection(db: Database.Database, action: AuditAction, options: AuditOptions = {}): void {
  if (!db.inTransaction) throw new Error('AUDIT_TRANSACTION_REQUIRED');
  insertAuditEvent(action,options,db);
}
