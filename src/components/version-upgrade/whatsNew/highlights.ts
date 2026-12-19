/**
 * Curated "What's new" highlights, one entry per released version.
 *
 * Written for the user in plain language, in both Arabic and English, and
 * shipped with the client. The release-notes step of docs/RELEASING.md adds
 * the entry for each new version. A version without an entry shows no popup,
 * so the release gate scripts/release-whats-new-gate.mjs (B-1906) refuses to
 * release a version without a complete ar + en entry. Keep this module free of
 * imports: the gate evaluates it on its own.
 */

export interface WhatsNewEntry {
  ar: readonly string[];
  en: readonly string[];
}

export const WHATS_NEW: Readonly<Record<string, WhatsNewEntry>> = {
  '2.4.0.1': {
    ar: [
      'نسخة احتياطية يومية تلقائية لقاعدة البيانات على كل خادم، مع التحقق من سلامتها والاحتفاظ بآخر سبع نسخ.',
      'حماية أقوى لملفات المفاتيح والشهادات: لا يفتحها إلا المدير بعد التأكيد، ولا تظهر للأعضاء في عرض تغييرات Git.',
      'في «تحديثات الوكلاء البرمجيين» يحدّث زر «تحديث الكل» الوكلاء معاً بدل واحد تلو الآخر، وصار كل صف أقصر وأوضح، وبقية المعلومات تحت «التفاصيل».',
    ],
    en: [
      'An automatic daily database backup on every server, verified for integrity, keeping the last seven copies.',
      'Stronger protection for key and certificate files: only an admin can open them, after confirming, and members no longer see them in Git change views.',
      'In "Coding agent updates", "Update all" now updates the agents together instead of one after another, and each row is shorter and clearer, with the rest under "Details".',
    ],
  },
  '2.3.3.18': {
    ar: [
      'تعرض نافذة التحديث الآن مدة كل خطوة انتهت، ويعدّ الوقت حيّاً للخطوة الجارية.',
      'تظهر المدة الكلية للتحديث أثناء التحديث وبعد انتهائه، وإذا انتظر التحديث خلوّ الجهاز من الجلسات يفصل سطر إضافي وقت الانتظار عن وقت التحديث الفعلي.',
      'إذا كان التحديث المعلّق لإصدار أقدم من أحدث إصدار، تقول النافذة ذلك وتعرض خيارين: «حدّث إلى» أحدث إصدار بنقرة واحدة، ويُعاد تشغيل الجهاز تلقائياً حين يخلو، أو «تابع» التحديث الأقدم.',
    ],
    en: [
      'The update dialog now shows how long each finished step took, and the current step\'s time ticks live.',
      'The total update time shows during the update and after it ends, and when the update waited for the node to have no open sessions, an extra line splits the waiting time from the actual update time.',
      'When a pending update targets an older version than the latest release, the dialog says so and offers two choices: "Update to" the latest release in one click, with the node restarting automatically once it is idle, or "Continue" the older update.',
    ],
  },
  '2.3.3.17': {
    ar: [
      'صار تطبيق التحديث أسرع بكثير: نحو 15 ثانية في تجاربنا، من لحظة خلوّ الجهاز من الجلسات المفتوحة حتى يعمل الإصدار الجديد.',
      'حين ينتظر التحديث انتهاء جلسات أو طرفيات مفتوحة أو رسائل مجدولة، تعرض نافذة التحديث «مُجدوَل» بدل شريط تقدّم يتحرّك، وتذكر ما الذي تنتظره. لا تُقطع أي جلسة، ويُطبَّق التحديث وحده حين يخلو الجهاز.',
      'يبدأ عدّاد الوقت في نافذة التحديث من لحظة بدء التطبيق فعلاً، لا من لحظة الضغط على الزرّ.',
      'يحذف نسّاج بعد كل تحديث ناجح ملفات التحديثات القديمة المتبقية تلقائياً، ويُبقي أحدث النسخ الاحتياطية من القاعدة، فلا تمتلئ مساحة الجهاز.',
      'لم يعد التحديث يُحكم عليه بالفشل لمجرّد أن إعادة التشغيل أخذت أكثر من دقيقة؛ ينتظر نسّاج اكتمال التطبيق.',
      'القصّ الحرّ في نافذة قصّ الصورة صار حرّاً فعلاً: يبدأ على الصورة كاملة، وتغيّر حجمه بثمانية مقابض أو بالضغط على Shift مع الأسهم، ويظهر إطار القصّ بحجمه الصحيح من أول فتح.',
      'ملاحظة: التحديث الذي يثبّت هذا الإصدار نفسه ما زال بطيئاً قبل إعادة التشغيل؛ يظهر التسريع ابتداءً من التحديث التالي.',
    ],
    en: [
      'Applying an update is now much faster: about 15 seconds in our tests, from the moment the node has no open sessions until the new version is running.',
      'While an update waits for open sessions, terminals or scheduled messages, the update dialog shows "scheduled" instead of a moving progress bar, and says what it is waiting for. No session is cut, and the update applies by itself once the node is idle.',
      'The update dialog timer now starts when applying really starts, not when you press the button.',
      'After each successful update, Nassaj automatically deletes leftover files from old updates and keeps the newest database backups, so the disk does not fill up.',
      'An update is no longer marked failed just because the restart took more than a minute; Nassaj waits for the activation to finish.',
      'Free crop in the image crop dialog is now really free: it starts on the whole image, you resize it with eight handles or with Shift and the arrow keys, and the crop frame opens at its correct size.',
      'Note: the update that installs this version is itself still slow before the restart; the speed-up applies from the next update.',
    ],
  },
  '2.3.3.16': {
    ar: [
      'لم تعد شارة «حماية الأسرار ناقصة» تظهر لمجرّد أن إصدار Claude أو Codex أو agy المثبَّت جديد أو غير مُدرَج في قائمة؛ نسّاج يعمل الآن مع كل إصدارات هذه الأدوات.',
      'صارت رسالة إخفاء الأسرار في رأس الجلسة تظهر فقط حين يكون الإخفاء متوقّفاً فعلاً على الخادم؛ وما سوى ذلك نقطة هادئة تشرح نفسها عند الضغط عليها.',
      'حين تفعّل «إخفاء الأخطاء» تختفي الآن كل رسائل الخطأ في المحادثة، ومنها رسائل الإلغاء وشريط أخطاء السجلّ وخطأ الإرسال؛ وتبقى التنبيهات وأسئلة الأدوات ظاهرة.',
      'إذا انقطع اتصال الصفحة لحظياً لم يعد سؤال الموافقة المعلّق يُلغى فوراً؛ ينتظر نسّاج عودة الاتصال ثم يعرض السؤال من جديد.',
    ],
    en: [
      'The "Secret hiding incomplete" badge no longer appears just because the installed Claude, Codex or agy version is new or not on a list; Nassaj now works with every version of these tools.',
      'The secret-hiding message in the session header now appears only when hiding is really off on the server; anything else is a quiet dot that explains itself when you tap it.',
      'With "Hide errors" on, every error in the chat is now hidden, including cancellations, the history error banner and send errors; notices and tool questions stay visible.',
      'A brief connection drop no longer cancels a pending approval question at once; Nassaj waits for the page to reconnect and shows the question again.',
    ],
  },
  '2.3.3.15': {
    ar: [
      'قبل أن يبني التحديث على الجهاز، يتحقّق نسّاج الآن من أن فيه ذاكرة حرة تكفي لذلك.',
      'إذا لم تكن الذاكرة الحرة كافية، لا يبدأ البناء، وتظهر رسالة واضحة تذكر الذاكرة المتاحة الآن والذاكرة التي يحتاجها التحديث.',
      'بدل أن يتوقّف التحديث في منتصفه دون تفسير، يبقى الإصدار الحالي كما هو، ويمكنك إعادة المحاولة لاحقاً بعد أن تحرّر بعض الذاكرة بإغلاق الجلسات أو البرامج غير المستخدمة.',
    ],
    en: [
      'Before an update is built on the device, Nassaj now checks that there is enough free memory for the build.',
      'If free memory is not enough, the build does not start, and a clear message shows the memory available now and the memory the update needs.',
      'Instead of stopping halfway through without explanation, the update leaves the current version as it is, and you can try again later after freeing some memory by closing idle sessions or programs.',
    ],
  },
  '2.3.3.14': {
    ar: [
      'صارت الصور التي يعرضها المساعد في ردّه تظهر في مجموعة مرتّبة؛ اضغط صورة لتفتحها مكبّرة، وتنقّل بين صور المجموعة بالسهمين، أو بالسحب على الجوال.',
      'صور الملفات في المعاينة الجانبية وفي شجرة الملفات تُكبَّر وتُصغَّر وتُسحب كما تفعل صور المحادثة.',
      'عند تحديد عدة جلسات في الشريط الجانبي يحلّ شريط التحديد محلّ شريط البحث في مكانه، دون أن تتحرّك القائمة.',
      'يختفي مقبض الإعدادات السريعة على الحافة حين تكون صورة مكبّرة مفتوحة، فلا يغطّيها.',
      'صور المساعد تعمل الآن مع كل المساعدين، فلم تعد معاينتها تفشل برسالة «المسار غير مسموح».',
      'يمكنك توجيه المحادثة الجارية بصورة أو ملف وحده دون نص. وإن رُفضت رسالة التوجيه يبقى نصّك ومرفقاتك في حقل الكتابة.',
      'المرفقات أكثر أماناً: الملفات التي ترفقها برسالة عادية تبقى داخل مجلد مرفقات المشروع فقط، وحدود مرفقات رسائل التوجيه صارت محكومة وتُفحص قبل قبولها.',
      'إذا فعّل صاحب المحادثة التوجيه فيها، صار بإمكان أي عضو توجيه الدور الجاري دون موافقة إضافية، ويُنفَّذ الدور كدور لصاحب المحادثة نفسه. وحُذف مفتاح التوجيه العام من الإعدادات، والملاحظة أسفل حقل الكتابة تذكر فقط الاسم الذي يُنفَّذ به التوجيه.',
      'صار كل المساعدين يعملون بدليل تصميم واحد مُختبَر ومُثبَّت الإصدار، فتأتي واجهاتهم أجود وأكثر تناسقاً، ويُراجَع الدليل كل شهر.',
    ],
    en: [
      'Images the assistant shows in a reply now appear in a tidy gallery. Tap an image to open it enlarged, and move between the gallery images with the arrow keys, or by swiping on a phone.',
      'Image files in the side preview and the file tree now zoom and pan like the chat image viewer.',
      'When you select several sessions in the sidebar, the selection bar takes the place of the search row without the list moving.',
      'The quick-settings handle on the edge hides while an enlarged image is open, so it no longer covers the image.',
      'Assistant images now work with all assistants: image previews no longer fail with "path not allowed".',
      'You can steer a running conversation with an image or a file alone, without text. If a steer is refused, your text and attachments stay in the composer.',
      'Attachments are safer: files you attach to a normal message stay inside the project\'s attachment folder, and the attachments on a steer have size limits and are checked before they are accepted.',
      'Once the conversation\'s owner turns steering on, any member can steer the running turn without further approval; it runs as the owner\'s own turn. The admin steering switch is gone from settings, and the note under the composer now only says whose name the steer runs under.',
      'Every assistant now follows one tested, fixed design guide, so the interfaces it builds are better and more consistent. The guide is reviewed every month.',
    ],
  },
  '2.3.3.13': {
    ar: [
      'اختفى زرّ «محادثة الفريق» من شريط الكتابة. لمراسلة زميل ابدأ رسالتك بـ@ ثم اكتب اسمه.',
      'تظهر هذه الرسالة بلون مختلف كملاحظة، ولا تصل إلى النموذج، ويصل الزميل إشعار بها في الجرس.',
      'زرّ الإرسال يعمل الآن مع هذه الملاحظة حتى أثناء ردّ النموذج.',
      'تبقى رسائل محادثة الفريق القديمة ظاهرة للقراءة فقط.',
      'صار تحديد عدة جلسات في الشريط الجانبي أوضح: شريط علوي فيه الخروج والعدد و«تحديد الكل»، وتحته أزرار الإجراءات ظاهرة باسمها، والحذف آخرها.',
      'في الوضع «حسب النظام» تتبع الواجهة تغيير الجهاز بين الفاتح والداكن حتى لو حدث والتبويب في الخلفية.',
      'إن عدّلت صورة لم تُرسَل بعد (قصّ أو رسم) ثم ضغطت «أرفِقها بالرسالة» تحلّ الصورة المعدّلة محلّ الأصلية بدل أن تُضاف صورة ثانية.',
      'لم يعد هناك حدّ لعدد رسائل التوجيه التي يرسلها زملاؤك أثناء دور النموذج؛ يأخذها النموذج بالترتيب على وتيرته.',
    ],
    en: [
      'The "team chat" button in the composer bar is removed. To message a colleague, start your message with @ and their name.',
      'It appears as a note in a different colour, does not reach the model, and the colleague gets a notification in the bell.',
      'The send button now works for such a note even while the model is replying.',
      'Old team-room messages stay visible, read-only.',
      'Selecting several sessions in the sidebar is clearer: a top bar with exit, the count and "Select all", and below it the actions shown with their names, delete last.',
      'In "System" mode the interface follows the device switching between light and dark even when it happens while the tab is in the background.',
      'If you edit an image you have not sent yet (crop or draw) and press "Attach to message", the edited image replaces the original instead of being added as a second one.',
      'There is no longer a limit on how many steering messages teammates send during the model\'s turn; the model takes them in order at its own pace.',
    ],
  },
  '2.3.3.12': {
    ar: [
      'الصق معرّف جلسة أو رابطها في أي محادثة فيصل النموذجَ مقتطفٌ منها بعد حجب الأسرار؛ تظهر معاينة يمكنك إزالتها قبل الإرسال، ويعمل مع جلسات المشروع نفسه فقط.',
      'إن شاركك عضو اشتراكه في Claude فاختر بجوار منتقي النموذج أيّ اشتراك يشغّل رسالتك التالية، مع حصة كل اشتراك ومواعيد تجدّدها.',
      'إن توقّفت مشاركة الاشتراك الذي اخترته يخبرك حقل الكتابة بذلك، ويبيّن إن كنت عدت إلى اشتراكك أو تحتاج إلى اختيار غيره.',
      'يرى صاحب الاشتراك في الإعدادات من يستعمل اشتراكه، وعدد جلساته وآخر استعمال، دون أي محتوى من محادثاته.',
      'إن انتهت صلاحية اشتراك مشارَك قبل موعد متابعة مجدولة أُلغيت المتابعة وتصلك رسالة تطلب إعادة إرسالها.',
      'المجلد المحمي في شجرة الملفات تظهر له رسالة واضحة، ويمكن للمالك والمشرف فتحه للقراءة فقط عشر دقائق بعد تأكيد الهوية.',
      'ترجمة واجهة مشاركة الاشتراكات إلى الألمانية والإيطالية واليابانية والكورية والروسية والتركية والصينية.',
    ],
    en: [
      'Paste a session ID or link into any chat and the model receives an excerpt of it with secrets masked; a preview you can remove shows before sending, and it works only for sessions of the same project.',
      'If a member shares their Claude subscription with you, pick next to the model picker which subscription runs your next message, with each one\'s quota and reset times.',
      'If sharing of the subscription you chose stops, the composer tells you so and says whether you are back on your own subscription or need to pick another.',
      'A subscription owner sees in Settings who uses their subscription, with session counts and last use, and no conversation content.',
      'If a shared subscription expires before a scheduled follow-up, the follow-up is cancelled and you get a message asking you to send it again.',
      'A protected folder in the file tree now shows a clear message, and an owner or admin can open it read-only for ten minutes after confirming their identity.',
      'Subscription sharing is now translated into German, Italian, Japanese, Korean, Russian, Turkish and Chinese.',
    ],
  },
  '2.3.3.11': {
    ar: [
      'تختفي شارة «حماية الأسرار ناقصة» على الأجهزة التي تشغّل Claude بالإصدار 2.1.337 أو 2.1.325.',
      'صارت الأسرار تُحجب أيضاً حين يقرأ Claude دفتر Jupyter (ملف ipynb).',
      'مفتاح جديد «إخفاء الأخطاء» في الإعدادات السريعة ضمن «عرض الأدوات»، وهو مطفأ افتراضياً.',
      'الأجهزة التي تشغّل إصداراً آخر من Claude (مثل 2.1.326) تبقى فيها الشارة حتى تحدّث Claude بزرّ تحديث الأجساد.',
    ],
    en: [
      'The "secret protection incomplete" badge goes away on nodes running Claude 2.1.337 or 2.1.325.',
      'Secrets are now also removed when Claude reads a Jupyter notebook (.ipynb file).',
      'A new "Hide errors" switch in Quick Settings under "Tool Display"; it is off by default.',
      'Nodes on another Claude version (such as 2.1.326) keep the badge until Claude is updated with the harness update button.',
    ],
  },
  '2.3.3.10': {
    ar: [
      'ابدأ رسالتك في محادثة الجلسة بـ@اسم لتترك لهذا الشخص ملاحظة يصله إشعارها، ولا يراها النموذج.',
      'تظهر الملاحظة في فقاعة مميّزة تأخذ ألوانها من السمة النشطة.',
      'في حقل الكتابة يُلوَّن اسم الشخص الذي اخترته من قائمة @ ويُسطَّر.',
      'في وضع الوصول «الكل» يكتب المالك في كل المشاريع ويتابع محادثة مستخدم آخر.',
      'عاد زرّ التحديث يعمل على الخوادم التي تشغّل Node 22.',
      'لم تعد رسالة «حماية الأسرار ناقصة» تظهر خطأً على بعض الأجهزة.',
    ],
    en: [
      'Start a session chat message with @name to leave that person a note; they are notified and the model never sees it.',
      'A note shows in its own bubble, coloured by the active theme.',
      'In the message box, a person picked from the @ list is tinted and underlined.',
      'In "all" access mode the owner can write in every project and continue another user\'s conversation.',
      'The update button works again on servers running Node 22.',
      'The "secret protection incomplete" warning no longer shows by mistake on some nodes.',
    ],
  },
  '2.3.3.7': {
    ar: [
      'زرّا «تنزيل الصورة» و«قصّ الصورة» في عارض الصور ومعاينة اللوحة الجانبية.',
      'القصّ بالسحب أو بنسبة جاهزة، ويُنزَّل بالدقّة الكاملة دون تغيير الأصل.',
      'مسار الصورة في المحادثة يُفتح في اللوحة الجانبية بضغطة، مع زرّ نسخ.',
    ],
    en: [
      '"Download image" and "Crop image" in the image viewer and the side-panel preview.',
      'Crop by dragging or with a preset ratio; it downloads at full resolution and the original stays.',
      'An image path in chat opens in the side panel with one click, with a copy button.',
    ],
  },
  '2.3.3.6': {
    ar: [
      'اختفت شارة «حماية الأسرار ناقصة» من جلسات Claude وCodex.',
      'الخادم يثبّت حماية الأسرار بنفسه ويتحقق منها باستمرار؛ زرّ التحديث يكفي.',
      'في agy تبقى الشارة ظاهرة لأن الحماية فيه ما زالت ناقصة، وإكمالها مؤجَّل.',
      'الجلسة الجديدة تعرض محادثتها دون خطأ في القراءة الأولى.',
    ],
    en: [
      'The "secret protection incomplete" badge is gone from Claude and Codex sessions.',
      'The server installs secret protection itself and keeps checking it; the update button is enough.',
      'In agy the badge stays, because its protection is still incomplete; finishing it is deferred.',
      'A new session shows its conversation without an error on the first read.',
    ],
  },
  '2.3.3.5': {
    ar: [
      'تُحجب الأسرار من نتائج الأدوات قبل أن يقرأها النموذج.',
      'شارة في الجلسة حين يكون الحجب ناقصاً أو معطّلاً.',
      'المالك يشغّل الحجب ويوقفه من الإعدادات، وهو مفعّل افتراضياً.',
      'مفتاح للمالك يحدّد هل يرى الجميع كل المشاريع أم يرى كل عضو مشاريعه فقط.',
      'يستطيع زملاؤك توجيه دورك الجاري افتراضياً، ويمكنك إيقاف ذلك من الإعدادات.',
      'معاينة الملفات تتحدّث تلقائياً وتقرأ اتجاه النص العربي.',
      'حين يذكرك زميل بـ@اسمك، في محادثة الفريق أو المحادثة الرئيسية، يصلك إشعار في الجرس.',
      'الحذف النهائي للجلسة يمحو محادثاتها وتبقى ملفاتك، ويطلب كتابة عبارة للتأكيد.',
      'إنشاء مفتاح API يطلب تأكيد هويتك، وعند تغيير كلمة المرور تختار هل تُلغى المفاتيح.',
      'عادت محادثة الفريق على العُقد المحدَّثة بزرّ التحديث.',
    ],
    en: [
      'Secrets are removed from tool results before the model reads them.',
      'A session badge shows when redaction is incomplete or off.',
      'The owner turns redaction on or off in Settings; it is on by default.',
      'An owner switch chooses whether everyone sees every project or members see only theirs.',
      'Teammates can steer your running turn by default; you can turn it off in Settings.',
      'File preview refreshes live and reads the direction of Arabic text.',
      'When a teammate mentions you with @name, in team chat or the main chat, the bell notifies you.',
      'Permanently deleting a session erases its conversations, keeps your files, and asks you to type a phrase.',
      'Creating an API key asks you to confirm who you are; a password change lets you choose whether keys are revoked.',
      'Team chat is back on nodes updated with the update button.',
    ],
  },
  '2.3.3.4': {
    ar: [
      'قصّ الصورة والرسم عليها من عارض الصور.',
      'تُرفَق الصورة المعدّلة في خانة الكتابة أو تُنزَّل PNG، وتبقى الأصلية كما هي.',
      'مؤشّر السياق ظاهر من جديد في خانة الكتابة على الأجهزة اللوحية والشاشات الضيّقة.',
    ],
    en: [
      'Crop and draw on an image from the image viewer.',
      'Attach the edited image to the composer or download it as PNG; the original is untouched.',
      'The context ring shows again in the composer on tablets and narrow widths.',
    ],
  },
  '2.3.3.3': {
    ar: [
      'يحفظ نسّاج لقطة لملفاتك قبل كل دور للوكيل وبعده.',
      'تحت الردّ سطر بعدد الملفات المتغيّرة يفتح تبويب «تغييرات الدور» في لوحة git.',
      'الملفات التي تبدو أسراراً لا تُحفظ وتظهر مقفلة.',
      'زرّ الإيقاف يوقف الدور الذي تراه فقط، ولا يتكرّر بعد انقطاع الاتصال.',
      'مؤشّر السياق لم يعد يظهر «?» أثناء دور Claude.',
      'تكبير الصورة وتحريكها داخل العارض دون تكبير الصفحة.',
    ],
    en: [
      'Nassaj saves a snapshot of your files before and after every agent turn.',
      'A line under the reply counts the changed files and opens the "Turn changes" git tab.',
      'Files that look like secrets are not saved and show locked.',
      'The stop button stops only the turn you see, and is not repeated after a reconnect.',
      'The context ring no longer shows "?" during a Claude turn.',
      'Zoom and pan an image inside the viewer without zooming the page.',
    ],
  },
  '2.3.3.2': {
    ar: [
      'محادثات OpenCode على نموذج محلي صغير تعمل بتعليمات مختصرة تناسب سعته.',
      'المنسّق المحلي بلا جلب ويب، ويفوّض إلى خمسة وكلاء فقط.',
      'وكيل البحث وحده يعمل على نموذج سحابي مجاني، ولا يقرأ ملفات الأسرار.',
      'Codex يعمل على خادم النماذج المحلي الخاص بك، بمفتاح يفعّله المالك أو المدير.',
      'أدوار النماذج المحلية تُحسب بتكلفة صفر.',
      'إعدادات DeepSeek Harness ظاهرة في الإعدادات.',
      'تستطيع أن تكتب في محادثة Claude بدأها زميلك في المشروع نفسه.',
      'يحدّد المالك أكبر حجم للمرفق بين 1 و200 ميغابايت.',
      'لم تعد تعليمات النظام تظهر في سجلّ محادثات Antigravity.',
    ],
    en: [
      'OpenCode chats on a small local model run with compact instructions that fit its context.',
      'The local coordinator has no web fetch and delegates to five agents only.',
      'Only the researcher runs on a free cloud model, and it cannot read secret files.',
      'Codex runs on your own local model server, behind a switch the owner or an admin turns on.',
      'Local model turns are booked at zero cost.',
      'The DeepSeek Harness settings are visible in Settings.',
      'You can write in a Claude conversation a teammate started in the same project.',
      'The owner sets the largest attachment size, between 1 and 200 MB.',
      'System instructions no longer show in Antigravity chat history.',
    ],
  },
  '2.3.3.1': {
    ar: [
      'تغيير جوهري: لم يعد أي عضو يعمل على اشتراك المالك ضمنياً. اربط اشتراكك الخاص أو اطلب منحة من المالك.',
      'السياسة القديمة محفوظة في السجلّ، ولم يُحذف أي مفتاح مزوّد.',
      'أُغلقت ثغرات في إعدادات المشروع وحماية بيانات اعتماد الأعضاء.',
      'قواعد الرفض والسماح في Claude تُطبَّق على OpenCode وDeepSeek Harness.',
      'وكيل DeepSeek Harness الجديد بنسخة معاينة، وتحديثاته تمرّ بزرّ المالك.',
      'يُفحص حجم النموذج قبل تغييره، ويُحذَّر من نموذج أصغر من أن يسع المحادثة.',
      'الرسائل بين أعضاء مختلفين تنتظر موافقة المالك.',
      'خادم النماذج المحلي داخل Claude متاح، ومعطّل افتراضياً.',
      'إصلاحات في OpenCode: ردّ لا يتكرّر، ونموذج صحيح في المنتقي، وتكلفة لا تتضاعف.',
    ],
    en: [
      'Breaking change: no member runs on the owner\'s subscription implicitly any more. Link your own subscription or ask the owner for a grant.',
      'The old policy is kept in the record, and no provider key was deleted.',
      'Gaps in project settings and member credential protection are closed.',
      'Claude\'s deny and ask rules now apply to OpenCode and DeepSeek Harness.',
      'The new DeepSeek Harness agent is in preview, and its updates go through the owner\'s button.',
      'A model\'s size is checked before a switch, with a warning when it is too small for the conversation.',
      'Messages between different members wait for the owner\'s approval.',
      'The local model server inside Claude is available, and off by default.',
      'OpenCode fixes: no duplicate replies, the right model in the picker, and no double-counted cost.',
    ],
  },
  '2.3.3.0': {
    ar: [
      'شريط الوكلاء يعرض كل وكلاء Claude، بما فيها الخلفية والمستأنفة، مع وسم «حالة تقديرية» عند الحالات المُعادة.',
      'تفاصيل الوكيل الأمامي تظهر أثناء تشغيله، والحالة تظهر بالعربية.',
      'بوصلة التوجيه لا تختفي مع بداية الدور، وصور التوجيه تظهر في فقاعتها.',
      'شارة إنفاق الشهر لواجهة Anthropic API في ترويسة المحادثة.',
      'الرسائل بين الجلسات تصل عبر نسّاج، بين جلسات المالك نفسه.',
      'OpenCode وGLM يعملان بأوضاع الصلاحيات نفسها في Claude، مع منتقي الوضع في المؤلِّف.',
      'الجدولة (/loop) تعمل: تبقى الجلسة مفتوحة حتى موعد الإيقاظ.',
      'فتح الملفات المحادثية وحفظها يعملان من تراكب الجلسة.',
      'زرّ المالك يثبّت كل الواجهات، بما فيها Claude وagy، وزرّ لإصلاح ربط فرع الإصدار.',
      'العُقد تجهّز الإصدار الجديد مسبقاً خلال نحو ربع ساعة من صدوره.',
      'ترقيع ثغرتين حرجتين في الاعتماديات.',
    ],
    en: [
      'The agents bar shows every Claude agent, including background and resumed ones, with an "estimated state" badge where the state is reconstructed.',
      'A foreground agent shows its details while it runs, and the run status reads in Arabic.',
      'The steer compass no longer disappears at the start of a turn, and steer images show in their bubble.',
      'A month-to-date Anthropic API spend badge in the chat header.',
      'Messages between your sessions are delivered through Nassaj (same owner and mode).',
      'OpenCode and GLM run with Claude\'s permission modes, with a mode picker in the composer.',
      'Scheduled wake-ups (/loop) work: the session stays open until it fires.',
      'Opening and saving chat files works from the session overlay.',
      'The owner button installs every CLI, including Claude and agy, and a button repairs the release-branch link.',
      'Nodes prepare a new release in advance within about 15 minutes of publication.',
      'Two critical dependency advisories are patched.',
    ],
  },
  '2.3.2.0': {
    ar: [
      'محادثة الفريق صارت داخل المؤلِّف: زرّ «الفريق» يرسل ما تكتبه إلى الفريق بدل النموذج.',
      'رسائل الفريق تظهر داخل المحادثة بترتيبها الزمني.',
      'المالك يثبّت واجهتي codex وopencode الناقصتين بزرّ من الإعدادات.',
      'تقدّم الوكلاء يعرض النتيجة الحقيقية: ناجح أو فاشل أو موقوف أو غير معروف.',
      'نافذة «ما الجديد» تظهر مرة واحدة لكل مستخدم.',
    ],
    en: [
      'Team chat now lives in the composer: the Team button sends what you type to the team, not the model.',
      'Team messages appear inline in the conversation, in time order.',
      'The owner can install the missing codex and opencode CLIs with a button in settings.',
      'Agent progress shows the real outcome: succeeded, failed, stopped or unknown.',
      "The \"What's new\" popup shows once per user.",
    ],
  },
  '2.3.1.11': {
    ar: [
      'شريط أدوات المؤلِّف صار أرتب وأوضح.',
      'المقبض الجانبي متاح الآن في كل الصفحات، لا في المحادثة وحدها.',
      'نافذة التحديث أبسط: رقم المرحلة ونسبة تقدّم واحدة.',
      'تلميح البحث في منتقي المزوّد صار نصاً مقروءاً.',
      'نافذة «ما الجديد» هذه تعرض أبرز التغييرات بعد كل تحديث.',
    ],
    en: [
      'A tidier, clearer composer toolbar.',
      'The side handle is now on every page, not only in chat.',
      'A cleaner update dialog: the step number and a single progress percentage.',
      'The provider picker search hint now shows readable text.',
      "This \"What's new\" popup shows the main changes after every update.",
    ],
  },
  '2.3.1.10': {
    ar: [
      'لا يُطلب مفتاح المرور بعد الدخول الموحّد.',
      'دخول مباشر بين العقد بهويتك الموحّدة.',
      'تسجيل الخروج لم يعد يعلق.',
      'قائمة الأوامر تُغلق بزرّ أو بالنقر خارجها، ولها أيقونة «/» مميّزة.',
      'شعارات الوكلاء موزّعة على عرض الشاشة كاملاً.',
      'محادثة الفريق بين الأعضاء مفعّلة، مع إدارة الأعضاء.',
      'تبديل الحسابات متاح على العقد التي لا تستخدم الدخول الموحّد.',
    ],
    en: [
      'No passkey prompt after unified sign-in.',
      'Direct sign-in across nodes with your unified identity.',
      'Signing out no longer gets stuck.',
      'The commands menu can be closed and has a distinct "/" icon.',
      'Agent logos are spread across the full width.',
      'Team chat between members is on, with member management.',
      'Account switching is available on nodes without unified sign-in.',
    ],
  },
};

/** The highlights for `version` in the UI language, or null when none were curated. */
export function getWhatsNew(version: string | null | undefined, language: string): readonly string[] | null {
  if (!version) return null;
  const entry = Object.prototype.hasOwnProperty.call(WHATS_NEW, version) ? WHATS_NEW[version] : undefined;
  if (!entry) return null;
  const items = language.toLowerCase().startsWith('ar') ? entry.ar : entry.en;
  return items.length > 0 ? items : null;
}
