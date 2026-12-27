'use strict';

/** The questions and notifications that Nassaj.exe shows for the launcher, ready in the user's language. */
const TEXTS = {
  ar: {
    running: 'مهمة تعمل الآن في نسّاج',
    closeText: 'إن أغلقت نسّاج الآن تتوقف المهمة قبل أن تكتمل.',
    stay: 'إبقاء نسّاج مفتوحاً',
    close: 'الإغلاق وإيقاف المهمة',
    updateTitle: 'إصدار جديد من نسّاج',
    updateText: (version) => `نسّاج ${version} جاهز. يُغلق نسّاج ليثبّته ثم يفتح من جديد وبياناتك كما هي.`,
    terminals: (count) => `عدد الطرفيات المفتوحة التي ستُغلق: ${count}`,
    restart: 'إعادة التشغيل الآن',
    later: 'لاحقاً',
    ready: (version) => `نسّاج ${version} جاهز، ويُثبَّت حين تغلق نسّاج. اضغط هنا لتثبيته الآن.`,
    manual: (version) => `تعذّر تثبيت نسّاج ${version} تلقائياً. اضغط هنا لفتح صفحة التنزيل.`,
    ok: 'حسناً',
    raised: 'نسّاج يعمل بصلاحيات المسؤول',
    raisedText: 'قد لا تفتح نافذة اختيار الملفات والمجلدات ما دام نسّاج يعمل بهذه الصلاحيات. لتختار ملفاً، أغلق نسّاج ثم افتحه فتحاً عادياً من دون «تشغيل كمسؤول».',
    notInstalled: 'لم يُثبَّت الإصدار الجديد',
    problems: {
      busy: 'تعمل مهمة الآن في نسّاج، ولم يتغيّر شيء. سيسألك نسّاج مرة أخرى عندما تنتهي المهمة.',
      damaged: 'الملف الذي نُزّل تغيّر، فلم يُستخدم. سينزّله نسّاج من جديد.',
      space: 'المساحة الفارغة على القرص لا تكفي، ولم يتغيّر شيء. أفرغ مساحة ثم أعد المحاولة.',
      failed: 'حدث خطأ أثناء التثبيت. يواصل نسّاج العمل بالإصدار الحالي.',
    },
    preparing: 'يحفظ نسّاج نسخة من بياناتك وينقلها إلى الإصدار الجديد.',
    installing: 'يُثبَّت الآن إصدار جديد من نسّاج.',
  },
  en: {
    running: 'Nassaj is running a task',
    closeText: 'If you close Nassaj now, the task stops before it is finished.',
    stay: 'Stay open',
    close: 'Close and stop the task',
    updateTitle: 'New version of Nassaj',
    updateText: (version) => `Nassaj ${version} is ready. Nassaj closes to install it, then opens again with your data as it is.`,
    terminals: (count) => `Open terminals that will close: ${count}`,
    restart: 'Restart now',
    later: 'Later',
    ready: (version) => `Nassaj ${version} is ready. It installs when you close Nassaj. Click here to install it now.`,
    manual: (version) => `Nassaj ${version} could not be installed by itself. Click here to open the download page.`,
    ok: 'OK',
    raised: 'Nassaj is running as administrator',
    raisedText: 'The window for choosing files and folders may not open while Nassaj has these rights. To choose a file, close Nassaj and open it the usual way, without "Run as administrator".',
    notInstalled: 'The new version was not installed',
    problems: {
      busy: 'Nassaj is running a task, and nothing was changed. Nassaj asks you again when the task is finished.',
      damaged: 'The downloaded file has changed, so it was not used. Nassaj will download it again.',
      space: 'There is not enough free disk space, and nothing was changed. Free some space, then try again.',
      failed: 'Something went wrong during the installation. Nassaj continues with the present version.',
    },
    preparing: 'Nassaj is saving a copy of your data and moving it to the new version.',
    installing: 'A new version of Nassaj is being installed.',
  },
};

/** The dialogs of one launch over `channel`, in `language`; the update part is the `ui` that updater.cjs expects. */
function createDialogs(channel, language) {
  const texts = TEXTS[language];

  const inform = (title, text) => channel.ask({ title, text, buttons: [{ id: 'ok', label: texts.ok }], default: 'ok', cancel: 'ok' });
  const tell = (problem) => inform(texts.notInstalled, texts.problems[problem] ?? texts.problems.failed);

  /** 'restart' or 'later'; while a task runs there is nothing to choose, so its reason is told. */
  async function askToRestart({ version, busy, terminals }) {
    if (busy) {
      await tell('busy');
      return 'later';
    }
    return channel.ask({
      title: texts.updateTitle, text: [texts.updateText(version), ...(terminals ? [texts.terminals(terminals)] : [])].join('\n\n'),
      buttons: [{ id: 'restart', label: texts.restart }, { id: 'later', label: texts.later }], default: 'restart', cancel: 'later',
    });
  }

  return {
    tell, askToRestart,
    /** B-2246: WebView2 was seen to open no file dialog in a program with raised rights. */
    warnOfRaisedRights: () => inform(texts.raised, texts.raisedText),
    /** True when the user stops the running task by closing. */
    askToClose: async () => await channel.ask({
      title: texts.running, text: texts.closeText,
      buttons: [{ id: 'stay', label: texts.stay }, { id: 'close', label: texts.close }], default: 'stay', cancel: 'stay',
    }) === 'close',
    /** `kind`: 'ready' to install, or 'manual' after two failed attempts. */
    notify: (kind, version, clicked) => channel.notify({ title: texts.updateTitle, text: texts[kind](version) }, clicked),
    /** What Windows shows when it wants to shut down: `reason` is 'preparing', 'installing', or null when it is over. */
    hold: (reason) => channel.send('preparing', { reason: reason && texts[reason] }),
  };
}

module.exports = { createDialogs };
