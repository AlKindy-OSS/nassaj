## 2.3.3.18 — 2026-12-14

تعرض نافذة التحديث الآن مدة كل خطوة، والخطوة الجارية يعدّ وقتها حيّاً، والمدة الكلية للتحديث أثناءه وبعد انتهائه. وإذا انتظر التحديث خلوّ الجهاز، يفصل سطر إضافي وقت الانتظار عن وقت التحديث الفعلي. وإذا كان التحديث المعلّق لإصدار أقدم من أحدث إصدار، تقول النافذة ذلك وتعرض «حدّث إلى <الأحدث>» بنقرة واحدة، ويُعاد تشغيل الجهاز تلقائياً حين يخلو، أو «تابع <الأقدم>».

The update dialog now shows how long each step took, the current step's time ticks live, and the total update time shows during the update and after it ends. When the update waited for the node to be idle, an extra line splits the waiting time from the actual update time. When a pending update targets an older version than the latest release, the dialog says so and offers "Update to <latest>" in one click, with the node restarting automatically once idle, or "Continue <older>".

## 2.3.3.17 — 2026-12-13

صار تطبيق التحديث أسرع بكثير: نحو 15 ثانية في تجاربنا، من لحظة خلوّ الجهاز من الجلسات المفتوحة حتى يعمل الإصدار الجديد. وحين ينتظر التحديث جلسات أو طرفيات مفتوحة تعرض النافذة «مُجدوَل» وتذكر ما تنتظره، ولا تُقطع أي جلسة. ويبدأ عدّاد الوقت من لحظة بدء التطبيق. ويحذف نسّاج بقايا التحديثات القديمة تلقائياً. وصار القصّ الحرّ في نافذة قصّ الصورة حرّاً فعلاً بثمانية مقابض. التحديث الذي يثبّت هذا الإصدار نفسه ما زال بطيئاً؛ يظهر التسريع من التحديث التالي.

Applying an update is now much faster: about 15 seconds in our tests, from the moment the node has no open sessions until the new version is running. While an update waits for open sessions or terminals, the dialog shows "scheduled" and says what it is waiting for, and no session is cut. The timer starts when applying starts. Nassaj prunes leftover update files automatically. Free crop in the image crop dialog is now really free, with eight handles. The update that installs this version is itself still slow; the speed-up applies from the next update.

## 2.3.3.16 — 2026-12-12

لم تعد شارة «حماية الأسرار ناقصة» تظهر لمجرّد أن إصدار Claude أو Codex أو agy جديد. وحين تفعّل «إخفاء الأخطاء» تختفي كل رسائل الخطأ في المحادثة. وإذا انقطع الاتصال لحظياً لا يُلغى سؤال الموافقة المعلّق، بل يُعرض من جديد بعد عودة الاتصال.

The "Secret hiding incomplete" badge no longer appears just because the Claude, Codex or agy version is new. With "Hide errors" on, every error in the chat is hidden. A brief connection drop no longer cancels a pending approval question; it shows again once the page reconnects.

## 2.3.3.15 — 2026-12-11

يتحقّق نسّاج قبل بناء التحديث من أن الذاكرة الحرة على الجهاز تكفي لذلك (B-1948)، فإن لم تكن كافية لا يبدأ البناء، وتظهر رسالة واضحة تذكر الذاكرة الحرة والذاكرة المطلوبة، ويبقى الإصدار الحالي كما هو. وأداة الإصدار تحذف ملفات العمل الكبيرة بعد نجاح الإصدار وتُبقي سجلّاته (T-2180). لا ترحيل ولا متغيّر بيئة جديد ولا خطوة يدوية.

Before an update is built, Nassaj checks that the device has enough free memory for the build (B-1948). If it does not, the build does not start, a clear message names the free memory and the memory needed, and the current version stays as it is. The release tool deletes its large work files after a successful release and keeps its records (T-2180). No migration, no new environment variable, and no manual step.

## 2.3.3.14 — 2026-12-10

صارت صور المساعد في ردّه مجموعةً مرتّبة؛ اضغط صورة تفتحها مكبّرة، وتتنقّل بين صور المجموعة بالسهمين أو بالسحب على الجوال. وصور الملفات في المعاينة الجانبية تُكبَّر وتُسحب كصور المحادثة. وتعمل صور المساعد مع كل المساعدين الآن. ويمكنك توجيه المحادثة الجارية بصورة أو ملف وحده دون نص، وإن رُفض التوجيه يبقى نصّك ومرفقاتك في الحقل. وصار شريط تحديد الجلسات في الشريط الجانبي يحلّ محلّ البحث في مكانه دون أن تتحرّك القائمة. وإذا فعّل صاحب المحادثة التوجيه فيها، صار بإمكان أي عضو توجيه الدور الجاري دون موافقة إضافية، ويُنفَّذ كدور لصاحب المحادثة نفسه، وحُذف مفتاح التوجيه العام من الإعدادات، والملاحظة أسفل حقل الكتابة تذكر فقط الاسم الذي يُنفَّذ به التوجيه. وصار كل المساعدين يعملون بدليل تصميم واحد مُختبَر ومُثبَّت الإصدار، فتأتي واجهاتهم أجود وأكثر تناسقاً، ويُراجَع الدليل كل شهر.

Assistant images in a reply now form a tidy gallery; tap one to open it enlarged, and move between the gallery images with the arrow keys or by swiping on a phone. Image files in the side preview zoom and pan like the chat images. Assistant images now work with all assistants. You can steer a running conversation with an image or a file alone, and if a steer is refused your text and attachments stay in the composer. The sidebar selection bar now takes the place of the search row without the list moving. Once the conversation's owner turns steering on, any member can steer the running turn without further approval; it runs as the owner's own turn, the admin steering switch is gone from settings, and the note under the composer only says whose name the steer runs under. Every assistant now follows one tested, fixed design guide, so the interfaces it builds are better and more consistent; the guide is reviewed every month.

## 2.3.3.13 — 2026-12-10

اختفى زرّ «محادثة الفريق» من شريط الكتابة؛ لمراسلة زميل ابدأ رسالتك بـ@اسمه فتصله ملاحظة في الجرس ولا يراها النموذج، وتبقى رسائل الفريق القديمة للقراءة. صار تحديد عدة جلسات في الشريط الجانبي أوضح، بأزرار ظاهرة بأسمائها و«تحديد الكل». ولم يعد هناك حدّ لرسائل التوجيه أثناء دور النموذج. وصار وضع «حسب النظام» يتبع تغيّر سمة الجهاز حتى والتبويب في الخلفية، وتعديل صورة لم تُرسَل بعد يستبدلها بدل إضافة نسخة ثانية.

The "team chat" button is gone from the composer; to message a colleague start with @their name, and they get a note in the bell that the model never sees, while old team messages stay readable. Selecting several sessions in the sidebar is clearer, with actions shown by name and "Select all". There is no longer a limit on steering messages during the model's turn. "System" mode now follows the device scheme even when it changes with the tab in the background, and editing a not-yet-sent image replaces it instead of adding a second copy.

## 2.3.3.10 — 2026-12-08

عادت نافذة «ما الجديد» تظهر بعد التحديث، وتعرض هذه المرة ما فاتك في الإصدارين السابقين: ملاحظات الأشخاص بـ@اسم في محادثة الجلسة، وتمييز الاسم المختار في حقل الكتابة، وعودة زرّ التحديث على كل الخوادم.

The "What's new" dialog shows again after the update, and this time lists what you missed in the two previous releases: @name person notes in session chat, the picked person marked in the message box, and the update button working on every server again.

## 2.3.3.9 — 2026-12-08

عاد زرّ التحديث يعمل على كل الخوادم؛ كان يفشل منذ 2.3.3.5 على الخوادم التي تعمل بـNode 22. وصارت فقاعة ملاحظة الشخص تأخذ ألوانها من السمة التي اخترتها.

The update button works on every server again; since 2.3.3.5 it failed on servers running Node 22. The person-note bubble now takes its colours from the theme you picked.

## 2.3.3.7 — 2026-12-07

صار في عارض الصور ومعاينة الصور في اللوحة الجانبية زرّا «تنزيل الصورة» و«قصّ الصورة». ترسم إطار القصّ بالسحب أو تختار نسبة جاهزة، وتنزّل الجزء المقصوص بدقّته الكاملة دون تغيير الأصل. ومسار الصورة الذي يذكره الوكيل في المحادثة يُفتح الآن في اللوحة الجانبية بضغطة، مع زرّ لنسخه. شاشة الملفات تتخطى نسخ العمل والإصدارات ونسخ البناء القديمة فلا تتوقف عند حدّ 10,000 عنصر.

The image viewer and the side-panel image preview gain "Download image" and "Crop image". Draw the crop frame by dragging or pick a preset ratio, and download the cropped part at full resolution without changing the original. An image path the agent mentions in chat now opens in the side panel with one click, with a button to copy it. The Files screen skips worktrees, releases and old build copies, so it no longer stops at the 10,000-item limit.

## 2.3.3.6 — 2026-12-07

اختفت شارة «حماية الأسرار ناقصة» التي ظهرت في جلسات Claude وCodex بعد التحديث السابق. صار الخادم يثبّت حماية الأسرار بنفسه ويتحقق منها باستمرار، فيكفي زرّ التحديث دون أي خطوة يدوية. في agy تبقى الشارة ظاهرة، لأن الحماية فيه ما زالت ناقصة فعلاً، وإكمالها مؤجَّل بقرار المالك. وصارت الجلسة الجديدة تعرض محادثتها دون خطأ في القراءة الأولى.

The "secret protection incomplete" badge that showed in Claude and Codex sessions after the last update is gone. The server now installs secret protection itself and keeps checking it, so the update button is enough, with no manual step. In agy the badge stays, because its protection really is still incomplete, and finishing it is deferred by the owner. A new session also shows its conversation without an error on the first read.

## 2.3.3.5 — 2026-12-05

صار نسّاج يحجب الأسرار من نتائج الأدوات قبل أن يقرأها النموذج، فلا يرى الوكيل مفتاحاً أو كلمة مرور يطبعها أمر ما. يعمل ذلك في كل الأجساد؛ في Codex وagy بأفضل جهد، وتظهر شارة في الجلسة حين يكون الحجب ناقصاً أو معطّلاً. المالك يشغّل الحجب ويوقفه من الإعدادات، وهو مفعّل افتراضياً. وصار للمالك مفتاح يختار هل يرى الجميع كل المشاريع أم يرى كل عضو مشاريعه فقط. ويستطيع زملاؤك توجيه دورك الجاري افتراضياً، ويمكنك إيقاف ذلك من الإعدادات. ومعاينة الملفات صارت تتحدّث تلقائياً وتقرأ اتجاه النص العربي، وخانة الكتابة تعرض حالة إرسال المرفقات. وحين يذكرك زميل بـ@اسمك، في محادثة الفريق أو المحادثة الرئيسية، يصلك إشعار في جرس وصندوق وارد يفتح الرسالة نفسها. الحذف النهائي لجلسة يمحو محادثاتها أيضاً وتبقى ملفاتك، ويطلب كتابة عبارة للتأكيد. إنشاء مفتاح API يطلب تأكيد هويتك ولم يعد يُخرجك من جلساتك، وعند تغيير كلمة المرور تختار هل تُلغى المفاتيح. وعادت محادثة الفريق على العُقد المحدَّثة بزرّ التحديث.

Nassaj now removes secrets from tool results before the model reads them, so an agent never sees a key or password a command prints. This works in every harness; in Codex and agy it is best effort, and a badge shows in the session when redaction is incomplete or off. The owner turns redaction on or off in Settings, and it is on by default. The owner also has a switch that chooses whether everyone sees every project or each member sees only their own. Teammates can steer your running turn by default, and you can turn that off in Settings. File preview now refreshes live and reads the direction of Arabic text, and the composer shows where a send with attachments stands. When a teammate mentions you with @name, in team chat or the main chat, a bell and inbox notify you and open the message itself. Permanently deleting a session also erases its conversations while your files stay, and asks you to type a phrase to confirm. Creating an API key asks you to confirm who you are and no longer signs you out, and a password change lets you choose whether keys are revoked. Team chat is back on nodes updated with the update button.

## 2.3.3.4 — 2026-11-30

صار في عارض الصور زرّا قصّ ورسم حرّ بألوان وثلاث سماكات مع تراجع ومسح. بعد التعديل تُرفِق الصورة الناتجة في خانة الكتابة أو تنزّلها PNG، وتبقى الأصلية كما هي. وعاد مؤشّر استهلاك السياق ظاهراً في خانة الكتابة على الأجهزة اللوحية والشاشات الضيّقة.

The image viewer gains Crop and freehand Draw, with colours, three widths, undo and clear. After editing you attach the result to the composer or download it as PNG, and the original stays as it was. The context usage ring is visible again in the composer on tablets and narrow widths.

## 2.3.3.3 — 2026-11-24

صار نسّاج يحفظ لقطة لملفاتك قبل كل دور للوكيل وبعده. تحت الردّ سطر يذكر عدد الملفات التي تغيّرت، والضغط عليه يفتح تبويب «تغييرات الدور» في لوحة git لترى فرق كل ملف. الملفات التي تبدو أسراراً لا تُحفظ وتظهر مقفلة. زرّ الإيقاف يوقف الدور الذي تراه فقط، ولا يتكرّر بعد انقطاع الاتصال. مؤشّر السياق لم يعد يظهر «?» أثناء دور Claude، ويمكنك تكبير الصورة داخل العارض دون تكبير الصفحة.

Nassaj now saves a snapshot of your files before and after every agent turn. A line under the reply names how many files changed, and clicking it opens the "Turn changes" tab in the git panel with each file's diff. Files that look like secrets are not saved and show locked. The stop button stops only the turn you see, and is not repeated after a reconnect. The context ring no longer shows "?" during a Claude turn, and you can zoom an image inside the viewer without zooming the page.

## 2.3.3.2 — 2026-11-15

النماذج المحلية صارت أوسع وأكثر أماناً. محادثات OpenCode على نموذج محلي صغير تعمل بتعليمات مختصرة تناسب سعته، والمنسّق المحلي بلا جلب ويب ويفوّض إلى خمسة وكلاء فقط، ووكيل البحث وحده يعمل على نموذج سحابي مجاني ولا يقرأ الأسرار. Codex يعمل على خادم النماذج المحلي الخاص بك بعد أن يفعّل المالك مفتاحه في بطاقة «النماذج المحلية». أدوار النماذج المحلية لا تُحسب عليك تكلفةً، وإعدادات DeepSeek Harness ظاهرة في الإعدادات. وصار بإمكانك أن تكتب في محادثة Claude بدأها زميلك في المشروع نفسه (مخرجات الأدوات الكبيرة في الأدوار المشتركة تُقتطع عند 30,000 محرف)، ويحدّد المالك أكبر حجم للمرفق بين 1 و200 ميغابايت (شبكات مثل Cloudflare Free/Pro قد تحجب ما فوق 100 ميغابايت). استئناف جلسة زميل عبر `/api/agent` يُرفض الآن بـ409، ولم تعد تعليمات النظام تظهر في سجلّ محادثات Antigravity.

Local models are broader and safer. OpenCode chats on a small local model run with compact instructions that fit its context; the local coordinator has no web fetch and delegates to five agents only, and only the researcher runs on a free cloud model without reading secrets. Codex runs on your own local model server once the owner turns on its switch in the "Local models" card. Local model turns cost you nothing, and the DeepSeek Harness settings are visible in Settings. You can now write in a Claude conversation a teammate started in the same project (large tool outputs in shared turns are truncated at 30,000 characters), and the owner sets the largest attachment size between 1 and 200 MB (networks such as Cloudflare Free/Pro may block requests over 100 MB). Resuming a teammate's session through `/api/agent` is now refused with 409, and system instructions no longer show in Antigravity chat history.

## 2.3.3.1 — 2026-11-10

تغيير جوهري: انتهت مشاركة المزوّدات. لم يعد أي عضو يعمل على اشتراك المالك ضمنياً؛ كل عضو يربط اشتراكه الخاص أو يتلقّى منحة صريحة من المالك، ومن دونهما لا تعمل محادثاته مع المزوّد. السياسة القديمة محفوظة في السجلّ ولم يُحذف أي مفتاح. وأُغلقت ثغرات في إعدادات المشروع وحماية بيانات اعتماد الأعضاء. وصل وكيل DeepSeek Harness بنسخة معاينة وتحديثات مرحلية، ويُفحص حجم النموذج قبل تغييره، وتُحجز الرسائل بين أعضاء مختلفين لموافقة المالك، وخادم النماذج المحلي معطّل افتراضياً.

Breaking change: provider sharing is retired. No member runs on the owner's subscription implicitly any more; each member links their own subscription or receives an explicit grant from the owner, and without one their chats with that provider do not run. The old policy is kept in the record and no key was deleted. Gaps in project settings and member credential protection are closed. The DeepSeek Harness agent arrives in preview with staged updates, a model's size is checked before a switch, cross-member messages wait for owner approval, and the local model server is off by default.

## 2.3.3.0 — 2026-10-28

كل عقدة تجهّز الإصدار الجديد مسبقاً خلال نحو ربع ساعة من صدوره، حتى لو لم يفتح أحد نافذة التحديث. زرّ المالك في الإعدادات يثبّت الآن كل الواجهات، بما فيها Claude من إصداره الموقّع وagy. ونافذة التحديث تعرض للمالك زرّاً لإصلاح ربط فرع الإصدار عند الحاجة. السطور العربية في كتل النص تُقرأ بترتيبها الصحيح، ورُقّعت ثغرتان حرجتان في الاعتماديات.

Every node prepares a new release in advance within about 15 minutes of publication, even if nobody opens the update dialog. The owner button in settings now installs every CLI, including Claude from its signed release and agy. The update dialog offers the owner a button to repair the release-branch link when needed. Arabic lines in prose blocks read in the right order, and two critical dependency advisories are patched.

## 2.3.2.0 — 2026-10-20

محادثة الفريق صارت داخل المؤلِّف نفسه: زرّ «الفريق» في شريط الأدوات يحوّل الكتابة إلى الفريق بدل النموذج، ورسائل الفريق تظهر داخل المحادثة بترتيبها. المالك يستطيع تثبيت واجهتي codex وopencode الناقصتين بزرّ من تبويب الحساب في الإعدادات. تقدّم الوكلاء يعرض النتيجة الحقيقية لكل وكيل: ناجح أو فاشل أو موقوف أو غير معروف. ونافذة «ما الجديد» تظهر مرة واحدة لكل مستخدم، مع إصلاحات في نافذة التحديث وتسجيل الخروج.

Team chat now lives inside the composer: a Team button in the toolbar sends what you type to the team instead of the model, and team messages appear inline in the conversation. The owner can install the missing codex and opencode CLIs with a button on the Account tab in settings. Agent progress shows each agent's real outcome: succeeded, failed, stopped or unknown. The "What's new" popup shows once per user, with fixes to the update dialog and sign-out.

## 2.3.1.11 — 2026-10-19

شريط أدوات المؤلِّف صار أرتب: أزرار بلا إطار وبنمط واحد، وزر الأوامر بأيقونة الشرطة المائلة وزر الطرفية بأيقونة الطرفية، ومؤشر السياق هو الدائرة الوحيدة. مقبض الإعدادات السريعة يظهر في كل صفحة بعد الدخول، وتلميح البحث في منتقي المزوّد صار نصاً مقروءاً. بعد كل تحديث تظهر نافذة «ما الجديد» مرة واحدة بأبرز تغييرات الإصدار، ونافذة التحديث تعرض نسبة تقدّم واحدة.

The composer toolbar is tidier: frameless buttons with one style, the slash glyph on the commands button and the terminal glyph on the shell toggle, and the context gauge as the only circle. The quick-settings handle shows on every signed-in page, and the provider picker search hint is readable text. After every update a "What's new" popup appears once with the version's highlights, and the update dialog shows a single progress percentage.

## 2.3.1.10 — 2026-10-19

سُحب تأكيد المالك بمفتاح المرور بقرار المالك في 2026-10-18، عند الدخول وبعده: المالك المربوط يدخل بالدخول الموحّد مباشرة بلا صفحة «يتطلب نسّاج مفتاح المرور للمالك» وبلا شرط عامل دخول أو عمر جلسة (ADR-194 A1)، ويملك نسّاج كاملاً فلا تطلب المحادثة والطرفية والإدارة أي تأكيد إضافي (ADR-H20 N2). يبقى التحقق من رمز الهوية وربطها، ويبقى تأكيد إعداد الدخول الموحّد وجلسة مالك الموصلات لعشر دقائق.

The owner passkey requirement is withdrawn by owner decision on 2026-10-18, at sign-in and after it: a linked owner signs in through SSO directly, with no "Nassaj requires your passkey" page and no factor or session-age rule (ADR-194 A1), and has full Nassaj, so chat, terminal and administration ask for no further confirmation (ADR-H20 N2). id_token verification and identity binding stay, as do the SSO configuration confirmation and the 10-minute connector owner session.

محادثة الفريق داخل الجلسة مفعّلة الآن افتراضياً بقرار المالك (ADR-187): حوار جانبي بين الأعضاء لا يُرسل إلى الوكيل، يفتحه زر في رأس الجلسة، ومعه واجهة إدارة الأعضاء (إضافة عضو بدور، وإزالته، وإعادة التحقق بعد نقل الجلسة). تُنشأ جداولها تلقائياً عند أول إقلاع. لإطفائها اضبط `NASSAJ_INTERNAL_SESSION_CHAT_ENABLED=0` في الخادم؛ تبقى الجداول وبياناتها.

Internal session team chat is now on by default by owner decision (ADR-187): a members-only side conversation inside a session that is never sent to the agent, opened from the session header, with a member-management UI (add a member with a role, remove, revalidate after a session move). Its tables are created automatically on first boot. To turn it off, set `NASSAJ_INTERNAL_SESSION_CHAT_ENABLED=0` on the server; tables and data are kept.

تبديل الحسابات على الجهاز نفسه صار مفعّلاً افتراضياً بقرار المالك (ADR-194 A3)، ويحتاج أصلاً موثوقاً بـhttps مدرجاً في ALLOWED_ORIGINS. ويُطفأ تلقائياً ما دام الدخول الموحّد مضبوطاً أو مفروضاً، حتى أثناء تعذّر المزوّد. تفعيل الدخول الموحّد يُخرج كل جلسات تبديل الحسابات على العقدة فيدخل الأعضاء من جديد. لإطفائه اضبط `MULTI_ACCOUNT_SWITCHING=false` في الخادم.

Multi-account switching on the same device is now on by default by owner decision (ADR-194 A3); it needs an https trusted origin listed in ALLOWED_ORIGINS. It turns off automatically while SSO is configured or enforced, including during an IdP outage. Enabling SSO signs out every account-switching session on the node, so members sign in again. To turn it off, set `MULTI_ACCOUNT_SWITCHING=false` on the server.

الدخول التلقائي بالدخول الموحّد صار الافتراضي، وانتهت حلقة قفل الهوية التي كانت تُقفل الشاشة مع كل إعادة محاولة على العقد بلا تبديل حسابات. قائمة الأوامر لها زر إغلاق وتُغلق بالنقر خارجها أو بـEscape، وبطاقات الوكلاء في الإعدادات بعرض كامل. خطر متبقٍّ مقبول بقرار المالك: اختراق حساب المالك لدى مزوّد الهوية يمنح وصولاً كاملاً إلى نسّاج.

SSO auto sign-in is now the default, and the identity-lock loop that re-locked the screen on every retry on nodes without account switching is fixed. The commands menu has a close button and closes on an outside tap or Escape, and agent tiles in Settings span the full width. Accepted residual risk by owner decision: compromising the owner's identity-provider account gives full access to Nassaj.

## 2.3.1.9 — 2026-10-18

دخول موحّد مرتبط بالجلسة وخروج مرتبط، مع مستوى مالك متدرّج (ADR-H20 S6، ADR-194 Amendment A2)، والإجراءات المتميّزة للمالك تطلب تحقّقاً إضافياً بمفتاح المرور، مع سدّ ثغرات التحقّق (فصل هوية مستخدم آخر، وإعادة تسمية مفاتيح المرور أو حذفها). عرض المحادثة يبقى مرتبطاً بالجلسة المعروضة (B-1666)، والتمرير إلى الأسفل ثابت، وبطاقات الأدوات والوكلاء أوضح، والكود الطويل مُعزول LTR، وتكبير Mermaid وتذكّر الأمر السابق في المؤلِّف. أمان: حجب الصور البعيدة في Markdown المحادثة، ومقارنة مفتاح الـAPI ثابتة الزمن، وتثبيت قناة التوجيه على مالكها. الشريط الجانبي مرتّب حسب النشاط، والقائمة الجزئية للملفات أخفّ بدل خطأ 413، وتُعاد تهيئة الطرفية المشتركة عند العودة إليها، وسجل جلسات OpenCode يُقرأ من قاعدة العضو الصحيحة، ولا يُطلب حصة المزوّد لنماذج Anthropic على claude (B-1669)، والطرفيات مخفية عن من لا يملك دورها.

Linked single sign-on sign-in and sign-out with a tiered owner (ADR-H20 S6, ADR-194 Amendment A2). Privileged owner actions require a passkey step-up, and the step-up gaps are closed (unlinking another user's SSO identity and renaming or deleting passkeys are now privileged writes). The chat view stays bound to the viewed session (B-1666), scroll-to-bottom is stable, tool and agent cards are clearer, huge code is LTR-isolated, and Mermaid zoom and prompt recall are available in the composer. Security: remote images are blocked in chat Markdown, the API key check is constant-time, and the steer socket is pinned to its owner. The sidebar is ordered by activity, the partial file listing for mentions is lighter instead of returning 413, the shared terminal resizes on reattach, OpenCode history loads from the member database that holds the session, no provider-quota request is made for Anthropic models on claude (B-1669), and terminals are hidden from users without the role.

## 2.3.1.8 — 2026-10-16

إخفاء الأسرار عند العرض في السجل والإعادة والأذونات المعلّقة وتقارير الوكلاء و/btw (T-2036, ADR-210). رسوم بيانية وجداول قابلة للفرز داخل المحادثة في إطارات معزولة لا تنتقل إلى صفحات خارجية (T-2040, B-1657, ADR-211). «تسجيل الخروج» للجهاز الحالي فقط، وحدّ لمحاولات الدخول الفاشلة (T-2035, ADR-212). تشغيل أوامر الطرفية من المؤلِّف للمالك والمدير بعد تسليح «تنفيذ أي أمر» (T-2037, ADR-213). نوافذ تأكيد بتصميم التطبيق (T-2039). تنبيه على أيقونة التبويب وصوت حين تنتظر الجلسة إجابتك (T-2041). الحذف الدائم يحتاج الكتابة وملكية التشغيل أو المشروع أو إدارة المنصّة، و/btw يحتاج الكتابة (B-1647). إغلاق تسرّب قراءة استهلاك التوكنز لجلسة أخرى (B-1643). الدخول الموحّد للمالك مفعّل دائماً. وضع التفويض الافتراضي في تبويب «التعليمات». إصلاحات للوكلاء الفرعيين، وكتابة أسرع للسجلات (T-2038).

Display-time masking of secrets in transcripts, replays, pending permissions, agent reports and /btw (T-2036, ADR-210). Charts and sortable tables in chat, in sandboxed frames that cannot navigate to external pages (T-2040, B-1657, ADR-211). "Sign out" affects the current device only; failed sign-ins are throttled (T-2035, ADR-212). Owners and admins can run shell commands from the composer once "Run any command" is armed (T-2037, ADR-213). App-styled confirm dialogs (T-2039). Tab-icon dot and chime when a session awaits your answer (T-2041). Permanent delete needs write access plus run, project or platform ownership/admin; /btw needs write (B-1647). Closed a leak of another session's token usage (B-1643). Owner SSO sign-in is always on. Default delegation mode moved to the Instructions tab. Sub-agent fixes and faster transcript writes (T-2038).

## 2.3.1.6 — 2026-10-13

حذف المحادثة أو المشروع يزيل الآن ملفاتهما المشتقّة أيضاً: الوكلاء الفرعيون وسير العمل وخيوط Codex الفرعية ومجلد agy (B-1607, B-1612, B-1597). أُغلق سباق قد يتيح قراءة ملف أو إزالته عبر رابط صلب أثناء إعادة تسمية متزامنة (B-1609, B-1611, B-1596). رسائل أوضح حين يتعذّر إكمال الحذف (إعادة المحاولة أو إبقاء الملف للأمان)، وأعداد صحيحة للحذف الجماعي وتنظيف المحادثات المنتهية (B-1610, B-1596). تُنظَّف تلقائياً عند الإقلاع الملفات المركونة التي تعثّر حذفها بعد ساعة (B-1608, B-1613). قراءة أسرع للسجلات: لا يُعاد مسح الملف غير المتغيّر، وتُقرأ ذيلٌ محدود لنموذج الجلسة واستهلاك التوكنز (B-1599). لا سقف من نسّاج على عدد الوكلاء الفرعيين في Codex افتراضياً (قرار المالك)؛ يحدّده Codex أو إعداد المستخدم، ويبقى NASSAJ_CODEX_AGENT_CAP تجاوزاً اختيارياً للمشغّل، ويُثبَّت سقف الخيوط عند الإطلاق وفق ADR-206، ويظهرون في شريط التقدّم، وتُحسب كلفة أبناء Codex 0.160 مرة واحدة، ويُقبل دليل الإطلاق multi_agent v2 (B-1616, ADR-206). روابط قراءة حيّة للمحادثة بصلاحية محددة وإلغاء فوري وتنبيه داخل المحادثة. روابط اللقطة القديمة أُحيلت للتقاعد: لا يمكن إنشاء رابط لقطة جديد ويردّ مسار preview القديم بـ410 (SNAPSHOT_SHARES_RETIRED). إنشاء الرابط صار للمالك وحده (لا للمشرفين)، وأُزيل إشعار المالك لأنه المنشئ الوحيد (T-2013, ADR-205, T-2016). القراءة المثبّتة ترفض الروابط الصلبة الأجنبية ورابط «(deleted)» (B-1614). المحرّر يطلب التأكيد قبل إغلاق تعديلات غير محفوظة، وبطاقة توجيه أخفّ (T-2017, T-2018). الترقية: العُقد على 2.3.1.2 حتى 2.3.1.5 تتحدّث بزرّ التحديث كالمعتاد (بلا تغيير في مسار التحديث؛ ترحيل إضافي واحد يضيف mode وref_key إلى session_shares عند الإقلاع)؛ العُقد التي ما زالت على 2.3.1.0 أو 2.3.1.1 تحتاج الجسر لمرة واحدة أولاً (B-1583، ملاحظات 2.3.1.5).

Deleting a chat or project now also removes its derived files: sub-agents, workflows, Codex child threads and the agy folder (B-1607, B-1612, B-1597). Closed a race that could let a file be read or removed through a hardlink during a concurrent rename (B-1609, B-1611, B-1596). Clearer messages when a delete cannot complete (retry vs kept for safety), and correct counts for bulk delete and finished-chat cleanup (B-1610, B-1596). Parked files whose deletion stalled are cleaned automatically at boot after one hour (B-1608, B-1613). Faster transcript reading: unchanged files are not rescanned and a bounded tail is read for model and token usage (B-1599). Nassaj sets no cap on the number of Codex sub-agents by default (owner decision; Codex or the user's config decides, NASSAJ_CODEX_AGENT_CAP is an optional operator override, and the thread cap is pinned on launch); sub-agents show in the progress bar, Codex 0.160 child cost is counted once, and multi_agent v2 spawn evidence is accepted (B-1616, ADR-206). Live read-only session links with expiry, instant revoke and an in-session notice. Snapshot share links are retired: no new snapshot links can be created and the old preview endpoint returns 410 (SNAPSHOT_SHARES_RETIRED). Only the session owner can create a link (admins no longer can), and the owner notification was removed since the owner is the only creator (T-2013, ADR-205, T-2016). Pinned reads refuse foreign hardlinks and planted "(deleted)" links (B-1614). The editor confirms before discarding unsaved changes, and a lighter steer card (T-2017, T-2018). Upgrade: nodes on 2.3.1.2 to 2.3.1.5 update with the update button as usual (no update-path changes; one additive migration adds mode and ref_key to session_shares at boot); nodes still on 2.3.1.0 or 2.3.1.1 need the one-time bridge first (B-1583, 2.3.1.5 notes).

## 2.3.1.5 — 2026-10-13

زرّ «إيقاف التحديث العالق» للمالك (B-1605): POST /api/system/update/jobs/:id/abandon، مغلق عند الشك
(يرفض أثناء إعادة تشغيل أو تفعيل جارٍ، أو البوابة مغلقة، أو ما لم يثبت أن الخادم على نسخة ما قبل التحديث)،
يسوّي المهمة العالقة وصفّ إعادة التشغيل الآمن ويحرّر قفل التحديث بلا إعادة تشغيل. يسوّي الإقلاع مهام
restart_queued التي فُقد ملف تفعيلها (B-1603)، ويُحكم على ملفات تسليم الإقلاع البائتة بسجلّ الصيانة،
ويسجّل العامل originalHead وpreviousRuntimeOid. العُقد على 2.3.1.0 أو 2.3.1.1 تحتاج الجسر لمرة واحدة
إلى 2.3.1.5 (B-1583)، وبعده تُسوّى المهمة العالقة عند الإقلاع ويعود الزرّ للعمل.

Owner "Stop stuck update" button (B-1605): POST /api/system/update/jobs/:id/abandon, fail-closed (refused
while a restart or activation is in flight, the gate is closed, or the runtime is not provably
pre-update); settles the stuck job and its safe-restart row and releases the update lock without
restarting. Boot settles restart_queued jobs whose activation file is missing (B-1603), stale bootstrap
handoff files are judged by the maintenance journal, and the worker records originalHead and
previousRuntimeOid. Nodes on 2.3.1.0 or 2.3.1.1 need the one-time bridge to 2.3.1.5 (B-1583); after it
the stuck job settles at boot and the button works again.

## 2.3.1.4 — 2026-10-12

مفاتيح المزوّدين الموحّدة (ADR-200) مفعّلة افتراضياً: مخزن معتمد واحد لكل مستخدم يوزّع على Claude وCodex
وOpenCode بنمط ربط لكل جسد، والإيقاف بـ NASSAJ_UNIFIED_VENDOR_KEYS=0؛ المفاتيح المحفوظة بعد الترقية لا
يراها 2.3.1.3 عند الرجوع. أمان: إخفاء ملفات الأسرار في سجلّ الـcommits (B-1592)، وفتح أسرار المشروع خلف
تأكيد صريح مع رفض قاطع لأسرار الخدمة الحيّة (B-1593)، وقرّاء سجلات مثبّتون (ADR-201). قرّاء تسليم التحديث
مفتوحون على التوسّع (T-2004)، وقبول ADR-204 مع بوابة «المرشّح يغادر» الحاجبة؛ ومهارات خاصة للأجساد
(T-2003، ADR-203) ومؤشر تحديث الأجساد. العُقد على 2.3.1.2/2.3.1.3 تتحدّث بالزرّ؛ العُقد على 2.3.1.0 أو
2.3.1.1 تحتاج تثبيت الجسر لمرة واحدة (B-1583).

Unified vendor keys (ADR-200) are on by default: one canonical per-user store fanned out to Claude, Codex
and OpenCode with a per-harness link mode, turned off with NASSAJ_UNIFIED_VENDOR_KEYS=0; keys saved after
the upgrade are not visible to 2.3.1.3 on rollback. Security: commit history hides secret files (B-1592),
project secret files open behind explicit confirmation while live service secrets are hard-denied
(B-1593), and pinned transcript readers (ADR-201). Open-world update-handoff readers (T-2004), ADR-204
accepted with its blocking "candidate leaves" release gate; per-user private harness skills (T-2003,
ADR-203) and a harness update-available indicator. Nodes on 2.3.1.2/2.3.1.3 update by button; nodes on
2.3.1.0 or 2.3.1.1 need the one-time bridge install (B-1583).

## 2.3.1.3 — 2026-10-11

إصلاح عامل التحديث (B-1585): يجدّد العامل عقده حول الخطوات الطويلة فلا تعلق مهمة في التجهيز، ويُسوّي
المهمة التي فقد عقدها برمز محدد، ويرفض التحديث إلى إصدار محمَّل أو أقدم؛ وبوابة إصدار تختبر الترقية من
الإصدار السابق (B-1584)؛ وزرّ تنزيل للملفات الثنائية في محرر الشيفرة. العُقد على 2.3.1.2 تتحدّث بالزرّ؛
العُقد على 2.3.1.0 أو 2.3.1.1 لا تستطيع التحديث الذاتي (B-1583) وتحتاج تثبيتاً رسمياً لمرة واحدة.

Update worker fix (B-1585): the worker renews its lease around long steps so a job no longer sticks in
staging, settles a job whose lease it lost with a bounded code, and refuses an update to a release that is
already loaded or older; a release gate now tests the upgrade from the previous release (B-1584); a
binary-safe Download button in the code editor. Nodes on 2.3.1.2 update by button; nodes on 2.3.1.0 or
2.3.1.1 cannot self-update (B-1583) and need a one-time official install.

## 2.3.1.2 — 2026-10-11

إصلاح مسار التحديث (B-1583): منذ 2.3.1.0 كان كل تحديث بالزرّ يفشل عند إعادة التشغيل الآمنة بالرمز
source_update_action_invalid؛ صار للإجراء مخطط واحد مشترك بين الكاتب والقارئَين، ويُسوّى الصفّ الفاشل برمز
محدد بلا إعادة تشغيل، وتُسوّى التفعيلات العالقة عند الإقلاع. العُقد على 2.3.1.0 أو 2.3.1.1 تحتاج تثبيتاً
يدوياً لمرة واحدة لهذا الإصدار، ثم يعود زرّ التحديث للعمل.

Update path fix (B-1583): since 2.3.1.0 every update-button update failed at the safe restart with
source_update_action_invalid; the activation action now has one schema shared by the writer and both
readers, an unresolvable row is settled with a bounded code without restarting, and stranded activations
are settled at boot. Nodes on 2.3.1.0 or 2.3.1.1 need a one-time manual install of this release; the
update button works again afterwards.

## 2.3.1.1 — 2026-10-10

عرض تقدّم التشغيل محايداً للمزوّد (ADR-199): نسبة إنجاز حيّة في شريط الحالة وبطاقة الوكيل الفرعي لـClaude
وCodex وagy وOpenCode (T-1981..T-1993، B-1560، B-1563)؛ وإغلاق فجوات أمان: واجهات ملفات المشروع ترفض
ملفات .env وقاعدة البيانات الحيّة وأي ملف SQLite وسجلات المحادثات ومخازن الاعتماد، وأوامر git بمسارات
حرفية، وقراءة التاريخ من سجلات محصورة فقط (B-1564)، ومشغّل Claude يفشل مغلقاً في الإنتاج؛ وإصلاح CSRF
في معالج إعداد الموصلات؛ وربط الأوامر الخام بجلستها مع تاريخ DD/MM/YYYY؛ وأداة تدقيق مصادر الجلسات
(ADR-201، T-2001)؛ وإصلاحات واجهة (شارة Enter، تلميح cmd-K في RTL، B-1558).

Provider-neutral run progress (ADR-199): live completion percent on the status bar and sub-agent card for
Claude, Codex, agy and OpenCode (T-1981..T-1993, B-1560, B-1563); security fixes: project file APIs refuse
.env files, the application database, any SQLite file, transcripts and credential stores, git runs with literal
pathspecs, history reads only contained transcripts (B-1564), and the Claude launcher fails closed in
production; connectors setup CSRF fix; raw commands link to their session with DD/MM/YYYY dates; a
read-only session source audit (ADR-201, T-2001); UI fixes (Enter badge, RTL cmd-K hint, B-1558).

## 2.3.1.0 — 2026-10-04

جلسات مشتركة برابط عام لأي حامل توكن (T-1970)، تسجيل دخول موحد باسم مستخدم أو بريد (T-1973)، تبديل حسابات
اختياري معطّل افتراضياً، جلسة جهاز جديدة بعد تغيير كلمة المرور المفروض، كاتالوج نماذج مخصص لكل عضو (B-1284)،
قراءة حصص مزوّدات موضعياً بدون حظر دائم أو ترحيل (T-1910 S1)، ربط قرارات SDK بجلسة فريدة (T-1910 S2/B-1202)،
إقرار كاتبي الجلسة برفع الأسوار بعد إثبات الاحتواء بدون ترحيل (T-1910 S4)، لوحة مشروع من كل مجلد (B-1524/ADR-195)،
إعادة تنظيم الإعدادات مع التحديث المضمّن، إصلاح حرج: عمليات محرّك مثبّتة ترفض بيانات Anthropic (B-1541)،
إصلاحات أمان أخرى (B-464، B-1373، B-1325، B-1503)، دفتر أوامر خام (B-1325)، ترقية أكثر أماناً (B-1146)،
إصلاح حرج: كاسح المشاركة (B-1535)، إصلاحات دردشة (B-1489)، إزالة بطاقة Claude التقليدية.

Session sharing via public link for anyone with the token (T-1970); unified sign-in by username or email (T-1973);
optional account switching (off by default); fresh device session after forced password change; per-member model catalog
(B-1284); in-process provider quota reads without permanent fencing on restart or schema changes (T-1910 S1);
session-bound SDK turn decisions (T-1910 S2/B-1202); session-writer permission-fence acknowledgement after containment
proof, no owner approval or schema required (T-1910 S4); per-project board from project folder (B-1524/ADR-195);
reorganized settings with in-app update; critical security fix: engine-pinned spawns refuse Anthropic credentials (B-1541);
other security fixes (B-464, B-1373, B-1325, B-1503); durable raw-command ledger (B-1325); safer update (B-1146);
critical fix: share sweeper (B-1535); chat fixes (B-1489); removed deprecated Claude setup-token card.

## 2.3.0.13 — 2026-09-30

طرفية مفتوحة كانت تُفشل تحديث النظام بخطأ عام، فصار التحديث يؤجَّل بدلاً من الفشل مع عرض عدد
الطرفيات المفتوحة وتراجع أُسّي عن المحاولات (B-1448)، وإصلاح بقاء شريط توجيه الدور ظاهراً بعد
انتهائه (B-1449)، وإصلاح زرّ إرسال ‎/steer‎ على اللمس أثناء دورك الجاري (B-1450)، وتقاعد أربعة أجساد
(cursor، hermes، qwen، kimi؛ ADR-192/T-1953)، وإصلاح رفض محدِّث الأجساد الزائف لجلسة طبيعية (B-1468)،
وإصلاح رفض صور المساعد المضمَّنة على عُقَد umask-002 (B-1471)، وإصلاح اختفاء أول رسالة في جلسة جديدة
(B-1469)، وإصلاح توجيه الدور («Steer») من الدور الثاني فصاعداً (B-1470)، وإصلاح محدِّث الأجساد على عقدة
بلا مدير systemd للمستخدم (B-1474)، وإعداد مدة صلاحية مفاتيح API لأعضاء SSO (T-1946)، وإصلاح معالج
إعداد الموصلات العالق بلا رابط عام (B-1461/ADR-193)، وإصلاح نوافذ إعدادات تُفتح خلف نافذة الإعدادات
(B-1459)، وإصلاح بطاقات أدوات Codex العالقة واختيار النموذج قبل الجلسة (B-1482/B-1483)، ودخول موحّد
محايد المزوّد (OIDC) للأعضاء من صفحة إعدادات موجّهة بلا إعادة تشغيل سيرفر (T-1962/ADR-194). **تحذير:**
قفزة 2.3.0.12←2.3.0.13 تحديداً غير محمية؛ أغلق كل الطرفيات وتبويبات Shell قبلها (الترقية من 2.3.0.12).
An open terminal used to fail a system update with a generic error; the update now defers instead,
showing the open-terminal count, with exponential backoff (B-1448); a fix for the steer status strip
staying visible after the turn ended (B-1449); a fix for the `/steer` send button on touch during
your own running turn (B-1450); four chat bodies retired (cursor, hermes, qwen, kimi; ADR-192/
T-1953); a fix for a false harness-update refusal on a normal session (B-1468); a fix for assistant
inline images on umask-002 hosts (B-1471); a fix for a vanishing first message in a new conversation
(B-1469); a fix for `/steer` breaking from the second turn onward (B-1470); a fix for the harness
updater on a host without a user systemd manager (B-1474); a new setting for SSO member API-key
validity (T-1946); a fix for the connector setup wizard getting stuck with no public origin
(B-1461/ADR-193); a fix for Settings dialogs opening behind the Settings window (B-1459); and fixes
for stuck Codex tool cards and the model picker resetting before a session exists (B-1482/B-1483);
and provider-neutral single sign-on (OIDC) for members from a guided Settings page with no server
restart (T-1962/ADR-194). **Warning:** the 2.3.0.12 → 2.3.0.13 hop specifically is unprotected; close
every terminal and Shell tab first (upgrade from 2.3.0.12).

## 2.3.0.12 — 2026-09-30

توجيه صاحب الدور لدوره الجاري بنفسه، ونافذة تحديث أوضح (إخفاء بطاقة التأكيد أثناء التحديث، والعائق الحقيقي وعجز القرص، وإشعار نجاح بعد إعادة الاتصال)، وظهور فقاعة الرسالة قبل الحفظ الدائم، ورابط اختياري لكل مشروع، ومؤشّر انشغال يعكس جلسات خارج الصفحة، وحوار أعضاء لا يُعاد تحميله، وتحديث مذكّر الالتزامات كل دقيقة، وأوامر تثبيت الأجساد الرسمية، وإصلاح عاصفة طلبات عميلية / حلقة 429، ومدة رابط الدعوة، وإيقاف الدور بـSTOP، وإصلاحات الورشات العالقة، وإغلاق ثغرة ربط SSO، وتعطيل Cursor وKimi وDeepSeek، ودخول SSO التجريبي المطفأ افتراضياً، وتأكيد الهوية قبل إضافة مفتاح مرور وفي الموصلات، وفكّ تثبيت OpenCode (الترقية من 2.3.0.11).
Turn starters steer their own running turn, a clearer update dialog (confirm card hidden while updating, real blocker and disk shortfall, success notice after reconnect), the message bubble shown before the durable save, optional project links, project busy indicator surfacing off-page sessions, members dialog not reloaded, push-reminder updating every minute, official harness install commands, a 429 request-storm fix, invite link duration, STOP that stops the turn, stuck workflow fixes, an SSO linking security fix, Cursor, Kimi and DeepSeek disabled, experimental organization SSO (off by default), step-up before adding a passkey and in connectors, and OpenCode unpinned (upgrade from 2.3.0.11).

## 2.3.0.11 — 2026-09-29

اكتمال سلسلة الترقية بعودة codex-sdk إلى 0.157.1، وتفعيل تحديث أمتن يسجّل سبب الفشل ولا يَعِد بإعادة محاولة وهمية، وإيقاف Qwen وHermes، وتثبيت OpenCode 1.18.32، وشرح حجب الصلاحيات في صندوق الإرسال (الترقية من 2.3.0.10 فقط).
Upgrade chain completed with codex-sdk back on 0.157.1, sturdier update activation that records failure reasons and no longer promises a phantom retry, Qwen and Hermes disabled, OpenCode pinned to 1.18.32, and permission-fence explanations in the outbox (upgrade from 2.3.0.10 only).

## 2.3.0.10 — 2026-09-28

إصدار جسر للترقية من 2.3.0.8 (إعادة codex-sdk إلى 0.153.2 وبناء كل إصدار لاحق بأدواته)، وتوجيه الدور الجاري بـ/steer، وتسليم الرسائل المجدولة لكل جلسة مع تأجيل التحديث لها، وإقلاع بلا sharp، وأساس الإصدارات الموثَّقة محلياً (حدّث عقد 2.3.0.8 إلى 2.3.0.10 قبل صدور 2.3.0.11).
Update bridge from 2.3.0.8 (codex-sdk back to 0.153.2 and each later release built with its own builders), mid-turn /steer, per-session scheduled delivery with an update hold, booting without sharp, and local groundwork for attested releases (move 2.3.0.8 nodes to 2.3.0.10 before 2.3.0.11 ships).

## 2.3.0.9 — 2026-09-28

تحديث أجساد الوكلاء مع الرجوع والاستعادة وشارات التوافق، وتبويب النظام للمالك، وترقية SDK، وإصلاحات أمان من upstream، وسجلّ مسارات موحّد للأجساد وCodex من نسخة الجهاز وKimi أصيل (تحقّق من مسارات الأجساد قبل زر التحديث).
Harness updates with rollback, restore and compatibility badges, an owner-only System tab, SDK upgrades, upstream security fixes, one harness path registry, machine Codex and native Kimi (check harness paths before the update button).

## 2.3.0.8 — 2026-09-26

رصيد Codex الإضافي في مؤشّر الاستهلاك، وزر واحد لتحميل كل الرسائل، وأقفال البناء المشتركة في النسخ المعزولة، ومحادثة فريق داخل الجلسة مطفأة افتراضياً.
Codex extra credits in the usage indicator, a single load-all-messages button, shared build locks in linked worktrees, and internal team chat (off by default).

## 2.3.0.7 — 2026-09-25

حذف مزوّد Gemini CLI، وحدود عضوية المشاريع، وإيقاف دورات الوكلاء عند تعديل المستخدمين.
Gemini CLI removal, project membership boundaries per run, agent turn control on user changes.

## 2.3.0.6 — 2026-09-25

استعادة محرّك نموذج Codex المجمَّد، حوكمة مشاريع وأجهزة محافظ، وقياس تكاليف متقدم.
Engine model recovery for frozen Codex, project governance and device wallets, advanced cost telemetry.

## 2.3.0.4 — 2026-09-24

تحسين حالات المزوّد وخيار عرض استهلاك العتاد والصور والقوائم.
Improve provider status localization, optional hardware usage, images and menus.

# التحديثات

هنا تجد ملخصاً عملياً لأحدث إصدارات نسّاج: ما الجديد، وما الذي ستلاحظه عند الاستخدام. أما التفاصيل التقنية الكاملة فتوجد في سجل التغييرات داخل المشروع.

---

## الإصدار 2.3.0.13 — تحديث لا يفشل بسبب طرفية مفتوحة

> **تحذير قبل الترقية:** قفزة 2.3.0.12 إلى 2.3.0.13 تحديداً تُنفَّذ بمحدِّث 2.3.0.12 القديم، فعيب
> الطرفية المفتوحة أدناه ما زال حاضراً فيها بالذات. أغلق كل الطرفيات وتبويبات Shell المفتوحة على هذه
> العقدة، على أجهزة كل الأعضاء، قبل الضغط على تحديث.

ما الذي ستلاحظه:

- طرفية مفتوحة (أو تبويب Shell) لم تعد تُفشل التحديث؛ يؤجَّل بدلاً من ذلك وتُعرض لك عدد الطرفيات
  المفتوحة (ولصاحب المشروع أصحابها).
- المحاولات المتكرّرة أثناء الانتظار تتباطأ تدريجياً (30 ثانية حتى 10 دقائق) بدل محاولة كل 30 ثانية
  طوال 24 ساعة (B-1448).
- شريط توجيه الدور («Steer») لم يعد يبقى ظاهراً بعد انتهاء الدور فعلياً (B-1449).
- زرّ إرسال أمر ‎/steer‎ صار يعمل باللمس أثناء دورك الجاري، لا من لوحة المفاتيح فقط (B-1450).
- تقاعدت أربعة أجساد دردشة لا تحمل محوراً آخر: cursor، hermes، qwen، kimi. دخولها اختفى من الواجهة،
  وطلباتها تُرفض بـ400، وعميل kimi الأصلي غير قابل للوصول، وقياس تكلفة Hermes توقّف (ADR-192، T-1953).
- محدِّث الأجساد لم يعد يرفض جلسة طبيعية زوراً بخطأ «تعذّر إثبات عزل المخزن»؛ صار يُفرَّق بين «المخزن
  قيد الاستخدام» و«تعذّر إثبات الوصول» الحقيقي (B-1468).
- صور المساعد المضمَّنة في الرسائل صارت تعمل على عُقَد umask-002 (مجلدات 775 مملوكة لمجموعة خاصة
  مُبرهَنة) (B-1471).
- أول رسالة في جلسة جديدة تماماً لم تعد تختفي من الشاشة بُعيد إرسالها (B-1469)، وإرسال رسالة أثناء
  ردّ جارٍ لم يعد يُسقَط بصمت بل يظهر تلميح لإيقاف الدور أولاً.
- توجيه الدور («Steer») لم يعد يتعطّل من الدور الثاني فصاعداً (B-1470)، وشرحه صار تلميحاً عند التحويم
  بدل سطر ثابت في الدردشة (T-1956).
- محدِّث الأجساد لم يعد يرفض كل تحديث للأبد على عقدة بلا مدير systemd للمستخدم (B-1474).
- إعداد جديد للمالك: مدة صلاحية مفاتيح API لأعضاء دخول SSO (1 حتى 365 يوماً، افتراضياً 7)، وتُحذف
  تلقائياً عند التعليق أو الإزالة أو فكّ الربط (T-1946).
- معالج إعداد الموصلات لم يعد يتعطّل بلا رابط عام مضبوط صراحة (B-1461/ADR-193).
- بعض نوافذ الإعدادات (تأكيد الهوية، إضافة مهارة، تأكيد تحديث الأجساد) لم تعد تُفتح خلف نافذة
  الإعدادات (B-1459).
- بطاقات أدوات Codex الجارية لم تعد تعلق على «يعمل» (B-1482)، واختيار نموذج قبل إنشاء الجلسة لم يعد
  يُستبدَل بالافتراضي بعد إنشائها (B-1483).
- حقل «غيره» الحرّ في سؤال الوكيل صار نصّه مرئياً أثناء الكتابة.
- صفوف جلسات الشريط الجانبي خارج الصفحة المحمَّلة لم تعد تختفي أو تومض أثناء التحديث (T-1951)، وأُعيد
  ترتيب شريط أدوات المشروع.
- دخول موحّد محايد المزوّد (SSO/OIDC): أعضاء الفريق يدخلون الآن بحسابات مزوّد هوية خارجي، بلا كلمة
  مرور منفصلة؛ المالك يعدّه من صفحة إعدادات موجّهة بلا إعادة تشغيل. الأعضاء المرتبطون يُرفضون من
  الدخول المحلي عند التفعيل، والمالك يدخل محلياً دائماً. عُقَد `OIDC_*` القديمة تظهر «مستوقف» مع زرّ
  استيراد (T-1962، ADR-194).

> **قيد معروف:** الحماية تسري من هذا الإصدار فصاعداً؛ القفزة من 2.3.0.12 إلى 2.3.0.13 نفسها غير
> محمية لأنها تعمل بالمحدِّث القديم.

### English

- An open terminal (or Shell tab) no longer fails an update; it defers instead and shows you the
  open-terminal count (and, to the owner, who holds them).
- Repeated attempts while waiting back off gradually (30 s up to 10 minutes) instead of retrying
  every 30 s for 24 hours (B-1448).
- The steer status strip no longer stays visible after a turn has actually ended (B-1449).
- The `/steer` send button now works on touch during your own running turn, not just from the
  keyboard (B-1450).
- Four chat bodies with no other axis were retired: cursor, hermes, qwen, kimi. Their logins are
  gone from the UI, their requests refuse with 400, the native kimi agent is unreachable, and Hermes
  cost metering has stopped (ADR-192, T-1953).
- The harness updater no longer falsely refuses a normal session with "store access unprovable"; it
  now tells "store in use" apart from a genuine "access unprovable" (B-1468).
- Assistant inline images in messages now work on umask-002 hosts (775 dirs owned by a proven
  private group) (B-1471).
- Your first message in a brand-new conversation no longer vanishes from the screen moments after
  sending (B-1469), and sending while a reply is running is no longer silently dropped — a hint now
  tells you to stop the run first.
- `/steer` no longer breaks from the second turn onward (B-1470), and its explanation is now a hover
  tooltip instead of a permanent line in the chat (T-1956).
- The harness updater no longer permanently refuses every update on a host without a running user
  systemd manager (B-1474).
- New owner setting: validity window for SSO-linked members' API keys (1–365 days, default 7); keys
  are deleted automatically on suspension, removal, or unlink (T-1946).
- The connector setup wizard no longer gets stuck with no public origin explicitly set (B-1461/ADR-193).
- Some Settings dialogs (step-up, add-skill, harness-update confirmation) no longer open behind the
  Settings window (B-1459).
- Running Codex tool cards no longer get stuck on "running" (B-1482), and a model picked before a
  session exists is no longer overwritten by the default once it's created (B-1483).
- The free-text "Other" field on an agent question now shows what you type.
- Sidebar session rows surfaced from beyond the loaded page no longer flicker or disappear during a
  refresh (T-1951), and the project toolbar was reordered.
- Provider-neutral single sign-on (SSO/OIDC): team members can now sign in with accounts from an
  external identity provider, no separate password, set up by the owner from a guided Settings page
  with no server restart. Linked members' local sign-in is refused once enabled, and the owner
  always signs in locally. Nodes with legacy `OIDC_*` env show "Paused" with an import button
  (T-1962, ADR-194).

> **Known limitation:** the protection applies from this release forward; the 2.3.0.12 → 2.3.0.13
> hop itself is unprotected because it runs the old updater.

---

## الإصدار 2.3.0.12 — توجيه صاحب الدور ونافذة تحديث أوضح

ما الذي ستلاحظه:

- من بدأ الدور يستطيع توجيه دوره الجاري بنفسه دون طلب موافقة؛ توجيه عضو آخر ما زال يحتاج موافقة صاحب
  الدور.
- تختفي بطاقة تأكيد التحديث ما دام تحديث قيد التشغيل.
- تُسمّي نافذة التحديث العائق الحقيقي، وتذكر مقدار العجز في مساحة القرص عند نقصها.
- إن اكتمل تحديث والنافذة مغلقة، يظهر إشعار نجاح بعد إعادة الاتصال، مرة واحدة، وبعد تأكيد أن التحديث
  فُعِّل فعلاً.
- تظهر فقاعة رسالتك فور الإرسال دون انتظار الحفظ.
- Qwen ما زال معطّلاً؛ في هذا الإصدار أساس داخلي مطفأ لمفتاح Qwen Coding Plan عبر OpenCode لا يظهر
  للمستخدمين.
- يستطيع المالك والمشرف اختيار مدة صلاحية رابط الدعوة (حتى 30 يوماً).
- الإجابة على طلب STOP توقف الدور فعلاً.
- إصلاحات دوّار انتظار الورشات العالق وإنهائها (B-1400/B-1401).
- إصلاح خلفية صف إجراءات المشروع في الشريط الجانبي.
- تحديث قوائم النماذج الاحتياطية.
- وسم محايد لإصدارات الأجساد غير المراجَعة.
- يُحدَّث كاش نماذج Codex لكل مستخدم في مجلده الخاص، وتبقى النماذج الداخلية مخفية.
- تشرح الموصلات سبب حجب إعداد المالك في تثبيت جديد (B-1405).
- كلمة المرور الخاطئة لم تعد تُخرجك من حسابك، ولم تعد الجاهزية تُطلق تنبيهات زائفة.
- أُعيد ترتيب شريط أدوات المشروع.
- **أمان:** أُغلق مسار للاستيلاء على الحساب عبر ربط SSO (B-1410)، وأُزيل ربط SSO من قِبل المشرف.
- Cursor وKimi وDeepSeek معطّلة ومخفية؛ الجلسات السابقة تبقى مقروءة.

- إضافة مفتاح مرور جديد تطلب كلمة مرورك الحالية؛ مفاتيح المرور القديمة تبقى للدخول وتحمل شارة «أعِد
  التسجيل».
- في الموصلات تظهر نافذة «تأكيد الهوية» بدل «اخرج ثم ادخل مجدداً»، وكلمة المرور الخاطئة لا تُخرجك.
- دخول المؤسسة الموحّد (SSO) تجريبي ومطفأ افتراضياً (`OIDC_ENABLED`، و`OIDC_JIT_ENABLED` لإنشاء
  الحسابات عند أول دخول). حين يفعّله المشغّل: يربط العضو حسابه بنفسه من «الملف الشخصي > الأمان»، ويدخل
  العضو المرتبط عبر مزوّد الهوية وحده. سيُعاد تصميمه موصلاً قابلاً للتركيب في إصدار قادم.
- لم يعد تحديث OpenCode مقيّداً بإصدار محدّد.
- النص البرمجي المضمَّن في المحادثة قابل للنقر: الرابط يُفتح وغيره يُنسخ.
- زرّ لإخفاء الوكلاء المكتملين في بطاقة حالة الوكلاء.
- **أمان:** إنشاء مشروع على مسار مشروع قائم لا يكشف وجوده لغير الأعضاء (B-1423).

> **قيد معروف (B-1424):** في التثبيتات المحدَّثة بزر التحديث لا يعمل تأكيد الهوية عبر SSO للموصلات بعد؛
> كلمة المرور ومفتاح المرور يعملان.

### English

- The member who started a turn can steer it without approval; another member's steer still needs
  the starter's consent.
- The update confirm card is hidden while an update is running.
- The update dialog names the real blocker and states the disk shortfall when space is low.
- If an update finished while the dialog was closed, a success notice appears after reconnect, once,
  and only after the update is confirmed activated.
- Your message bubble appears immediately on send, without waiting for the save.
- Qwen stays disabled; this release carries internal groundwork, switched off, for a Qwen Coding Plan
  key through OpenCode that users do not see.
- The owner and admins can choose the invite link duration (up to 30 days).
- Answering a STOP request now stops the turn.
- Stuck workflow spinner and settle fixes (B-1400/B-1401).
- Sidebar project action row fill fix.
- Updated fallback model catalogs.
- A neutral label for unreviewed harness versions.
- Each user's Codex models cache is refreshed in their own home, and internal models stay hidden.
- Connectors explain why owner setup is blocked on a fresh install (B-1405).
- A wrong password no longer signs you out, and readiness no longer fires false prompts.
- The project toolbar is reordered.
- **Security:** closed an account-takeover path via SSO linking (B-1410); admin-initiated SSO linking is removed.
- Cursor, Kimi and DeepSeek are disabled and hidden; old sessions stay readable.

- Adding a new passkey asks for your current password; older passkeys still sign you in and show a
  "re-register" badge.
- Connectors show an inline step-up dialog instead of "sign out and sign in again", and a wrong
  password does not sign you out.
- Organization SSO sign-in (OIDC) is experimental and off by default (`OIDC_ENABLED`, plus
  `OIDC_JIT_ENABLED` to create accounts on first sign-in). When the operator enables it, members link
  their own account from Profile > Security, and a linked member signs in through the identity provider only. It
  will be redesigned as a pluggable connector in a coming release.
- OpenCode updates are no longer tied to one pinned release.
- Inline code in chat is clickable: a link opens, anything else is copied.
- A toggle hides completed agents in the agent status card.
- **Security:** creating a project at an existing project's path no longer reveals it to non-members
  (B-1423).

> **Known limitation (B-1424):** on installs updated with the update button, SSO step-up for
> connectors does not work yet; password and passkey step-up work.

---

## الإصدار 2.3.0.11 — اكتمال سلسلة الترقية وتفعيل تحديث أمتن

ما الذي ستلاحظه:

- يعود codex-sdk إلى 0.157.1. حدّث من 2.3.0.10؛ العقد الأقدم لا تترقى إلى هذا الإصدار مباشرة.
- عقدة لم تُشغّل ورشة Claude من جذرها الحيّ لم تعد تفشل فحص إعادة التشغيل الآمنة عند التفعيل.
- إن فشل فحص السلامة، تعرض نافذة التحديث وسجلّها السبب وتقول إن المحاولة لن تُعاد تلقائياً:
  عالج السبب ثم أكّد التفعيل مجدداً.
- لم يعد Qwen وHermes متاحين في اختيار المزوّد؛ محادثاتهما السابقة تبقى مقروءة.
- ناقل GLM عبر OpenCode يعمل مجدداً بعد تثبيت OpenCode 1.18.32.
- حين يُحجَب إرسالٌ بحاجز صلاحيات، تشرح بطاقة صندوق الإرسال السبب وتعرض المتابعة في محادثة جديدة،
  وللمالك رابط يفتح الإعدادات ← النظام لمراجعة الحجب وفكّه.
- سجلّ مهمة التحديث يعرض سبب فشل بناء الإصدار الجديد.
- أُزيل شريط تغيّر المراجعة من المحادثة؛ سهم الانتقال إلى الأسفل وحده يشير إلى التحديث.

### English

- codex-sdk returns to 0.157.1. Update from 2.3.0.10; older nodes cannot upgrade to this release
  directly.
- A node whose live root never ran a Claude workflow no longer fails the safe-restart check on
  activation.
- If the safety check fails, the update dialog and job log show the reason and say it will not be
  retried automatically: fix the cause, then confirm activation again.
- Qwen and Hermes are no longer offered as providers; their earlier conversations stay readable.
- The GLM carrier through OpenCode runs again with OpenCode pinned to 1.18.32.
- When a send is blocked by a permission fence, the outbox card explains why and offers to continue
  in a new conversation; the owner gets a link into Settings → System to review and unlock it.
- The update job log shows why building the new release failed.
- The history-revision banner is gone from chat; the jump-down arrow alone signals a refresh.

---

## الإصدار 2.3.0.8 — رصيد Codex الإضافي ومحادثة الفريق (مطفأة)

ما الذي ستلاحظه:

- يظهر رصيد Codex الإضافي في مؤشّر الاستهلاك أعلى الصفحة وفي شريط الحصة المطوي. جلسة Codex
  تعرض شارة رصيدها وحدها.
- في المحادثة زر واحد فقط لـ«تحميل كل الرسائل»، ويعرض حالة التحميل.
- البناء والمعاينة في النسخ المعزولة من المستودع يستخدمان الأقفال نفسها التي تستخدمها النسخة الرئيسية.
- محادثة الفريق داخل الجلسة ميزة جديدة مطفأة افتراضياً: حوار بين الأعضاء لا يصل إلى الوكيل.
  تبقى مطفأة حتى تتوفر واجهة لإدارة الأعضاء.

قيد معروف: ما زال Qwen يوقف دوره عند انقطاع الشبكة (مُتابَع).

### English

- Codex extra credits appear in the header usage indicator and the collapsed quota rail; a Codex
  session shows only its own badge.
- Chat has a single "load all messages" control, with a loading state.
- Builds and previews in linked worktrees share the same locks as the main checkout.
- Internal session team chat is new and off by default: a members-only conversation that never
  reaches the agent. It stays off until a member-management UI exists.

Known limitation: Qwen still stops its turn on network loss (tracked).

---

## الإصدار 2.3.0.7 — حذف مزوّد Gemini وحدود العضوية وإيقاف الدورات

مرشح بتاريخ 2026-09-25 لاحق للإصدار المنشور `2.3.0.6`.

ما الذي يتغير عند نشره:

- حذف مزوّد Gemini CLI بالكامل: الخادم والعميل والموثّقات والحزم. نماذج Google تبقى
  متاحة عبر Antigravity و OpenCode و Cursor. الطلبات القديمة التي تسمّي "gemini"
  ترفع استثناء؛ طلبات HTTP ترد بـ 400 بدلاً من 403.
- إصلاح تبويب المراجع: لا يظهر خطأ 503 عند عدم تسجيل مزوّد مدرج.
- حدود العضوية لكل دورة: عند إضافة أو حذف عضو من مشروع، تتوقف دوراتهم الجارية فوراً
  وتُغلق اتصالاتهم.
- إيقاف الدورات على تغيير المستخدم: تعطيل أو حذف أو خفض مستخدم يوقف جميع دوراتهم
  الجارية ويُغلق اتصالات الدردشة والـ shell والـ terminal. الأعضاء يرون إشعار محايد.
- تحسينات الواجهة: خيار عرض استهلاك العتاد على الهاتف، إزالة شارة الوكيل المكرّرة، نقل
  زرّ الانتقال للأسفل عن شريط الحالة.

قيد معروف: ما زال Qwen يوقف دوره عند انقطاع الشبكة (مُتابَع).

### English

Candidate dated 2026-09-25, following published `2.3.0.6`.

What changes when published:

- Gemini CLI provider removed completely: server, client, docs and packages gone.
  Google model names remain available via Antigravity, OpenCode and Cursor. Old
  requests naming "gemini" get a typed refusal; HTTP requests return 400 instead
  of 403.
- References tab fixed: no 503 when a listed provider is unavailable.
- Project membership per run: adding or removing a member stops their running
  turns immediately and closes their connections.
- User changes stop turns: disabling, deleting or downgrading a user stops all
  their running agent turns and closes chat, shell and terminal connections.
  Other members see a neutral stop notice.
- UI improvements: hardware-usage toggle on mobile, removed redundant agent
  pill, jump-to-bottom button moved away from status bar.

Known limitation: Qwen still stops its turn on network loss (tracked).

---

## الإصدار 2.3.0.6 — محفظة الجهاز وحدود المشروع واستعادة نموذج الجلسة

مرشح بتاريخ 2026-09-25 لاحق للإصدار المنشور `2.3.0.5`.

ما الذي يتغير عند نشره:

- تعود محفظة الحسابات الجهازية: تُحفظ بيانات دخولك بهويتك الفريدة عبر الجلسات.
- المشاريع تحصل على حدود عضوية: من يدخل أي مشروع يُحدّد دوره ورؤيته.
- استعادة نموذج الجلسة: عند إعادة الإقلاع، يُسترجع النموذج النشط لكل جلسة من
  ذاكرة الحالة السابقة.
- تحديثات الموصلات والأداة موحّدة: مسار واحد آمن لتحديث نسخ النماذج المستخدمة.
- قياس التكاليف المتقدم: نظام جديد غير فعّال بانتظار التفعيل الموضعي.
- إصلاحات الفحوص: مقارنة أرقام الإصدارات تعمل بأمان مع الصيغ المختلفة.

### English

Candidate dated 2026-09-25, following published `2.3.0.5`.

What changes when published:

- Device account wallets return: your login is saved with your unique identity
  across sessions.
- Projects gain membership boundaries: anyone entering a project has their role
  and visibility set.
- Session model recovery: on restart, the active model for each session is
  restored from prior state.
- Unified connector and harness updates: one secure path to update active model
  versions.
- Advanced cost tracking: new system added but dormant, pending local activation.
- Version check fixes: release numbers now safely compare with different formats.

## الإصدار 2.3.0.3 — حد أوضح للحوكمة ومنشأ إصدار قابل للتحقق

مرشح بتاريخ 2026-09-24 لاحق للإصدار المنشور `2.3.0.2`. ما زال بانتظار مراجعة
QA المستقلة النهائية، ولم يُنشر أو يُفعّل على خادم.

ما الذي يتغير عند نشره:

- تفصل معمارية المنتج ومسارات الكتابة بين مستودع المنتج والحوكمة الحية.
- تقرأ اللوحة من كتالوج نظام ثابت وتفشل مغلقة عند غيابه أو فساده، بلا fallback.
- تبقى تعليمات مشروع Codex مفعلة من دون جذور كتابة خارج مساحة العمل.
- يصبح التصدير العام قابلاً للتحقق والاستئناف مع تثبيت النسب والبصمات.
- تستخدم أسرار النماذج المحلية دوالاً مخصصة لا تصل إلى بيانات اعتماد الموصلات.

مقارن ADR-169 غير نشط، ولا ينشر المرشح كتالوج الحوكمة أو لقطتها ولا يفعّل
خادماً.

[ملاحظات الإصدار الكاملة / Full release notes](../releases/2.3.0.3.md)

### English

Candidate dated 2026-09-24 following published `2.3.0.2`. It remains pending
final independent QA and has not been published or activated on a server.

Once published, it separates product files from live governance writes, reads
the board through a fail-closed immutable catalog, keeps Codex project
instructions enabled without external writable roots, hardens resumable public
export provenance, and narrows local-model access to its own secret namespace.
The ADR-169 comparator remains inactive, and the candidate does not publish a
governance catalog/snapshot or activate a server.

## الإصدار 2.3.0.2 — إصدار قابل للاستئناف، ومحادثة ونماذج محلية أكثر ثباتاً

إصدار منشور بتاريخ 2026-09-24 لاحق للإصدار `2.3.0.1`.

ما الذي تغير في الإصدار:

- تحديث المحادثة والانتقال إلى آخرها صار أكثر اتساقاً.
- تستعاد ردود OpenCode الحية التي انقطعت، ويظهر خطأ المزوّد المحدد بدلاً من
  رسالة عامة.
- سجل المحادثة يتحمل إنشاء الجلسة المتأخر وفجوات العرض في الأدوار الطويلة.
- رفض مفتاح نموذج محلي لا يسجّلك خروجاً، وتظهر أخطاء المصادقة `422` بوضوح أكبر.
- توثيق SSO ومسارات OIDC/PKCE وZitadel يشير إلى المرجع المعتمد.
- أصبح تنفيذ الإصدار نفسه قابلاً للاستئناف بعد فشل آمن، مع حارس لتصدير المحتوى
  العام (T-1832).

[ملاحظات الإصدار الكاملة / Full release notes](../releases/2.3.0.2.md)

### English

Published release dated 2026-09-24, following `2.3.0.1`.

What changed in the release:

- Chat refresh and moving to the newest message are more consistent.
- Dropped OpenCode live replies are recovered, and provider-specific errors are
  shown instead of generic failures.
- Chat history tolerates late session creation and display gaps during long turns.
- A rejected local-model key no longer signs you out, and `422` authentication
  errors are clearer.
- SSO documentation and the OIDC/PKCE and Zitadel paths point to the approved
  canonical reference.
- The release process itself can safely resume after failure and guards public
  content export (T-1832).

---

## الإصدار 2.3.0.1 — إصلاح ربط Claude والتثبيت الجديد، وأساس دخول موحّد

إصدار 2026-09-22 لاحق لإصدار 2.3.0.0 المنشور، يرفع مقطع البناء وحده. يجمع إصلاحين
تلمسهما مباشرةً، وأساس دخول موحّد معطَّل افتراضياً.

ما الذي ستلاحظه:

- ربط حساب Claude صار تسجيل دخول كاملاً افتراضياً، فيقرأ الحصة ولا يتوقّف لاحقاً.
  وإن كان ربطك جزئياً أو فارغاً فسترى الآن تنبيهاً صريحاً: «الربط غير مكتمل — أعد
  الربط» مع زرّ لإعادة الربط، بدل ربط صامت قد يتعطّل دون إشعار.

- التثبيت الجديد على عقدة صار يختم أرشيف النسخة المخدومة فلا يبقى ناقصاً، مع فحوص
  تمهيدية إضافية قبل التحديث.

- منتقي النماذج صار يعرض النماذج المتاحة فعلاً فقط ولا يقدّم كتالوجاً قديماً بعد
  تغيّر الحالة، مع حفظ الاسم المستعار الذي اخترته عند التقاط السياق.

- منبثقة استهلاك السياق صارت أصغر وأهدأ بصرياً، وانتقلت إدارة النماذج المحلية إلى
  شبكة عدّة الوكلاء في الإعدادات لتناسق أوضح.

- أساس دخول موحّد (SSO) دخل الكود لكنه **معطَّل افتراضياً**: لا يتغيّر شيء في شاشة
  الدخول ما لم يُفعِّله المشغّل بإعداد صريح؛ وحتى حينها يبقى محكوماً بحارس
  فاشل-الإغلاق. تفعيله قرار منفصل لكل عقدة.

### English

Release dated 2026-09-22, following the published 2.3.0.0 and advancing the build
segment only. It bundles two directly visible fixes plus a single-sign-on
groundwork that is disabled by default.

What you will notice:

- The Claude account link is now a full sign-in by default, so it reads usage and
  does not silently stop working. If your link is partial or empty, you now see
  an explicit "your link is incomplete — re-link" notice with a re-link button,
  instead of a silent link that could fail without warning.

- A fresh install on a node now seals the served archive so it is not left
  incomplete, with extra preflight checks before an update.

- The model picker now shows only the actually available models and no longer
  serves a stale catalog after state changes, and it preserves the alias you
  chose when the context is captured.

- The context-usage popover is now smaller and visually quieter, and local-models
  management has moved into the agents harness grid in Settings for clearer
  consistency.

- Single-sign-on (SSO) groundwork has landed but is **disabled by default**:
  nothing changes on the login screen unless an operator enables it with explicit
  configuration, and even then it stays behind a fail-closed guard. Enabling it
  is a separate per-node decision.

---

## الإصدار 2.3.0.0 — خوادم النماذج المحلية، ومسار تحديث أمتن

إصدار 2026-09-21 لاحق لإصدار 2.2.0.0 المنشور، ويضمّ أيضاً تغييرات دورة 2.2.0.1
المحلية التي لم تُنشَر سابقاً. الرقم `2.3.0.0`: إدارة خوادم النماذج المحلية ميزة
جديدة، فارتفع مقطع الميزة من `2` إلى `3` وأُعيد مقطعا الإصلاح والبناء إلى الصفر؛
ولا تغيير معماري جديد بعد 2.0.0.0 فبقي مقطع المعمارية `2`.

ما الذي ستلاحظه:

- خوادم النماذج المحلية: صار بإمكانك إضافة خادم نموذج محلي (مثل Ollama) من
  الإعدادات واستعماله مزوّداً داخل نسّاج. كل خادم محصور بمالكه، ومصادر طلباته
  مقيّدة بحارس صريح فلا يصل إليه غير أصله المعتمد.

- مسار التحديث داخل التطبيق صار أمتن: نسّاج يعتمد الآن نقلاً مثبّتاً لعفريت PM2
  واحد تحت إدارة النظام، مع حارس ملكية للمُشرف وعقد مصالحة يمنع ازدواج العفريت.
  أُضيفت مرشّحات استعادة محلية وتراجع يدوي محدود، وانتقال محكوم للتحديث دون
  اتصال، ويُتحقَّق من أهلية أي بناء محفوظ قبل قبوله. المحصّلة: تحديثات أهدأ
  وأقدر على التعافي دون تدخّل يدوي.

- تحسينات واجهة صغيرة: شريحة حصة الدورة لم تعد ترتجف أثناء تحميل نوافذ المزوّد،
  وتظهر شارة خطأ واضحة بدل شريحة قديمة حين يتعذّر قراءة الحصة؛ خفّ تشبّع لون
  الشريط الجانبي في الوضع الفاتح لسمة AlKindy؛ في المحادثة لم تعد شارة الاختصار
  تعترض النقر على حقل «غير ذلك» وصار الحقل يتلقّى التركيز فوراً فلا تضيع أوّل
  الضغطات؛ وإشعار `/btw` صار يتخطّى الدورة الفارغة فيظهر الجواب الحقيقي.

- صيانة التشغيل: سكربت مصالحة يضمن عفريت PM2 واحداً ويحصد التطبيقات اليتيمة بحسب
  المنفذ، وتصليب لبوابة التصدير العام.

### English

Release dated 2026-09-21, following the published 2.2.0.0 and folding in the
local 2.2.0.1 cycle. `2.3.0.0`: local model-server management is a new feature,
so the feature segment advances from `2` to `3` and the fix and build segments
reset; no new architectural change lands after 2.0.0.0, so architecture stays
`2`.

What you will notice:

- Local model servers: add a local model server (for example Ollama) from
  Settings and use it as a provider inside Nassaj. Each server is scoped to its
  owner, and its request origins are bound by an explicit guard.

- A hardened in-app update path: Nassaj now uses a pinned single PM2 daemon
  under the system manager, with a supervisor ownership guard and a
  reconciliation contract that prevents a duplicate daemon. Local recovery
  candidates, bounded manual rollback, a governed offline update transition, and
  qualification of any retained build before admission make updates quieter and
  more able to recover without manual intervention.

- Small UI improvements: the cycle-quota chip no longer flickers while provider
  windows load and shows a clear error badge instead of a stale chip when the
  quota read fails; the AlKindy light-mode sidebar tint is softened; in chat the
  shortcut badge no longer intercepts clicks on the "Other" input and the input
  focuses immediately so early keystrokes are not lost; and the `/btw`
  notification skips the empty cycle so the real answer is shown.

- Operations maintenance: a reconcile script enforces a single PM2 daemon and
  reaps orphaned apps by port, plus public-export gate hardening.

## الإصدار 2.2.0.1 — دورة تطوير محلية بعد 2.2.0.0

دورة تطوير محلية لاحقة لإصدار 2.2.0.0 المنشور، مؤرخة في 2026-09-19. لم تُضف
إليها تغييرات بعد، ولا تعني بناءً أو وسماً أو نشراً أو تفعيل عقدة.

### English

Local development cycle after the published 2.2.0.0 release, dated 2026-09-19.
No changes have landed yet; it does not claim a build, tag, publication, or node
activation.

## الإصدار 2.2.0.0 — نشر الصفحات العامة من الوكيل مباشرة، وإصلاحات أمان في الاعتمادات

إصدار 2026-09-19 لاحق لإصدار 2.1.0.0 المنشور، ويضمّ أيضاً تغييرات دورة
2.1.0.1 المحلية التي لم تُنشَر سابقاً. الرقم `2.2.0.0`: توجيه كل وكيل عند
الإطلاق إلى ناشر الصفحات العامة ميزة جديدة، فارتفع مقطع الميزة وأُعيد مقطعا
الإصلاح والبناء إلى الصفر.

ما الذي ستلاحظه:

- عند طلب صفحة هبوط أو موقع عام من أي وكيل، صار نسّاج يوجّهه من كود الإطلاق —
  لكل مزوّد — إلى النشر عبر ناشر الصفحات العامة في مخزن محتوى خارج شجرة تثبيت
  نسّاج، ويعيد له رابطاً جاهزاً على أصل العقدة العام (`https://<عقدة>/<site-id>/`)
  متى كان `NASSAJ_PUBLIC_ORIGIN` مضبوطاً؛ على عقدة بلا هذا المتغيّر يحصل الوكيل
  على المسار وحده بلا مضيف. وعند كلود تحديداً، محاولة كتابة ملف مباشرة داخل
  `dist/` أو `dist-server/` التابعين لنسّاج تُرفض، وجواب الرفض هو الأمر الصحيح
  الجاهز للتنفيذ.
  سبب الميزة: صفحة زُرعت يدوياً داخل `dist/` كسرت تحديث العقدة برسالة مبهمة
  `client_asset_manifest_changed`، وكانت ستُمحى عند أول تبديل جيل عميل. مربّع
  حوار التحديث صار يسرد عند هذا الخطأ أسماء الملفات الدخيلة والناقصة والمتغيّرة
  بدقّة. معرّفات المواقع المحجوزة تُرفض وقت النشر، والناشر يُشحن ضمن حزمة
  تحديث العقدة نفسها.
  حدود معروفة بصراحة: الصفحات تعيش على دومين العقدة نفسه تحت مسار، لا دعم
  لدومين مخصّص؛ والكتابة عبر أوامر الصدفة لا يعترضها هذا القفص — فحص المانيفست
  في مربّع حوار التحديث هو شبكة الأمان الخلفية، لا القفص نفسه.

- (من دورة 2.1.0.1) رفض بوّابة صيانة التحديث صار يظهر داخل لوح الطرفية كلافتة
  بسبب مصنَّف بدل لوح أسود صامت، ولكل رفض سطر تسجيل خادمي يسمّي سببه. انقطاع
  الطرفية صار يُميَّز برمز الإغلاق: الرفض القاطع نهائي، وأي انقطاع آخر (منها
  إعادة تشغيل الخادم) يعيد الارتباط. حقل لصق رمز كلود عاد ظاهراً للمالك، فصار
  بإمكانه إكمال الربط الذي يبدأه `claude setup-token` ولا يحفظ رمزه. رمز
  الاشتراك لا يُحدَّد افتراضاً لأي موضع، واختيار موضع يستدعي تحذيراً يسمّيه.
  ما **لم** يُعالَج: الطرفية السوداء نفسها على عقدة أخرى؛ تحسينات البوّابة
  تشخيصية في ذاتها ولا تُنسب إلى إصلاح ذلك العطل.

- إصلاحات أمان وُجدت في مراجعة ما قبل الإصدار:
  - حفظ أو حذف اعتماد مزوّد (كلود، Codex، OpenCode) صار يُطبَّق دائماً على شجرة
    العضو نفسه، حتى وهو حامل منحة اعتماد من عضو آخر؛ كان يمكن أن يقع في شجرة
    المانح (B-1251).
  - رمز اشتراك كلود الشخصي يُرفض خادمياً في كل موضع إلا فتحة كلود نفسها:
    OpenCode وCodex ومفاتيح المزوّدين ومفاتيح API الموصلات (B-1252).
  - الفشل العادي لم يعد يُبلَّغ كأن «صيانة التحديث فعّالة» في أي من أسطح
    الرفض الخمسة، مع بقاء كل رفض رافضاً كما هو، ونص خطأ الخادم صار يُعقَّم قبل
    وصوله إلى لوح الطرفية (B-1253).

  **تنبيه للمشغّل:** على أي عقدة استُعملت فيها منحة اعتماد قبل هذا الإصدار، قد
  يكون مفتاح العضو المُستفيد موجوداً فعلاً داخل `settings.json` أو `auth.json`
  الخاصّين بـ**المانح** نفسه، ولم يعد العضو المُستفيد يراه أو يقدر على حذفه من
  واجهته. على كل مانح مراجعة إعدادات مزوّديه بنفسه عن اعتماد ليس له وإزالته
  (B-1255).

- لوحة المشروع: نسبة المرحلة صارت تُحسب من مهامها فقط، والمرحلة بلا مهام
  تُشتقّ من حالتها (منتهية = 100، لم تبدأ = 0، قيد التنفيذ تُعرض «—» وتُستبعد)
  بدل إسقاطها من الحساب — فالأرقام الكلية على لوحات فيها مراحل كثيرة لم تبدأ
  بعد تنخفض إلى قيمتها الصادقة (T-1809، B-1249).

- المنسّق: حين يكون جذر مشروع الجلسة مجهولاً لا يُحقن شيء؛ متغيّر
  `NASSAJ_COORDINATOR_REPO_ROOT` لم يعد له أي أثر ويمكن حذفه من `.env`
  (T-1810، B-1250).

قيود معروفة مستمرّة: تجميع استيعاب الاستخدام قد يتوقف حتى إعادة التشغيل إن
تجاوز التحديث انتظار البوّابة أثناء تفعيل `USAGE_INGEST_BACKFILL=on` (B-1254).

### English

Release dated 2026-09-19, following published 2.1.0.0, and folding in the
local 2.1.0.1 cycle's changes, which were never released on their own.
`2.2.0.0`: guiding every agent at launch to the public-page publisher is a
new feature, so the feature segment advances and the fix and build segments
reset.

What you will notice:

- When any agent is asked for a landing page or public site, Nassaj now
  guides it — from launch-time code, for every provider — to publish through
  the public-page publisher into a content store outside the Nassaj
  installation tree, and hands back a ready link on the node's public origin
  (`https://<node>/<site-id>/`) when `NASSAJ_PUBLIC_ORIGIN` is configured; on
  a node without that variable the agent gets the path alone, without a host.
  For Claude specifically, a direct file write into Nassaj's own `dist/` or
  `dist-server/` is refused, and the refusal's answer is the correct,
  runnable command.
  Why the feature exists: a page planted by hand inside `dist/` broke that
  node's updates with an opaque `client_asset_manifest_changed`, and would have
  been erased by the next client generation swap. The update dialog now lists
  the exact unexpected, missing and changed files when that error occurs.
  Reserved site ids are rejected at publish time, and the publisher ships
  inside the node's own update bundle.
  Known limits, stated plainly: pages live on the node's own domain under a
  path, with no custom-domain support; writes through shell commands are not
  intercepted by this cage — the manifest check in the update dialog is the
  backstop, not the cage itself.

- (From the 2.1.0.1 cycle) An update-gate refusal now shows in the terminal
  pane as a banner with a classified reason instead of a silent black pane,
  and every refusal has a server-side log line naming its cause. A terminal
  drop is classified by its close code: an outright refusal is final, while
  any other drop — a server restart included — re-attaches. The Claude token
  paste field is visible to the owner again, so an owner can finish the link
  that `claude setup-token` starts but never stores. A subscription token is
  no longer preselected into any slot, and ticking one raises a warning that
  names it.
  What this **still does not** address: the black terminal itself on the
  operator node; the gate improvements above are diagnostic in their own
  right and are not credited with fixing that failure.

- Security fixes found in pre-release review:
  - Saving or deleting a provider credential (Claude, Codex, OpenCode) now
    always acts on the member's own account, even while holding a credential
    grant from another member; it could previously land in the grantor's
    tree (B-1251).
  - A personal Claude subscription token is now refused server-side
    everywhere except Claude's own slot: OpenCode, Codex, vendor keys, and
    connector API keys (B-1252).
  - An ordinary failure is no longer reported as "update maintenance is
    active" at any of the five refusal surfaces, while every refusal still
    refuses; server error text is now sanitized before it reaches the
    terminal pane (B-1253).

  **OPERATOR ACTION NOTE:** on any node where a credential grant was used
  before this release, the grantee's personal key may already sit in the
  **grantor's** own `settings.json` or `auth.json`, and the grantee can no
  longer see or delete it from their own UI. Grantors should check their own
  provider settings for a credential that is not theirs and remove it
  (B-1255).

- Project board: a phase's percentage now comes from its own tasks only, and
  a phase with no tasks is derived from its status (done = 100, not started
  = 0, in progress shown as "—" and excluded) instead of being dropped from
  the calculation — overall numbers on boards with many not-yet-started
  phases go down to the truthful value (T-1809, B-1249).

- Coordinator: when a session's project root is unknown, nothing is
  injected; the `NASSAJ_COORDINATOR_REPO_ROOT` variable no longer has any
  effect and can be removed from `.env` (T-1810, B-1250).

Known limitation carried forward: usage-ingestion backfill may stop until a
restart if an update outlasts the gate wait while `USAGE_INGEST_BACKFILL=on`
(B-1254).

## الإصدار 2.1.0.0 — نشر محتوى الصفحات العامة خارج شجرة نسّاج

إصدار 2026-09-18 لاحق لإصدار 2.0.0.0 المنشور. الرقم `2.1.0.0`: آلية نشر محتوى
الصفحات العامة ميزة جديدة، فارتفع مقطع الميزة وأُعيد مقطعا الإصلاح والبناء إلى
الصفر.

ما الذي ستلاحظه: الصفحة العامة التي كانت تُزرع يدوياً داخل `dist` صار لها مخزن
مستقل خارج شجرة التطبيق، فلم تعد تكسر تحديثات العقدة ولا يمحوها تبديل جيل
العميل. النشر ذرّي: لا يظهر للزائر إلا تبديل المؤشر بعد اكتمال النسخة.

- T-1798: جذر محتوى خارجي من `NASSAJ_PUBLIC_CONTENT_ROOT` أو
  `$XDG_DATA_HOME/nassaj-dev/public-content`، ويُرفض أي جذر داخل جذر التطبيق.
- T-1799: `scripts/public-page-publish.mjs` للنشر والتراجع والسحب والاستعادة
  والسرد، بنسخ معنونة بالمحتوى لا تُعدّل بعد كتابتها.
- T-1800: خدمة عرض قبل `express.static(dist)` في صندوق رملي بلا
  `allow-same-origin`، بلا `Service-Worker-Allowed`، مع قراءة `O_NOFOLLOW`
  ومطابقة sha256 للبايتات المُعادة.

التفعيل على كل عقدة يبقى إجراءً مستقلاً من زر التحديث بعد فحص جاهزيتها.

### English

Release dated 2026-09-18, following published 2.0.0.0. `2.1.0.0`: the public
page content publication mechanism is a new feature, so the feature segment
advances and the fix and build segments reset.

What you will notice: the public page that used to be planted by hand inside
`dist` now has an independent store outside the application tree, so it no
longer breaks node updates and a client generation swap does not delete it.
Publication is atomic: a visitor only ever sees the pointer swap after a
revision is complete.

- T-1798: an external content root from `NASSAJ_PUBLIC_CONTENT_ROOT` or
  `$XDG_DATA_HOME/nassaj-dev/public-content`; a root inside the application
  root is refused.
- T-1799: `scripts/public-page-publish.mjs` for publish, rollback, withdraw,
  restore and list, over content-addressed revisions that are never mutated.
- T-1800: a serving path mounted before `express.static(dist)`, sandboxed
  without `allow-same-origin`, never emitting `Service-Worker-Allowed`, reading
  every segment with `O_NOFOLLOW` and matching the sha256 of returned bytes.

Node activation remains a separate per-node action from the update button.

## الإصدار 2.0.0.1 — دورة تطوير محلية بعد 2.0.0.0

دورة تطوير محلية لاحقة لإصدار 2.0.0.0 المنشور، مؤرخة في 2026-09-17. لم تُضف
إليها تغييرات بعد، ولا تعني بناءً أو وسماً أو نشراً أو تفعيل عقدة.

### English

Local development cycle after the published 2.0.0.0 release, dated 2026-09-17.
No changes have landed yet; it does not claim a build, tag, publication, or node
activation.

## الإصدار 2.0.0.0 — صفحات عامة محكومة وتحسينات المحادثة

إصدار 2026-09-17 لاحق لإصدار 1.48.0.6. الرقم الصحيح هو
`2.0.0.0`: إضافة نطاق الصفحات العامة المحكوم في T-1796 تغيير معماري، لذلك
ارتفع مقطع المعمارية وأُعيدت المقاطع التابعة إلى الصفر. يشمل الإصدار:

- أوامر slash العربية وتحصين توجيه الجلسات والأوامر الجانبية غير السليمة.
- استعادة إحصاءات تكلفة Codex، وتشخيص واسترداد شريط سجل المحادثة غير المتاح.
- إظهار تبويبات الشريط الجانبي الثلاثة للمستخدمين الموثقين، وتحسين تصنيف فشل
  كتالوج النماذج (B-1203).
- مشاركة مستندات ومعاينات HTML معزولة بعمليات فرعية محدودة.
- تذكير دفع الالتزامات بجوار المشروع، وإصلاح قراءة سياق Codex الأصلي.
- T-1796: أساس صفحات عامة مستقل: صفحة شعار ثابتة وخدمة عرض مستقلة، وقارئ
  محدود وقفل نشر على مستوى النواة؛ لا يشمل ناشراً عاماً مكتملاً أو منح/سحب
  الوصول.
- قائمة الإجراءات الجماعية في الشريط الجانبي لا تدخل الإصدار؛ تغييراتها رُجعت.
- تثبيت أدوات CLI وتحديثها من واجهة المالك لا يدخلان الإصدار؛ أُزيلت مساراتهما
  منه.

تفعيل الإصدار على كل عقدة يبقى من زر التحديث وبعد فحص جاهزيتها.

### English

Release dated 2026-09-17, following 1.48.0.6. `2.0.0.0` is the
correct version: T-1796 adds a governed public-pages domain, so the architecture
segment advances and dependent segments reset. The release covers Arabic slash
commands, Codex cost-statistics and native-context recovery, diagnosable and
recoverable unavailable conversation history, authenticated sidebar tabs,
model-catalog failure classification (B-1203), isolated document previews, a
pending-push reminder, and the public-pages foundation: a static logo page,
standalone service, bounded reader, and publication lock. It does not include a
complete public publisher or access grant/revoke flows. The reverted sidebar
bulk-actions menu and owner CLI install/update flows are excluded.

Activation remains a separate per-node owner action.

[ملاحظات الإصدار الكاملة / Full release notes](../releases/2.0.0.0.md)

## الإصدار 1.48.0.6 — إعادة محاولة تحديث حقيقية

إصدار 2026-09-16 يصلح زر إعادة المحاولة بعد فشل بناء أو تفعيل سابق.

- «بدء محاولة جديدة» ينشئ الآن مهمة مستقلة للإصدار المعروض، ولا يعيد استعمال
  المهمة الطرفية القديمة.
- لا توجد هجرة قاعدة بيانات أو تغييرات في إعدادات العقد.
- تفعيل الإصدار على كل عقدة يبقى من زر التحديث وبعد فحص جاهزيتها.

### English

Patch release dated 2026-09-16. A retry after a terminal update failure now
creates a distinct governed job instead of reusing the dead attempt. It carries
no database migration or node-configuration change; activation remains a
separate per-node owner action.

[ملاحظات الإصدار الكاملة / Full release notes](../releases/1.48.0.6.md)

## الإصدار 1.48.0.2 — تحديث متوافق وتجهيز آمن للموصلات الجديدة

إصدار 2026-09-15 يعالج سبب فشل بناء التحديث في مشروع-أ، ويضم الالتزامين الجديدين الخاصين بتجهيز الموصلات.

- يستطيع محدّث `v1.47.0.18` على Node 24 الآن قبول حاضنة SQLite وبناء المرشح؛ أضيف اختبار يحاكي قاعدة التحقق القديمة حرفياً (B-1211).
- أضيف تجهيز مقيد لموصلات DCR المدعومة في التثبيتات الجديدة، مع إثبات الأصل والثقة، ومنع تكرار أي أثر خارجي غير محسوم (ADR-162).
- لا تتغير واجهة المستخدم، ولا تُفعّل Google أو Canva أو BYO، ولا تصبح التثبيتات القائمة مؤهلة تلقائياً.
- نشر الإصدار لا يحدّث العقد تلقائياً؛ يظل التفعيل عبر زر التحديث والمسار المحكوم لكل عقدة.

### English

Patch build dated 2026-09-15. It makes the update capsule admissible to the `v1.47.0.18` Node 24 verifier and includes the two new bounded connector-provisioning commits. Provisioning remains fail-closed, applies only to genuinely new installations and supported DCR providers, adds no UI, and does not activate Google, Canva, BYO apps, or any fleet node automatically.

[ملاحظات الإصدار الكاملة / Full release notes](../releases/1.48.0.2.md)

## الإصدار 1.48.0.1 — استعادة إشراف PM2 ومنع تكرار العفريت

إصدار تصحيحي بتاريخ 2026-09-15 يمنع مرصاد الحياة من إنشاء مشرف PM2 موازٍ عندما يغيب ملف التحكم أو المقبس.

- صار المرصاد يأخذ هوية عملية نسّاج من `/health` ولا يستدعي أوامر `pm2 pid` أو `pm2 jlist`.
- يبقى تعطيل core dumps مطبقاً على PID المثبت من الصحة، دون توسيع صلاحية المرصاد أو منحه حق إعادة التشغيل.
- أضيف اختبار يمنع رجوع أوامر PM2 المنشئة للعفريت إلى المرصاد.
- صُححت مراجع بوابة الإصدار القديمة: ربط مصنّف سياق Codex في حاضنة الذاكرة، وبصمة/أسطر جرد كتّاب قاعدة البيانات.
- لا يتضمن الإصدار ترحيل قاعدة بيانات؛ التفعيل على كل عقدة يبقى خطوة مستقلة.

### English

Patch release dated 2026-09-15. The liveness monitor now derives the Nassaj PID from `/health` and never calls daemon-spawning PM2 reads. The release-only Codex memory harness and database-writer inventory were also synchronized with their current sources. Core dumps remain disabled for the attested process, with no database migration. Per-node activation remains separate.

[ملاحظات الإصدار الكاملة / Full release notes](../releases/1.48.0.1.md)

## الإصدار 1.48.0.0 — التحديث الموحد ووضوح السياق

إصدار 2026-09-14: أعاد المالك قبول جميع الأعمال في الجدول الشامل، وأكد اكتمال التخزين المؤقت. الحصر 56 التزامًا حتى `45d0a6222245d0177d61a8f897b09c0a2ca0abf4`، ويتضمن تعديل السياق `7855652d5` وإغلاق حاضنات الإصدار النهائية.

- يشمل التحديث الموحد، مشاركة المستندات، تعافي المحادثة، أدوات نشر عميل التطوير، وإصلاحات الإصدار والصيانة.
- يشمل مؤشر إعادة استخدام التخزين المؤقت مستقلًا عن حجم السياق، مع حفظ عتبة متابعة Claude عند 250 ألف رمز، ونسبة swap وألوان الموارد.
- نجح بناء العميل والخادم على اللقطة السابقة `7a7bdd41e` دون تغيير التشغيل الحي؛ التفعيل محجوب بـ B-1193. مثال: إنشاء ملفات جيل جديد لا يعني أن الخدمة بدأت استخدامه.
- تبقى بوابات الإصدار والقبول الحي لكل ميزة؛ قبول إدراجها لا يغير حالة المهام المحجوبة إلى مكتملة.

### English

Released 2026-09-14: the owner restored comprehensive scope and confirmed cache completion. The fixed snapshot has 56 commits through the endpoint above, including context commit `7855652d5` and final release-fixture closure.

- Includes unified updates, document sharing, chat recovery, development publication and release maintenance.
- Includes independent cache reuse, the Claude 250k continuation threshold, swap percentage and resource colors.
- Client/server build-only passed at the earlier 7a7bdd41e snapshot without changing live operation; B-1193 blocks activation. Producing a new generation does not activate it.
- Release and live-acceptance gates remain; inclusion does not mark blocked tasks complete.

[الجدول الشامل وأدلة البناء وخطة العقد / Full inventory, build evidence and node plan](../releases/1.48.0.0.md)

### إصلاحات التحضير قبل التجميد / Pre-freeze preparation fixes

- `da3a9c93d`: إغلاق B-1180 بجرد 138 موقعًا و13 اختبار mutation؛ `ecfe82801`: إغلاق B-1194 وحاضنة الأمان 24/24. / Permission inventory resolved with 138 sites and 13 mutation checks; security harness resolved with 24/24 passing.
- `68c8503b5`: lint صفر أخطاء و459 تحذيرًا، واختبارات الواجهة 3,754/3,754 وفحص أنواع العميل والخادم وقبول QA. / Preparation lint, all client tests, both typechecks and QA passed.
- `f14b03e19`: إغلاق B-1190 بربط Sharp المحدد لمسار forward فقط؛ actual 8/8 وprofile 49/49 وقبول QA. / Exact forward-only Sharp startup binding accepted with actual/profile checks and QA.
- `6708cb091` و`48a43ca37` و`45d0a6222`: إغلاق جاهزية bootstrap وحاضنات الخادم والطرفية وإيصالات التراجع قبل المرجع النهائي. / Close bootstrap readiness, server and terminal fixtures, and rollback receipts before the final reference.

## الإصدار 1.47.0.18 — العقد المثبّتة تُقلع من جديد بعد 1.47.0.17

- **B-1147:** توقّفت العقد المثبّتة بعد التحديث إلى 1.47.0.17 في وضع الصيانة لأن ترحيلاً فيه كان يعمل داخل معاملة لا تسمح به؛ صار يعمل بعدها مباشرة، فتُقلع العقدة بلا أي تغيير في بياناتها.
- العقدة التي دخلت الصيانة فعلاً تحتاج بعد التحديث `doctor --reopen-gate` وإعادة تشغيل آمنة.
- بُني محلياً وفق ADR-150 في 2026-09-12؛ التفاصيل في `docs/releases/1.47.0.18.md`.

## الإصدار 1.47.0.17 — تحديث بموافقتك، وتأجيل لا يقطع الجلسات، وصفحات العقدة المختومة

- زرّ التحديث يعرض أهم تحسينات الإصدار ويطلب موافقتك، ثم تجري إعادة التشغيل الآمنة وحدها حين تخلو العقدة، دون إنهاء أي جلسة (T-1751).
- سجلّ حيّ لخطوات التحديث أثناء تنفيذه (T-1768).
- «جهّز التحديث…» ينتظر انتهاء الجلسات الحيّة بدل الرفض، ويمكن إلغاؤه (T-1730).
- صفحات العقدة الخاصة مثل `/hub` تُخدم من ختم يملكه المالك، فلا تمنع التحديث بعد اليوم (T-1730).
- شاشة للمالك لمراجعة أسوار الصلاحيات ورفعها (T-1770).
- تنبيه الخمول يتبع مدة ذاكرة كل مزوّد، والوكلاء يُعثر عليهم خارج PATH الخاص بـpm2 (T-1765، B-1138).
- بُني محلياً وفق ADR-150 في 2026-09-12؛ التفاصيل في `docs/releases/1.47.0.17.md`.

## الإصدار 1.47.0.16 — تنبيه خمول الجلسة وإيقاف أمتن ونافذة إعدادات حقيقية

- بعد ساعة بلا رسائل يظهر تنبيه بحجم السياق الحالي ورابط لبدء محادثة نظيفة (T-1764).
- زر الإيقاف لم يعد يعلق، وقناة التحكم تنتظر المهام الخلفية فلا يُلغى نداء الوكيل التالي برفض وهمي (B-1136، B-1120).
- نافذة الإعدادات لا تُغلق عند تغيّر عرض الشاشة وصارت حواراً حقيقياً يمكن التنقل فيه بلوحة المفاتيح (B-466، B-557، B-559، B-560).
- لوحة DeepSeek «قريباً» بشعارها الرسمي، وإخفاء Gemini مؤقتاً (T-1760، T-1761، B-1133).
- فشل كتابة إعداد الموصل لم يعد يترك ملفاً سرياً على القرص (B-532، B-533، B-1118).
- بُني محلياً وفق ADR-150 في 2026-09-12؛ التفاصيل في `docs/releases/1.47.0.16.md`.

## الإصدار 1.47.0.15 — أرشفة المشاريع وتبسيط المهارات المرصودة

- قائمة سياق المشروع في الشريط الجانبي اكتسبت عنصر «أرشفة» بمربّع تأكيد؛ يبقى المشروع المؤرشف مخفياً حتى مع إطلاق وكيل عليه، وإنشاء مشروع صريح وحده يعيد تنشيطه (T-1756/B-1096).
- كل مهارة مرصودة صارت سطراً واحداً كاستدعاء الأداة (علامة الحالة والاسم، و`xN` عند تكرار الاستدعاء)، بلا تجزئة أو معرّف نداء أو مصدر دليل أو طابع زمني (T-1758).
- بُني محلياً وفق ADR-150 في 2026-09-11؛ التفاصيل في `docs/releases/1.47.0.15.md`.

## الإصدار 1.47.0.14 — خطوات التحديث وتحديد مسار Claude

- نافذة التحديث تعرض خطوات المسار واحدةً واحدةً مع عدّاد الخطوة ولوحة خطأ تشرح سبب الفشل بالعربية والإنجليزية (T-1748/T-1750)، والخطوات المكتملة قبل الفشل تظهر منجَزة لا معلّقة.
- كشف أداة Claude Code لم يعد معلّقاً على PATH الطرفية التي أقلعت الخدمة؛ بعد فشل البحث يُفتّش في أماكن التثبيت المعروفة، فلا تقول الإعدادات «غير متصل» بعد ربط ناجح (B-1091).
- مسار التحديث `release-layout-v2` المُتقاعد مُجمَّد خلف علم معطَّل افتراضياً، ومسار git هو الافتراضي (T-1750).
- جرد مواقع إطلاق الصلاحيات أُعيد توليده ليطابق شجرة المرشح بلا إضافة موقع إطلاق أو حذفه (B-1092).
- بُني محلياً وفق ADR-150 في 2026-09-11؛ التفاصيل في `docs/releases/1.47.0.14.md`.

## الإصدار 1.47.0.13 — بطاقة ربط Claude وتقدّم التحديث

- بطاقة ربط Claude تقرأ مجلد الإعداد الذي تعمل عليه الخدمة بحسب سياسة المشاركة (B-1087)، ونسبة تقدّم محدّدة في نافذة التحديث مع امتلاء صحيح في RTL (T-1748)، وإخفاء نص المشاركين على تثبيتات الحساب الواحد (B-1088).
- بُني محلياً وفق ADR-150 في 2026-09-11؛ التفاصيل في `docs/releases/1.47.0.13.md`.

## الإصدار 1.47.0.12 — تحسينات المحادثة والشريط الجانبي وحارس النشر

- التفكير مضمَّن في الرسالة عند تفعيل عرضه، وبطاقة التحديث شريط مضغوط، وحركة ناعمة لكل القوائم المنبثقة، وطيّ البطاقة المدمجة بنقرة على عنوانها (T-1744).
- إصلاحات B-1078 (إيصالات الصور والملفات والفقاعة المتفائلة)، وB-1084 (الجواب الفارغ)، وB-1077 (بطاقة حالة الوكيل)، وT-1741 (حارس التبادل الحي والمانع السابق)، وT-1742/T-1743 (قسم المهارات المرصودة).
- بُني محلياً وفق ADR-150 في 2026-09-11؛ التفاصيل في `docs/releases/1.47.0.12.md`.

## الإصدار 1.47.0.11 — طرفية Claude وربط الاعتماد

- **لا حجب بعد إغلاق الطرفية:** إغلاق تبويب طرفية Claude أو إعادة تحميل الصفحة لم يعد يقفل كل طرفيات Claude للمستخدم برسالة `EFFECT_SCOPE_FENCED` حتى يتدخل المشغّل.
- **ربط الاعتماد يكتمل من الإعدادات:** بعد تشغيل `claude setup-token` في الطرفية، الصق الرمز المطبوع في حقل بطاقة «ربط Claude» فتتحول البطاقة إلى «متصل» فوراً.
- المعلّق: مراجعة P2/P3 من ADR-156 بـ`qa-critic` وإثباتها على منصّة الاختبار، وWI-13 (T-1728) وWI-15 (T-1730).

## الإصدار 1.47.0.10 — التحديث بضغطة واحدة

- **فحص ما قبل التحديث:** قبل أي تحديث يفحص نسّاج عشر نقاط (نظافة الشجرة، المصدر، السحب، الروابط الفرعية، نظام الملفات…) ويسمّي ما يمنع التحديث بدل أن يفشل في منتصفه.
- **لا انقطاع من التراجع:** الحالات التي كانت تُسقط التفعيل والتراجع معاً (كحادثة 1.47.0.9) تُرفض الآن قبل أي كتابة، وتبقى الخدمة كما هي.
- **مثبّت العقدة:** تثبيت كامل بضغطة لعقدة `git-checkout` مع تثبيت مصدر الإصدار ومدخل pm2 يشحنه الإصدار نفسه.
- **زر التحديث لا يختفي** بعد تجهيز إصدار، وتقدّم التحديث يُعرض بحركة حيّة.
- **الصور في المحادثة:** يعرض المساعد صوراً داخل الرد، وتُقصّ الصور المرفقة قبل إرسالها.
- **الواجهة:** حركة أسلس لطيّ الشريط الجانبي وصفوف الجلسات، وسمة irukhaimi بالبنفسجي الحصري، ومؤشر الاستهلاك بجوار مبدّل المحادثة/الطرفية.
- **الطرفية** تجد Claude في `~/.local/bin` حين لا يعرفه مسار الخادم.

## الإصدار 1.47.0.9 — استقرار الخادم وعودة عرض المحادثات

- تُفتح المحادثات الكبيرة من جديد؛ القارئ المحدود للذاكرة صار اختيارياً ولا يعمل إلا بتفعيل صريح.
- مؤشر السياق في المحرر يومض ويفتح بطاقته حين تتجاوز الجلسة 150 ألف توكن (نفّذ `/compact`) أو 200 ألف (أغلق الجلسة وابدأ جديدة) أو حين يمضي عليها ساعة، في كل المزوّدين.
- لا يمكن لأي بناء أن يستبدل الخادم الحي أثناء عملية تحديث جارية، وأصبح البناء النظيف يقلع تحت PM2 بلا 502.
- أداة الاحتفاظ بالقرص وتنظيف المحادثات القديمة عند الطلب، ومنح بيانات الاعتماد بين الأعضاء، وإجماليات الكلفة التراكمية.
- أُزيل نظام إضافات الواجهة بالكامل.
- سمة الكِندي: أسطح التنقل من الصبغة الأساسية وبلا فواصل هيكلية، والنوافذ المنبثقة بخلفية الصفحة؛ و`/compact` يُرسل فوراً من قائمة الشرطة.
- إصلاحات كودكس (SDK الصور بلا نص، قارئ الإيصالات المحدود) وأساس الحذف S1 خلف علمه دون تفعيل.
- بُني محلياً وفق ADR-150؛ يحمل صندوق الصادر A فوق أرضية التوافق B من 1.47.0.8.
- [تفاصيل الحزمة وحدودها](../releases/1.47.0.9.md).

## الإصدار 1.47.0.8 — مرشح إصلاح الرسائل وأساس التوافق

- تختفي بطاقة النسخة المحلية بعد تأكيد الاستلام، مع بقاء حماية الرسالة حتى المطابقة الدقيقة بالسجل؛ تبقى الرسائل الفاشلة وغير المؤكدة ظاهرة.
- تتحسن مطابقة إيصالات Codex دون حذف رسائل متشابهة أرسلها المستخدم عمداً أو تغيير سجل المحادثة.
- تظهر نتيجة إجراء الخادم غير المحسومة بحالة تحقق محايدة، وتُطوى العمليات المكتملة القديمة.
- يُزال زر تنظيف النسخ المستلمة العام من محرر الرسالة.
- هذا الإصدار أساس توافق B: يحافظ على عمل التخزين الجديد لمن فعّله سابقاً، لكنه لا يبدأ تفعيله لبقية المتصفحات بعد.
- [تفاصيل الحزمة وحدودها](../releases/1.47.0.8.md).

> مرشح حتى يُثبت نشره؛ لا يعني تحديث العقدتين أو حذف النسخ القديمة. تفعيل SDK المصححة للصور بلا نص B-990 خارج هذا الإصدار.
>
> Candidate until publication is verified. Includes message/receipt and command-panel repairs plus the B compatibility floor, without activating v2 on new browsers. Fleet activation, old-copy disposal and the corrected B-990 SDK are not claimed.

---

## الإصدار 1.47.0.7 — إصلاح الترقية واستلام الرسائل والنسخ المحلية

- إصلاح التعامل مع طلب الترقية القديم ومنع تعارضه مع الطلبات الأحدث، مع إيصالات تحقق تحفظ أثر العملية.
- تصحيح تفعيل النسخة المثبتة وإعداد مجلد البناء المؤقت على القرص ضمن إعادة التشغيل المعتمدة.
- دعم النسخ الاحتياطي عند غياب أداة SQLite النظامية، باستخدام المكتبة المثبتة مع فحوص السلامة القائمة.
- تضمين تحسينات الواجهة والأزرار والتنقل المحفوظة في مرجع الإصدار.
- Governed upgrade recovery, pinned activation and disk-backed temporary builds, together with committed interface improvements.
- Database backups now support hosts without the system SQLite executable by using the installed library with existing integrity checks.
- حفظ إثبات الاستلام للرسائل الجديدة المؤهلة من Codex واستعادة الحالة عند إعادة فتح المحادثة، بما فيها النص المصحوب بصورة عند اكتمال الإثبات.
- زر لإزالة النسخ المستلمة من هذا المتصفح للحساب الحالي عبر جميع المحادثات في المتصفح نفسه؛ البطاقات القديمة تحتاج الإزالة اليدوية، ويبقى سجل الخادم محفوظًا.
- لا تسوية تلقائية للصور وحدها أو الإثبات الملتبس أو الحالات خارج نافذة التحقق. بقية إصلاحات الهوية وC1 مؤجلة؛ لا ادعاء بحل نفاد الذاكرة أو تفعيل الأسطول.
- Durable receipt proof for eligible new Codex messages, including text with an image when fully proven, plus manual cleanup of received local copies in this browser. Older cards require manual cleanup; image-only, ambiguous and out-of-window cases are not automatically reconciled. Remaining identity/C1 work and fleet activation are excluded.

- [تفاصيل الإصدار وحدود التفعيل / Release details](../releases/1.47.0.7.md).

---

## الإصدار 1.47.0.5 — إصلاح الاعتمادات وحزمة التشغيل وإعادة التشغيل المُدارة

- إصدار تراكمي منذ آخر إصدار منشور، 1.47.0.0؛ يشمل إصلاح التحقق من أسماء اعتماديات npm البديلة وإدراج مشغّل Claude المُدار في الحزمة.
- أدوات الانتقال إلى إعادة التشغيل المُدارة تثبت هوية العملية وأذونات الإقلاع والإيصالات؛ النشر لا يفعّل الخادم تلقائياً.
- اقتران قياس ساعتي إعادة التشغيل يمنع الرفض الكاذب بسبب تأخر الجدولة، دون توسيع تسامح التحقق أو تجديد المهلة أو إعادة تنفيذ الأمر.
- تصحيح تشغيل مدخل أداة الترحيل المثبت عبر FD5 مع إبقاء الاستيراد العادي خاملًا وشروط الإذن والتحقق الأخرى قائمة؛ يتطلب الأثر التشغيلي تفعيل الحزمة.
- Run the retained migration CLI entry through FD5 while keeping ordinary imports inert and preserving authorization and verification requirements; operational use requires activating the package.
- إصلاح أسئلة Codex الجانبية `/btw`، وتضييق سياج آثار التنفيذ غير المحسومة، وحماية الرسائل والمرفقات عند إعادة المحاولة.
- طلب حتى عشرة مستويات تفويض لمسار Claude المدعوم مع حارس موارد؛ تبقى حدود المحرك الأصلية.
- تحسين معلومات نهاية الرد ورموز الأخطاء ورصد المهارات وتسعير النماذج وعرض المشاريع والجلسات على الهاتف، إضافة إلى إصلاح `claude setup-token` وانقطاع EPIPE.
- [تفاصيل الإصدار وحدود التفعيل](../releases/1.47.0.5.md).

> هذه ملاحظات المرشح إلى أن يُثبت نشر الإصدار. حزمة GitHub الافتراضية مستقلة عن حزمة forward المحلية. يلزم قبل تفعيل كل عقدة التحقق من قاعدة بياناتها وصلاحيات المشغّل والنسخة الاحتياطية ومسار التراجع. لا ندّعي اكتمال استعادة الرسائل أو اختفاء بطاقاتها، ولا يُرفع سياج تنفيذ تلقائياً.

---

## الإصدار 1.47.0.4 — مسودة الإصدار العاجل

- إصلاح مسار جلسة الصورة المرتبط بحواجز التنفيذ قيد المراجعة الأمنية النهائية؛ لا تعني هذه المسودة أن الحواجز تُرفع بلا تحقق.
- يحافظ محلّل سجل Codex على المسافات الأصلية لنص طلب الصورة، لتطابق هوية المرسل مع النص الموثق دون تعديل التاريخ.
- إصلاح تهيئة المفتاح المشترك للموصلات في التثبيت النظيف، وإظهار تحذير اقتراب انتهاء حزمة الموصلات للمالك.
- يتضمن النطاق المقترح تحسينات الشريط الجانبي المحفوظة؛ يجري تثبيت أدلة قبول آخر تعديلات المظهر.
- تحسين مدة تخزين قائمة نماذج المزوّد مؤقتًا ينتظر نتائج الاختبارات والقبول قبل تثبيت نطاق الإصدار.

> مسودة للمراجعة: لم يُنشر هذا الإصدار بعد. تبقى حزم التفعيل المحلي forward خارج هذا الإصدار العاجل، ولا يثبت نشر الإصدار تفعيل خادم أو إصلاح بيانات تاريخية.

---

## الإصدار 1.47.0.3 — قيد الإصدار

### إصلاح عاجل: توقّف الإرسال برسالة GENERATION_BLOCKED

- عند موت خادم نسّاج أثناء جلسة نشطة يبقى سياج الأذونات فيرفض كل إرسال. لا يُرفع السياج
  تلقائياً لأن انتهاء العملية لا يثبت نتيجة أثرها؛ وأُضيفت أداة للمشغّل ترفعه بقرار موثّق:
  `node scripts/permission-fence.mjs list|lift` مع إقرارين صريحين وسجل نية قبل الحذف.
### قناة OSS عامة قابلة للتحديث

- صار مسار التثبيت والتحديث لإصدار OSS يعتمد حصراً على
  `AlKindy-OSS/nassaj`، بما فيه بيانات الحزمة وروابط المصدر والإصدار.
- لا يتطلب تثبيت OSS أو اكتشاف تحديثاته رمز GitHub أو وصولاً إلى قناة خاصة؛
  يبقى التحقق من أصل الإصدار وملفات الأصول وـSHA-256 إلزامياً.
- تبدأ التثبيتات الجديدة على Release Runtime القابل للتحديث؛ وبعد التفعيل
  الناجح يجهز زر التحديث الإصدارات التالية من القناة العامة ثم يطلب إعادة
  التشغيل الآمنة بموافقة المالك.
- تكتمل حزمة OSS العامة والمثبّت من المصدر العام نفسه عبر allowlist دقيق
  لملفات `ops/` العامة اللازمة للتثبيت فقط؛ فلا تُحذف ملفات المشغّل المطلوبة
  ولا تتسرّب ملفات تشغيل أو إعدادات خاصة إلى الإصدار العام.

> هذا الإدخال يصف المرشح التالي. لا يصبح إصداراً منشوراً حتى تنجح بوابات
> الجودة، وتُنشر الأصول، ويتحقق `releases/latest` من المستودع العام.

---

## الإصدار 1.46.0.8 — 2 سبتمبر 2026

### هوية عملية أدق ولوحة أوامر بلا إجراءات يتيمة

- صار التحقق من هوية عملية الخادم على Linux يقرأ حقل بدء العملية الصحيح حتى
  عندما يحتوي اسمها على مسافات أو أقواس.
- تعمل صيانة طابور الإجراءات دورياً بساعة رتيبة، فتُعاد الإجراءات العالقة
  القابلة للمحاولة بعد تقادمها ولا تتعطل الصيانة عند رجوع الساعة إلى الخلف.
- تُصالح لوحة الأوامر نتائج OID النهائية، بما فيها `rolled_back`، فلا يبقى زر
  ميت أو يتيم بعد تراجع آمن.
- تعرض اللوحة رسالة واضحة عند فشل تحكم OID بدلاً من رسالة الخطأ العامة.
- رُفعت `fast-uri` غير المباشرة إلى `3.1.7` لرقعتها الأمنية، وأُغلقت
  `GHSA-p498-v437-472g` برفع `@humanfs/node` إلى `0.16.8` وتثبيت عقد القفل
  المصاحب `@humanfs/core 0.19.2` و`@humanfs/types 0.15.0`.
- أكد التدقيق عدم وجود ثغرات عالية أو حرجة؛ تنبيهات `qs` المتوسطة المتبقية
  مؤجلة ومتعقبة في `B-838`.

> نشر `v1.46.0.8` وحده لا ينقل عقدة قديمة إلى Release Runtime ولا يفعّل جيلاً
> أو يعيد تشغيل الخادم. انتقال كل عقدة وتفعيلها وإعادة تشغيلها الآمن عمليات
> إنتاج مستقلة تحتاج إذن المالك.

---

## الإصدار 1.46.0.7 — 2 سبتمبر 2026

### استعادة الجوال والبث ومسار إعادة تشغيل OID محكوم

- عادت المحادثة للعمل على عرض الهاتف مباشرة، وتظهر الردود المتدفقة فوراً من
  دون تحديث نافذة البث يدوياً.
- أُصلح احتساب زمن Codex وقراءة سياق Claude من transcript المفهرس.
- صار مسار OID يستخدم launcher وكبسولة مثبتين داخل artifact الخادم، مع قفل
  وسجل معاملة واستئناف أو تراجع حتمي وتسوية نتائج لوحة الأوامر.
- عاد زر التثبيت للشكل المصمت الخافت/الأساسي الذي وافق عليه المالك، وصارت
  أفعال رسالة المساعد في صف مستقل لا يتداخل مع صورة الهوية.
- تضمّن الإصدار أيضاً إصلاحات أسوار الصلاحيات وهوية launch actor والتحقق
  الصريح من إدارة ingress قبل أي انتقال Release Runtime.

> نشر `v1.46.0.7` لا يفعّل مرشح الخادم ولا ينفذ bootstrap أو PM2 أو ترحيل
> قاعدة بيانات أو إعادة تشغيل. بروفة العقدة والتفعيل وإعادة التشغيل الآمن
> عمليات مستقلة تحتاج إذن المالك الصريح.

---

## الإصدار 1.46.0.6 — 1 سبتمبر 2026

### انتقال محكوم وهوية Node مثبتة

- يضم هذا المرشح مسار الانتقال المحكوم لعقد 1.44 إلى Release Runtime، مع حفظ
  Git المحلي وإعداد المشرف وقاعدة البيانات وأدلة التراجع.
- صار Node المستخدم في بوابتي Release وCI matrix ملفاً عادياً مملوكاً لـroot
  عند `/usr/bin/node`، لا رابط setup-node؛ وتتحقق البوابتان من `command -v`
  و`process.execPath` والإصدار قبل الاختبارات.
- يستهلك اختبار migration composition الهوية المثبتة نفسها، ويرفض بصمة معدلة
  أو alias رمزياً قابلاً للسباق.
- تبقى تهيئة مرشح الخادم ذرية ومطابقة لأصل الإصدار، وفحوص user namespace
  إلزامية، واختبارات حد ثانية JWT حتمية.
- تبقى معاملة الصيانة صريحة: `503` و`Retry-After` ثم إثبات صفر الأعمال
  والكتّاب والنسخة النهائية وتعافٍ يدوي آمن بعد نية الفتح العام.

> يحل `v1.46.0.6` محل الوسوم الفاشلة غير المنشورة `.2`–`.5`. بقيت ثابتة
> للتدقيق ولم يُنشأ لأي منها Release أو مسودة أو أصول. نشر `.6` لا يثبت دعم
> المشغّل ولا يغير PM2 ولا يرحّل قاعدة ولا يفعّل جيلاً ولا يعيد تشغيل عقدة؛ كل
> عملية إنتاج تحتاج إذناً مستقلاً.

---

## المرشح 1.46.0.5 — محاولة غير منشورة (1 سبتمبر 2026)

### انتقال محكوم ومرشح دقيق واختبار JWT حتمي

- يضم هذا الإصدار مسار الانتقال المحكوم لعقد 1.44 إلى Release Runtime، مع حفظ
  Git المحلي وإعداد المشرف وقاعدة البيانات وأدلة التراجع.
- تبني بوابة GitHub بيئة اختبارات السكربتات عبر دالة مرشح الإصدار نفسها في
  مجلد أخ ثابت، وتتحقق من الالتزام والنسخة والشجرة ومدخل الترحيل قبل وبعد نقل
  ذري بلا نسخ أو استبدال لهدف موجود.
- يكتمل عقد العداء النظيف بمسار `/usr/bin/node` مثبت ومتحقق أنه Node.js 24،
  وفحص إلزامي دقيق لـuser namespace و`unshare`، وruntime خادم مجمّع للاختبارات.
- صار اختبار B-164 يثبت الساعة داخل ثانية JWT واحدة أثناء محاكاة 64 إصداراً
  عند ميلي ثوانٍ مختلفة، فيثبت أن `pwd_iat=0` لا يضخم عاصفة refresh.
- يثبت اختبار مستقل أن عبور حد الثانية يغيّر `iat` و`exp` طبيعياً مع بقاء
  `pwd_iat` حتمياً؛ لم تُجمّد مدة JWT ولم تُخفف صلاحية ختم كلمة المرور.
- تبقى معاملة الصيانة صريحة: `503` و`Retry-After` ثم إثبات صفر الأعمال
  والكتّاب والنسخة النهائية وتعافٍ يدوي آمن بعد نية الفتح العام.

> لم يصبح `v1.46.0.5` GitHub Release. اجتاز materialization الدقيق، ثم فشلت
> اختبارات migration composition الثلاثة في `test:scripts` لأن
> `process.execPath` الخاص بـsetup-node لم يحقق عقد الملف التنفيذي المثبت:
> ملف عادي مملوك لـroot، غير قابل لكتابة المجموعة أو العموم، وليس symlink.
> توقفت المحاولة قبل الأمن والبناء والمسودة والأصول والنشر، ونُقل إصلاح الهوية
> المملوكة لـroot إلى `.6` في بوابتي Release وCI matrix.

---

## المرشح 1.46.0.4 — محاولة غير منشورة (1 سبتمبر 2026)

### انتقال محكوم ومرشح اختبار مطابق لأصل الإصدار

- يضم هذا الإصدار مسار الانتقال المحكوم لعقد 1.44 إلى Release Runtime، مع حفظ
  شجرة Git المحلية وإعداد المشرف وقاعدة البيانات وأدلة التراجع.
- تبني بوابة GitHub بيئة اختبارات السكربتات عبر دالة مرشح الإصدار المراجعة
  نفسها، ولا تستدعي ناشر الخادم الحي أو بوابة موارد المضيف الخاصة به.
- يُبنى المرشح في مجلد أخ ثابت على نظام الملفات نفسه، ويشترط غياب المرشح
  والهدف، ثم تتحقق هوية الالتزام والنسخة والشجرة النظيفة ومدخل الترحيل قبل
  وبعد نقله ذرياً إلى `dist-server` بلا نسخ أو استبدال لهدف موجود.
- تغطي الاختبارات الهدف المشغول والمرشح التالف وسباق ظهور الهدف والتنظيف
  وقدرات النقل وربط workflow، وترفض الانتظار الالتفافي أو تجاوز بوابة الفشل.
- تبقى معاملة الصيانة صريحة: `503` و`Retry-After`، ثم إثبات صفر الأعمال
  والكتّاب والنسخة النهائية، وتعافٍ يدوي آمن بعد نية الفتح العام.

> لم يصبح `v1.46.0.4` GitHub Release. نجح materialization الدقيق، ثم فشل
> `test:server` في assertion واحدة لـB-164 لأن تأخيراً حقيقياً قدره 5ms عبر حد
> ثانية JWT فغيّر `iat` و`exp` بصورة صحيحة وكشف تذبذب الاختبار. توقفت المحاولة
> قبل الأمن والبناء والمسودة والأصول والنشر، ونُقل الإصلاح الحتمي إلى `.6`.

---

## المرشح 1.46.0.3 — محاولة غير منشورة (1 سبتمبر 2026)

### انتقال محكوم للعقد القديمة وبوابة إصدار قابلة للإعادة

- يضم هذا الإصدار مسار الانتقال المحكوم لعقد 1.44 إلى Release Runtime، مع حفظ
  شجرة Git المحلية وإعداد المشرف وقاعدة البيانات وأدلة التراجع.
- يربط عقد قاعدة البيانات ومدخل الترحيل وclosure التبعيات وبصمات البيانات
  بهوية الإصدار والعقدة، ويمرر مادة فك التشفير عبر file descriptors مقيسة.
- يعرض مسار الصيانة `503` مع `Retry-After`، ويثبت صفر الأعمال والكتّاب قبل
  النسخة النهائية والتبديل، ويعامل الرجوع بعد نية الفتح كتعافٍ يدوي آمن.
- أصبحت بوابة GitHub تهيئ متطلبات العداء النظيف قبل اختبارات السكربتات: مسار
  Node.js 24 ثابت، وuser namespaces قابلة للاستخدام، وبناء الخادم ومدخل الترحيل
  وبصمة provenance مطابقة تماماً لالتزام المرشح ونسخته وشجرة نظيفة.
- تحمي اختبارات عقد الـworkflow هذه المتطلبات من التجاوز أو التليين الصامت.

> لم يصبح `v1.46.0.3` GitHub Release. توقفت محاولته في تهيئة متطلبات العداء
> النظيف لأن ناشر الخادم الحي أجّل البناء عند سقف موارد المضيف 80%، قبل الجودة
> والأمن والبناء والمسودة والأصول والنشر. بقي الوسم ثابتاً للتدقيق، ونُقلت
> أعماله مع materialization مرشح الاختبار الدقيق إلى `v1.46.0.4`.

---

## المرشح 1.46.0.2 — محاولة غير منشورة (1 سبتمبر 2026)

### انتقال محكوم للعقد القديمة إلى Release Runtime

- أضيف مسار تحضير لمرة واحدة لعقد 1.44 يحفظ شجرة Git والتزاماتها المحلية
  وإعداد PM2 وقاعدة البيانات، ويجهز التخطيط الثابت خارج الشجرة الحية.
- صار عقد قاعدة البيانات مرتبطاً بأصل الإصدار ومدخل الترحيل المجمّع نفسه، مع
  fixture ممثل لـ1.44 وبصمة schema موحدة وإيصالات تثبت بقاء المستخدمين
  والمشاريع والجلسات والاعتمادات والمفاتيح بعد البروفة المعزولة.
- صار التنفيذ الفعلي للترحيل يستهلك قدرة محدودة مرتبطة بعقد القاعدة وclosure
  التبعيات ويعمل بهوية مستخدم الخدمة، مع بقاء الملفات المثبتة مملوكة لـroot.
- أضيف dispatcher مقيس مملوك لـroot ومجيب صيانة ثابت وخدمات تعافٍ مبكر عند
  الإقلاع، ولا يقبل المسار أوامر shell أو مسارات أو عناوين يرسلها التطبيق.
- تعرض نافذة الصيانة `503` صريحة مع `Retry-After` بدلاً من اتصال مرفوض أو 502،
  وتُثبت قبل منع الأعمال وتجميد كتّاب القاعدة وإنشاء النسخة النهائية.
- أصبح انتقال قاعدة 1.44 إلى 1.46 من نوع `backup_restore_only`: يمكن الرجوع
  الآلي قبل نية الفتح العام فقط، وبعدها يلزم تعافٍ يدوي يحمي الكتابات الجديدة.

### ما ستلاحظه في هذا الإصدار

- لا يعود زر المحدّث القديم هو طريق الانتقال الأول لعقدة 1.44؛ يبدأ الانتقال
  بمعاملة مشغّل مع موافقة مالك موقعة وقصيرة العمر ومخصصة لهوية العقدة.
- بعد اكتمال الانتقال وإثبات `/health` أن `updateReady=true` والاستراتيجية
  `artifact-runtime-v2` تصبح التحديثات اللاحقة قابلة للتحضير من الزر، ويبقى
  التفعيل وإعادة التشغيل موافقة منفصلة.

> لم يصبح `v1.46.0.2` إصدار GitHub منشوراً. سجل `test:scripts` اثني عشر فشلاً:
> تسعة لغياب `dist-server/server/scripts/release-database-migration.js`، واثنان
> في عقد systemd لغياب `/usr/bin/node`، وواحد في هوية user namespace لأن فتح
> `uid_map` أعاد `EPERM`. توقف قبل الأمن والبناء والمسودة والأصول. تحمل `.6`
> الإصلاحات: مسار Node.js 24 متحقق، وفحص userns/`unshare` إلزامي ودقيق، وruntime
> مجمّع للاختبارات. بقي الوسم القديم ثابتاً للتدقيق فقط.

---

## الإصدار 1.46.0.1 — 1 سبتمبر 2026

### تحديثات محمولة وصلاحيات تنفيذ مقيسة

- أضيف مثبت مستقل يجهز Release Runtime من حزمة الإصدار بلا Git أو npm على
  العقد، ويثبت هوية الإصدار والأصول وبصماتها وعقد Node/ABI/glibc قبل قبولها.
- صار أصل الإصدار يتضمن runtime وmanifest ومثبتاً مستقلاً وبصمته كأربع قطع
  مترابطة تتحقق منها بوابة النشر قبل إعلان الإصدار.
- أضيفت سلطة صلاحيات تنفيذ يقررها الخادم وتعيد قياس هوية CLI عند admission،
  مع تكافؤ محلي مقيس لـClaude وCodex ورفض مغلق للانحراف والحالات غير المصنفة.
- أحيطت أسطح المزوّدات والـWebSocket وSSE والأوامر وGit وسير العمل بعقد actor
  و`EffectivePolicy` بدلاً من الثقة في ادعاء العميل.
- تحسنت نافذة تكلفة المحادثة: أسماء النماذج الطويلة لا تُقتطع، وتفاصيل
  الاستخدام أوضح، والعنوان مرتبط بقارئ الشاشة، والتركيز يعود للشارة عند الإغلاق.
- أُعيدت مواءمة اختبارات مسارات WebSocket مع admission المقيسة، وشُددت إعادة
  تشغيل ترحيل الصلاحيات وافتراضات fallback للنماذج وfixtures بوابة الإصدار؛
  اجتازت الحزمة المصححة 4559 اختبار خادم بلا فشل قبل إعداد هذا المرشح.

### ما ستلاحظه في هذا الإصدار

- يصبح تثبيت أصل قابل للتحديث ممكناً من حزمة مستقلة بلا source checkout؛ أما
  التفعيل وإعادة التشغيل فيبقيان قرارين منفصلين يوافق عليهما مالك العقدة.
- يرفض التنفيذ مبكراً إذا تغيرت هوية أداة CLI أو لم تكن صلاحيات الجسد قابلة
  للإثبات الميكانيكي.
- تعرض نافذة التكلفة أسماء النماذج والتفاصيل الطويلة بوضوح أكبر على الشاشات
  الضيقة، وتعيد التركيز إلى موضعه الصحيح بعد الإغلاق.

> يحل المرشح `v1.46.0.1` محل `v1.46.0.0` غير المنشور. فشل مسار المرشح السابق
> في بوابة اختبارات الخادم قبل إنشاء مسودة أو أصول أو GitHub Release، وبقي
> وسمه الثابت أثر تدقيق فقط. لا يصبح هذا المرشح منشوراً إلا بعد نجاح بوابات
> الجودة والوسم وGitHub Release والتحقق من `releases/latest`، ولا يمنح إذناً
> لتفعيل أي عقدة أو إعادة تشغيلها أو ترحيل بياناتها.

---

## الإصدار 1.45.0.5 — 31 أغسطس 2026

### نشر عميل معزول واستئناف جلسات أكثر مرونة

- لم تعد لوحة الأوامر تعرض إعادة تشغيل لمرشح قديم أو لهوية بناء غير متطابقة؛
  ويعيد العميل التحقق من المرشح قبل إرسال أي طلب.
- أصبح ناشر OID الخاص بالعميل معزولاً عن أحداث ومسارات الخادم. وصار الترويج
  وتحديث المراجع وإعادة تشغيل الأحداث ذرياً وقابلاً للاسترداد بعد الانقطاع.
- يعمل بناء Vite من إعدادات للقراءة فقط، فلا يحتاج ناشر العميل إلى الكتابة في
  الاعتماديات المحمية أو توسيع صلاحياته.
- يمكن للجلسات استخدام مساحة مشتركة موثقة للمشاريع المسجلة غير الخاضعة لـGit
  وللمجلدات الفرعية المسجلة، مع رفض المسارات المفقودة أو غير الآمنة قبل تشغيل
  المزوّد.
- يستمر سياج الإقلاع في إبقاء المسار القديم الصالح قابلاً للاستئناف، وتحويل
  المسارات المحذوفة أو المؤقتة إلى العزل الآمن بدلاً من حلقة فشل عند الإقلاع.
- ينتظر مسار الإصدار ظهور المسودة المطابقة، وينشر فشل استعلام المسودات
  وقائمة الأصول بدلاً من متابعتهما كقوائم فارغة وإنتاج إصدار ناقص.

### ما ستلاحظه في هذا الإصدار

- اختفاء تنبيه «إعادة التشغيل مطلوبة» عندما يكون مصدره مرشحاً قديماً.
- وصول تغييرات العميل من دون خلطها بأحداث خادم أو طلب إعادة تشغيله.
- إنشاء واستئناف الجلسات في المشاريع غير Git والمجلدات الفرعية المسجلة ضمن
  حدود تحقق صريحة.
- فشل مبكر وواضح لمسار النشر إذا تعذر إثبات المسودة المطابقة.

> هذا سجل الإصدار `v1.45.0.5`. يصبح منشوراً فقط بعد نجاح بوابات الجودة
> والوسم وGitHub Release والتحقق من `releases/latest`. تفعيل الخادم وإعادة
> تشغيله عمليتان مستقلتان ولا يمنحهما سجل الإصدار تلقائياً.

---

## الإصدار 1.45.0.4 — 31 أغسطس 2026

### أصل تحديث محمول وإقلاع أكثر ثباتاً

- أعيد بناء أصل الإصدار حول إغلاق صريح لاعتماديات التشغيل، موثق في manifest
  ومرتبط بملف القفل، بدلاً من نسخ `node_modules` كاملاً. ويشمل الأصل أدوات
  التشغيل وبناء العميل اللازمة مع تحقق من البصمات والاعتماديات الأصلية.
- أصبح عقد المنصة صريحاً لـNode.js 24 وABI 137 على Linux/x64، مع تحقق من
  توافق libc ونسخ الحزم قبل التفعيل، وبروفة تفك الأصل وتختبر SQLite وأدوات
  Claude وCodex وripgrep وبناء العميل المعزول.
- يمنع إصلاح B-794 تعطل إقلاع الخادم بسبب مسارات جلسات قديمة محذوفة أو مؤقتة
  أو sentinel؛ تُحوّل هذه الحالات إلى overlay، بينما تظل المسارات القانونية
  الموجودة مؤهلة للاستئناف وفق إصلاح B-791.
- توضح لوحة الأوامر الآن أن المرشح الحساس لا يمر بإعادة التشغيل العادية، وأنه
  يحتاج مسار تفعيل إصدار مراجعاً ومصرحاً به، بدلاً من رسالة «خطأ غير متوقع».

### ما ستلاحظه في هذا الإصدار

- حزمة تحديث قابلة للتحقق والنقل ضمن السقوف المشتركة للبناء والاستهلاك.
- إقلاع أكثر ثباتاً حتى عند وجود سجلات جلسات تشير إلى مساحات عمل لم تعد
  موجودة، مع استمرار الرفض الآمن للحالات غير المصنفة.
- رسالة واضحة عند حجب إعادة تشغيل بناء حساس، من دون تجاوز بوابة الحساسية أو
  منح إذن تفعيل تلقائي.

> هذا سجل لمرشح الإصدار `v1.45.0.4`؛ يظل النشر معلقاً حتى اكتمال الوسم وGitHub
> Release والتحقق من `releases/latest`. كما يبقى تفعيل كل عقدة وإعادة تشغيلها
> خطوتين مستقلتين بعد النشر.

---

## الإصدار 1.45.0.3 — 30 أغسطس 2026

### دورة تشغيل أوثق وموصلات قابلة للنقل

- أضيف أساس متكامل للموصلات يفصل التسجيل والاعتماد والتوزيع، مع خزنة مشفّرة،
  وحدود واضحة للحسابات الشخصية والمشتركة، وحالة إعداد وتوزيع أكثر صدقاً في
  الواجهة. بقيت عمليات الترحيل والتفعيل غير المعتمدة خاملة عمداً.
- أصبحت المحادثات أكثر ثباتاً عند الإغلاق وإعادة الاتصال والاستئناف، وتحسّن
  عرض النتيجة النهائية والمدة ومؤشرات المشاركين وتثبيت الجلسات والمشاريع.
- صارت إحصاءات المشروع توضّح حداثة البيانات واكتمالها وحدود تقدير التكلفة،
  واكتملت أسطح الويكي المتجاوبة وتنظيم المواد المرجعية.
- تعزّزت دورة البناء والإصدار بعزل المعاينات المتوازية، والتحقق من ملفات
  runtime وmanifest، وبوابات اختبار خادم وfixtures معزولة عن قيود الإنتاج.
- بعد حادثة عدم توافق `better-sqlite3` بين Node.js 22 و24، أصبح مسار إعادة
  التشغيل الآمن يفحص ABI فعلياً قبل تغيير الخدمة ولا يقبل النجاح دون HTTP
  200. لا يزال لمس اعتماديات الخدمة الحية من أعمال البناء محظوراً.
- أصبحت بوابات الإصدار حتمية وقابلة للنقل بين بيئات CI، ويستطيع المسار
  استئناف المسودة المطابقة وحدها والتحقق من هوية أصولها قبل النشر.
- عاد استئناف المحادثات القديمة المؤهلة التي تحفظ مجلد مشروع قانونياً سابقاً
  على Git وoverlays، مع رفض الروابط الرمزية والمجلدات الجزئية الغامضة قبل
  تشغيل المزوّد.
- أصبحت مزارع روابط npm التنفيذية تُدقق وتُثبت في manifest قبل استبعادها من
  أصل الإصدار، بدلاً من رفض الأصل أو إسقاط الروابط بلا دليل قابل للتحقق.
- صار رفع أصول GitHub يستخدم مضيف `uploads.github.com` القانوني بعنوانه
  الكامل، مع إبقاء التحقق من هوية المسودة وبصمة الأصل وحجمه قبل النشر.

### ما ستلاحظه في هذا الإصدار

- إعدادات موصلات أوضح، مع رسائل جاهزية وحسابات وحالة توزيع أدق.
- حالة جلسة ونتيجة نهائية ومدة عمل أكثر اتساقاً بعد التحديث أو الانقطاع.
- مؤشرات مشروع وويكي أوضح على الشاشات الواسعة والضيقة.
- فشل آمن ومبكر إذا لم تطابق اعتماديات Node الأصلية بيئة الخادم قبل إعادة
  التشغيل، بدلاً من بقاء PM2 online مع خدمة لا تستمع على المنفذ.
- إمكانية استئناف محادثة قديمة مؤهلة من مجلدها المحفوظ حتى إن لم يكن مستودع
  Git، بعد وصول الإصدار إلى الخدمة عبر مسار التفعيل المستقل.

> هذه مسودة تحديث للدورة الحالية؛ يصبح الإصدار منشوراً فقط بعد اكتمال بوابات
> الاختبار والوسم وGitHub Release والتحقق من `releases/latest`. التفعيل الحي
> وإعادة التشغيل عمليتان منفصلتان.
>
> المرشحون `v1.45.0.0` و`v1.45.0.1` و`v1.45.0.2` لم يُنشروا، وحلّ
> `v1.45.0.3` محلهم. توقف الأولان في بوابات CI وبناء الأصل، وبقي الثالث
> مسودة بلا أصول بعد فشل مضيف الرفع. تبقى آثارهم أدلة تدقيق لا قناة تحديث
> مستقرة.

---

## الإصدار 1.44.0.0 — 19 أغسطس 2026

### الويكي وحالة المحادثات

- أضيفت صفحة «التحديثات» إلى مقدمة الويكي وصفحة واحدة تراكمية لنشرة أخبار
  الذكاء الاصطناعي، مع مراجعة لغة صفحات الويكي وترجماتها وفهرستها. النشرة
  اليومية مهيأة بالمحتوى والمشغّل، لكن جدولتها الأصلية داخل نسّاج لم تُفعّل
  بعد.
- أصبح بالإمكان حفظ مستوى التفويض المطلوب لكل رسالة وعرضه في المحادثة، مع
  تحسين موثوقية إسناد الرسائل عند إعادة الاتصال أو تأخر أحداث التسليم.
- تعرض جلسات Codex نماذجها والمشاركين الفرعيين بصورة أكمل، وعادت مؤشرات
  الجلسات الحية إلى الشريط الجانبي.
- تحسّن فتح المحادثة الجديدة من النقرة الأولى، وتراص إجراءات تذييل الشريط
  الجانبي، وموضع حالة المحادثة المغلقة.
- أصبحت إحصاءات العتاد تعرض استخدام القرص، وصار اللون الأساسي للعلامة مطبقاً
  على فقاعات رسائل المستخدم.
- تعزّز مسار بناء الخادم ونشر ملفاته بتحقق مرحلي وترويج ذري، وأضيفت معايير
  مقترحة وأداة تدقيق لأحجام عناصر التحكم في الواجهة.

### ما ستلاحظه في هذا الإصدار

- يسهل الآن متابعة تغييرات نسّاج من الويكي والوصول إلى صفحة أخبار الذكاء
  الاصطناعي من مكان ثابت.
- صارت حالة المحادثات والتفويض والمشاركين أوضح، مع تنقل أكثر ثباتاً في الشريط
  الجانبي.
- يقل خطر وصول ملفات بناء خادم ناقصة إلى الجيل المنشور؛ ولا يلزم المستخدم
  إجراء يدوي بعد التحديث المعتاد.

---

## الإصدار 1.42.0.5 — 17 أغسطس 2026

### ثبات الإصدار وأمان التحديث

- تحسّن ثبات اختبارات تسجيل الدخول على بيئة Node.js 22 في قناة الإصدار.
- أصبحت اختبارات الإصدار المعزولة أقل اعتماداً على إعدادات جهاز المطوّر وأدواته المثبّتة محلياً.
- حُفظت تحسينات المحادثة والشريط الجانبي والإعدادات والنماذج والسمات ودعم اتجاه الواجهة من اليمين إلى اليسار ضمن إصدار مصدر موحّد.
- تعزّزت حماية بيانات الاعتماد ومفاتيح الواجهات البرمجية، وأصبحت عمليات التحديث تلتزم بالإصدار المحدد وترفض الشجرة غير النظيفة أو الجلسات النشطة.

### ما ستلاحظه بعد التحديث

- إصدار أكثر قابلية للتحقق وأقل تأثراً باختلاف بيئة التشغيل.
- تحديثات أكثر أماناً؛ لا تعيد عملية التحديث تشغيل الخدمة تلقائياً ولا تتجاوز موافقات التشغيل الحسّاسة.
- استمرار العمل المعتاد دون خطوات ترحيل يدوية من المستخدم.
