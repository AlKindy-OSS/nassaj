/**
 * useSessionActiveModel.test.ts — T-1028 / B-249
 *
 * يُغطّي أربع سيناريوهات:
 * (أ) انحدار B-249 المباشر: العرض يتبع ردّ الخادم لا الحالة العامة عند اختلافهما.
 * (ب) التحديث التفاؤلي ثم المصالحة (setDisplayModel).
 * (ج) غياب sessionId → قيمة المنتقي العام، لا جلب.
 * (د) 404 لا ينتج قيمة مختلقة → يعرض fallbackModel.
 *
 * Run: NODE_ENV=test npx vitest run src/components/chat/hooks/useSessionActiveModel.test.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useSessionActiveModel } from './useSessionActiveModel';
import { bindPendingClaudeModel, writePendingModelStamp } from './pendingModelStamp';

// ─── Mock ────────────────────────────────────────────────────────────────────

vi.mock('../../../utils/api', () => ({
  authenticatedFetch: vi.fn(),
}));

// استيراد النسخة المُغلَّفة بعد التغليف
import { authenticatedFetch } from '../../../utils/api';
const mockFetch = authenticatedFetch as ReturnType<typeof vi.fn>;

// بناء استجابة ناجحة
function okResponse(model: string) {
  return Promise.resolve({
    ok: true,
    json: () =>
      Promise.resolve({
        success: true,
        data: {
          provider: 'claude',
          sessionId: 'session-001',
          model,
          source: 'session-override' as const,
          supported: true,
          changed: true,
        },
      }),
  });
}

// بناء استجابة 404
function notFoundResponse() {
  return Promise.resolve({
    ok: false,
    status: 404,
    json: () => Promise.resolve({ success: false, error: { code: 'SESSION_NOT_FOUND' } }),
  });
}

afterEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
});

// ─── (ج) بلا sessionId ───────────────────────────────────────────────────────

describe('(ج) بلا sessionId — يعرض fallbackModel بلا جلب', () => {
  it('يعيد fallbackModel مباشرة ولا يُنادي authenticatedFetch', () => {
    const { result } = renderHook(() =>
      useSessionActiveModel('claude', null, 'claude-sonnet-4-5'),
    );

    expect(result.current.displayModel).toBe('claude-sonnet-4-5');
    expect(result.current.isLoading).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('يتتبّع fallbackModel في الوقت الفعلي حين sessionId null', async () => {
    const { result, rerender } = renderHook(
      ({ fallback }: { fallback: string }) =>
        useSessionActiveModel('claude', null, fallback),
      { initialProps: { fallback: 'claude-sonnet-4-5' } },
    );

    expect(result.current.displayModel).toBe('claude-sonnet-4-5');

    rerender({ fallback: 'claude-opus-4-8' });
    expect(result.current.displayModel).toBe('claude-opus-4-8');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

// ─── (أ) انحدار B-249 ────────────────────────────────────────────────────────

describe('(أ) انحدار B-249 — العرض من الخادم لا من الحالة العامة', () => {
  it('يعرض النموذج المُعاد من الخادم حتى حين يختلف عن fallbackModel', async () => {
    // الخادم يعرف أن الجلسة بُدِّلت إلى claude-opus-4-8
    mockFetch.mockReturnValue(okResponse('claude-opus-4-8'));

    const { result } = renderHook(() =>
      useSessionActiveModel('claude', 'session-001', 'claude-sonnet-4-5'),
    );

    // أثناء الجلب
    expect(result.current.isLoading).toBe(true);

    // بعد الجلب: يجب أن يعرض ما قاله الخادم لا fallbackModel
    await waitFor(() => {
      expect(result.current.displayModel).toBe('claude-opus-4-8');
      expect(result.current.isLoading).toBe(false);
    });

    // تحقّق أن المسار الصحيح نودي
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/providers/claude/sessions/session-001/active-model',
      expect.objectContaining({}),
    );
  });

  it('لا يتغيّر displayModel حين يتغيّر fallbackModel بعد جلب ناجح', async () => {
    mockFetch.mockReturnValue(okResponse('claude-opus-4-8'));

    const { result, rerender } = renderHook(
      ({ fallback }: { fallback: string }) =>
        useSessionActiveModel('claude', 'session-001', fallback),
      { initialProps: { fallback: 'claude-sonnet-4-5' } },
    );

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.displayModel).toBe('claude-opus-4-8');

    // تغيير المنتقي العام — يجب ألا يُعيد كتابة displayModel
    rerender({ fallback: 'claude-haiku-3-5' });
    // لا إعادة جلب (sessionId/provider لم يتغيّرا) → displayModel يبقى من الخادم
    expect(result.current.displayModel).toBe('claude-opus-4-8');
    // لم يُنادَ fetch مرة ثانية
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

// ─── (ب) التحديث التفاؤلي والمصالحة ──────────────────────────────────────────

describe('(ب) التحديث التفاؤلي ثم المصالحة', () => {
  it('setDisplayModel يضبط القيمة فوراً (تحديث تفاؤلي)', async () => {
    mockFetch.mockReturnValue(okResponse('claude-sonnet-4-5'));

    const { result } = renderHook(() =>
      useSessionActiveModel('claude', 'session-001', 'claude-sonnet-4-5'),
    );

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.displayModel).toBe('claude-sonnet-4-5');

    // تحديث تفاؤلي فوري
    act(() => {
      result.current.setDisplayModel('claude-opus-4-8');
    });
    expect(result.current.displayModel).toBe('claude-opus-4-8');
  });

  it('setDisplayModel مرة ثانية (مصالحة مع ردّ الخادم) يضبط القيمة المؤكَّدة', async () => {
    mockFetch.mockReturnValue(okResponse('claude-sonnet-4-5'));

    const { result } = renderHook(() =>
      useSessionActiveModel('claude', 'session-001', 'claude-sonnet-4-5'),
    );

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    // تفاؤلي
    act(() => { result.current.setDisplayModel('claude-haiku-3-5'); });
    expect(result.current.displayModel).toBe('claude-haiku-3-5');

    // مصالحة: الخادم يؤكّد نفس القيمة (أو قيمة مختلفة)
    act(() => { result.current.setDisplayModel('claude-haiku-3-5'); });
    expect(result.current.displayModel).toBe('claude-haiku-3-5');
  });

  it('setDisplayModel للتراجع يعيد القيمة السابقة عند فشل POST', async () => {
    mockFetch.mockReturnValue(okResponse('claude-opus-4-8'));

    const { result } = renderHook(() =>
      useSessionActiveModel('claude', 'session-001', 'claude-sonnet-4-5'),
    );

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.displayModel).toBe('claude-opus-4-8');

    const previousModel = result.current.displayModel;

    // محاكاة: تحديث تفاؤلي ثم POST يفشل → تراجع
    act(() => { result.current.setDisplayModel('claude-haiku-3-5'); });
    expect(result.current.displayModel).toBe('claude-haiku-3-5');

    act(() => { result.current.setDisplayModel(previousModel); });
    expect(result.current.displayModel).toBe('claude-opus-4-8');
  });
});

// ─── (د) 404 لا ينتج قيمة مختلقة ────────────────────────────────────────────

describe('(د) 404 SESSION_NOT_FOUND — يعرض fallbackModel لا قيمة مختلقة', () => {
  it('عند 404: يعرض fallbackModel ولا يختلق قيمة أخرى', async () => {
    mockFetch.mockReturnValue(notFoundResponse());

    const { result } = renderHook(() =>
      useSessionActiveModel('claude', 'session-404', 'claude-sonnet-4-5'),
    );

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    // يجب أن يعرض fallback لا أي شيء آخر
    expect(result.current.displayModel).toBe('claude-sonnet-4-5');
  });

  it('عند خطأ شبكة: يعرض fallbackModel ولا يُسقط المبدّل صامتاً', async () => {
    const networkError = new Error('Failed to fetch');
    mockFetch.mockReturnValue(Promise.reject(networkError));

    const { result } = renderHook(() =>
      useSessionActiveModel('claude', 'session-001', 'claude-sonnet-4-5'),
    );

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.displayModel).toBe('claude-sonnet-4-5');
  });
});

// ─── إعادة الجلب عند تغيّر sessionId ────────────────────────────────────────

describe('إعادة الجلب عند تغيّر الجلسة', () => {
  it('يُعيد الجلب حين يتغيّر sessionId ويعرض الرقيمة الجديدة من الخادم', async () => {
    mockFetch
      .mockReturnValueOnce(okResponse('claude-opus-4-8'))
      .mockReturnValueOnce(okResponse('claude-haiku-3-5'));

    const { result, rerender } = renderHook(
      ({ sessionId }: { sessionId: string }) =>
        useSessionActiveModel('claude', sessionId, 'claude-sonnet-4-5'),
      { initialProps: { sessionId: 'session-A' } },
    );

    await waitFor(() => expect(result.current.displayModel).toBe('claude-opus-4-8'));
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // تبديل الجلسة → جلبة جديدة
    rerender({ sessionId: 'session-B' });

    await waitFor(() => expect(result.current.displayModel).toBe('claude-haiku-3-5'));
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});

// ─── B-1483: pending model stamp closes the session_created display race ────

describe('B-1483 — الطابع المعلَّق يمنع انقلاب العرض إلى default بعد session_created', () => {
  it('جلسة وُلدت لتوّها بطابع معلَّق: تعرض الطابع فوراً ولا تُنادي authenticatedFetch', async () => {
    // المستخدم اختار haiku قبل وجود جلسة (fallbackModel=haiku)، ثم أُرسلت
    // الرسالة فكتب dispatchProviderCommand الطابع المعلَّق، ثم وصل
    // session_created بمعرّف حقيقي — محاكاة الانتقال null → id.
    writePendingModelStamp('claude-haiku-4-5-20251001');

    const { result, rerender } = renderHook(
      ({ sessionId }: { sessionId: string | null }) =>
        useSessionActiveModel('claude', sessionId, 'claude-haiku-4-5-20251001'),
      { initialProps: { sessionId: null as string | null } },
    );

    expect(result.current.displayModel).toBe('claude-haiku-4-5-20251001');

    bindPendingClaudeModel('session-new-1');
    rerender({ sessionId: 'session-new-1' });

    // الطابع يُستهلك مباشرة — بلا جلب، وبلا عودةٍ إلى "default" الخادم.
    expect(result.current.displayModel).toBe('claude-haiku-4-5-20251001');
    expect(result.current.isLoading).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('بلا طابع معلَّق (فتح جلسة قائمة مباشرة): يسلك المسار الطبيعي بالجلب', async () => {
    // لا شيء كُتب في sessionStorage لهذا التبويب — مطابقٌ لفتح جلسة قديمة من
    // الرابط مباشرة لا لإرسال جديد من هذا التبويب.
    mockFetch.mockReturnValue(okResponse('claude-opus-4-8'));

    const { result } = renderHook(() =>
      useSessionActiveModel('claude', 'session-existing', 'claude-haiku-4-5-20251001'),
    );

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.displayModel).toBe('claude-opus-4-8');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('الطابع يُستهلك مرّة واحدة: جلسة تالية بلا طابع تعود للجلب الطبيعي', async () => {
    writePendingModelStamp('claude-haiku-4-5-20251001');
    mockFetch.mockReturnValue(okResponse('claude-opus-4-8'));

    const { result, rerender } = renderHook(
      ({ sessionId }: { sessionId: string | null }) =>
        useSessionActiveModel('claude', sessionId, 'claude-haiku-4-5-20251001'),
      { initialProps: { sessionId: null as string | null } },
    );

    bindPendingClaudeModel('session-new-1');
    rerender({ sessionId: 'session-new-1' });
    expect(result.current.displayModel).toBe('claude-haiku-4-5-20251001');
    expect(mockFetch).not.toHaveBeenCalled();

    // تبديل إلى جلسة أخرى قائمة بلا طابع جديد → يجب أن يُجلب من الخادم كالمعتاد.
    rerender({ sessionId: 'session-existing-2' });
    await waitFor(() => expect(result.current.displayModel).toBe('claude-opus-4-8'));
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

// ─── T-2274: an agy chat is born under a temporary `agy_…` id ───────────────

describe('T-2274 — the pending stamp of a first Antigravity send', () => {
  const open = (provider: string, sessionId: string) => {
    const { result, rerender } = renderHook(
      (props: { provider: string; sessionId: string | null }) =>
        useSessionActiveModel(props.provider, props.sessionId, 'fallback'),
      { initialProps: { provider, sessionId: null as string | null } },
    );
    rerender({ provider, sessionId });
    return result;
  };

  it('keeps the pending Claude model out of an unrelated saved chat', async () => {
    writePendingModelStamp('next-claude');
    mockFetch.mockReturnValue(okResponse('saved-claude'));
    const saved = open('claude', 'old');
    await waitFor(() => expect(saved.current.displayModel).toBe('saved-claude'));
    bindPendingClaudeModel('created');
    expect(open('claude', 'created').current.displayModel).toBe('next-claude');
  });

  it.each(['codex', 'glm', 'unknown'])('keeps the bound Claude pick when %s opens the same session id', async provider => {
    writePendingModelStamp('next-claude');
    bindPendingClaudeModel('created');
    mockFetch.mockReturnValue(okResponse('stored'));
    const other = open(provider, 'created');
    await waitFor(() => expect(other.current.displayModel).toBe('stored'));
    expect(open('claude', 'created').current.displayModel).toBe('next-claude');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each(['antigravity', 'claude'])('is not read by a saved %s chat, which asks the server', async provider => {
    writePendingModelStamp('sent-low', 'antigravity');
    mockFetch.mockReturnValue(okResponse('stored-high'));
    const saved = open(provider, 'b1c2d3e4-saved');
    await waitFor(() => expect(saved.current.displayModel).toBe('stored-high'));
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // It is still there for the chat it was written for.
    expect(open('antigravity', 'agy_1766500000000_a1b2c3d4').current.displayModel).toBe('sent-low');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe('DSH cloud selection for the open chat', () => {
  const agentResponse = (data: unknown) => ({ ok: true, json: async () => ({ success: true, data }) });
  const cloud = { harness: 'dsh', engine: null };
  const flash = 'deepseek-v4-flash';

  it.each([{ harness: 'dsh' }, { harness: 'codex', engine: null }, { harness: null, engine: null },
    { ...cloud, engine: 'local' }, { ...cloud, engine: 'kimi' }, { ...cloud, engine: '' }])(
    'does not enable a switch for an unverified or pinned chat %j', async data => {
      mockFetch.mockResolvedValueOnce(agentResponse(data));
      const { result } = renderHook(() => useSessionActiveModel('dsh', 'a', flash, 1));
      await waitFor(() => expect(result.current.isLoading).toBe(false));
      expect(result.current.dshSession).toBeNull();
    },
  );

  it('requires an owner and rejects cross-provider, local, and arbitrary model picks', async () => {
    mockFetch.mockResolvedValueOnce(agentResponse(cloud));
    const { result, rerender } = renderHook(({ owner }: { owner: number | null }) =>
      useSessionActiveModel('dsh', 'a', flash, owner), { initialProps: { owner: null as number | null } });
    expect(result.current.dshSession).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
    rerender({ owner: 1 });
    await waitFor(() => expect(result.current.dshSession).toBeTruthy());
    const session = result.current.dshSession!;
    await expect(session.select('gpt-5')).rejects.toThrow();
    await expect(session.select('nassaj_local_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/m')).rejects.toThrow();
    await expect(session.select('deepseek-v4-pro', 'local')).rejects.toThrow();
    expect(result.current.displayModel).toBe(flash);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][0]).toBe('/api/sessions/a/agents');
    rerender({ owner: null });
    expect(result.current.dshSession).toBeNull();
  });

  it('cannot replay a prior choice into a newly open chat or retain it after reopening', async () => {
    mockFetch.mockResolvedValue(agentResponse(cloud));
    const { result, rerender } = renderHook((sid: string) => useSessionActiveModel('dsh', sid, flash, 1),
      { initialProps: 'a' });
    await waitFor(() => expect(result.current.dshSession?.sessionId).toBe('a'));
    const previous = result.current.dshSession!;
    await act(async () => { await previous.select('deepseek-v4-pro'); });
    expect(result.current.displayModel).toBe('deepseek-v4-pro');
    const oldSelect = result.current.dshSession!.select;
    rerender('b');
    expect(result.current.dshSession).toBeNull();
    await waitFor(() => expect(result.current.dshSession?.sessionId).toBe('b'));
    await act(async () => { await oldSelect('deepseek-v4-pro'); });
    expect(result.current.displayModel).toBe(flash);
    rerender('a');
    await waitFor(() => expect(result.current.dshSession?.sessionId).toBe('a'));
    expect(result.current.displayModel).toBe(flash);
  });

  it('drops the pick on a session change and ignores a late reply', async () => {
    let resolveFirst!: (value: unknown) => void;
    mockFetch.mockReturnValueOnce(new Promise(resolve => { resolveFirst = resolve; }))
      .mockResolvedValueOnce(agentResponse({ ...cloud, engine: 'local' }));
    const { result, rerender } = renderHook((sid: string) => useSessionActiveModel('dsh', sid, flash, 1),
      { initialProps: 'cloud' });
    rerender('local');
    await act(async () => resolveFirst(agentResponse(cloud)));
    expect(result.current.dshSession).toBeNull();
  });
});
