/**
 * B-208 (بند 8 — فيتو صدق العرض) — اختبار مكوّن على `AgentStatusCard`.
 *
 * القاعدة المفروضة: ما لا يمكن استعادته من القرص لا يُعرض مُلفَّقاً.
 *  - عدّاد الاستدعاءات والأداة الجارية يأتيان من `childTools` وحدها؛ وكيل ما
 *    يزال يعمل بعد تحديث الصفحة لا يملك أياً منهما (صفر صفوف `parentToolUseId`
 *    في transcripts حيّة) ⇒ يُخفى الحقلان بدل عرض «0».
 *  - المؤقّت المنقضي بلا مرساة حقيقية (`runStartedAt = null`، يقع آخر صفّ
 *    مستخدم خارج نافذة الجلب) كان يبدأ من الآن فيعرض «0s» لتشغيل عمره دقائق
 *    ⇒ يُخفى حتى تُحلّ المرساة.
 *
 * ⚠️ قاعدة كتابة إلزامية في هذا الملف: **لا يُمرَّر عنصر DOM إلى `node:assert`.**
 * النسخة الأولى كتبت `assert.equal(container.querySelector(...), null)`؛ وحين
 * فشلت (البطاقة كانت ما تزال تعرض الشارة) حاول `node:assert` بناء رسالة الفرق
 * باستنطاق عنصر jsdom بعمق ومع الـgetters، فمات عامل vitest كلّه
 * (`Worker exited unexpectedly`) ولم يُنفَّذ أيٌّ من الاختبارات الخمسة — عطلٌ
 * يتنكّر في هيئة «الاختبارات لا تعمل». تُقارَن هنا قيم أوّلية فقط
 * (‏boolean/string/number) كي يُبلِّغ الفشلُ عن نفسه بدل أن يقتل المُشغِّل.
 *
 * RUNNER: vitest (`npm run test:client`) — jsdom.
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const assert = {
  equal: (actual: unknown, expected: unknown, message?: string) =>
    expect(actual, message).toBe(expected),
  deepEqual: (actual: unknown, expected: unknown, message?: string) =>
    expect(actual, message).toEqual(expected),
};

const translationLanguage = vi.hoisted(() => ({ value: 'en' }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    // نُعيد `defaultValue` بعد استبدال المتغيّرات كي يكون النصّ المعروض واقعياً.
    t: (key: string, opts?: Record<string, unknown>) => {
      const template = (opts?.defaultValue as string) ?? key;
      return template.replace(/\{\{(\w+)\}\}/g, (_m, name) => String(opts?.[name] ?? ''));
    },
    i18n: { get language() { return translationLanguage.value; } },
  }),
}));

import type { RunAgent } from '../../hooks/useRunProgress';

import AgentStatusCard from './AgentStatusCard';

// `globals: false` في vite.config.js ⇒ لا تنظيف تلقائي بين الحالات؛ بدونه
// تتراكم أشجار DOM من حالات سابقة وتُلوّث استعلامات `screen`.
afterEach(() => {
  translationLanguage.value = 'en';
  cleanup();
  localStorage.clear();
});

function agent(overrides: Partial<RunAgent>): RunAgent {
  return {
    id: 'toolu_1',
    type: 'frontend-dev',
    description: 'إصلاح البطاقة',
    status: 'running',
    callCount: 0,
    startedAt: Date.now(),
    ...overrides,
  };
}

function renderCard(props: {
  agents: RunAgent[];
  runStartedAt?: number | null;
}) {
  return render(
    <AgentStatusCard
      agents={props.agents}
      status={{ text: 'Working', can_interrupt: true }}
      onAbort={() => {}}
      isLoading
      provider="claude"
      runStartedAt={props.runStartedAt ?? null}
      progress={null}
    />,
  );
}

/** عنوان شارة العدّاد إن وُجدت — نصّاً لا عقدةً (انظر قاعدة الملف أعلاه). */
function callsBadgeText(container: HTMLElement): string | null {
  const badge = container.querySelector('[title*="tool calls"]');
  return badge ? (badge.textContent ?? '').trim() : null;
}

describe('عدّاد الاستدعاءات', () => {
  it('يعرض اسم الوكيل والنموذج والجهد والأدوات الحية في تفاصيل الصف', () => {
    const { container } = renderCard({
      agents: [agent({
        agentName: 'backend-dev',
        model: 'gpt-6-luna',
        modelInherited: true,
        effort: 'high',
        tools: [{ name: 'Read', status: 'done' }, { name: 'Bash', status: 'running' }],
      })],
    });

    assert.equal((container.textContent ?? '').includes('backend-dev'), true);
    assert.equal((container.textContent ?? '').includes('gpt-6-luna'), true);
    assert.equal((container.textContent ?? '').includes('high'), true);
    const row = screen.getByLabelText('backend-dev — Running');
    assert.equal(row.getAttribute('aria-expanded'), 'false');
    fireEvent.click(row);
    assert.equal(row.getAttribute('aria-expanded'), 'true');
    assert.equal((container.textContent ?? '').includes('Read'), true);
    assert.equal((container.textContent ?? '').includes('Bash'), true);
  });

  it('يعرض شرطة للحقول المجهولة ولا يخترع اسماً أو نموذجاً أو جهداً', () => {
    const { container } = renderCard({ agents: [agent({ type: '', description: '' })] });

    const chips = [...container.querySelectorAll('bdi')].map((node) => node.textContent?.trim());
    assert.deepEqual(chips.slice(0, 3), ['—', '—', '—']);
  });

  it('يعرض وصف المهمة بجانب اسم الدور', () => {
    const { container } = renderCard({
      agents: [agent({
        agentName: undefined, type: 'backend-dev', description: 'Inspect the logs',
      })],
    });

    assert.equal((container.textContent ?? '').includes('backend-dev'), true);
    assert.equal((container.textContent ?? '').includes('Inspect the logs'), true);
  });

  it('does not label an unresolved model as inherited', () => {
    const { container } = renderCard({
      agents: [agent({ model: undefined, description: 'Inspect the logs' })],
    });

    assert.equal((container.textContent ?? '').includes('inherited'), false);
    assert.equal((container.textContent ?? '').includes('Inspect the logs'), true);
  });

  it('وكيل حيّ بعد تحديث الصفحة (callCount = 0) ⇒ لا شارة عدّاد ولا «0»', () => {
    const { container } = renderCard({ agents: [agent({ callCount: 0 })] });

    assert.equal(
      screen.getAllByText(/frontend-dev/).length,
      1,
      'صفّ الوكيل نفسه يجب أن يظهر',
    );
    assert.equal(
      callsBadgeText(container),
      null,
      'ظهرت شارة عدّاد لقيمة غير معروفة',
    );
    assert.equal(
      /(^|\D)0(\D|$)/.test(container.textContent ?? ''),
      false,
      `ظهر صفر ملفَّق في نصّ البطاقة: ${container.textContent}`,
    );
  });

  it('عدّاد معروف (> 0) يُعرض كما هو', () => {
    const { container } = renderCard({ agents: [agent({ callCount: 63 })] });

    assert.equal(callsBadgeText(container), '63');
  });

  it('«الأداة الجارية» لا تُعرض لوكيل بلا childTools', () => {
    const { container } = renderCard({ agents: [agent({ callCount: 0, currentTool: undefined })] });

    assert.equal((container.textContent ?? '').includes('now'), false);
  });
});

describe('المؤقّت المنقضي', () => {
  it('بلا مرساة تشغيل (runStartedAt = null) ⇒ لا مؤقّت (لا عدّ من صفر)', () => {
    const { container } = renderCard({ agents: [agent({})], runStartedAt: null });

    assert.equal(
      /\b\d+s\b/.test(container.textContent ?? ''),
      false,
      `عُرض مؤقّت من صفر رغم غياب المرساة: ${container.textContent}`,
    );
    // زرّ الإيقاف يبقى — إخفاء المؤقّت لا يمسّ التحكّم.
    assert.equal(screen.getAllByText('STOP').length, 1);
  });

  it('يعرض تسمية الإيقاف العربية في واجهة عربية', () => {
    translationLanguage.value = 'ar';
    renderCard({ agents: [agent({})], runStartedAt: null });
    assert.equal(screen.getAllByText('إيقاف').length, 1);
  });

  it('مع مرساة حقيقية ⇒ المؤقّت يعرض القيمة الفعلية لا صفراً', () => {
    const { container } = renderCard({
      agents: [agent({})],
      runStartedAt: Date.now() - 125_000, // ‏2m 5s
    });

    assert.equal(
      /2m\s*5\.0s/.test(container.textContent ?? ''),
      true,
      `المؤقّت لم يستأنف من القيمة الحقيقية: ${container.textContent}`,
    );
  });

  it('يظهر في البطاقة الموحّدة حتى عند تعذّر الإيقاف ولا يُحجب في العرض الضيق', () => {
    const { container } = render(
      <AgentStatusCard
        agents={[agent({})]}
        status={{ text: 'Working', can_interrupt: false }}
        onAbort={() => {}}
        isLoading
        provider="claude"
        runStartedAt={Date.now() - 5_000}
        progress={null}
      />,
    );

    const timer = container.querySelector('[data-testid="current-run-elapsed"]');
    assert.equal(timer?.textContent, '5.0s');
    assert.equal(timer?.className.includes('hidden'), false);
    assert.equal((container.textContent ?? '').includes('STOP'), false);
  });

  it('يظهر في ClaudeStatus مستقلاً عن زر الإيقاف', () => {
    const { container } = render(
      <AgentStatusCard
        agents={[]}
        status={{ text: 'Working', can_interrupt: false }}
        onAbort={() => {}}
        isLoading
        provider="claude"
        runStartedAt={Date.now() - 7_000}
        progress={null}
      />,
    );

    const timer = container.querySelector('[data-testid="current-run-elapsed"]');
    assert.equal(timer?.textContent, '7.0s');
    assert.equal(timer?.className.includes('hidden'), false);
    assert.equal((container.textContent ?? '').includes('STOP'), false);
  });

  it('يعرض وحدات الساعة في ClaudeStatus بدل تجميع المدة في دقائق', () => {
    const { container } = render(
      <AgentStatusCard
        agents={[]}
        status={{ text: 'Working', can_interrupt: true }}
        onAbort={() => {}}
        isLoading
        provider="claude"
        runStartedAt={Date.now() - 3_780_000}
        progress={null}
      />,
    );

    assert.equal(
      container.querySelector('[data-testid="current-run-elapsed"]')?.textContent,
      '1h 3m 0.0s',
    );
  });

  it('يعرض وحدات اليوم في البطاقة الموحّدة', () => {
    const { container } = renderCard({
      agents: [agent({})],
      runStartedAt: Date.now() - 93_784_000,
    });

    assert.equal(
      container.querySelector('[data-testid="current-run-elapsed"]')?.textContent,
      '1d 2h 3m 4.0s',
    );
  });

  it('يستخدم وحدات عربية عندما تكون لغة الواجهة عربية', () => {
    translationLanguage.value = 'ar-SA';
    const { container } = renderCard({
      agents: [agent({})],
      runStartedAt: Date.now() - 3_780_000,
    });

    assert.equal(
      container.querySelector('[data-testid="current-run-elapsed"]')?.textContent,
      '1س 3د 0.0ث',
    );
  });
});

// ── عنوان الورشة الخلفية: لا يدّعي حياةً لم يشهد بها الخادم ──────────────────
//
// العطل: `backgroundOnly` كان يطبع نصّاً ثابتاً «Background workflow running»
// لأيّ ورشة تُعرض صفوفها. لكن `useWorkflowStripAgents` يُظهر `unknown` و`frozen`
// أيضاً (SURFACED_STATUSES) — فورشة رفض الخادم صراحةً الشهادةَ بحياتها، وأخرى
// موقوفة بـSIGSTOP، كلتاهما كانتا تُقرآن «تعمل». الحكم الصادق كان موجوداً في
// المتجر طوال الوقت ولم يكن موصولاً بالمكوّن.
//
// المُحاكي أعلاه يُرجع `defaultValue` أو المفتاح؛ ونداء الحالة يُمرَّر بلا
// defaultValue عمداً، فالمعروض هو المفتاح نفسه — وهو ما يُقاس هنا، مع التحقّق
// من الحزمة الحقيقية أن ذلك المفتاح لا يترجم إلى كلمة «running».
describe('عنوان الورشة الخلفية', () => {
  const backgroundRow = agent({ id: 'wf_10000000-demo:a1', type: '10000000 · #1' });

  function renderBackgroundCard(workflowStatus: unknown) {
    return render(
      <AgentStatusCard
        agents={[]}
        workflowAgents={[backgroundRow]}
        workflowStatus={workflowStatus as never}
        status={null}
        isLoading={false}
        provider="claude"
        runStartedAt={null}
        progress={null}
      />,
    );
  }

  it('ورشة حيويتها غير مثبتة ⇒ لا تُطبع كلمة running', () => {
    const { container } = renderBackgroundCard({
      state: 'unknown',
      labelKey: 'workflowStatus.unknown',
      hintKey: 'workflowStatus.unknownHint',
      pulse: false,
      progress: null,
    });

    const text = container.textContent ?? '';
    assert.equal(
      text.includes('Background workflow running'),
      false,
      `البطاقة ما تزال تدّعي التشغيل: ${text}`,
    );
    assert.equal(text.includes('workflowStatus.unknown'), true, text);
  });

  it('ورشة مُجمَّدة ⇒ عنوانها مفتاح التجميد لا التشغيل', () => {
    const { container } = renderBackgroundCard({
      state: 'frozen',
      labelKey: 'workflowStatus.frozen',
      hintKey: 'workflowStatus.frozenHint',
      pulse: false,
      progress: null,
    });

    const text = container.textContent ?? '';
    assert.equal(text.includes('workflowStatus.frozen'), true, text);
    assert.equal(text.includes('Background workflow running'), false, text);
  });

  it('بلا واصف (مستدعٍ غير موصول) ⇒ يعود للنصّ القديم بدل الفراغ', () => {
    const { container } = renderBackgroundCard(null);

    assert.equal(
      (container.textContent ?? '').includes('Background workflow running'),
      true,
    );
  });

  it('كل الوكلاء صامتون ⇒ الملخّص لا يقول «running» بصفر', () => {
    // العطل الذي بقي بعد إصلاح العنوان: شريحة الملخّص كانت «{{running}}/{{total}}
    // running» بلا شرط، فبطاقةٌ عنوانها «حيوية غير معروفة» ظلّت تحمل بجانبه
    // «0/3 running». صفرٌ يُتبع بكلمة «يعمل» ما يزال إطاراً يدّعي التشغيل.
    const { container } = render(
      <AgentStatusCard
        agents={[]}
        workflowAgents={[
          agent({ id: 'w:1', type: '3f7bacaf · #1', status: 'done' }),
          agent({ id: 'w:2', type: '3f7bacaf · #2', status: 'stale' as never }),
          agent({ id: 'w:3', type: '3f7bacaf · #3', status: 'stale' as never }),
        ]}
        workflowStatus={{
          state: 'unknown',
          labelKey: 'workflowStatus.unknown',
          hintKey: 'workflowStatus.unknownHint',
          pulse: false,
          progress: null,
        } as never}
        status={null}
        isLoading={false}
        provider="claude"
        runStartedAt={null}
        progress={null}
      />,
    );

    const text = container.textContent ?? '';
    assert.equal(/0\/3 running/.test(text), false, `الملخّص ما يزال يقول running: ${text}`);
    assert.equal(text.includes('1 succeeded'), true, text);
    assert.equal(/\d\/\d/.test(text.replace(/#\d+/g, '').replace(/[0-9a-f]{8}/g, '')), false, 'صيغة x/N يجب ألّا تظهر');
  });

  it('الحزمة الحقيقية: مفتاح unknown لا يترجم إلى «running»', async () => {
    // الحارس الذي يمنع إصلاحاً شكلياً: لو صار `workflowStatus.unknown` يوماً
    // يقرأ «running» في العربية أو الإنجليزية، عاد الكذب من باب الترجمة.
    const en = (await import('../../../../i18n/locales/en/common.json')).default;
    const label = en.workflowStatus?.unknown ?? '';
    assert.equal(label.length > 0, true, 'المفتاح مفقود من الحزمة الإنجليزية');
    assert.equal(/running/i.test(label), false, `الترجمة تدّعي التشغيل: ${label}`);
  });
});

// ── T-1744: طيّ/توسيع البطاقة عبر النقر على صف الرأس ─────────────────────────
describe('تبديل الطيّ بالنقر على صف الرأس (T-1744)', () => {
  function renderToggleCard(onAbortMock = vi.fn()) {
    return render(
      <AgentStatusCard
        agents={[agent({})]}
        status={{ text: 'Working', can_interrupt: true }}
        onAbort={onAbortMock}
        isLoading
        provider="claude"
        runStartedAt={null}
        progress={null}
      />,
    );
  }

  it('النقر على صف الرأس يُطوي صفوف الوكلاء ثم يوسّعها مرة أخرى', () => {
    const { container } = renderToggleCard();

    // البطاقة موسَّعة في البداية — صفوف الوكلاء ظاهرة.
    assert.equal(
      container.querySelector('.border-t') !== null,
      true,
      'البطاقة يجب أن تكون موسَّعة في البداية',
    );

    // النقر على نصّ الحالة (Working) داخل صف الرأس.
    const statusText = screen.getByText(/Working/);
    fireEvent.click(statusText);

    // البطاقة الآن مطويّة — صفوف الوكلاء مخفيّة.
    assert.equal(
      container.querySelector('.border-t') !== null,
      false,
      'يجب أن تُطوى البطاقة بعد النقر',
    );

    // نقرة ثانية تُعيد التوسيع.
    fireEvent.click(statusText);
    assert.equal(
      container.querySelector('.border-t') !== null,
      true,
      'يجب أن تعود البطاقة موسَّعة',
    );
  });

  it('النقر على زر STOP يُستدعى onAbort ولا يُطوي البطاقة', () => {
    const onAbortMock = vi.fn();
    const { container } = renderToggleCard(onAbortMock);

    // نجد زرّ STOP بالـaria-label أو نجده من خلال النصّ المرئي.
    // الـspan المحتوي على «STOP» ليس هو الزرّ — نصعد إلى أقرب button.
    const stopSpan = container.querySelector('span.hidden.sm\\:inline');
    const stopBtn = stopSpan?.closest('button') as HTMLButtonElement | null;
    assert.equal(stopBtn !== null, true, 'زرّ STOP يجب أن يوجد');
    fireEvent.click(stopBtn!);

    // onAbort استُدعي.
    assert.equal(onAbortMock.mock.calls.length, 1, 'onAbort يجب أن يُستدعى مرة واحدة');

    // البطاقة ما تزال موسَّعة.
    assert.equal(
      container.querySelector('.border-t') !== null,
      true,
      'النقر على STOP يجب ألّا يُطوي البطاقة',
    );
  });

  it('النقر على زر chevron يُطوي مرة واحدة فقط (لا toggle مزدوج)', () => {
    const { container } = renderToggleCard();

    const chevronBtn = screen.getByLabelText('Collapse agent activity');
    fireEvent.click(chevronBtn);

    // مطويّة مرة واحدة — لو كانت مزدوجة لعادت موسَّعة.
    assert.equal(
      container.querySelector('.border-t') !== null,
      false,
      'chevron يجب أن يُطوي البطاقة مرة واحدة فقط',
    );
  });
});

// ── إخفاء الوكلاء المكتملين (افتراضي: مخفيّون) ───────────────────────────────
describe('إخفاء الوكلاء المكتملين', () => {
  function renderMixedCard() {
    return render(
      <AgentStatusCard
        agents={[
          agent({ id: 'a1', type: 'running-agent', status: 'running' }),
          agent({ id: 'a2', type: 'done-agent', status: 'done' }),
          agent({ id: 'a3', type: 'stale-agent', status: 'stale' as never }),
        ]}
        status={{ text: 'Working', can_interrupt: true }}
        onAbort={() => {}}
        isLoading
        provider="claude"
        runStartedAt={null}
        progress={null}
      />,
    );
  }

  it('افتراضياً: الوكيل المكتمل مخفي، والجاري وبلا الإشارة ظاهران', () => {
    const { container } = renderMixedCard();
    const text = container.textContent ?? '';

    assert.equal(text.includes('running-agent'), true, 'الوكيل الجاري يجب أن يظهر');
    assert.equal(text.includes('stale-agent'), true, 'وكيل بلا إشارة يجب ألّا يُخفى');
    assert.equal(text.includes('done-agent'), false, 'الوكيل المكتمل يجب أن يُخفى افتراضياً');
  });

  it('زرّ «إظهار المكتمل» يُظهر الصفّ المخفي ويتحوّل نصّه', () => {
    const { container } = renderMixedCard();

    const showBtn = screen.getByLabelText('Show completed agents');
    fireEvent.click(showBtn);

    assert.equal((container.textContent ?? '').includes('done-agent'), true);
    assert.equal(screen.queryByLabelText('Hide completed agents') !== null, true);
  });

  it('التفضيل يُستعاد من localStorage عند إعادة التركيب', () => {
    const { unmount } = renderMixedCard();
    const showBtn = screen.getByLabelText('Show completed agents');
    fireEvent.click(showBtn);
    unmount();

    const { container } = renderMixedCard();
    assert.equal(
      (container.textContent ?? '').includes('done-agent'),
      true,
      'التفضيل المحفوظ (إظهار) يجب أن يُستعاد',
    );
  });

  it('كل الوكلاء مكتملون ومخفيّون ⇒ ملخّص سطر واحد بدل قائمة فارغة', () => {
    const { container } = render(
      <AgentStatusCard
        agents={[
          agent({ id: 'a1', type: 'agent-one', status: 'done' }),
          agent({ id: 'a2', type: 'agent-two', status: 'done' }),
        ]}
        status={{ text: 'Working', can_interrupt: true }}
        onAbort={() => {}}
        isLoading
        provider="claude"
        runStartedAt={null}
        progress={null}
      />,
    );

    const text = container.textContent ?? '';
    assert.equal(text.includes('2 completed'), true, `الملخّص لم يظهر: ${text}`);
    assert.equal(text.includes('agent-one'), false);
  });

  it('لا يوجد وكيل مكتمل ⇒ زرّ التبديل لا يُعرض إطلاقاً', () => {
    render(
      <AgentStatusCard
        agents={[agent({ id: 'a1', type: 'running-only', status: 'running' })]}
        status={{ text: 'Working', can_interrupt: true }}
        onAbort={() => {}}
        isLoading
        provider="claude"
        runStartedAt={null}
        progress={null}
      />,
    );

    assert.equal(screen.queryByLabelText('Hide completed agents'), null);
    assert.equal(screen.queryByLabelText('Show completed agents'), null);
  });
});

// ── مؤشّر الوكلاء الموحّد (بدل شارتين بصيغة x/N) ─────────────────────────────
describe('مؤشّر الوكلاء الموحّد', () => {
  function renderCounts(statuses: string[]) {
    return render(
      <AgentStatusCard
        agents={statuses.map((status, i) =>
          agent({ id: `c${i}`, type: `t${i}`, status: status as never }),
        )}
        status={{ text: 'Working', can_interrupt: true }}
        onAbort={() => {}}
        isLoading
        provider="claude"
        runStartedAt={null}
        progress={null}
      />,
    );
  }

  it('ناجح + جارٍ ⇒ شارة واحدة «2 succeeded · 1 running» بلا صيغة x/N', () => {
    const { container } = renderCounts(['done', 'done', 'running']);
    const chip = screen.getByTestId('agent-counts-chip').textContent ?? '';
    assert.equal(chip, '2 succeeded · 1 running');
    assert.equal(/\d\/\d/.test(container.textContent ?? ''), false);
    assert.equal(screen.queryByLabelText('Show completed agents') !== null, true);
  });

  it('ناجح فقط (لا جارٍ) ⇒ «2 succeeded» وحدها', () => {
    renderCounts(['done', 'done']);
    assert.equal(screen.getByTestId('agent-counts-chip').textContent, '2 succeeded');
  });

  it('جارٍ فقط ⇒ نصّ «1 running» بلا زرّ تبديل', () => {
    const { container } = renderCounts(['running']);
    assert.equal((container.textContent ?? '').includes('1 running'), true);
    assert.equal(screen.queryByTestId('agent-counts-chip'), null);
  });
});

describe('تصريف نصوص المؤشّر العربية', () => {
  it('الصيغ المفردة والمثنى والجمع تُحلّ من chat.json', async () => {
    const i18next = (await import('i18next')).default;
    const ar = (await import('../../../../i18n/locales/ar/chat.json')).default;
    const inst = i18next.createInstance();
    await inst.init({ lng: 'ar', resources: { ar: { chat: ar } }, ns: ['chat'], defaultNS: 'chat' });
    const f = (k: string, count: number) =>
      inst.t(`agentActivity.${k}`, { count, n: String(count) });
    assert.equal(f('agentsCompleted', 1), 'ناجح');
    assert.equal(f('agentsCompleted', 2), 'ناجحان');
    assert.equal(f('agentsCompleted', 3), '3 ناجحون');
    assert.equal(f('agentsCompleted', 11), '11 ناجحاً');
    assert.equal(f('agentsFailed', 1), 'فاشل');
    assert.equal(f('agentsFailed', 2), 'فاشلان');
    assert.equal(f('agentsStopped', 3), '3 موقوفون');
    assert.equal(f('agentsUnknown', 1), 'واحد بلا إشارة انتهاء');
    assert.equal(f('agentsRunning', 1), 'يعمل');
    assert.equal(f('agentsRunning', 2), 'يعملان');
    assert.equal(f('agentsRunning', 5), '5 يعملون');
    assert.equal(f('agentsRunning', 11), '11 يعمل');
  });
});

// ── P0: نتائج الوكلاء — الفشل والإيقاف والمجهول لا تُعرض نجاحاً ───────────────
describe('نتيجة الوكيل (agent-progress P0)', () => {
  function renderOutcomes(rows: Array<Partial<RunAgent>>) {
    localStorage.setItem('nassaj:agentStatusCard:hideCompleted', '0');
    return render(
      <AgentStatusCard
        agents={rows.map((row, i) => agent({ id: `o${i}`, type: `t${i}`, ...row }))}
        status={{ text: 'Working', can_interrupt: true }}
        onAbort={() => {}}
        isLoading
        provider="claude"
        runStartedAt={null}
        progress={null}
      />,
    );
  }

  it('(f) صفّ فاشل: لا علامة صحّ ولا 100% ونصّ «Failed» صريح', () => {
    const { container } = renderOutcomes([{ status: 'done', outcome: 'failed', progress: { percent: 100 } as never }]);
    assert.equal(container.querySelectorAll('[data-testid="agent-mark-success"]').length, 0);
    assert.equal(container.querySelectorAll('[data-testid="agent-mark-failed"]').length, 1);
    assert.equal(container.querySelectorAll('[data-testid="agent-percent"]').length, 0);
    assert.equal((container.textContent ?? '').includes('100'), false);
    assert.equal(screen.getByTestId('agent-outcome-badge').textContent, 'Failed');
  });

  it('صفّ ناجح وحده يحمل علامة الصحّ و100%', () => {
    const { container } = renderOutcomes([{ status: 'done', outcome: 'completed' }]);
    assert.equal(container.querySelectorAll('[data-testid="agent-mark-success"]').length, 1);
    assert.equal(screen.getByTestId('agent-percent').textContent?.includes('100'), true);
  });

  it('موقوف بأمر المالك ومجهول النهاية: علامة ونصّ مميّزان مع سبب في التلميح', () => {
    const { container } = renderOutcomes([
      { status: 'done', outcome: 'stopped', outcomeCause: 'owner' },
      { status: 'done', outcome: 'unknown', outcomeCause: 'process-exit' },
      { status: 'done', outcome: 'stopped' },
    ]);
    const badges = screen.getAllByTestId('agent-outcome-badge').map((badge) => badge.textContent);
    assert.deepEqual(badges, ['Stopped by owner', 'No end signal', 'Stopped']);
    const titles = screen.getAllByTestId('agent-outcome-badge').map((badge) => badge.getAttribute('title'));
    assert.equal(titles[1], 'Its process ended without reporting how this subagent finished.');
    const unknownRow = container.querySelector('[data-testid="agent-mark-unknown"]')!.closest('button')!;
    assert.equal(unknownRow.getAttribute('aria-label')?.includes('Its process ended without reporting'), true,
      'the inferred cause reaches keyboard users, not only a hover title');
    assert.equal(container.querySelectorAll('[data-testid="agent-mark-stopped"]').length, 2);
    assert.equal(container.querySelectorAll('[data-testid="agent-mark-unknown"]').length, 1);
    assert.equal(container.querySelectorAll('[data-testid="agent-mark-success"]').length, 0);
  });

  it('المؤشّر الموحّد يفصّل النتائج ولا يعدّ الفاشل ناجحاً', () => {
    renderOutcomes([
      { status: 'done', outcome: 'completed' },
      { status: 'done', outcome: 'failed' },
      { status: 'done', outcome: 'unknown', outcomeCause: 'timeout' },
      { status: 'running' },
    ]);
    assert.equal(screen.getByTestId('agent-counts-chip').textContent,
      '1 succeeded · 1 failed · 1 no end signal · 1 running');
  });

  it('بلا ناجح: النصّ يذكر الفاشل بلا زرّ إخفاء المكتمل، والفاشل لا يُخفى', () => {
    localStorage.setItem('nassaj:agentStatusCard:hideCompleted', '1');
    const { container } = render(
      <AgentStatusCard
        agents={[agent({ id: 'f1', type: 'failed-agent', status: 'done', outcome: 'failed' })]}
        status={{ text: 'Working', can_interrupt: true }}
        onAbort={() => {}}
        isLoading
        provider="claude"
        runStartedAt={null}
        progress={null}
      />,
    );
    assert.equal(screen.getByTestId('agent-counts-text').textContent, '1 failed');
    assert.equal(screen.queryByTestId('agent-counts-chip'), null);
    assert.equal((container.textContent ?? '').includes('failed-agent'), true);
  });
});

describe.each([false, true])('مؤقت التشغيل المجمّد (وكلاء: %s)', (withAgents) => {
  it('يستعيد المدة من بداية التشغيل ثم يثبتها حتى الاستئناف', () => {
    vi.useFakeTimers();
    try {
      const start = Date.now() - 90_000;
      const props = { agents: withAgents ? [agent({})] : [], isLoading: true, frozen: true, status: null };
      const { rerender } = render(<AgentStatusCard {...props} runStartedAt={start} />);
      const elapsed = () => screen.getByTestId('current-run-elapsed').textContent;
      expect(elapsed()).toBe('1m 30.0s');
      vi.advanceTimersByTime(30_000);
      rerender(<AgentStatusCard {...props} runStartedAt={start - 1000} />);
      expect(elapsed()).toBe('1m 30.0s');
      rerender(<AgentStatusCard {...props} frozen={false} runStartedAt={start} />);
      expect(elapsed()).toBe('2m 0.0s');
    } finally {
      vi.useRealTimers();
    }
  });

  it('يخفي الوقت حتى تصل بداية موثوقة ولو أثناء التجميد', () => {
    const props = { agents: withAgents ? [agent({})] : [], isLoading: true, frozen: true, status: null };
    const { rerender } = render(<AgentStatusCard {...props} runStartedAt={null} />);
    expect(Boolean(screen.queryByTestId('current-run-elapsed'))).toBe(false);
    rerender(<AgentStatusCard {...props} runStartedAt={Date.now() - 80_000} />);
    expect(screen.getByTestId('current-run-elapsed').textContent).toMatch(/^1m 2\d\.0s$/);
  });
});

// B-2261: the chat view stays mounted while the member moves between sessions, so
// isLoading rises false→true when it attaches to an OLD run too, before its
// messages (and the run start) arrive. No start known ⇒ no duration at all.
describe.each([
  { withAgents: false, frozen: false },
  { withAgents: false, frozen: true },
  { withAgents: true, frozen: false },
  { withAgents: true, frozen: true },
])('الالتحاق المتأخر بتشغيل قديم (وكلاء: $withAgents، مجمّد: $frozen)', ({ withAgents, frozen }) => {
  const timer = () => screen.queryByTestId('current-run-elapsed')?.textContent ?? null;
  const card = (over: { isLoading: boolean; frozen?: boolean; runStartedAt: number | null }) => (
    <AgentStatusCard agents={withAgents ? [agent({})] : []} status={null} frozen={frozen} {...over} />
  );

  it('لا مدة قبل وصول وقت البدء، ثم المدة الحقيقية عند وصوله', () => {
    vi.useFakeTimers();
    try {
      const start = Date.now() - 1_200_000;
      const { rerender } = render(card({ isLoading: false, runStartedAt: null }));
      rerender(card({ isLoading: true, runStartedAt: null }));
      expect(timer()).toBe(null);
      act(() => { vi.advanceTimersByTime(3_000); });
      expect(timer()).toBe(null);
      rerender(card({ isLoading: true, runStartedAt: start }));
      expect(timer()).toBe('20m 3.0s');
      act(() => { vi.advanceTimersByTime(5_000); });
      expect(timer()).toBe(frozen ? '20m 3.0s' : '20m 8.0s');
    } finally {
      vi.useRealTimers();
    }
  });

  it('تغيّر التجميد قبل وصول وقت البدء لا يُظهر مدة', () => {
    const { rerender } = render(card({ isLoading: false, runStartedAt: null }));
    rerender(card({ isLoading: true, runStartedAt: null }));
    rerender(card({ isLoading: true, frozen: !frozen, runStartedAt: null }));
    expect(timer()).toBe(null);
  });

  it('رسالة أُرسلت هنا تحمل وقتها، فيبدأ العدّ من الصفر فوراً', () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(card({ isLoading: false, frozen: false, runStartedAt: null }));
      rerender(card({ isLoading: true, frozen: false, runStartedAt: Date.now() }));
      expect(timer()).toBe('0ms');
      act(() => { vi.advanceTimersByTime(2_000); });
      expect(timer()).toBe('2.0s');
    } finally {
      vi.useRealTimers();
    }
  });
});
