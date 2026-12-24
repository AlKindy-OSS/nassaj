import { describe, expect, it } from 'vitest';

import { visibleCategoriesFor } from './agentCategories';

describe('dormant MCP provider surfaces', () => {
  it('hides unproven MCP adapters while keeping the real ones', () => {
    expect(visibleCategoriesFor('opencode')).not.toContain('mcp');
    expect(visibleCategoriesFor('claude')).toContain('mcp');
    expect(visibleCategoriesFor('codex')).toContain('mcp');
  });
});
