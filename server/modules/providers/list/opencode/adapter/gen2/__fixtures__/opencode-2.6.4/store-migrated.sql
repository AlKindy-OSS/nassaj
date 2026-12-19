-- Captured by capture-store-fixture.ts from real OpenCode 1.19.6 and 2.6.4 binaries.
CREATE TABLE `project` (
          `id` text PRIMARY KEY,
          `worktree` text NOT NULL,
          `vcs` text,
          `name` text,
          `icon_url` text,
          `icon_url_override` text,
          `icon_color` text,
          `time_created` integer NOT NULL,
          `time_updated` integer NOT NULL,
          `time_initialized` integer,
          `sandboxes` text NOT NULL,
          `commands` text
        , `time_active` integer DEFAULT 0 NOT NULL, `time_archived` integer);
INSERT INTO "project" ("id", "worktree", "vcs", "name", "icon_url", "icon_url_override", "icon_color", "time_created", "time_updated", "time_initialized", "sandboxes", "commands", "time_active", "time_archived") VALUES ('global', '/', NULL, NULL, NULL, NULL, NULL, 1797698794220, 1797698795132, NULL, '[]', NULL, 1797698795132, NULL);
INSERT INTO "project" ("id", "worktree", "vcs", "name", "icon_url", "icon_url_override", "icon_color", "time_created", "time_updated", "time_initialized", "sandboxes", "commands", "time_active", "time_archived") VALUES ('ab77cdfa156859b512dac2207626130bc51702c4', '/scratch/work', NULL, NULL, NULL, NULL, NULL, 1797698795600, 1797698795600, NULL, '[]', NULL, 1797698797156, NULL);
CREATE TABLE `session` (
          `id` text PRIMARY KEY,
          `project_id` text NOT NULL,
          `workspace_id` text,
          `parent_id` text,
          `slug` text NOT NULL,
          `directory` text NOT NULL,
          `path` text,
          `title` text NOT NULL,
          `version` text NOT NULL,
          `share_url` text,
          `summary_additions` integer,
          `summary_deletions` integer,
          `summary_files` integer,
          `summary_diffs` text,
          `metadata` text,
          `cost` real DEFAULT 0 NOT NULL,
          `tokens_input` integer DEFAULT 0 NOT NULL,
          `tokens_output` integer DEFAULT 0 NOT NULL,
          `tokens_reasoning` integer DEFAULT 0 NOT NULL,
          `tokens_cache_read` integer DEFAULT 0 NOT NULL,
          `tokens_cache_write` integer DEFAULT 0 NOT NULL,
          `revert` text,
          `permission` text,
          `agent` text,
          `model` text,
          `time_created` integer NOT NULL,
          `time_updated` integer NOT NULL,
          `time_compacting` integer,
          `time_archived` integer,
          CONSTRAINT `fk_session_project_id_project_id_fk` FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON DELETE CASCADE
        );
INSERT INTO "session" ("id", "project_id", "workspace_id", "parent_id", "slug", "directory", "path", "title", "version", "share_url", "summary_additions", "summary_deletions", "summary_files", "summary_diffs", "metadata", "cost", "tokens_input", "tokens_output", "tokens_reasoning", "tokens_cache_read", "tokens_cache_write", "revert", "permission", "agent", "model", "time_created", "time_updated", "time_compacting", "time_archived") VALUES ('ses_fixture0000000000000000009', 'global', NULL, NULL, 'calm-harbor', '/scratch/work', 'var/tmp/oc2-s4s5/cap/work', 'Title', '1.19.6', NULL, 0, 0, 0, NULL, NULL, 0.00008, 40, 20, 0, 0, 0, NULL, '[{"permission":"question","pattern":"*","action":"deny"},{"permission":"plan_enter","pattern":"*","action":"deny"},{"permission":"plan_exit","pattern":"*","action":"deny"}]', 'build', '{"id":"m1","providerID":"fake","variant":"default"}', 1797698794417, 1797698795395, NULL, NULL);
INSERT INTO "session" ("id", "project_id", "workspace_id", "parent_id", "slug", "directory", "path", "title", "version", "share_url", "summary_additions", "summary_deletions", "summary_files", "summary_diffs", "metadata", "cost", "tokens_input", "tokens_output", "tokens_reasoning", "tokens_cache_read", "tokens_cache_write", "revert", "permission", "agent", "model", "time_created", "time_updated", "time_compacting", "time_archived") VALUES ('ses_fixture0000000000000000008', 'global', NULL, 'ses_fixture0000000000000000009', 'quiet-star', '/scratch/work', 'var/tmp/oc2-s4s5/cap/work', 'probe (@general subagent)', '1.19.6', NULL, 0, 0, 0, NULL, NULL, 0.00002, 10, 5, 0, 0, 0, NULL, '[{"permission":"question","pattern":"*","action":"deny"},{"permission":"plan_enter","pattern":"*","action":"deny"},{"permission":"plan_exit","pattern":"*","action":"deny"},{"permission":"task","pattern":"*","action":"deny"}]', 'general', '{"id":"m1","providerID":"fake","variant":"default"}', 1797698794616, 1797698794648, NULL, NULL);
CREATE TABLE `message` (
          `id` text PRIMARY KEY,
          `session_id` text NOT NULL,
          `time_created` integer NOT NULL,
          `time_updated` integer NOT NULL,
          `data` text NOT NULL,
          CONSTRAINT `fk_message_session_id_session_id_fk` FOREIGN KEY (`session_id`) REFERENCES `session`(`id`) ON DELETE CASCADE
        );
INSERT INTO "message" ("id", "session_id", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000010', 'ses_fixture0000000000000000009', 1797698794435, 1797698794652, '{"role":"user","time":{"created":1797698794435},"agent":"build","model":{"providerID":"fake","modelID":"m1"},"summary":{"diffs":[]}}');
INSERT INTO "message" ("id", "session_id", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000011', 'ses_fixture0000000000000000009', 1797698794456, 1797698794600, '{"parentID":"msg_fixture0000000000000000010","role":"assistant","mode":"build","agent":"build","path":{"cwd":"/scratch/work","root":"/"},"cost":0.00002,"tokens":{"total":15,"input":10,"output":5,"reasoning":0,"cache":{"write":0,"read":0}},"modelID":"m1","providerID":"fake","time":{"created":1797698794456,"completed":1797698794600},"finish":"tool-calls"}');
INSERT INTO "message" ("id", "session_id", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000012', 'ses_fixture0000000000000000009', 1797698794601, 1797698794646, '{"parentID":"msg_fixture0000000000000000010","role":"assistant","mode":"build","agent":"build","path":{"cwd":"/scratch/work","root":"/"},"cost":0.00002,"tokens":{"total":15,"input":10,"output":5,"reasoning":0,"cache":{"write":0,"read":0}},"modelID":"m1","providerID":"fake","time":{"created":1797698794601,"completed":1797698794645},"finish":"tool-calls"}');
INSERT INTO "message" ("id", "session_id", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000013', 'ses_fixture0000000000000000008', 1797698794620, 1797698794650, '{"role":"user","time":{"created":1797698794620},"agent":"general","model":{"providerID":"fake","modelID":"m1"},"summary":{"diffs":[]}}');
INSERT INTO "message" ("id", "session_id", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000014', 'ses_fixture0000000000000000008', 1797698794627, 1797698794639, '{"parentID":"msg_fixture0000000000000000013","role":"assistant","mode":"general","agent":"general","path":{"cwd":"/scratch/work","root":"/"},"cost":0.00002,"tokens":{"total":15,"input":10,"output":5,"reasoning":0,"cache":{"write":0,"read":0}},"modelID":"m1","providerID":"fake","time":{"created":1797698794627,"completed":1797698794639},"finish":"stop"}');
INSERT INTO "message" ("id", "session_id", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000015', 'ses_fixture0000000000000000009', 1797698794647, 1797698794670, '{"parentID":"msg_fixture0000000000000000010","role":"assistant","mode":"build","agent":"build","path":{"cwd":"/scratch/work","root":"/"},"cost":0.00002,"tokens":{"total":15,"input":10,"output":5,"reasoning":0,"cache":{"write":0,"read":0}},"modelID":"m1","providerID":"fake","time":{"created":1797698794647,"completed":1797698794669},"finish":"stop"}');
INSERT INTO "message" ("id", "session_id", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000016', 'ses_fixture0000000000000000009', 1797698795274, 1797698795306, '{"role":"user","time":{"created":1797698795274},"agent":"build","model":{"providerID":"fake","modelID":"m1"},"summary":{"diffs":[]}}');
INSERT INTO "message" ("id", "session_id", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000017', 'ses_fixture0000000000000000009', 1797698795292, 1797698795383, '{"parentID":"msg_fixture0000000000000000016","role":"assistant","mode":"build","agent":"build","path":{"cwd":"/scratch/work","root":"/"},"cost":0.00002,"tokens":{"total":15,"input":10,"output":5,"reasoning":0,"cache":{"write":0,"read":0}},"modelID":"m1","providerID":"fake","time":{"created":1797698795292,"completed":1797698795383},"finish":"stop"}');
CREATE TABLE `part` (
          `id` text PRIMARY KEY,
          `message_id` text NOT NULL,
          `session_id` text NOT NULL,
          `time_created` integer NOT NULL,
          `time_updated` integer NOT NULL,
          `data` text NOT NULL,
          CONSTRAINT `fk_part_message_id_message_id_fk` FOREIGN KEY (`message_id`) REFERENCES `message`(`id`) ON DELETE CASCADE
        );
INSERT INTO "part" ("id", "message_id", "session_id", "time_created", "time_updated", "data") VALUES ('prt_28f32b3c6001c3E21wAyEgeXRH', 'msg_fixture0000000000000000010', 'ses_fixture0000000000000000009', 1797698794440, 1797698794441, '{"type":"text","text":"\"gen1 first\""}');
INSERT INTO "part" ("id", "message_id", "session_id", "time_created", "time_updated", "data") VALUES ('prt_28f32b433001Soqx9OCVy9QNMh', 'msg_fixture0000000000000000011', 'ses_fixture0000000000000000009', 1797698794547, 1797698794548, '{"type":"step-start"}');
INSERT INTO "part" ("id", "message_id", "session_id", "time_created", "time_updated", "data") VALUES ('prt_28f32b434001uLzKfKSw2cyxz7', 'msg_fixture0000000000000000011', 'ses_fixture0000000000000000009', 1797698794548, 1797698794596, '{"type":"tool","tool":"bash","callID":"call_1","state":{"status":"completed","input":{"command":"echo from-gen1","description":"echo"},"output":"from-gen1\n","metadata":{"output":"from-gen1\n","exit":0,"truncated":false},"title":"echo from-gen1","time":{"start":1797698794552,"end":1797698794595}}}');
INSERT INTO "part" ("id", "message_id", "session_id", "time_created", "time_updated", "data") VALUES ('prt_28f32b4650015UU2rHJz0V330q', 'msg_fixture0000000000000000011', 'ses_fixture0000000000000000009', 1797698794597, 1797698794598, '{"reason":"tool-calls","type":"step-finish","tokens":{"total":15,"input":10,"output":5,"reasoning":0,"cache":{"write":0,"read":0}},"cost":0.00002}');
INSERT INTO "part" ("id", "message_id", "session_id", "time_created", "time_updated", "data") VALUES ('prt_28f32b4740012W1njrunJnjwnx', 'msg_fixture0000000000000000012', 'ses_fixture0000000000000000009', 1797698794612, 1797698794612, '{"type":"step-start"}');
INSERT INTO "part" ("id", "message_id", "session_id", "time_created", "time_updated", "data") VALUES ('prt_28f32b4750010Cct7SMgAeaEXM', 'msg_fixture0000000000000000012', 'ses_fixture0000000000000000009', 1797698794613, 1797698794643, '{"type":"tool","tool":"task","callID":"call_2","state":{"status":"completed","input":{"description":"probe","prompt":"gen1 subagent task","subagent_type":"general"},"output":"<task id=\"ses_fixture0000000000000000008\" state=\"completed\">\n<task_result>\ngen1 subagent done\n</task_result>\n</task>","metadata":{"parentSessionId":"ses_fixture0000000000000000009","sessionId":"ses_fixture0000000000000000008","model":{"modelID":"m1","providerID":"fake"},"truncated":false},"title":"probe","time":{"start":1797698794617,"end":1797698794643}}}');
INSERT INTO "part" ("id", "message_id", "session_id", "time_created", "time_updated", "data") VALUES ('prt_28f32b47d001K9PhOelzDOLZdj', 'msg_fixture0000000000000000013', 'ses_fixture0000000000000000008', 1797698794622, 1797698794622, '{"type":"text","text":"gen1 subagent task"}');
INSERT INTO "part" ("id", "message_id", "session_id", "time_created", "time_updated", "data") VALUES ('prt_28f32b48a0016KQ65ePYuMg3bx', 'msg_fixture0000000000000000014', 'ses_fixture0000000000000000008', 1797698794634, 1797698794635, '{"type":"step-start"}');
INSERT INTO "part" ("id", "message_id", "session_id", "time_created", "time_updated", "data") VALUES ('prt_28f32b48b00138SVR2S4Zx23ii', 'msg_fixture0000000000000000014', 'ses_fixture0000000000000000008', 1797698794635, 1797698794637, '{"type":"text","text":"gen1 subagent done","time":{"start":1797698794635,"end":1797698794636}}');
INSERT INTO "part" ("id", "message_id", "session_id", "time_created", "time_updated", "data") VALUES ('prt_28f32b48d001u4BEw1o4px3x2c', 'msg_fixture0000000000000000014', 'ses_fixture0000000000000000008', 1797698794637, 1797698794638, '{"reason":"stop","type":"step-finish","tokens":{"total":15,"input":10,"output":5,"reasoning":0,"cache":{"write":0,"read":0}},"cost":0.00002}');
INSERT INTO "part" ("id", "message_id", "session_id", "time_created", "time_updated", "data") VALUES ('prt_28f32b494001BPDAoe7OBqiY7B', 'msg_fixture0000000000000000012', 'ses_fixture0000000000000000009', 1797698794644, 1797698794644, '{"reason":"tool-calls","type":"step-finish","tokens":{"total":15,"input":10,"output":5,"reasoning":0,"cache":{"write":0,"read":0}},"cost":0.00002}');
INSERT INTO "part" ("id", "message_id", "session_id", "time_created", "time_updated", "data") VALUES ('prt_28f32b4a8001WNJfrpts7Z4KEG', 'msg_fixture0000000000000000015', 'ses_fixture0000000000000000009', 1797698794664, 1797698794665, '{"type":"step-start"}');
INSERT INTO "part" ("id", "message_id", "session_id", "time_created", "time_updated", "data") VALUES ('prt_28f32b4a9001VShQd7Li8ZpGn5', 'msg_fixture0000000000000000015', 'ses_fixture0000000000000000009', 1797698794666, 1797698794667, '{"type":"text","text":"gen1 first done","time":{"start":1797698794666,"end":1797698794667}}');
INSERT INTO "part" ("id", "message_id", "session_id", "time_created", "time_updated", "data") VALUES ('prt_28f32b4ac001M83jzSG8x0u1Nm', 'msg_fixture0000000000000000015', 'ses_fixture0000000000000000009', 1797698794668, 1797698794668, '{"reason":"stop","type":"step-finish","tokens":{"total":15,"input":10,"output":5,"reasoning":0,"cache":{"write":0,"read":0}},"cost":0.00002}');
INSERT INTO "part" ("id", "message_id", "session_id", "time_created", "time_updated", "data") VALUES ('prt_28f32b70b001zU6VEVe22vSEDs', 'msg_fixture0000000000000000016', 'ses_fixture0000000000000000009', 1797698795279, 1797698795280, '{"type":"text","text":"\"gen1 second\""}');
INSERT INTO "part" ("id", "message_id", "session_id", "time_created", "time_updated", "data") VALUES ('prt_28f32b76d001e093usgXePUQhb', 'msg_fixture0000000000000000017', 'ses_fixture0000000000000000009', 1797698795373, 1797698795374, '{"type":"step-start"}');
INSERT INTO "part" ("id", "message_id", "session_id", "time_created", "time_updated", "data") VALUES ('prt_28f32b76f001xRBYSZtMjO1f0C', 'msg_fixture0000000000000000017', 'ses_fixture0000000000000000009', 1797698795375, 1797698795377, '{"type":"text","text":"gen1 second done","time":{"start":1797698795375,"end":1797698795377}}');
INSERT INTO "part" ("id", "message_id", "session_id", "time_created", "time_updated", "data") VALUES ('prt_28f32b774001YD7p8lEPkcLrXU', 'msg_fixture0000000000000000017', 'ses_fixture0000000000000000009', 1797698795380, 1797698795380, '{"reason":"stop","type":"step-finish","tokens":{"total":15,"input":10,"output":5,"reasoning":0,"cache":{"write":0,"read":0}},"cost":0.00002}');
CREATE TABLE `session_v2` (
          `id` text PRIMARY KEY,
          `project_id` text NOT NULL,
          `workspace_id` text,
          `parent_id` text,
          `fork_session_id` text,
          `fork_boundary` text,
          `slug` text NOT NULL,
          `directory` text NOT NULL,
          `path` text,
          `title` text,
          `version` text NOT NULL,
          `share_url` text,
          `summary_additions` integer,
          `summary_deletions` integer,
          `summary_files` integer,
          `summary_diffs` text,
          `metadata` text,
          `cost` real DEFAULT 0 NOT NULL,
          `tokens_input` integer DEFAULT 0 NOT NULL,
          `tokens_output` integer DEFAULT 0 NOT NULL,
          `tokens_reasoning` integer DEFAULT 0 NOT NULL,
          `tokens_cache_read` integer DEFAULT 0 NOT NULL,
          `tokens_cache_write` integer DEFAULT 0 NOT NULL,
          `revert` text,
          `permission` text,
          `agent` text,
          `model` text,
          `time_created` integer NOT NULL,
          `time_updated` integer NOT NULL,
          `time_compacting` integer,
          `time_archived` integer,
          `time_suspended` integer, `resume_attempts` integer DEFAULT 0 NOT NULL, `time_idle` integer, `time_viewed` integer, `idle_outcome` text, `time_busy` integer,
          CONSTRAINT `fk_session_v2_project_id_project_id_fk` FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON DELETE CASCADE
        );
INSERT INTO "session_v2" ("id", "project_id", "workspace_id", "parent_id", "fork_session_id", "fork_boundary", "slug", "directory", "path", "title", "version", "share_url", "summary_additions", "summary_deletions", "summary_files", "summary_diffs", "metadata", "cost", "tokens_input", "tokens_output", "tokens_reasoning", "tokens_cache_read", "tokens_cache_write", "revert", "permission", "agent", "model", "time_created", "time_updated", "time_compacting", "time_archived", "time_suspended", "resume_attempts", "time_idle", "time_viewed", "idle_outcome", "time_busy") VALUES ('ses_fixture0000000000000000009', 'ab77cdfa156859b512dac2207626130bc51702c4', NULL, NULL, NULL, NULL, 'calm-harbor', '/scratch/work', '', 'Title', '1.19.6', NULL, 0, 0, 0, NULL, NULL, 0.00008, 50, 25, 0, 0, 0, NULL, NULL, 'build', '{"id":"m1","providerID":"fake","variant":"default"}', 1797698794417, 1797698796033, NULL, NULL, NULL, 0, 1797698796036, NULL, 'succeeded', 1797698795990);
INSERT INTO "session_v2" ("id", "project_id", "workspace_id", "parent_id", "fork_session_id", "fork_boundary", "slug", "directory", "path", "title", "version", "share_url", "summary_additions", "summary_deletions", "summary_files", "summary_diffs", "metadata", "cost", "tokens_input", "tokens_output", "tokens_reasoning", "tokens_cache_read", "tokens_cache_write", "revert", "permission", "agent", "model", "time_created", "time_updated", "time_compacting", "time_archived", "time_suspended", "resume_attempts", "time_idle", "time_viewed", "idle_outcome", "time_busy") VALUES ('ses_fixture0000000000000000008', 'ab77cdfa156859b512dac2207626130bc51702c4', NULL, 'ses_fixture0000000000000000009', NULL, NULL, 'quiet-star', '/scratch/work', '', 'probe (@general subagent)', '1.19.6', NULL, 0, 0, 0, NULL, NULL, 0.00002, 10, 5, 0, 0, 0, NULL, NULL, 'general', '{"id":"m1","providerID":"fake","variant":"default"}', 1797698794616, 1797698794648, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL);
INSERT INTO "session_v2" ("id", "project_id", "workspace_id", "parent_id", "fork_session_id", "fork_boundary", "slug", "directory", "path", "title", "version", "share_url", "summary_additions", "summary_deletions", "summary_files", "summary_diffs", "metadata", "cost", "tokens_input", "tokens_output", "tokens_reasoning", "tokens_cache_read", "tokens_cache_write", "revert", "permission", "agent", "model", "time_created", "time_updated", "time_compacting", "time_archived", "time_suspended", "resume_attempts", "time_idle", "time_viewed", "idle_outcome", "time_busy") VALUES ('ses_fixture0000000000000000007', 'ab77cdfa156859b512dac2207626130bc51702c4', NULL, NULL, NULL, NULL, 'hidden-sailor', '/scratch/work', '', 'Title', '2.6.4', NULL, NULL, NULL, NULL, NULL, NULL, 0, 60, 30, 0, 0, 0, NULL, NULL, NULL, NULL, 1797698796358, 1797698797491, NULL, NULL, NULL, 0, 1797698797494, NULL, 'succeeded', 1797698797458);
INSERT INTO "session_v2" ("id", "project_id", "workspace_id", "parent_id", "fork_session_id", "fork_boundary", "slug", "directory", "path", "title", "version", "share_url", "summary_additions", "summary_deletions", "summary_files", "summary_diffs", "metadata", "cost", "tokens_input", "tokens_output", "tokens_reasoning", "tokens_cache_read", "tokens_cache_write", "revert", "permission", "agent", "model", "time_created", "time_updated", "time_compacting", "time_archived", "time_suspended", "resume_attempts", "time_idle", "time_viewed", "idle_outcome", "time_busy") VALUES ('ses_fixture0000000000000000006', 'ab77cdfa156859b512dac2207626130bc51702c4', NULL, 'ses_fixture0000000000000000007', NULL, NULL, 'curious-meadow', '/scratch/work', '', 'probe', '2.6.4', NULL, NULL, NULL, NULL, NULL, NULL, 0, 10, 5, 0, 0, 0, NULL, NULL, 'general', NULL, 1797698796794, 1797698796838, NULL, NULL, NULL, 0, 1797698796841, NULL, 'succeeded', 1797698796810);
CREATE TABLE "session_message" (
          `id` text PRIMARY KEY,
          `session_id` text NOT NULL,
          `type` text NOT NULL,
          `seq` integer NOT NULL,
          `time_created` integer NOT NULL,
          `time_updated` integer NOT NULL,
          `data` text NOT NULL,
          CONSTRAINT `fk_session_message_session_id_session_v2_id_fk` FOREIGN KEY (`session_id`) REFERENCES `session_v2`(`id`) ON DELETE CASCADE
        );
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000010', 'ses_fixture0000000000000000009', 'user', 0, 1797698794435, 1797698794652, '{"text":"\"gen1 first\"","time":{"created":1797698794435}}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000011', 'ses_fixture0000000000000000009', 'assistant', 1, 1797698794456, 1797698794600, '{"agent":"build","model":{"providerID":"fake","id":"m1","variant":"default"},"content":[{"type":"tool","id":"call_1","name":"bash","state":{"status":"completed","input":{"command":"echo from-gen1","description":"echo"},"content":[{"type":"text","text":"from-gen1\n"}],"metadata":{"output":"from-gen1\n","exit":0,"truncated":false}},"time":{"created":1797698794552,"completed":1797698794595}}],"finish":"tool-calls","cost":0.00002,"tokens":{"input":10,"output":5,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1797698794456,"completed":1797698794600}}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000012', 'ses_fixture0000000000000000009', 'assistant', 2, 1797698794601, 1797698794646, '{"agent":"build","model":{"providerID":"fake","id":"m1","variant":"default"},"content":[{"type":"tool","id":"call_2","name":"task","state":{"status":"completed","input":{"description":"probe","prompt":"gen1 subagent task","subagent_type":"general"},"content":[{"type":"text","text":"<task id=\"ses_fixture0000000000000000008\" state=\"completed\">\n<task_result>\ngen1 subagent done\n</task_result>\n</task>"}],"metadata":{"parentSessionId":"ses_fixture0000000000000000009","sessionId":"ses_fixture0000000000000000008","model":{"modelID":"m1","providerID":"fake"},"truncated":false}},"time":{"created":1797698794617,"completed":1797698794643}}],"finish":"tool-calls","cost":0.00002,"tokens":{"input":10,"output":5,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1797698794601,"completed":1797698794646}}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000015', 'ses_fixture0000000000000000009', 'assistant', 3, 1797698794647, 1797698794670, '{"agent":"build","model":{"providerID":"fake","id":"m1","variant":"default"},"content":[{"type":"text","text":"gen1 first done"}],"finish":"stop","cost":0.00002,"tokens":{"input":10,"output":5,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1797698794647,"completed":1797698794670}}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000016', 'ses_fixture0000000000000000009', 'user', 4, 1797698795274, 1797698795306, '{"text":"\"gen1 second\"","time":{"created":1797698795274}}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000017', 'ses_fixture0000000000000000009', 'assistant', 5, 1797698795292, 1797698795383, '{"agent":"build","model":{"providerID":"fake","id":"m1","variant":"default"},"content":[{"type":"text","text":"gen1 second done"}],"finish":"stop","cost":0.00002,"tokens":{"input":10,"output":5,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1797698795292,"completed":1797698795383}}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000018', 'ses_fixture0000000000000000009', 'system', 6, 1797698795292, 1797698795383, '{"text":"The available tools have changed.\n\nThe following tools were renamed and must be called by their new names: `bash` is now `shell`; `task` is now `subagent`.\n\nThe `subagent` tool takes `agent` instead of `subagent_type` and `sessionID` instead of `task_id`.","time":{"created":1797698795292}}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000013', 'ses_fixture0000000000000000008', 'user', 0, 1797698794620, 1797698794650, '{"text":"gen1 subagent task","time":{"created":1797698794620}}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000014', 'ses_fixture0000000000000000008', 'assistant', 1, 1797698794627, 1797698794639, '{"agent":"general","model":{"providerID":"fake","id":"m1","variant":"default"},"content":[{"type":"text","text":"gen1 subagent done"}],"finish":"stop","cost":0.00002,"tokens":{"input":10,"output":5,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1797698794627,"completed":1797698794639}}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000019', 'ses_fixture0000000000000000009', 'user', 10, 1797698795999, 1797698795999, '{"time":{"created":1797698795999},"text":"gen1 resumed on gen2","files":[]}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000020', 'ses_fixture0000000000000000009', 'assistant', 11, 1797698796019, 1797698796033, '{"time":{"created":1797698796019,"firstToken":1797698796027,"streamed":1797698796032,"completed":1797698796033},"agent":"build","model":{"id":"m1","providerID":"fake","variant":"default"},"content":[],"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":10,"output":5,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000021', 'ses_fixture0000000000000000009', 'idle', 17, 1797698796036, 1797698796037, '{"time":{"created":1797698796036},"outcome":"succeeded"}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000022', 'ses_fixture0000000000000000007', 'user', 4, 1797698796651, 1797698796652, '{"time":{"created":1797698796651},"text":"gen2 new","files":[]}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000023', 'ses_fixture0000000000000000007', 'assistant', 7, 1797698796670, 1797698796770, '{"time":{"created":1797698796670,"firstToken":1797698796678,"streamed":1797698796683,"completed":1797698796770},"agent":"build","model":{"id":"m1","providerID":"fake"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":10,"output":5,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000024', 'ses_fixture0000000000000000007', 'assistant', 15, 1797698796781, 1797698796799, '{"time":{"created":1797698796781,"firstToken":1797698796786,"streamed":1797698796790,"completed":1797698796798},"agent":"build","model":{"id":"m1","providerID":"fake"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":10,"output":5,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000025', 'ses_fixture0000000000000000006', 'user', 4, 1797698796815, 1797698796816, '{"time":{"created":1797698796815},"text":"You are a subagent spawned by another session.\ngen2 subagent task"}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000027', 'ses_fixture0000000000000000007', 'assistant', 23, 1797698796808, 1797698796830, '{"time":{"created":1797698796808,"firstToken":1797698796825,"streamed":1797698796829,"completed":1797698796829},"agent":"build","model":{"id":"m1","providerID":"fake"},"content":[],"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":10,"output":5,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000029', 'ses_fixture0000000000000000007', 'idle', 29, 1797698796832, 1797698796833, '{"time":{"created":1797698796832},"outcome":"succeeded"}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000028', 'ses_fixture0000000000000000006', 'assistant', 5, 1797698796821, 1797698796839, '{"time":{"created":1797698796821,"firstToken":1797698796835,"streamed":1797698796838,"completed":1797698796838},"agent":"general","model":{"id":"m1","providerID":"fake"},"content":[],"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":10,"output":5,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000030', 'ses_fixture0000000000000000006', 'idle', 11, 1797698796841, 1797698796841, '{"time":{"created":1797698796841},"outcome":"succeeded"}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000026', 'ses_fixture0000000000000000007', 'synthetic', 32, 1797698796854, 1797698796854, '{"metadata":{"source":"subagent","childID":"ses_fixture0000000000000000006","agent":"General","state":"completed"},"time":{"created":1797698796854},"text":"<background-result kind=\"subagent\" sessionID=\"ses_fixture0000000000000000006\" state=\"completed\" description=\"probe\">\ngen2 subagent done\n</background-result>","description":"probe"}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000031', 'ses_fixture0000000000000000007', 'assistant', 33, 1797698796860, 1797698796869, '{"time":{"created":1797698796860,"firstToken":1797698796865,"streamed":1797698796868,"completed":1797698796868},"agent":"build","model":{"id":"m1","providerID":"fake"},"content":[],"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":10,"output":5,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000032', 'ses_fixture0000000000000000007', 'idle', 39, 1797698796871, 1797698796871, '{"time":{"created":1797698796871},"outcome":"succeeded"}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000033', 'ses_fixture0000000000000000007', 'user', 42, 1797698797468, 1797698797468, '{"time":{"created":1797698797468},"text":"gen2 again","files":[]}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000034', 'ses_fixture0000000000000000007', 'assistant', 43, 1797698797478, 1797698797491, '{"time":{"created":1797698797478,"firstToken":1797698797486,"streamed":1797698797490,"completed":1797698797491},"agent":"build","model":{"id":"m1","providerID":"fake"},"content":[],"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":10,"output":5,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO "session_message" ("id", "session_id", "type", "seq", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000035', 'ses_fixture0000000000000000007', 'idle', 49, 1797698797494, 1797698797494, '{"time":{"created":1797698797494},"outcome":"succeeded"}');
CREATE TABLE `session_part` (
          `message_id` text NOT NULL,
          `session_id` text NOT NULL,
          `ordinal` integer NOT NULL,
          `type` text NOT NULL,
          `call_id` text,
          `time_created` integer NOT NULL,
          `time_updated` integer NOT NULL,
          `data` text NOT NULL,
          CONSTRAINT `session_part_pk` PRIMARY KEY(`message_id`, `ordinal`),
          CONSTRAINT `fk_session_part_message_id_session_message_id_fk` FOREIGN KEY (`message_id`) REFERENCES `session_message`(`id`) ON DELETE CASCADE,
          CONSTRAINT `fk_session_part_session_id_session_v2_id_fk` FOREIGN KEY (`session_id`) REFERENCES `session_v2`(`id`) ON DELETE CASCADE
        );
INSERT INTO "session_part" ("message_id", "session_id", "ordinal", "type", "call_id", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000020', 'ses_fixture0000000000000000009', 0, 'text', NULL, 1797698796028, 1797698796030, '{"type":"text","text":"resumed on gen2"}');
INSERT INTO "session_part" ("message_id", "session_id", "ordinal", "type", "call_id", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000023', 'ses_fixture0000000000000000007', 0, 'tool', 'call_7', 1797698796679, 1797698796768, '{"type":"tool","id":"call_7","name":"shell","executed":false,"state":{"status":"completed","input":{"command":"echo from-gen2"},"content":[{"type":"text","text":"from-gen2\n"}],"metadata":{"status":"completed","truncated":false,"exit":0}},"time":{"created":1797698796679,"ran":1797698796682,"completed":1797698796768}}');
INSERT INTO "session_part" ("message_id", "session_id", "ordinal", "type", "call_id", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000024', 'ses_fixture0000000000000000007', 0, 'tool', 'call_8', 1797698796786, 1797698796797, '{"type":"tool","id":"call_8","name":"subagent","executed":false,"state":{"status":"completed","input":{"agent":"general","description":"probe","prompt":"gen2 subagent task"},"content":[{"type":"text","text":"The subagent is working in the background (sessionID: ses_fixture0000000000000000006). You will receive a <background-result kind=\"subagent\"> message when it goes idle, and again after each later round of work.\nDO NOT sleep, poll, proactively check on its progress, or duplicate this subagent''s work.\nWork on non-overlapping tasks, or briefly tell the user what you launched and end your response.\nTo send it follow-ups or change its instructions while it runs, call subagent again with this sessionID."}],"metadata":{"sessionID":"ses_fixture0000000000000000006","status":"running","truncated":false}},"time":{"created":1797698796786,"ran":1797698796789,"completed":1797698796797}}');
INSERT INTO "session_part" ("message_id", "session_id", "ordinal", "type", "call_id", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000027', 'ses_fixture0000000000000000007', 0, 'text', NULL, 1797698796826, 1797698796827, '{"type":"text","text":"gen2 new done"}');
INSERT INTO "session_part" ("message_id", "session_id", "ordinal", "type", "call_id", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000028', 'ses_fixture0000000000000000006', 0, 'text', NULL, 1797698796836, 1797698796837, '{"type":"text","text":"gen2 subagent done"}');
INSERT INTO "session_part" ("message_id", "session_id", "ordinal", "type", "call_id", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000031', 'ses_fixture0000000000000000007', 0, 'text', NULL, 1797698796866, 1797698796867, '{"type":"text","text":"gen2 again done"}');
INSERT INTO "session_part" ("message_id", "session_id", "ordinal", "type", "call_id", "time_created", "time_updated", "data") VALUES ('msg_fixture0000000000000000034', 'ses_fixture0000000000000000007', 0, 'text', NULL, 1797698797487, 1797698797489, '{"type":"text","text":"gen2 again done"}');
