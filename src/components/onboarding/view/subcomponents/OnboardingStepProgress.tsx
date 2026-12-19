import { Check, GitBranch, LogIn, Power } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/** `harnesses` is the owner's step (T-2237): which agents are enabled, and the default. */
export type OnboardingStepId = 'git' | 'harnesses' | 'agents';

type OnboardingStepProgressProps = {
  /** The steps this person walks, in order. */
  steps: readonly OnboardingStepId[];
  currentStep: number;
};

// العناوين مفاتيح لا نصوصاً: مصفوفة ثابتة على مستوى الوحدة لا يمرّ بها `t`،
// فكانت تعرض الإنجليزية في كل لغة (B-524).
const STEP_DISPLAY = {
  git: { titleKey: 'onboarding.steps.git', icon: GitBranch, required: true },
  harnesses: { titleKey: 'onboarding.steps.harnesses', icon: Power, required: true },
  agents: { titleKey: 'onboarding.steps.agents', icon: LogIn, required: false },
};

export default function OnboardingStepProgress({ steps, currentStep }: OnboardingStepProgressProps) {
  const { t } = useTranslation('common');
  const onboardingSteps = steps.map((id) => STEP_DISPLAY[id]);

  return (
    <div className="mb-8">
      <div className="flex items-center justify-between">
        {onboardingSteps.map((step, index) => {
          const isCompleted = index < currentStep;
          const isActive = index === currentStep;
          const Icon = step.icon;

          return (
            <div key={step.titleKey} className="contents">
              <div className="flex flex-1 flex-col items-center">
                <div
                  className={`flex h-12 w-12 items-center justify-center rounded-full border-2 transition-colors duration-200 ${
                    isCompleted
                      ? 'border-green-500 bg-green-500 text-white'
                      : isActive
                        ? 'border-blue-600 bg-blue-600 text-white'
                        : 'border-border bg-background text-muted-foreground'
                  }`}
                >
                  {isCompleted ? <Check className="h-6 w-6" /> : <Icon className="h-6 w-6" />}
                </div>

                <div className="mt-2 text-center">
                  <p className={`text-sm font-medium ${isActive ? 'text-foreground' : 'text-muted-foreground'}`}>
                    {t(step.titleKey)}
                  </p>
                  {step.required && <span className="text-xs text-red-500">{t('onboarding.required')}</span>}
                </div>
              </div>

              {index < onboardingSteps.length - 1 && (
                <div className={`mx-2 h-0.5 flex-1 transition-colors duration-200 ${isCompleted ? 'bg-green-500' : 'bg-border'}`} />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
