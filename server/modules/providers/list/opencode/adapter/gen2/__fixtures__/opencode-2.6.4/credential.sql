-- https://github.com/anomalyco/opencode/blob/v2.6.4/packages/core/src/database/migration/20260611192811_lush_chimera.ts
CREATE TABLE `credential` (
  `id` text PRIMARY KEY,
  `integration_id` text,
  `label` text NOT NULL,
  `value` text NOT NULL,
  `connector_id` text,
  `method_id` text,
  `active` integer,
  `time_created` integer NOT NULL,
  `time_updated` integer NOT NULL
);
