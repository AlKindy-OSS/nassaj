## Current releases / الإصدارات الحالية

ملاحظات الإصدارات الأحدث من 2.3.3.18 منشورة في
[إصدارات GitHub](https://github.com/AlKindy-OSS/nassaj/releases). هذا الملف يحفظ السجل الأقدم.

Notes for releases after 2.3.3.18 are published on
[GitHub Releases](https://github.com/AlKindy-OSS/nassaj/releases). This file keeps the older history.

## 2.3.3.18 — 2026-12-14

إصدار يعرض في نافذة التحديث مدة كل خطوة (والخطوة الجارية تعدّ حيّاً) والمدة الكلية للتحديث أثناءه وبعده، مع سطر يفصل وقت انتظار خلوّ الجهاز عن وقت التحديث الفعلي. وإذا كان التحديث المعلّق لإصدار أقدم من أحدث إصدار، تقول النافذة ذلك وتعرض «حدّث إلى <الأحدث>» بنقرة واحدة أو «تابع <الأقدم>» (ADR-253، T-2195، T-2196). ولم يعد البحث عن أحدث إصدار يتكرّر كل ثانية بعد محاولة فاشلة (B-1957). ترحيل قاعدة إضافي فقط، ولا متغيّر بيئة إلزامي ولا خطوة يدوية.

A release that shows in the update dialog how long each step took (the current step ticks live) and the total update time during and after the update, with a line splitting the time spent waiting for the node to be idle from the actual update time. When a pending update targets an older version than the latest release, the dialog says so and offers "Update to <latest>" in one click or "Continue <older>" (ADR-253, T-2195, T-2196). Latest-release discovery no longer retries every second after a failed attempt (B-1957). One additive database migration, no required environment variable, and no manual step.

## 2.3.3.17 — 2026-12-13

إصدار يجعل تطبيق التحديث أسرع بكثير حين يخلو الجهاز (نحو 15 ثانية في تجاربنا): بصمة واحدة لكل شجرة في كل مرحلة تُحسب بالتوازي، وفحص المصدر وتطبيقه دفعة واحدة داخل البوابة، وتنبيه المطبِّق التلقائي فور خلوّ الجهاز (ADR-252، T-2193). وتعرض نافذة التحديث «مُجدوَل» أثناء انتظار الجلسات، ويبدأ عدّادها من لحظة بدء التطبيق. وتنتظر إعادة التشغيل الآمنة اكتمال التطبيق بدل الفشل بعد 60 ثانية، وتُحذف بقايا التحديثات القديمة تلقائياً (B-1954، B-1955). وصار القصّ الحرّ في نافذة قصّ الصور حرّاً فعلاً. التحديث الذي يثبّت هذا الإصدار نفسه ما زال بطيئاً قبل إعادة التشغيل؛ يظهر التسريع من التحديث التالي. لا ترحيل ولا متغيّر بيئة إلزامي ولا خطوة يدوية.

A release that makes applying an update much faster once the node is idle (about 15 seconds in our tests): one hash per tree per phase, computed in parallel, the source check and apply as one batch inside the gate, and the auto-activator woken as soon as the node is idle (ADR-252, T-2193). The update dialog shows "scheduled" while it waits for sessions, and its timer starts when applying starts. The safe restart waits for the activation instead of failing after 60 seconds, and leftover update files are pruned automatically (B-1954, B-1955). Free crop in the image crop dialog is now really free. The update that installs this release is itself still slow before the restart; the speed-up applies from the next update. No migration, no required environment variable, and no manual step.

## 2.3.3.16 — 2026-12-12

إصدار يُهدّئ شارة حماية الأسرار ويجعل نسّاج يعمل مع كل إصدارات Claude وCodex وagy (T-2186، T-2188)، ويُخفي كل رسائل الخطأ حين تفعّل «إخفاء الأخطاء»، ويُبقي سؤال الموافقة المعلّق حيّاً عند انقطاع الاتصال لحظياً. لا ترحيل ولا متغيّر بيئة إلزامي ولا خطوة يدوية.

A release that calms the secret-hiding badge and lets Nassaj work with every version of Claude, Codex and agy (T-2186, T-2188), hides every chat error when "Hide errors" is on, and keeps a pending approval question alive through a brief connection drop. No migration, no required environment variable, and no manual step.

## 2.3.3.15 — 2026-12-11

إصدار يتحقّق من توفّر الذاكرة الحرة على الجهاز قبل بناء التحديث (B-1948)، فإن لم تكن كافية لا يبدأ البناء، وتظهر في نافذة التحديث رسالة واضحة تذكر الذاكرة الحرة والذاكرة المطلوبة، ويبقى الإصدار الحالي كما هو، ويمكن إعادة المحاولة لاحقاً. وأداة الإصدار تحذف ملفات العمل الكبيرة بعد نجاح الإصدار وتُبقي سجلّاته (T-2180). لا ترحيل ولا متغيّر بيئة جديد ولا خطوة يدوية.

A release that checks the device has enough free memory before it builds an update (B-1948). If free memory is not enough, the build does not start, and the update dialog shows a clear message naming the free memory and the memory needed; the current version stays as it is and you can try again later. The release tool deletes its large work files after a successful release and keeps its records (T-2180). No migration, no new environment variable, and no manual step.

## 2.3.3.14 — 2026-12-10

إصدار يعرض صور المساعد في مجموعات قابلة للتنقّل داخل العرض المكبّر (T-2170)، ويكبّر معاينات صور الملفات ويسحبها كعارض صور المحادثة (T-2172)، ويُبقي شريط التحديد في الشريط الجانبي في مكان البحث دون أن تتحرّك القائمة (T-2171)، ويُخفي مقبض الإعدادات السريعة فوق الصورة المكبّرة (T-2173). ويعمل مجلد صور المساعد الآمن مع كل المساعدين لا مع Claude وحده فلا تفشل معاينة الصور بـ«المسار غير مسموح» (B-1930). وتصل صورة أو ملف وحدهما إلى توجيه المحادثة الجارية، ويبقى النص والمرفقات في الحقل عند رفض التوجيه (B-1931، B-1932، B-1933). وتُحصر مرفقات الرسائل العادية في مجلد مرفقات المشروع (B-1934). وإذا فعّل صاحب المحادثة التوجيه فيها، صار بإمكان أي عضو توجيه الدور الجاري دون موافقة إضافية، ويُنفَّذ كدور لصاحب المحادثة نفسه، وحُذف مفتاح التوجيه العام من الإعدادات، والملاحظة أسفل حقل الكتابة تذكر فقط الاسم الذي يُنفَّذ به التوجيه. وصار كل المساعدين يعملون بدليل تصميم واحد مُختبَر ومُثبَّت الإصدار، فتأتي واجهاتهم أجود وأكثر تناسقاً، ويُراجَع الدليل كل شهر. لا ترحيل ولا متغيّر بيئة جديد ولا خطوة يدوية.

A release that shows assistant images in navigable galleries with an enlarged view (T-2170), zooms and pans file image previews like the chat image viewer (T-2172), keeps the sidebar selection bar in place of the search row without moving the list (T-2171), and hides the quick-settings handle over an enlarged image (T-2173). The safe image folder for assistant images now serves all assistants, not Claude alone, so image previews no longer fail with "path not allowed" (B-1930). A steer can carry an image or a file alone, and the text and attachments stay in the composer when a steer is refused (B-1931, B-1932, B-1933). Files attached to a normal message are confined to the project's attachment folder (B-1934). Once the conversation's owner turns steering on, any member can steer the running turn without further approval; it runs as the owner's own turn, the admin steering switch is gone from settings, and the note under the composer only says whose name the steer runs under. Every assistant now follows one tested, fixed design guide, so the interfaces it builds are better and more consistent; the guide is reviewed every month. No migration, no new environment variable, and no manual step.

## 2.3.3.13 — 2026-12-10

إصدار يُلغي وضع «محادثة الفريق» من شريط الكتابة لصالح ملاحظات @اسم، ويُبقي رسائل الغرف القديمة للقراءة فقط (T-2166، T-2168، ADR-238). وشريط تحديد متعدد أوضح في الشريط الجانبي، وإزالة حدّ رسائل التوجيه أثناء الدور (T-2167)، وإصلاح وضع السمة «حسب النظام» حين يتغيّر نظام الجهاز والتبويب في الخلفية، واستبدال الصورة المعلّقة عند إرفاق تعديلها. لا ترحيل ولا متغيّر بيئة جديد ولا خطوة يدوية.

A release that removes the "team chat" composer mode in favour of @name notes and keeps old room messages read-only (T-2166, T-2168, ADR-238). Plus a clearer multi-select bar in the sidebar, no cap on mid-turn steering messages (T-2167), a fix for the "System" theme mode when the device scheme changes while the tab is in the background, and replacing a pending image when its edit is attached. No migration, no new environment variable, and no manual step.

## 2.3.3.12 — 2026-12-09

إصدار يضيف لصق مقتطف من جلسة في أي محادثة بعد حجب الأسرار (ADR-249)، ومنتقي اشتراك Claude الذي يشغّل الرسالة التالية مع حصة كل اشتراك، وسجلّ استعمال لصاحب الاشتراك (T-2159، ADR-244)، وفتح المجلد المحمي للقراءة فقط بعد تأكيد الهوية (T-2161، T-2162). وإصلاحات تجديد توكن Claude (B-1915، B-1926) وترجمة المشاركة إلى سبع لغات. ترحيل قاعدة إضافي فقط، ولا متغيّر بيئة إلزامي ولا خطوة يدوية.

A release that adds pasting a secret-masked session excerpt into any chat (ADR-249), a switcher for which Claude subscription runs the next message with each one's quota, a usage log for subscription owners (T-2159, ADR-244), and read-only opening of a protected folder after identity confirmation (T-2161, T-2162). Plus Claude token refresh fixes (B-1915, B-1926) and sharing translated into seven languages. One additive database migration, no required environment variable, and no manual step.

## 2.3.3.11 — 2026-12-08

إصدار يُكمل حجب الأسرار في Claude ويضيف مفتاح «إخفاء الأخطاء». تختفي شارة «حماية الأسرار ناقصة» على الأجهزة التي تشغّل Claude بالإصدار 2.1.337 أو 2.1.325 بعد التحقق الحيّ من الإصدارين، وصارت قراءة دفاتر Jupyter تُحجب منها الأسرار بعد أن كانت تصل إلى النموذج دون حجب، بقوائم سماح صارمة لمفاتيح الخلايا والمخرجات، وأحداث الفجوة تحمل نوع الردّ (T-2158). ومفتاح «إخفاء الأخطاء» في الإعدادات السريعة ضمن «عرض الأدوات»، مطفأ افتراضياً. الأجهزة على إصدار آخر من Claude (مثل 2.1.326) تبقى فيها الشارة حتى يُحدَّث Claude بزرّ تحديث الأجساد. لا ترحيل ولا متغيّر بيئة جديد ولا خطوة يدوية.

A release that completes Claude secret redaction and adds a "Hide errors" switch. The "secret protection incomplete" badge goes away on nodes running Claude 2.1.337 or 2.1.325 after both were verified live, and Jupyter notebook reads, which reached the model unredacted, now have their secrets removed, with strict allowlists for cell and output keys; gap events carry the response type (T-2158). A "Hide errors" switch in Quick Settings under "Tool Display", off by default. Nodes on another Claude version (such as 2.1.326) keep the badge until Claude is updated with the harness update button. No migration, no new environment variable, and no manual step.

## 2.3.3.10 — 2026-12-08

إصدار يعيد نافذة «ما الجديد» بعد التحديث، وتلخّص ما فات المستخدمين في 2.3.3.8 و2.3.3.9 اللذين صدرا بلا نافذة. وبوابة إصدار جديدة توقف النشر إن غاب إدخال «ما الجديد» العربي والإنجليزي للإصدار (B-1906). لا ترحيل ولا متغيّر بيئة جديد ولا خطوة يدوية.

A release that brings back the "What's new" dialog after the update, summarising what users missed in 2.3.3.8 and 2.3.3.9, which shipped without one. A new release gate stops publishing when the version has no complete Arabic and English "What's new" entry (B-1906). No migration, no new environment variable, and no manual step.

## 2.3.3.9 — 2026-12-08

إصدار إصلاح للتحديث بالزرّ. صار تجاوز `postcss-selector-parser` محصوراً في `@tailwindcss/typography`، فيمرّ `npm ci` و`npm ls --all` بـnpm 10 ويكتمل التحديث على خوادم Node 22 بعد أن كان يفشل عند بناء الإصدار منذ 2.3.3.5 (B-1905). وبوابة إصدار جديدة تثبّت الحزم بـnpm 10 قبل النشر. وتأخذ ملاحظات الأشخاص ألوانها من السمة النشطة. لا ترحيل ولا متغيّر بيئة جديد ولا خطوة يدوية.

A fix release for the update button. The `postcss-selector-parser` override is scoped to `@tailwindcss/typography`, so `npm ci` and `npm ls --all` pass under npm 10 and the update completes on Node 22 servers, where it failed at the release build since 2.3.3.5 (B-1905). A new release gate installs the dependencies with npm 10 before publishing. Person notes take their colours from the active theme. No migration, no new environment variable, and no manual step.

## 2.3.3.8 — 2026-12-08

رسالة «حماية الأسرار ناقصة» لم تعد تظهر خطأً على الأجهزة التي ينقصها ملف الإعدادات العام، فالفحص قبل أول تشغيل لـClaude يقرأ إعدادات تشغيل الأعضاء الفعلية لا إعدادات المشغّل الخاصة، بعد دمج سياسة المشغّل كما يفعل التشغيل، فلا يعود التحذير بعد تحديث يغيّر الحزمة، ويبقى إن لم تُتحقَّق الحزمة أو تعذّرت قراءة الإعدادات (B-1901).

The "secret protection incomplete" warning no longer shows by mistake on nodes without the system managed settings file: the check before the first Claude launch reads the settings member launches really load, not the operator's own, after merging the operator policy as the launch does, so it does not return after an update that changes the bundle, and still warns when the bundle does not verify or the settings cannot be read (B-1901).

## 2.3.3.7 — 2026-12-07

إصدار أدوات صور في الواجهة. عارض الصور ومعاينة الصور في اللوحة الجانبية للمحرّر يحصلان على «تنزيل الصورة» و«قصّ الصورة»: القصّ بالسحب والمقابض ونسب جاهزة (حرّ، 1:1، 4:3، 16:9) والأسهم، ويُنزَّل بدقّة الصورة الكاملة، وكله في المتصفّح (c68daf2d8، f2d8820eb، 2e0c7633c). ومسارات الصور في المحادثة (كود مضمَّن أو رابط صورة markdown) تُفتح في اللوحة الجانبية مع زرّ نسخ، داخل المشروع وبصلاحيات العضو نفسه. شاشة الملفات تتخطى نسخ العمل والإصدارات ونسخ البناء القديمة فلا تتوقف عند حدّ 10,000 عنصر (a1ee56a95، df848f2f4، 12dfce2bf). لا ترحيل ولا تغيير في المخطّط، ولا متغيّر بيئة جديد، ولا خطوة يدوية.

An image tools release for the interface. The image viewer and the editor side-panel image preview gain "Download image" and "Crop image": crop by drag, handles, preset ratios (free, 1:1, 4:3, 16:9) and arrow keys, downloaded at full resolution, all in the browser (c68daf2d8, f2d8820eb, 2e0c7633c). Image paths in chat (inline code or markdown image links) open in the side panel with a copy button, inside the project and with the member's own permissions. The Files screen skips worktrees, releases and old build copies, so it no longer stops at the 10,000-item limit (a1ee56a95, df848f2f4, 12dfce2bf). No migration, no schema change, no new environment variable, and no manual step.

## 2.3.3.6 — 2026-12-07

إصدار إصلاح لحجب الأسرار. ينشر الخادم خطّاف حجب الأسرار لـClaude بنفسه في مجلد يملكه، ويتحقق منه عند الإقلاع وقبل كل تشغيل لـClaude وكل 60 ثانية، فيكفي زرّ التحديث لإزالة تحذير «حماية الأسرار ناقصة» الذي ظهر بعد 2.3.3.5 (T-2147، ملحق ADR-236 T-2147/U11). ويحصل Codex على تثبيت للخطّاف الأصيل وبصمات الحزم المشحونة سابقاً فيختفي تحذيره أيضاً. إن فشل إعادة التحقق يُسحب زوج المدخلات المكتوب (e67f9296a). agy مؤجَّل بقرار المالك في 2026-12-07 (T-2148، موعده 2026-12-21)، ويبقى تحذيره ظاهراً وصادقاً. وتؤجّل المحادثة أول قراءة لتاريخ الجلسة الجديدة حتى يوجد سجلّها (B-1897). لا خطوة يدوية على أي عقدة، ولا كتابة في nassaj-core، ولا ترحيل ولا تغيير في المخطّط (قيمة حدث تدقيق جديدة `redaction_bundle_restored` فقط)، ولا متغيّر بيئة جديد.

A secret-redaction fix release. The server deploys the Claude secret-redaction hook bundle itself, in a directory it owns, and verifies it at boot, before each Claude launch and every 60 s, so the update button alone clears the "secret protection incomplete" warning that appeared after 2.3.3.5 (T-2147, ADR-236 Addendum T-2147/U11). Codex gets a native pin plus the hashes of previously shipped bundles, so its warning clears too. If re-verification fails, the rendered entry pair is withdrawn (e67f9296a). agy is deferred by owner decision on 2026-12-07 (T-2148, due 2026-12-21), and its warning stays visible and truthful. Chat defers the first history read of a new session until its transcript exists (B-1897). No manual step on any node, nothing written to nassaj-core, no migration and no schema change (only a new audit action value, `redaction_bundle_restored`), and no new environment variable.

## 2.3.3.5 — 2026-12-05

إصدار أمني. نتائج الأدوات تُحجب منها الأسرار قبل أن يقرأها النموذج: داخل الخادم لـOpenCode وdsh، وبـhook من نوع PostToolUse لـClaude يُثبَّت في nassaj-core، وبـhook بأفضل جهد لـCodex وagy مع شارة ظاهرة (T-1801، ADR-236). للمالك مفتاح تشغيل وإيقاف في الإعدادات مفعّل افتراضياً، وتُظهر الجلسات شارة تحذير حين يكون الحجب معطّلاً أو ناقصاً، ويمنع حارس كتابة الوكيل من تعطيله. يثبّت الخادم حرّاس nassaj-core في بيت Codex لكل عضو، والعقدة التي تتأخّر فيها nassaj-core تعمل بتحذير بدل الرفض (T-2128). ويضيف مفتاحاً للمالك لظهور المشاريع (ADR-233)، وموافقة التوجيه أثناء الدور مفعّلة افتراضياً عبر بوابة واحدة (ADR-235، ADR-237)، وحارس tmpfs للوكلاء الفرعيين في OpenCode (B-1748، B-1865)، وإصلاحات في التحديث والـoverlays (B-1832..B-1843)، وموجة أولى من الإصلاحات الأمنية. وفيه إشعارات الإشارة مع جرس وصندوق وارد (T-2142، ADR-238)، والإشارة في المحادثة الرئيسية (T-2143، ADR-239)، ومحو محتوى الجلسة عند الحذف النهائي مع تأكيد بعبارة مكتوبة (B-1880، ADR-241)، وفصل تغييرات مفاتيح API عن جيل الدخول (B-1881، B-1883، ADR-240)، وتأكيد الهوية قبل إنشاء مفتاح أو إعادة تفعيله (T-2144)، وخيار إبقاء المفاتيح عند تغيير كلمة المرور (T-2146)، وإكمال مخطّط القاعدة في إقلاع العُقد المحدَّثة بالزرّ فتعود فيها محادثة الفريق والإشارات (B-1891، B-1892، ADR-242)، وإصلاحات B-1873 وB-1876..B-1879 وB-1840. حدّث nassaj-core على العقدة قبل التحديث. يتغيّر مخطّط القاعدة تلقائياً عند الإقلاع، ومتغيّرا البيئة الاختياريان `NASSAJ_MENTION_NOTIFICATIONS_ENABLED` و`NASSAJ_MAIN_CHAT_MENTIONS_ENABLED` مفعّلان افتراضياً.

A security release. Secrets are removed from tool results before the model reads them: in-server for OpenCode and dsh, through a Claude PostToolUse hook installed in nassaj-core, and through a best-effort hook for Codex and agy with a visible badge (T-1801, ADR-236). The owner has an on/off switch in Settings, on by default; sessions show a warning badge when redaction is off or incomplete, and a write guard stops an agent from disabling it. The server installs nassaj-core's guard hooks into each member's Codex home, and a node whose nassaj-core lags runs with a warning instead of a refusal (T-2128). It also adds an owner switch for project visibility (ADR-233), mid-turn steering consent on by default through one gate (ADR-235, ADR-237), the tmpfs guard for OpenCode subagents (B-1748, B-1865), update and overlay fixes (B-1832..B-1843), and a first wave of security fixes. It also adds mention notifications with a bell and inbox (T-2142, ADR-238), mentions in the main chat (T-2143, ADR-239), session content purge on hard delete with a typed confirmation (B-1880, ADR-241), API-key changes decoupled from the login generation (B-1881, B-1883, ADR-240), re-authentication before creating or re-enabling a key (T-2144), an option to keep keys on a password change (T-2146), and schema completion on the admitted boot of button-updated nodes, which brings team chat and mentions back there (B-1891, B-1892, ADR-242), plus fixes B-1873, B-1876..B-1879 and B-1840. Update nassaj-core on the node before updating. The database schema changes automatically at startup, and the optional environment variables `NASSAJ_MENTION_NOTIFICATIONS_ENABLED` and `NASSAJ_MAIN_CHAT_MENTIONS_ENABLED` are on by default.

## 2.3.3.4 — 2026-11-30

إصدار صيانة للمستودع العام. commits التصدير العام ووسومه منسوبة إلى `iRukhaimi` وتحمل تاريخ commit المرشّح الحقيقي بدل 2000-01-01، وسجلّ المصدر بالمخطّط v2 مع `publicCommitDate` إلزامي (سجلّ v1 لا يُستأنف)، و`generatedAt` في `PUBLIC_EXPORT.json` بتوقيت UTC (T-2121، تعديلا ADR-174). CI العام يمرّر `GITHUB_TOKEN` للقراءة فقط إلى `npm ci` فيمرّ تنزيل ripgrep (B-1821). أُعيدت نسبة سجلّ `main` العام وتواريخه في 2026-11-24؛ النسخ القديمة تحتاج إعادة استنساخ أو `git fetch && git reset --hard origin/main`. لا ترحيل ولا إعداد جديد. وصار في عارض الصور زرّا قصّ ورسم، والناتج يُرفَق في خانة الكتابة أو يُنزَّل. وعاد مؤشّر استهلاك السياق ظاهراً في خانة الكتابة على الأجهزة اللوحية والشاشات الضيّقة بعد نقله من صف الأدوات القابل للتمرير.

A maintenance release for the public repository. Public export commits and tags are credited to `iRukhaimi` and carry the candidate's real commit date instead of 2000-01-01, the provenance manifest moves to schema v2 with a mandatory `publicCommitDate` (a v1 manifest cannot be resumed), and `PUBLIC_EXPORT.json` `generatedAt` is UTC (T-2121, ADR-174 amendments 1 and 2). Public CI passes the read-only `GITHUB_TOKEN` to `npm ci`, so the ripgrep download succeeds (B-1821). The public `main` history was re-attributed and re-dated on 2026-11-24; old clones must re-clone or run `git fetch && git reset --hard origin/main`. No migration and no new setting. The image viewer also gains Crop and Draw, with the result attached to the composer or downloaded. The context usage ring is visible again in the chat composer on tablets and narrow widths, after moving out of the scrolling tools row.

## 2.3.3.3 — 2026-11-24

إصدار يحفظ لقطة لملفات المشروع قبل كل دور للوكيل وبعده في مخزن خاص لكل عضو، دون حفظ الملفات التي تبدو أسراراً، ويعرض ما تغيّر تحت الردّ وفي تبويب «تغييرات الدور» بلوحة git. إيقاف الدور والموافقة عليه موجّهان الآن إلى الدور الذي رآه المرسل، ولا يتكرّر الأمر بعد إعادة الاتصال. ويضيف تشغيل Antigravity عبر ACP خلف `NASSAJ_AGY_ACP` المعطّل افتراضياً، وإصلاح ظهور «?» في مؤشّر السياق أثناء دور Claude، والتكبير داخل عارض الصور لا الصفحة، وفحوصاً سريعة أولاً في خطوات الإصدار. لا ترحيل؛ متغيّر بيئة اختياري جديد `NASSAJ_AGY_ACP`.

A release that saves a snapshot of the project files before and after every agent turn in a private store per member, without saving files that look like secrets, and shows what changed under the reply and in a "Turn changes" tab in the git panel. Stop and approval now target the turn the sender saw, and a command is not repeated after a reconnect. It also adds Antigravity over ACP behind `NASSAJ_AGY_ACP`, off by default, a fix for "?" in the context ring during a Claude turn, zoom inside the image viewer instead of the page, and fast checks first in the release steps. No migration; one new optional environment variable, `NASSAJ_AGY_ACP`.

## 2.3.3.2 — 2026-11-15

إصدار يوسّع تشغيل النماذج المحلية. محادثات OpenCode على نموذج محلي صغير تعمل بتعليمات مختصرة تناسب سعته، دون أداة جلب الويب للمنسّق، ومع قائمة ثابتة من خمسة وكلاء؛ وكيل البحث وحده يعمل على نموذج سحابي مجاني ولا يقرأ ملفات الأسرار. Codex يستطيع العمل على خادم النماذج المحلي الخاص بالعضو، خلف مفتاح لكل وكيل معطّل افتراضياً، وتُرفض فيه الأوامر التي تعمل على إعداد Codex السحابي. أدوار النماذج المحلية تُحسب بتكلفة صفر تحت مزوّد محايد، ولا تنتقل محادثة محلية إلى محرّك آخر. إعدادات DeepSeek Harness ظاهرة، واختيار نموذج محلي له يُرفض. ويضيف الكتابة المشتركة في المحادثات (Claude فقط؛ مخرجات الأدوات الكبيرة في الأدوار المشتركة تُقتطع عند 30,000 محرف)، ورفض `POST /api/agent` بـ409 لاستئناف جلسة من غير من بدأها، وحدّاً لحجم المرفقات من 1 إلى 200 ميغابايت يضبطه المالك وحده (شبكات مثل Cloudflare Free/Pro قد تحجب ما فوق 100 ميغابايت)، وإصلاح ظهور تعليمات النظام في سجلّ محادثات Antigravity. يلزم تحديث ملفات التعليمات المشتركة على العقدة قبل هذا الإصدار. لا ترحيل؛ متغيّر بيئة اختياري جديد `NASSAJ_UPLOAD_STAGING_DIR`.

A release that extends local model support. OpenCode chats on a small local model run with compact instructions that fit its context, without the web fetch tool for the coordinator, and with a fixed list of five agents; only the researcher runs on a free cloud model, and it cannot read secret files. Codex can run on the member's own local model server, behind a per-agent switch that is off by default, and commands that run on the cloud Codex setup are refused there. Local model turns are booked at zero cost under a neutral vendor, and a local chat never moves to another engine. The DeepSeek Harness settings are visible, and picking a local model for it is refused. It also adds shared writing in conversations (Claude only; large tool outputs in shared turns are truncated at 30,000 characters), a 409 refusal from `POST /api/agent` when a member other than the starter resumes a session, an owner-only attachment size limit from 1 to 200 MB (networks such as Cloudflare Free/Pro may block requests over 100 MB), and a fix for system instructions showing in Antigravity chat history. Each node must update its shared instruction files before this release. No migration; one new optional environment variable, `NASSAJ_UPLOAD_STAGING_DIR`.

## 2.3.3.1 — 2026-11-10

إصدار يحمل تغييراً جوهرياً في المزوّدات وإصلاحات أمنية. انتهت مشاركة المزوّدات: لم يعد الأعضاء يعملون على اشتراك المالك ضمنياً، فكل عضو يستخدم بيانات اعتماده الخاصة أو منحة صريحة من المالك. أُغلقت ثغرات في إعدادات المشروع وفي حماية بيانات اعتماد الأعضاء، وتُطبَّق قواعد الرفض والسماح في Claude على OpenCode وDeepSeek Harness. وصل وكيل DeepSeek Harness الجديد بتحديثات مرحلية، ويُفحص حجم النموذج قبل تغييره، وتُحجز الرسائل بين أعضاء مختلفين لموافقة المالك، وخادم النماذج المحلي داخل Claude متاح معطّلاً افتراضياً. ترحيل واحد عند أول إقلاع، ولا يُحذف أي مفتاح مزوّد.

A release that carries a breaking change in providers and security fixes. Provider sharing is retired: members no longer run on the owner's subscription implicitly, and each member uses their own credentials or an explicit grant from the owner. Gaps were closed in project settings and in member credential protection, and Claude's deny and ask rules now bind OpenCode and DeepSeek Harness. The new DeepSeek Harness agent arrives with staged updates, a model's size is checked before a switch, cross-member messages wait for owner approval, and the local model server inside Claude ships off by default. One migration runs on first boot, and no provider key is deleted.

## 2.3.3.0 — 2026-10-28

إصدار ميزات وإصلاحات. العُقد تجهّز الإصدار الجديد مسبقاً خلال نحو ربع ساعة من صدوره، وزرّ المالك يثبّت كل الواجهات بما فيها Claude وagy، وزرّ «إصلاح ربط فرع الإصدار» في نافذة التحديث. شريط الوكلاء يعرض كل وكلاء Claude بما فيهم الخلفيون والمستأنفون مع وسم «حالة تقديرية» عند الحالات المُعادة، وتظهر تفاصيل الوكيل الأمامي أثناء تشغيله. بوصلة التوجيه لا تختفي مع بداية الدور، وصور التوجيه تظهر في فقاعتها. شارة إنفاق الشهر لواجهة Anthropic API في ترويسة المحادثة. الرسائل بين الجلسات تُسلَّم عبر نسّاج لأول مرة (المرحلة S1: جلسات المالك نفسه وبالوضع نفسه). OpenCode وGLM يعملان بأوضاع الصلاحيات نفسها في Claude مع منتقي الوضع في المؤلِّف. الجدولة (/loop وCronCreate) تعمل بحجز الجلسة حتى موعد الإيقاظ، وSDK مرفوع إلى 0.3.310. فتح الملفات المحادثية وحفظها يعملان من تراكب الجلسة، ومسارات `.git` مرفوضة. ترقيع ثغرتين حرجتين في proxy-addr وshell-quote. ترحيل إضافي واحد عند الإقلاع، ومفتاحا تعطيل جديدان (`NASSAJ_PEER_RELAY_DELIVERY=0`، `CLAUDE_SDK_SCHEDULED_WAKEUP_HOLD=0`).

A feature and fix release. Nodes prepare a new release in advance within about 15 minutes of publication, the owner button installs every CLI including Claude and agy, and the update dialog has a "Repair release-branch link" action. The agents bar lists every Claude agent, including background and resumed ones, with a muted «حالة تقديرية» badge on reconstructed states, and a foreground agent shows its details while it runs. The steer compass no longer disappears at the start of a turn, and steer images appear in their bubble. A month-to-date Anthropic API spend badge sits in the chat header. Messages between sessions are delivered through Nassaj for the first time (slice S1: same owner, same mode). OpenCode and GLM run with Claude's permission modes and a mode picker in the composer. Scheduled wake-ups (/loop and CronCreate) hold the session until they fire, and the Agent SDK is upgraded to 0.3.310. Chat files open and save from the session overlay, and `.git` paths are refused. Two critical advisories are patched in proxy-addr and shell-quote. One additive migration runs at boot, and two new switches turn features off (`NASSAJ_PEER_RELAY_DELIVERY=0`, `CLAUDE_SDK_SCHEDULED_WAKEUP_HOLD=0`).

## 2.3.2.0 — 2026-10-20

محادثة الفريق داخل المؤلِّف: زرّ «الفريق» في شريط الأدوات يحوّل المؤلِّف إلى وضع الفريق بمسودّة مستقلة وإشارات @، ورسائل الفريق تظهر داخل الخط الزمني. زرّ للمالك في تبويب الحساب يثبّت واجهتي codex وopencode الناقصتين على الخادم (أصل مثبّت بالبصمة لـopencode، وسكربت رسمي من مضيفين مسموحين لـcodex، بمهلات محدودة). نتائج صادقة للوكلاء الفرعيين (ناجح، فاشل، موقوف، غير معروف). نافذة «ما الجديد» مرة لكل مستخدم، وبطاقة سؤال واحدة قابلة للإجابة، وسبب عدم التجهيز المسبق في نافذة التحديث، وتنبيه عند تعذّر تسجيل الخروج، وإيقاف codex كسطر هادئ، وحبس التركيز في تكبير Mermaid، و`--yes` عند نقطة اللاعودة في أمر الإصدار. لا ترحيل ولا إعداد جديد.

Team chat inside the composer: a Team button in the toolbar puts the composer in team mode with its own draft and @mentions, and team messages appear inline in the timeline. An owner button on the Account tab installs the missing codex and opencode CLIs on the server (a digest-pinned asset for opencode, the official script from allow-listed hosts for codex, with bounded timeouts). Honest sub-agent outcomes (succeeded, failed, stopped, unknown). The "What's new" popup shows once per user, one answerable question card per session, the real not-prestaged reason in the update dialog, a warning when sign-out cannot complete, a muted codex stop notice, a focus trap in the Mermaid zoom dialog, and `--yes` at the release PONR prompt. No migration and no new setting.

## 2.3.1.11 — 2026-10-19

شريط أدوات المؤلِّف بأزرار بلا إطار وبنمط واحد (أيقونة الشرطة المائلة للأوامر وأيقونة الطرفية)، ومؤشر السياق هو الدائرة الوحيدة في الصف. مقبض الإعدادات السريعة في كل صفحة بعد الدخول، وتلميح البحث في منتقي المزوّد نص مقروء بدل مفتاح الترجمة. نافذة «ما الجديد» تعرض أبرز تغييرات الإصدار بالعربية أو الإنجليزية مرة لكل إصدار في كل متصفح، ونافذة التحديث تعرض نسبة تقدّم واحدة. لا ترحيل ولا إعداد جديد.

Frameless composer toolbar buttons with one shared style (slash glyph for commands, terminal glyph for the shell toggle), with the context gauge as the only circle in the row. The quick-settings handle shows on every signed-in page, and the provider picker search hint shows readable text instead of the translation key. A "What's new" popup shows each version's highlights in Arabic or English once per version per browser, and the update dialog shows a single progress percentage. No migration and no new setting.

## 2.3.1.10 — 2026-10-19

سُحب تأكيد المالك بمفتاح المرور بقرار المالك: المالك المربوط يدخل بالدخول الموحّد مباشرة بلا صفحة مفتاح المرور وبلا شرط عامل دخول أو عمر جلسة، ولا تطلب المحادثة والطرفية والإدارة أي تأكيد إضافي (ADR-194 A1، ADR-H20 N2). الدخول التلقائي بالدخول الموحّد صار الافتراضي، وانتهت حلقة قفل الهوية على العقد بلا تبديل حسابات. محادثة الفريق داخل الجلسة مفعّلة افتراضياً مع واجهة إدارة الأعضاء (ADR-187)، وتُطفأ بـ`NASSAJ_INTERNAL_SESSION_CHAT_ENABLED=0`. تبديل الحسابات مفعّل افتراضياً على عقد https بلا دخول موحّد (ADR-194 A3)، ويُطفأ بـ`MULTI_ACCOUNT_SWITCHING=false`، ولم يعد كوكي جهاز قديم يحجب الدخول بالتوكن. قائمة أوامر قابلة للإغلاق بأيقونة الشرطة المائلة، وبطاقات وكلاء بعرض كامل. تغيير كاسر: أُزيل `POST /api/auth/oidc/owner-step-up/start`. خطر متبقٍّ مقبول: اختراق حساب المالك لدى مزوّد الهوية يمنح وصولاً كاملاً.

The owner passkey requirement is withdrawn by owner decision: a linked owner signs in through SSO directly, with no passkey page and no factor or session-age rule, and chat, terminal and administration ask for no further confirmation (ADR-194 A1, ADR-H20 N2). SSO auto sign-in is now the default, and the identity-lock loop on nodes without account switching is fixed. In-session team chat is on by default with a member-management UI (ADR-187); turn it off with `NASSAJ_INTERNAL_SESSION_CHAT_ENABLED=0`. Multi-account switching is on by default on https nodes without SSO (ADR-194 A3); turn it off with `MULTI_ACCOUNT_SWITCHING=false`, and a stale device cookie no longer blocks bearer sign-in. A closable commands menu with the slash icon, and full-width agent tiles. Breaking: `POST /api/auth/oidc/owner-step-up/start` is removed. Accepted residual risk: compromising the owner's identity-provider account gives full access.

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

جلسات مشتركة برابط عام لأي شخص يملك التوكن مع عرض فقط (T-1970)، وتسجيل دخول موحد باسم مستخدم أو
بريد إلكتروني (T-1973)، وتبديل حسابات اختياري معطّل افتراضياً، وجلسة جهاز جديدة بعد تغيير كلمة المرور
المفروض، وكاتالوج نماذج مخصص لكل عضو (B-1284)، وقراءة حصص مزوّدات موضعياً بدون حظر دائم على
إعادة التشغيل (T-1910 S1، بلا ترحيل)، وربط جلسات قرارات SDK بجلسة فريدة (T-1910 S2 / B-1202)، وإقرار
كاتبي الجلسة برفع أسوار الجلسات بعد إثبات الاحتواء بلا موافقة مالك (T-1910 S4، بلا ترحيل)، ولوحة
مشروع من كل مجلد مع ربط خارجي اختياري (B-1524)، وإعادة تنظيم الإعدادات بفئات ودعم التحديث المضمّن،
وإصلاحات أمان حرجة (B-1541: عمليات محرّك مثبّتة ترفض على بيانات اعتماد Anthropic؛ B-1373: رفض جذور المشاريع تحت مدخلات مخفية؛ B-464، B-1325، B-1503، B-1374، B-446)، 
وتحقّق حيّ من حالة اتصال Claude قبل عرض "متصل"،
ودفتر ثابت لأوامر خام (B-1325)، وترقية أكثر أماناً (B-1146)،
وعطّل فهرسة دماغ agy للأعضاء في المزامج (B-227 معطّلة؛ قيد معروفة على الأدمغة المشتركة، إعادة تفعيل مع إصلاح الملكية لاحقاً)،
وإصلاحات دردشة (B-1489، B-472)، وإصلاح حرج: كاسح المشاركة (B-1535)، وملف تعريف SSO الموثوق،
وحذف auth.db القديم (B-973)، وتصنيف مشاركات المستندات (B-1514)، وفحص الاختبارات المنهارة (B-1436)، وترحيل fixtures الاختبار (B-1373 sweep).

Session sharing via secure public links for anyone holding the token with read-only view (T-1970);
unified sign-in by username or email (T-1973); optional account switching (off by default); fresh device
session after forced password change; per-member model catalog (B-1284); in-process provider quota reads
without permanent fencing on restart (T-1910 S1, schema-free); session-bound SDK turn decisions
(T-1910 S2 / B-1202); session-writer acknowledgement of permission fences after proving containment,
no owner approval required (T-1910 S4, schema-free); per-project board from its own folder with optional
external binding (B-1524); reorganized settings with categorized agents and in-app update support;
critical security fixes (B-1541: engine-pinned spawns refuse Anthropic credentials; B-1373: refuse project roots under hidden entries; B-464, B-1325, B-1503, B-1374, B-446);
live Claude connection verification before showing "connected";
durable raw-command ledger (B-1325); safer update (B-1146); agy session synchronizer no longer indexes
member brains expansion in 2.3.1.0 (B-227 disabled; known limitation on shared brains, re-enabled with ownership fix later); chat fixes (B-1489, B-472); critical fix: share sweeper (B-1535); trusted SSO profile verification; legacy auth.db
no longer seeds test databases (B-973); document-share classification (B-1514); correct crash-file judging (B-1436); test fixture migration (B-1373 sweep).

## 2.3.0.13 — 2026-09-30

**تحذير قبل الترقية:** هذه القفزة (من 2.3.0.12 إلى 2.3.0.13) تُنفَّذ بمحدِّث 2.3.0.12 القديم، فعيب
طرفية مفتوحة تُفشل التحديث ما زال حاضراً فيها بالذات. أغلق كل الطرفيات وتبويبات Shell المفتوحة على
هذه العقدة، على أجهزة كل الأعضاء، قبل الضغط على تحديث.

**Warning before updating:** this hop (2.3.0.12 → 2.3.0.13) runs the old 2.3.0.12 updater, so the
open-terminal update failure this release fixes is still live for this hop specifically. Close every
open terminal and Shell tab on this node, on every member's device, before pressing update.

طرفية أو تبويب Shell مفتوح كان يُفشل تحديث النظام بخطأ عام بعد إغلاق البوابة 30 ثانية ثم إيقاف
المحاولة التلقائية حتى تأكيد المالك؛ صار الآن يؤجَّل التحديث ويُعرض عدد الطرفيات المفتوحة (وأصحابها
للمالك) بدل الفشل، مع أخذ قفل النشاط قبل إغلاق البوابة (انتظار ثانية واحدة)، وتراجع أُسّي للمحاولات
المتكرّرة (30 ثانية حتى 10 دقائق) (B-1448).

An open terminal or Shell tab used to fail an update with a generic error, after a 30 s gate closure,
then stop auto-activation until the owner re-confirmed. The update now defers instead, showing the
open-terminal count (and, to the owner, who holds them), takes the activity lock before closing the
gate (1 s wait), and backs off exponentially on repeated contention (30 s up to 10 min) (B-1448).
See ADR-190. The 2.3.0.12 → 2.3.0.13 hop above is the one unprotected case.

وصار للمالك زرّ «أغلق N طرفية وحدّث» يعرض أصحاب الطرفيات ويطلب تأكيداً، ولا يعمل إلا حين تكون الطرفيات
وحدها ما يؤخّر التحديث؛ الطرفيات المغلقة تُحذف مع مخرجاتها، ويُبلَّغ أصحابها بالسبب (B-1448).

The owner now has a "Close N terminals and update" button. It lists who holds them, asks for
confirmation, and only acts when terminals are the sole thing holding the update. Closed terminals
are deleted with their output, and their users are told why (B-1448).

شريط توجيه الدور («Steer») كان يبقى ظاهراً بعد انتهاء الدور فعلياً؛ يختفي الآن مع انتهاء الدور (B-1449).
وزرّ الإرسال لأمر ‎/steer‎ صار قابلاً للنقر على اللمس أثناء دورك الجاري، لا لوحة المفاتيح فقط (B-1450).

The steer status strip used to stay visible after a turn had actually ended; it now clears with the
turn (B-1449). The `/steer` send button is now tappable during your own running turn, not just
reachable from the keyboard (B-1450).

تقاعد أربعة أجساد دردشة لا تحمل محوراً آخر: cursor، hermes، qwen، kimi (ADR-192). التغييرات: `POST
/api/agent`‎ وتوليد رسالة الـcommit و‎/api/cursor/*‎ تُرفض بـ400؛ عميل kimi الأصلي وخلايا المشرف
المستضافة له غير قابلة للوصول؛ ‎active-model‎ يرجع 400 لمحادثة تابعة لجسد متقاعد؛ تسجيل الدخول لهذه
الأجساد غاب من الواجهة؛ قياس تكلفة/استهلاك Hermes توقّف (T-1953).

Retired four chat bodies with no other axis: cursor, hermes, qwen, kimi (ADR-192). Changes: `POST
/api/agent`, generate-commit-message, and `/api/cursor/*` now refuse with 400; the native kimi agent
and its supervisor's hosted cells are unreachable; `active-model` returns 400 for a conversation
belonging to a retired body; the logins for these bodies are gone from the UI; Hermes cost/usage
metering has stopped (T-1953).

كان محدِّث الأجساد يرفض تشغيلاً طبيعياً بخطأ «تعذّر إثبات عزل المخزن» زوراً؛ صار يميّز الآن بين «المخزن
قيد الاستخدام» و«تعذّر إثبات الوصول» فعلاً (B-1468، لجنات 8b010cc4c و492db32a7).

The harness updater used to falsely refuse a normal session with "store access unprovable"; it now
tells "store in use" apart from a genuine "access unprovable" (B-1468, commits 8b010cc4c and
492db32a7).

صور المساعد المضمَّنة صارت تعمل على عُقَد umask-002 (مجلدات 775 مملوكة لمجموعة خاصة مُبرهَنة) (B-1471،
لجنة d0ed4b16c).

Assistant inline images now work on umask-002 hosts (775 dirs owned by a proven private group)
(B-1471, commit d0ed4b16c).

رسالتك الأولى في جلسة جديدة تماماً كانت قد تختفي بعد إرسالها بسبب إعادة تركيب واجهة الدردشة عند أول
انتقال لمسارها؛ أُصلح (B-1469). إرسال رسالة أثناء ردّ جارٍ لم يعد يُسقَط بصمت؛ يبقى نصّك مع ملاحظة
لإيقاف الدور أولاً.

Your first message in a brand-new conversation could vanish after sending because the chat view
remounted on the first navigation into that session; fixed (B-1469). Sending while a reply runs is
no longer silently dropped; your text stays with a hint to stop the run first.

توجيه الدور («Steer») كان يتعطّل من الدور الثاني فصاعداً بسبب حالة قديمة متبقية؛ أُصلح (B-1470)، وشرحه
الثابت صار تلميحاً عند التحويم بدل سطر دائم (T-1956).

`/steer` used to stop working from the second turn onward due to a stale leftover status; fixed
(B-1470), and its permanent explanation is now a hover tooltip (T-1956).

محدِّث الأجساد كان يرفض كل تحديث للأبد على عقدة بلا مدير systemd للمستخدم؛ أُصلح (B-1474).

The harness updater used to permanently refuse every update on a host without a running user
systemd manager; fixed (B-1474).

إعداد جديد للمالك: مدة صلاحية مفاتيح API لأعضاء دخول SSO (1 حتى 365 يوماً، افتراضياً 7)؛ تُحذف المفاتيح
تلقائياً عند التعليق أو الإزالة أو فكّ الربط (T-1946).

New owner setting: validity window for SSO-linked members' API keys (1–365 days, default 7); keys
are deleted automatically on suspension, removal, or unlink (T-1946).

معالج إعداد الموصلات كان يتعطّل بلا رابط عام مضبوط؛ صار يقترحه من إعداد الخادم الموثوق (B-1461، ADR-193).

The connector setup wizard used to get stuck with no public origin set; it now proposes one from
trusted server configuration (B-1461, ADR-193).

بعض نوافذ الإعدادات كانت تُفتح خلف نافذة الإعدادات نفسها؛ أُصلح (B-1459).

Some Settings dialogs used to open behind the Settings window itself; fixed (B-1459).

بطاقات أدوات Codex الجارية لم تعد تعلق على «يعمل» (B-1482)؛ اختيار نموذج قبل إنشاء الجلسة لم يعد
يُستبدَل بالافتراضي (B-1483)؛ وحقل «غيره» في سؤال الوكيل صار نصّه مرئياً (لجنة d97214f3c).

Running Codex tool cards no longer get stuck on "running" (B-1482); a model picked before a session
exists is no longer overwritten by the default (B-1483); and the agent-question "Other" field's typed
text is now visible (commit d97214f3c).

تحسين إضافي لصفوف جلسات الشريط الجانبي خارج الصفحة المحمَّلة: لا تختفي أو تومض، وعبء شبكة أقل (T-1951).
وأُعيد ترتيب شريط أدوات المشروع (قرار المالك).

Further polish to sidebar sessions surfaced from beyond the loaded page: no flicker or disappearing,
lower network load (T-1951). The project toolbar was also reordered (owner decision).

أعضاء الفريق يستطيعون الآن الدخول إلى نسّاج بحسابات مزوّد هوية موحّد خارجي (OIDC)، بلا كلمة مرور
منفصلة؛ المالك يختاره ويضبط القواعس من صفحة إعدادات موجّهة بلا إعادة تشغيل سيرفر. عند التفعيل تُرفض
محاولات الدخول المحلي للأعضاء المرتبطين، والأعضاء الأيتام (بعد تغيير issuer) يفقدون الوصول ما لم
يُستبقوا، والمالك يدخل محلياً دائماً. عُقَد `OIDC_*` القديمة تظهر "مستوقف" مع زرّ استيراد (T-1962،
ADR-194).

Team members can now sign in to Nassaj with accounts from an external OIDC identity provider, no
separate password, configured by the owner from a guided Settings page with no server restart. Once
enabled, linked members' local sign-in is refused, orphaned members (after an issuer change) lose
access unless kept, and the owner always signs in locally. Nodes with legacy `OIDC_*` env show
"Paused" with an import button (T-1962, ADR-194).

## 2.3.0.12 — 2026-09-30

صار بوسع من بدأ الدور أن يوجّه دوره الجاري بنفسه (T-1903): توجيه صاحب الدور يُقبل بسياسة المشرف وحدها،
ولا يُعلِّم الدور بأنه مُتأثّر بتدخّل خارجي، فلا يتبعه طلب موافقة ولا خفض لصلاحية «السماح مرة». أما توجيه
عضو آخر فيبقى مشروطاً بموافقة صاحب الدور كما كان، ويُرفض بدونها عند القبول.

The member who started a turn can now steer their own running turn (T-1903). The starter's own steer
is admitted under the admin policy alone and never taints the turn, so no starter approval or
allow-once downgrade follows it. Another member's steer still needs the starter's consent as before
and is refused at admission without it.

نافذة التحديث أوضح: تختفي بطاقة التأكيد ما دام تحديث قيد التشغيل؛ وتُسمّي النافذة العائق الحقيقي بدل
ملاحظة «غير جاهز» العامة، وتذكر العجز في مساحة القرص عند نقصها؛ ويظهر إشعار نجاح بعد إعادة الاتصال
حين يكتمل تحديث والنافذة مغلقة، ولا يظهر إلا بعد تأكيد أن المهمة بلغت حالة «مُفعَّل»، ومرة واحدة فقط
(T-1730).

The update dialog is clearer. The confirm card is hidden while an update is running. The dialog names
the real blocker instead of a generic "not ready" note and states the disk shortfall when space is
low. A success notice appears after reconnect when an update finished while the dialog was closed; it
shows only once the job is confirmed 'activated', and only once (T-1730).

وتظهر فقاعة الرسالة فور الإرسال قبل حفظها الدائم في صندوق الإرسال، ولا يُرسل شيء عبر الشبكة قبل نجاح
الحفظ (T-1936).

The message bubble now appears immediately on send, before the durable outbox save; nothing goes over
the wire before that save succeeds (T-1936).

وفيه أساس داخلي لتشغيل مفتاح Qwen Coding Plan عبر ناقل OpenCode (T-1906). يُشحن مطفأً خلف العلم
`NASSAJ_OPENCODE_QWEN_PLAN`، ويبقى مزوّد Qwen معطّلاً على مستوى الخادم؛ فلا تغيير يراه المستخدم. البند
B-1367 ما زال مفتوحاً.

It also carries internal groundwork for running a Qwen Coding Plan key through the OpenCode carrier
(T-1906). It ships off behind the `NASSAJ_OPENCODE_QWEN_PLAN` flag, and the Qwen provider stays
disabled server-wide, so nothing changes for users. B-1367 is still open.

**وفي هذا الإصدار أيضاً / Also in this release:**

- رابط اختياري لكل مشروع، يُضبط من القائمة السياقية، يظهر برمز ربط خارجي، مرئي لكل المشاهدين؛ الخادم لا يجلب الرابط قط (T-1950).
- مؤشّر انشغال المشروع يعكس جلسات خارج الصفحة المحمَّلة (T-1949/B-1431).
- حوار الأعضاء لا يُعاد تحميله عند تحديث العنصر الأب (B-1430).
- مذكّر دفع الالتزامات يُحدِّث عدد الالتزامات كل دقيقة وعند استعادة التركيز بدل مرة واحدة عند التحميل (مُوقَّف أثناء إخفاء الصف أو تنويم الصفحة).
- بطاقات تثبيت الأجساد تعرض أمر التثبيت الرسمي لكل جسد على مستوى المستخدم؛ بطاقة Codex تشير إلى المثبِّت الموحّد الرسمي وتضيف تلميح EACCES.
- إصلاح عاصفة طلبات عميلية / حلقة 429 في الجلسات المظهَرة.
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
- لم يعد تحديث OpenCode مقيّداً ببصمة إصدار محدّد ولا بفحوص التوافق؛ بصمة `NASSAJ_VENDOR_BINARY_PIN`
  الاختيارية باقية، وخلية المشرف تفحص قدرات الأداة بدل رقم إصدارها.
- **أمان:** إنشاء مشروع على مسار مشروع قائم لا يكشف وجوده لغير الأعضاء (B-1423).
- النص البرمجي المضمَّن في المحادثة قابل للنقر: الرابط يُفتح، وأي نص آخر يُنسخ.
- زرّ في بطاقة حالة الوكلاء لإخفاء الوكلاء المكتملين.
- عزل اختبارات الخادم عن البيئة الحيّة والمجلد المنزلي (B-1420..B-1422، B-1426، B-1427).

- A project can have an optional link, set from the context menu, shown as an external-link icon, visible to all viewers;
  the server never fetches the link (T-1950).
- Project busy indicator now surfaces sessions beyond the loaded page (T-1949/B-1431).
- Members dialog no longer reloads on a parent re-render (B-1430).
- Push reminder refreshes its commit count every minute and on focus instead of once per load (paused while the row
  is off-screen or the tab hidden).
- Harness install cards show each harness's official user-level install command; the Codex card points to the official
  standalone installer and has an EACCES hint.
- Fixed a client request storm / 429 loop in surfaced sessions.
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
- OpenCode updates are no longer tied to one pinned release digest or compatibility checks; the
  opt-in `NASSAJ_VENDOR_BINARY_PIN` stays, and the supervisor cell probes capabilities, not versions.
- **Security:** creating a project at an existing project's path no longer reveals it to non-members
  (B-1423).
- Inline code in chat is clickable: a link opens, any other text is copied.
- A toggle in the agent status card hides completed agents.
- Server tests are isolated from the live environment and home directory (B-1420..B-1422, B-1426,
  B-1427).

**دخول المؤسسة الموحّد (SSO) — تجريبي ومطفأ افتراضياً (T-1939):**

يعمل هذا كله فقط حين يضبط المشغّل `OIDC_ENABLED=true`، وإنشاء الحسابات عند أول دخول يحتاج فوقه
`OIDC_JIT_ENABLED=true` مع قائمة `OIDC_ALLOWED_ORG_IDS`. التثبيتات التي لا تفعّل SSO لا يتغيّر فيها شيء
من هذا القسم. الميزة تجريبية، وسيُعاد تصميمها في إصدار قادم لتصبح موصلاً قابلاً للتركيب (T-1947).

- يربط العضو حسابه بمزوّد الهوية بنفسه من «الملف الشخصي > الأمان» بعد إدخال كلمة مروره؛ ولا يُفكّ الربط إلا المالك.
- دخول SSO يشترط دوراً معروفاً في المشروع؛ ومن لا دور له يُرفض بدل خفضه إلى «مستخدم».
- العضو المرتبط (غير المالك) لا يدخل بكلمة المرور أو مفتاح المرور، ويبقى وصوله صالحاً ما دام آخر
  تأكيد من مزوّد الهوية حديثاً (12 ساعة افتراضياً، `OIDC_ATTESTATION_MAX_AGE_HOURS`)؛ بعدها يُعاد توجيهه لمزوّد الهوية.
- إنشاء حساب SSO تلقائياً عند أول دخول (JIT) لمن يحمل دوراً من مؤسسة مسموحة، بسقف 20 حساباً في الساعة،
  مع تنبيه المالك عند كل ربط أو حساب جديد.
- أسماء المستخدمين صارت فريدة دون اعتبار حالة الأحرف، مع قائمة أسماء محجوزة.
- **تنبيه للمشغّل عند الترقية:** عند أول تشغيل بعد التحديث يُطلب من كل عضو مرتبط (غير المالك) أن
  يدخل من جديد عبر مزوّد الهوية، لأن الروابط القائمة لا تحمل بعدُ وقت تأكيد.
- **تنبيه للمشغّل:** إن وصل دخول SSO بلا دور المشروع (ولو بسبب خطأ في إعداد مزوّد الهوية) يُرفض
  الدخول وتُنهى جلسات ذلك العضو وتُلغى مفاتيح API الخاصة به؛ فراجِع إعداد مزوّد الهوية قبل الترقية.
- **قيد معروف:** مفاتيح API لا تخضع لنافذة التأكيد؛ العضو الذي أُزيل من مزوّد الهوية يبقى وصوله
  بمفتاح API حتى يصل إشعار خروج من مزوّد الهوية أو يعطّل المالك حسابه.

**Organization SSO sign-in (OIDC) — experimental and off by default (T-1939):**

All of this applies only when the operator sets `OIDC_ENABLED=true`; creating accounts on first
sign-in additionally needs `OIDC_JIT_ENABLED=true` and an `OIDC_ALLOWED_ORG_IDS` allowlist. Installs
that do not enable SSO see no change from this section. The feature is experimental and will be
redesigned as a pluggable connector in a coming release (T-1947).

- Members link their own account to the identity provider from Profile > Security after entering their password;
  only the owner can unlink.
- SSO sign-in requires a recognized project role; a member without one is refused instead of being
  downgraded to "user".
- A linked non-owner member cannot sign in with a password or passkey, and stays signed in only while
  their latest identity-provider confirmation is fresh (12 hours by default, `OIDC_ATTESTATION_MAX_AGE_HOURS`);
  after that they are sent back to the identity provider.
- Accounts can be created on a first SSO sign-in (JIT) for holders of a role from an allowed
  organization, capped at 20 per hour; the owner is alerted on every self-link and every new account.
- Usernames are now unique case-insensitively, with a list of reserved names.
- **Operator note on upgrade:** on the first start after the update, every linked non-owner member
  must sign in again at the identity provider, because existing links carry no confirmation time yet.
- **Operator note:** if an SSO sign-in arrives without the project role (including through an
  identity-provider misconfiguration), sign-in is refused, that member's sessions are ended and their
  API keys are revoked; check the identity-provider configuration before upgrading.
- **Known limitation:** API keys are not bound to the confirmation window; a member removed at the
  identity provider keeps API-key access until a logout notice arrives from the identity provider or
  the owner disables the account.

**تأكيد الهوية قبل العمليات الحسّاسة / Step-up before sensitive actions:**

- إضافة مفتاح مرور جديد تتطلّب الآن كلمة المرور الحالية أو مفتاح مرور مؤهَّل (B-1407). مفاتيح المرور
  القديمة تبقى صالحة للدخول، لكنها تحمل شارة «أعِد التسجيل» لتصلح لتأكيد الهوية.
- في الموصلات ومعالج إعداد المالك حلّت نافذة «تأكيد الهوية» محلّ «اخرج ثم ادخل مجدداً»: كلمة المرور أو
  مفتاح المرور للحسابات المحلية، و«التأكيد عبر مزوّد الهوية» للأعضاء المرتبطين. كلمة المرور الخاطئة لا تُنهي
  الجلسة.

- Adding a new passkey now needs your current password or an eligible passkey (B-1407). Older passkeys
  still sign you in, but show a "re-register" badge so they can be used for step-up.
- Connectors and the owner setup wizard replace "sign out and sign in again" with an inline step-up
  dialog: password or passkey for local accounts, "confirm with the identity provider" for linked members. A wrong
  password never ends the session.

> **قيد معروف (B-1424):** في التثبيتات المحدَّثة بزر التحديث لا يتّسع عمود `auth_method` ليقبل
> `'oidc'`، فتأكيد الهوية عبر SSO للموصلات لا يعمل فيها بعد. كلمة المرور ومفتاح المرور يعملان.

> **Known limitation (B-1424):** on installs updated with the update button, `auth_method` is not
> widened to `'oidc'`, so SSO step-up for connectors does not work there yet. Password and passkey
> step-up work.


**مسار الترقية:**
- من 2.3.0.11 إلى 2.3.0.12: المسار المدعوم. لا تغيير في التبعيات عن 2.3.0.11.
- ترحيلات قاعدة البيانات في هذا الإصدار إضافية ولها رجوع صريح؛ فهرس أسماء المستخدمين الفريد يُتخطّى مع
  تحذير إن وُجدت أسماء متكرّرة تختلف في حالة الأحرف فقط، ولا يُعاد تسمية أي حساب.

**Upgrade path:**
- 2.3.0.11 → 2.3.0.12: the supported path. No dependency changes since 2.3.0.11.
- Database migrations in this release are additive with explicit rollbacks; the unique username
  index is skipped with a warning if case-only duplicates exist, and no account is renamed.

## 2.3.0.11 — 2026-09-29

يُكمل هذا الإصدار سلسلة الترقية (B-1381): يعود codex-sdk إلى 0.157.1 بعد أن نقل الإصدار الجسر 2.3.0.10
كل العقد إلى محدّثٍ يبني الإصدار الجديد بأدواته هو. أداة الحماية bwrap المرفقة بـ0.157.1 مطابقة بايتياً
لتلك التي تحملها نسخة Codex على الجهاز. وتفعيل التحديث صار أمتن: عقدة لم تُشغّل ورشة Claude من جذرها الحيّ
قطّ لم تعد تفشل فحص إعادة التشغيل الآمنة، ويُسجَّل سبب أي فشل في الفحص، ولم تعد نافذة التحديث تَعِد بإعادة
محاولة لن تحدث: الفشل يظهر نهائياً مع خطوة العلاج (عالج السبب ثم أكّد التفعيل مجدداً).

This release completes the upgrade chain (B-1381): codex-sdk returns to 0.157.1 now that the 2.3.0.10
bridge moved every node to an updater that builds each new release with that release's own builders.
The bwrap sandbox tool bundled with 0.157.1 is byte-identical to the one the machine Codex install
already carries. Update activation is sturdier: a node whose live root never ran a Claude workflow no
longer fails the safe-restart check, every failed check records its reason, and the update dialog no
longer promises a retry that will not happen: the failure is shown as final with its recovery step
(fix the cause, then confirm activation again).

وفي هذا الإصدار أيضاً: إيقاف مزوّدَي Qwen وHermes على مستوى الخادم بقرار المالك؛ تبقى محادثاتهما السابقة
مقروءة (قرار 2026-09-28). ويُثبَّت OpenCode على 1.18.32 بعد مطابقة بصمته لأصل الإصدار الرسمي، فيعمل ناقل
GLM مجدداً (B-1370). وحين يُحجَب إرسالٌ بحاجز صلاحيات، تشرح بطاقة صندوق الإرسال السبب بلغة واضحة وتعرض
المتابعة في محادثة جديدة، وللمالك رابط «مراجعة وفكّ الحجب» في الإعدادات ← النظام؛ والخادم يصنّف رفض
القبول ويسجّله بدل ابتلاعه (B-1076). وسجلّ مهمة التحديث يعرض سبب فشل بناء المرشّح (B-1383). وأُزيل شريط
تغيّر المراجعة من المحادثة؛ سهم الانتقال إلى الأسفل وحده يشير إلى التحديث.

Also: the Qwen and Hermes providers are disabled server-wide by owner decision; their earlier
conversations stay readable (decision 2026-09-28). OpenCode is pinned to 1.18.32 after its digest was
matched to the official release asset, so the GLM carrier runs again (B-1370). When a send is blocked by
a permission fence, the outbox card explains why in plain language and offers to continue in a new
conversation, and the owner gets a "review and unlock" link into Settings → System; the server now
classifies and logs admission refusals instead of swallowing them (B-1076). The update job log shows
why a candidate build failed (B-1383). The history-revision banner is gone from chat; the jump-down
arrow alone signals a refresh.

**مسار الترقية:**
- من 2.3.0.10 إلى 2.3.0.11: المسار الوحيد المدعوم.
- من 2.3.0.8 أو 2.3.0.9 مباشرة: يفشل (محدّثهما يشترط إصدار Codex SDK آخر)، ولا يعرض زر التحديث
  الإصدار 2.3.0.10 بعد نشر هذا الإصدار؛ لا تبقى عقدة كهذه في الأسطول.

**Upgrade path:**
- 2.3.0.10 → 2.3.0.11: the only supported path.
- 2.3.0.8 or 2.3.0.9 directly: fails (their updater requires a different Codex SDK), and the
  update button no longer offers 2.3.0.10 once this release ships; no such node remains in the fleet.
## 2.3.0.10 — 2026-09-28

إصدار جسر لسلسلة الترقية (B-1381): المحدّث المثبَّت على 2.3.0.8 يبني الإصدار الجديد بأدواته هو، وحارسها
يشترط codex-sdk 0.153.2، فرفْع 2.3.0.9 للـSDK إلى 0.157.1 أوقف الترقية من 2.3.0.8 بخطأ
CODEX_IMAGE_ONLY_PATCH_VERSION. يعيد هذا الإصدار codex-sdk إلى 0.153.2 (الإصدار والبصمة والحارس مطابقة
لـ2.3.0.8)، ويجعل المحدّث يبني كل إصدار لاحق بأدوات الإصدار الجديد نفسه، وتعرض نافذة التحديث مرحلة
الفشل الفعلية بدل «التحقق من وقت التشغيل». Codex يعمل من نسخة الجهاز منذ T-1872، فلا يتأثر تشغيله بهذا.

Bridge release for the upgrade chain (B-1381): the updater installed on 2.3.0.8 builds the new
release with its own builders, whose guard requires codex-sdk 0.153.2, so the 0.157.1 bump in
2.3.0.9 stopped upgrades from 2.3.0.8 with CODEX_IMAGE_ONLY_PATCH_VERSION. This release restores
codex-sdk 0.153.2 (version, hash and guard identical to 2.3.0.8), makes the updater build every
later release with that release's own builders, and the update dialog now shows the phase that
actually failed instead of "Verifying runtime". Codex runs from the machine install since T-1872,
so its runtime is unaffected.

وفي هذا الإصدار أيضاً: اختيار نموذج لكل وكيل فرعي في Codex صار فعّالاً ومحمياً من التلاعب (T-1861).
توجيه الدور الجاري: يرسل عضو آخر رسالة ‎/steer‎ إلى دور Claude قيد التشغيل بموافقته وسياسة المالك، وتظهر
بفقاعة مميزة، والموافقة الناتجة عنها لمرة واحدة فقط (T-1903، ADR-190)؛ وشريط التشغيل يعرض اسم من بدأ
الدور ولا يُظهر زر الإيقاف لغيره (T-1904). الرسائل المجدولة تُسلَّم لكل جلسة باستقلال فلا يحجب دورٌ طويل
البقية، وتظهر «قيد التسليم» (B-1390). ويؤجّل التحديث إعادة التشغيل تأجيلاً ليّناً ما دامت رسالة مجدولة
مستحقة خلال 10 دقائق، بسقف ساعة، مع زر «حدّث الآن» للمالك (T-1912). والجلسة الجديدة لم تعد تُخفي أول رسالة
ولا تُظهر شريط تغيّر المراجعة (B-1386). وفي الإعدادات ← الملف الشخصي زرّ لتنظيف رسائل صندوق الإرسال
المحلي العالقة (T-1909). والخادم يُقلع بلا مكتبة sharp ويحفظ الصورة الأصلية حينها (إصلاح إقلاع).
وأساس الإصدارات الموثَّقة (ADR-174، المرحلتان 0 و1 محلياً): مُتحقّق توثيق يعمل دون اتصال، وقواعد البيان
وتسلسل الإصدارات، وبوابة التراخيص، وبوابة بناء وإقلاع تجريبي محلية، وفحص ثابت لسير العمل؛ ولا تغيير
في طريقة التحديث الآن، وسير العمل العام ما زال معطّلاً.

Also: per-subagent Codex model selection now takes effect and cannot be tampered with (T-1861).
Mid-turn steering: another member can send /steer into a running Claude turn, with their consent
and the owner's policy; it shows as a distinct bubble and any approval it triggers is allow-once
(T-1903, ADR-190); the running bar shows who started the turn and hides Stop from everyone else
(T-1904). Scheduled messages are delivered per session, so one long turn no longer blocks the
rest, and show as "delivering" (B-1390). An update softly holds its restart while a scheduled
message is due within 10 minutes, capped at one hour, with an owner "Update now" button (T-1912).
A new session no longer hides its first message or shows the revision banner (B-1386). Settings →
Profile can clear stuck local outbox messages (T-1909). The server boots without the sharp library
and then stores the original image (boot fix). Groundwork for attested releases (ADR-174, Phases 0
and 1, local only): an offline attestation verifier, manifest and release-sequence rules, a license
gate, a local build-and-boot-smoke gate and workflow static checks; the update path is unchanged
for now and the public workflow stays disabled.

**مسار الترقية:**
- من 2.3.0.8 إلى 2.3.0.10: المسار الموصى به.
- من 2.3.0.9 إلى 2.3.0.10: يفشل (محدّث 2.3.0.9 يطلب 0.157.1)؛ انتظر 2.3.0.11.
- من 2.3.0.8 إلى 2.3.0.11 مباشرة: يفشل إن رفع 2.3.0.11 إصدار Codex SDK؛ مرّ بـ2.3.0.10 أولاً.
- بعد نشر 2.3.0.11 لن تعرض واجهة عقدة 2.3.0.8 الإصدار 2.3.0.10 (الاكتشاف يعرض أحدث وسم فقط)؛
  حدّث إلى 2.3.0.10 قبل ذلك.

**Upgrade path:**
- 2.3.0.8 → 2.3.0.10: recommended.
- 2.3.0.9 → 2.3.0.10: fails (the 2.3.0.9 updater requires 0.157.1); wait for 2.3.0.11.
- 2.3.0.8 → 2.3.0.11 directly: fails if 2.3.0.11 raises the Codex SDK; step through 2.3.0.10
  first.
- After 2.3.0.11 is published, a 2.3.0.8 node no longer sees 2.3.0.10 in the UI (discovery shows
  only the latest tag); update to 2.3.0.10 before then.

قيد معروف: ما زال Qwen يوقف دوره عند انقطاع الشبكة (مُتابَع).

Known limitation: Qwen still stops its turn on network loss (tracked).

## 2.3.0.9 — 2026-09-28

يضيف تحديث أجساد الوكلاء من الإعدادات ← الوكلاء: تحديث بلقطة احتياطية، ورجوع واستعادة، واستئناف
التحديث المنقطع عند الإقلاع، مع شارات التوافق والانجراف لكل جسد (T-1871). ويضيف تبويب «النظام» للمالك
وحده، وتصير نقاط نهاية tmpfs والتخزين للمالك فقط مع تسجيلها في سجل التدقيق (B-1341، T-1869). ويرفع
claude-agent-sdk إلى 0.3.283 وcodex-sdk إلى 0.157.1، ويُصلح استئناف محادثة agy في مساحة عملها
الصحيحة، ويُصلح /btw. وفي الواجهة: عنصر تحديث مكثّف في الشريط الجانبي، ومفتاح العتاد ينتقل إلى
الإعدادات السريعة، وإصلاحات لحوار الأعضاء وسهم التمرير و/compact. وإصلاحات أمان منقولة من upstream:
الاستنساخ بتذكرة لمرة واحدة بلا توكن GitHub في الرابط، وتجاهل المقبس القديم عند إعادة اتصال الطرفية،
وسقف 10 آلاف عنصر لشجرة الملفات مع تخطّي /proc و/sys، وحلّ الروابط الرمزية لكل جزء من مسار مساحة العمل.
Adds harness updates in Settings → Agents: update with a snapshot, rollback and restore, resume of
an interrupted update at boot, and per-harness compatibility and drift badges (T-1871). Adds an
owner-only System tab; the tmpfs and storage endpoints are owner-only and audited (B-1341, T-1869).
Upgrades claude-agent-sdk to 0.3.283 and codex-sdk to 0.157.1, resumes agy chats in their correct
workspace, and fixes /btw. UI: a condensed sidebar update control, the hardware toggle moves to
quick settings, and fixes for the members dialog, the scroll arrow and /compact. Security fixes
ported from upstream: clone through a one-shot ticket with no GitHub token in the URL, the terminal
ignores a superseded socket on reconnect, the file tree is capped at 10k entries and skips /proc and
/sys, and workspace paths resolve symlinks segment by segment.

وفي هذا الإصدار أيضاً: كل الأجساد تُشغَّل من سجلّ واحد لمسارات مطلقة بلا بحث في PATH (ADR-189)، وCodex
يُشغَّل من نسخة الجهاز الرسمية بهوية إطلاق مجمَّدة ويرفض النسخة غير المتوافقة (ADR-188)، وKimi ينتقل إلى
التثبيت الأصيل مع تعطيل محدّثه الذاتي. وعرض الرصيد لا يُظهر أرصدة غير مؤكدة، ونافذة السياق تُحسب للجلسات
المستعادة من السجل، وصفوف الجلسات والكلفة تبقى بعد نقل مجلد Claude (T-1880).
Also: every harness launches from one registry of absolute paths with no PATH lookup (ADR-189); Codex
runs from the official machine install through one frozen launch identity and refuses an incompatible
release (ADR-188); Kimi moves to its native install with its self-updater disabled. Credit display
shows only confirmed balances, restored sessions get a context window, and session and cost rows
survive a Claude-home relocation (T-1880).

قبل زرّ التحديث على كل عقدة: يجب أن يوجد claude في ‎~/.local/bin/claude‎ وcodex في ‎~/.local/bin/codex‎
وkimi في ‎~/.kimi-code/bin/kimi‎، أو تُضبط المسارات المطلقة CLAUDE_CLI_PATH وCODEX_PATH وKIMI_PATH في بيئة
الخادم؛ وإلا تعطّل الجسد الغائب (الخادم نفسه يُقلع). المتابعة من ردّ محدد (fork) في Codex معطّلة عمداً
حتى يجتاز اختبار fork حقيقي على نسخة الجهاز. بعد تحديث Codex قد تطلب جلسات التفويض الكامل إعادة الاعتماد
(BINARY_DRIFT). الرجوع إلى 2.3.0.8 يضاعف أرقام كلفة Claude حتى تُحذف صفوف source_key التي تبدأ بـ
claude-rel: من project_cost_daily وproject_cost_sources ثم يُعاد المسح.
Before the update button on each node: claude must exist at ~/.local/bin/claude, codex at
~/.local/bin/codex and kimi at ~/.kimi-code/bin/kimi, or set absolute CLAUDE_CLI_PATH, CODEX_PATH and
KIMI_PATH in the server environment; otherwise the missing harness is unavailable (the server still
boots). Codex fork-from-a-reply is closed on purpose until a real fork test passes on the machine
release. After a Codex update, full-access sessions may need re-approval (BINARY_DRIFT). Rolling back
to 2.3.0.8 double-counts Claude costs until rows whose source_key starts with claude-rel: are deleted
from project_cost_daily and project_cost_sources and a rescan runs.

تغيير سلوك: المشروع الذي تتجاوز شجرته 10 آلاف عنصر يعرض الآن تنبيهاً بدل الشجرة.
قيد معروف: ما زال Qwen يوقف دوره عند انقطاع الشبكة (مُتابَع)، واختيار نموذج لكل وكيل فرعي في Codex
مؤجَّل بانتظار فحص حيّ لحوكمته.
Behavior change: a project whose tree exceeds 10k entries now shows a notice instead of the tree.
Known limitations: Qwen still stops its turn on network loss (tracked); per-subagent Codex models
remain deferred pending a live governance check.

## 2.3.0.8 — 2026-09-26

يعرض رصيد Codex الإضافي في مؤشّر الاستهلاك وشريط الحصة المطوي، ويقبل الأرصدة الرقمية مقرّبةً إلى
السنت، وجلسة Codex تعرض شارتها وحدها بلا استطلاع لاستهلاك Claude. ويزيل زر «تحميل كل الرسائل» المكرّر.
وأقفال البناء وملفات المعاينة والتفعيل في النسخ المعزولة تُحدَّد عبر مجلد git المشترك. وميزة جديدة
مطفأة افتراضياً: محادثة الفريق داخل الجلسة (NASSAJ_INTERNAL_SESSION_CHAT_ENABLED=1، والجداول تُنشأ
عند التفعيل فقط؛ الرجوع بعد التفعيل يتطلب حذفها، انظر ADR-187).
Shows Codex extra credits in the usage indicator and collapsed quota rail, accepts numeric balances
rounded to cents, and a Codex session shows only its own badge without polling Claude usage. Removes
the duplicate "load all messages" button. Build locks and preview/activation files in linked
worktrees resolve through the common git directory. New, off by default: internal session team chat
(NASSAJ_INTERNAL_SESSION_CHAT_ENABLED=1; tables created only when enabled; rolling back after
enabling requires dropping them, see ADR-187).

قيد معروف: ما زال Qwen يوقف دوره عند انقطاع الشبكة (مُتابَع)، واختيار نموذج لكل وكيل فرعي في Codex
مؤجَّل بانتظار فحص حيّ لحوكمته.
Known limitations: Qwen still stops its turn on network loss (tracked); per-subagent Codex models
are deferred pending a live governance check.

التحقق / Verification: permission launch inventory digest
sha256:f70e451187709ac33c55dc096a29f55c10c9481da4bd337ef3a08ad60d0ba737 (143 sites), unchanged
from 2.3.0.7 (line numbers refreshed only).

## 2.3.0.7 — 2026-09-25

يحذف مزوّد Gemini CLI كاملاً (طلبات HTTP باسمه تعيد الآن 400 UNSUPPORTED_PROVIDER)، ويُصلح فشل
تبويب «المراجع ← المهارات» بخطأ 503. تعطيل الحساب أو حذفه يوقف أدوار وكلائه ويغلق اتصالاته، وخفض
الدور يوقف الدور الجاري، والخروج وانقطاع الشبكة لا يوقفان الوكلاء. سياج العضوية لكل دور وكيل حين
يُفعَّل PROJECT_MEMBERSHIP_ENFORCE (مطفأ افتراضياً). وفي الواجهة زر استهلاك العتاد على الجوال وإزالة
شارة الوكيل المكرّرة.
Removes the Gemini CLI provider (HTTP requests naming it now return 400 UNSUPPORTED_PROVIDER) and
fixes the References → Skills 503. Disabling or deleting an account stops its agent turns and closes
its connections; a role downgrade stops running turns; logout and network loss never stop agents.
Per-run membership fence when PROJECT_MEMBERSHIP_ENFORCE is on (off by default). UI: mobile
hardware-usage toggle, redundant agent pill removed, jump-to-bottom no longer covers the status bar.

قيد معروف: ما زال Qwen يوقف دوره عند انقطاع الشبكة (مُتابَع).
Known limitation: Qwen still stops its turn on network loss (tracked).

التحقق / Verification: مجموعة مواقع جرد الصلاحيات = v2.3.0.6 − {runtime#gemini.cli,
runtime#ws.gemini, موقع جلب مصادقة Gemini}. / Permission inventory site set = v2.3.0.6
minus {runtime#gemini.cli, runtime#ws.gemini, the Gemini auth fetch site}; launch inventory
digest sha256:f70e451187709ac33c55dc096a29f55c10c9481da4bd337ef3a08ad60d0ba737 (143 sites);
permission capability artifact digest sha256:e4f42ebffc340adb7beb51a389206fc8cac11a20df81839bdd3914dfa50bf230.

## 2.3.0.6 — 2026-09-25

يعيد محفظة حسابات الجهاز، ويضيف إدارة أعضاء المشروع مع فرض حدود العضوية، ويستعيد نموذج
المحرّك المسجَّل للجلسة بعد إعادة التشغيل، ويوحّد إعداد الموصلات وتحديث الأدوات، ويضم قياس
تكاليف متقدماً معطَّلاً. ويُصلح إعادة استخدام مستودع مستنسخ مسبقاً عند استنساخه من جديد.
Restore the device account wallet, add project member management with enforced membership
boundaries, recover a session's recorded engine model after restart, unify connector setup
and harness updates, and ship dormant cost telemetry. Fix reusing an already-cloned repository.

## 2.3.0.5 — 2026-09-24

توفيق إجمالي تكلفة Codex مع إبقاء تذييل كل ردّ، وإصلاحات فحص الإصدار ونشاط الأدوات،
ونواة توقيع الموصلات مع إعداد أولي اختياري خامل، وترقيع الاعتماديات.
Reconcile Codex cost totals while keeping per-reply footers, fix version checks and tool
activity, add connector signing core with dormant opt-in auto-setup, and patch dependencies.

قيد معروف: يقرأ `/status` الإصدار من `package.json` على القرص فقد يعرض إصداراً أحدث من
المشغَّل حين يسبق المصدرُ الإصدارَ؛ الإصلاح في 2.3.0.6 بالقراءة كما يفعل `/health`.
Known limitation: `/status` reads the version from `package.json` on disk, so while a node's
source is ahead of its running release it can show a newer version than is running; fix
planned for 2.3.0.6 (read the version the way `/health` does).

التحقق / Verification: مجموعة مواقع جرد الصلاحيات = v2.3.0.4 ∪
{connector-auto-setup.ts#child_process.spawnSync#1}. / Permission inventory site set =
v2.3.0.4 ∪ {connector-auto-setup.ts#child_process.spawnSync#1}.

## 2.3.0.4 — 2026-09-24

تحسين حالات المزوّد وخيار عرض استهلاك العتاد والصور والقوائم.
Improve provider status localization, optional hardware usage, images and menus.

# Changelog

All notable changes to Nassaj will be documented in this file.

## [2.3.0.3] — Product/governance boundary and release provenance (2026-09-24)

مرشح لاحق للإصدار المنشور `2.3.0.2`. يبقى بانتظار مراجعة QA المستقلة النهائية؛
ولا يدل هذا السجل على وسم أو نشر أو تفعيل خادم. / Candidate following the
published `2.3.0.2`. It remains pending final independent QA; this entry does
not claim a tag, publication or server activation.

### أُضيف / Added

- قراءة حوكمة فاشلة الإغلاق من الكتالوج الثابت
  `/etc/nassaj/governance-content.json` وبمفاتيح منطقية ظاهرة للفاعل. غياب
  الكتالوج أو فساده أو عدم تطابق اللقطة يعيد `available: false` بلا fallback. /
  Fail-closed governance reads from the immutable system catalog with
  actor-visible logical keys; missing, malformed or mismatched input returns
  `available: false` with no fallback.
- بيان منشأ خارجي غير دائري للتصدير العام، مع تثبيت المرشح والأب العام ومحاولات
  نشر قابلة للاستئناف. / An external non-circular public-export provenance
  manifest that binds the candidate, public parent and resumable attempts.

### تغيّر / Changed

- أصبحت معمارية المنتج ملفات عادية متتبعة، وبقيت اللوحة والخطط والحالة في
  الحوكمة الخارجية. يرفض `scripts/board.mjs` داخل المنتج القراءة والكتابة ويوجه
  العمليات إلى CLI النمطي الخارجي. / Product architecture is now tracked as
  regular files while board, plan and status truth remains external; product
  `scripts/board.mjs` refuses reads and writes and directs operations to the
  typed external CLI.
- بقيت تعليمات مشروع Codex مفعلة، مع إزالة منح الكتابة إلى جذور خارج مساحة عمل
  المنتج. / Codex project instructions remain enabled while external writable
  roots are removed from product sessions.
- `NASSAJ_COORDINATOR=1` مخصص لحقن حقائق المنسق فقط، ولا يفعّل قراءة اللوحة أو
  fallback. / `NASSAJ_COORDINATOR=1` controls coordinator ground-truth
  injection only; it does not enable board reads or a fallback.

### أُصلح / Fixed

- حُصر وصول النماذج المحلية إلى الأسرار في دوال مخصصة تثبت نطاق
  `local-model` ولا تمنح وصولاً إلى بيانات اعتماد الموصلات. / Local-model secret
  access now uses dedicated wrappers that pin the `local-model` namespace and
  cannot select connector credentials.
- شُدد استئناف نشر المصدر العام والتحقق من النسب والبصمات من دون force push أو
  إعادة نشر الإصدار الخاص. / Public-source publication resume and
  ancestry/digest verification are hardened without force-push or private
  republishing.

### لم يُفعّل / Not activated

- مقارن ADR-169 تاريخي وغير معتمد لإصدار `2.3.0.2`، ويبقى غير نشط في
  `2.3.0.3`. ولا ينشر المرشح كتالوج الحوكمة أو لقطتها، ولا يشغل CLI الخاص بـcore،
  ولا يفعّل خادماً. / The historical ADR-169 comparator was not adopted for
  `2.3.0.2` and remains inactive in `2.3.0.3`. The candidate does not publish a
  governance catalog or snapshot, execute the core CLI or activate a server.

## [2.3.0.2] — Resumable release, chat, local-model, and SSO documentation updates (2026-09-22)

إصدار منشور لاحق للإصدار `2.3.0.1`؛ يرفع مقطع البناء وحده تحت
`architecture.feature.fix.build`. لا يدل هذا السجل على تفعيل عقدة. / Published
release following `2.3.0.1`, advancing the build segment only under
`architecture.feature.fix.build`. This entry does not claim node activation.

### أُضيف / Added

- تشغيل إصدار قابل للاستئناف (T-1832) يسجل المراحل، ويستأنف بأمان بعد الفشل،
  ويحرس تصدير المحتوى العام. / Resumable release execution (T-1832) records
  phases, recovers safely after failure, and guards public-content export.

### تغيّر / Changed

- أصبحت استعادة ردود OpenCode الحية وسجل المحادثة أكثر موثوقية، بما في ذلك
  إنشاء الجلسة المتأخر وفجوات العرض في الأدوار الطويلة. / OpenCode live-reply
  recovery and chat history are more reliable, including late session creation
  and display gaps during long turns.
- وثائق SSO ومسارات OIDC/PKCE وZitadel تشير الآن إلى المرجع المعتمد. / SSO
  documentation and the OIDC/PKCE and Zitadel paths now point to the approved
  canonical reference.

### أُصلح / Fixed

- رفض مفتاح نموذج محلي لا يسجّل المستخدم خروجه، وتعالج استجابة المصادقة `422`
  والرسائل الجزئية بوضوح أكبر. / A rejected local-model key no longer signs
  the user out; `422` authentication responses and partial messages are handled
  more clearly.

## [2.3.0.1] — Claude full-login and fresh-install fixes; SSO groundwork (2026-09-22)

إصدار لاحق للإصدار المنشور `2.3.0.0`، يرفع مقطع البناء وحده تحت
`architecture.feature.fix.build`. يجمع إصلاحين ظاهرين للمستخدم، وأساس دخول موحّد
معطَّلاً افتراضياً، ووثائق قرار. / Release following the published `2.3.0.0`,
advancing the build segment only under `architecture.feature.fix.build`. It
bundles user-visible fixes and UI refinements, a single-sign-on groundwork
disabled by default, and decision records.

### أُصلح / Fixed

- ربط Claude صار تسجيل دخول OAuth كاملاً افتراضياً بدل ربط جزئي لا يقرأ الحصة؛
  والاعتماد الجزئي أو الفارغ يظهر الآن تنبيه «الربط غير مكتمل — أعد الربط» مع زرّ
  إعادة ربط صريح (B-1260، B-1261، B-586). / The default Claude link is now a full
  OAuth sign-in instead of a partial link that cannot read usage; a partial or
  empty credential now shows an "incomplete link — re-link" notice with an
  explicit re-link button (B-1260, B-1261, B-586).
- التثبيت الجديد يختم أرشيف النسخة المولَّدة المخدومة فلا يبقى غير مكتمل على عقدة
  جديدة، مع فحوص تمهيدية إضافية قبل التحديث (B-1293). / Fresh install seals the
  served generated archive so it is not left incomplete on a new node, with
  additional preflight checks before an update (B-1293).
- منتقي النماذج لم يعد يقدّم كتالوج مزوّد قديماً بعد تغيّر الحالة، فتظهر النماذج
  المتاحة فعلاً فقط (B-1283). / The model picker no longer serves a provider's
  stale catalog after state changes, so only the actually available models are
  shown (B-1283).
- مُعرّف لقطة السياق يحافظ على الاسم المستعار المختار في المنتقي فلا يضيع عند
  التقاط السياق (B-1295). / The context-snapshot identity preserves the alias
  chosen in the picker, so it is not lost when the context is captured (B-1295).
- حُصِّن `answer.trim()` في `BtwOverlay` و`forkBtw` ضدّ القيمة غير المعرّفة فلا
  تنهار الواجهة. / `answer.trim()` in `BtwOverlay` and `forkBtw` is guarded
  against an undefined value, so the UI does not crash.
- سجلّ المحادثة يتحمّل نتائج الأدوات منزوعة المحتوى فلا ينكسر عرضها. / Chat
  history tolerates tool results with stripped content, so rendering no longer
  breaks.

### غُيّر / Changed

- منبثقة استهلاك السياق أصغر وأقل ضجيجاً بعد إعادة تنسيقها. / The context-usage
  popover is smaller and less noisy after a recompose.
- نُقلت إدارة النماذج المحلية إلى شبكة عدّة الوكلاء في الإعدادات دون تغيير في
  وظيفتها. / Local-models management moved into the agents harness grid in
  Settings, with no change to its function.

### أُضيف (معطَّل افتراضياً) / Added (disabled by default)

- أساس دخول موحّد يربط أدوار المشروع من مزوّد الهوية ويتحقّق من `id_token` عبر
  JWKS. الحارس فاشل-الإغلاق: كل مسارات OIDC تُعيد 501 ما لم يُضبط `OIDC_ENABLED=true`
  ويكن `OIDC_ROLE_PROJECT_ID` صحيحاً، فالميزة خاملة في الإعداد الافتراضي. / A
  single-sign-on groundwork that maps identity-provider project roles and
  verifies the `id_token` via JWKS. The guard is fail-closed: every OIDC route
  returns 501 unless `OIDC_ENABLED=true` and a valid `OIDC_ROLE_PROJECT_ID` is
  set, so the feature is dormant in the default configuration.

### توثيق / Documentation

- وثيقتا قرار ADR-158 وADR-166 وترقيم مصحَّح لسلسلة ADR. / Decision records
  ADR-158 and ADR-166, and a corrected ADR series numbering.

## [2.3.0.0] — Local model servers; hardened in-app updates (2026-09-21)

إصدار لاحق للإصدار المنشور `2.2.0.0`، يضمّ تغييرات دورة `2.2.0.1` المحلية التي
لم تُنشَر بمفردها من قبل. الرقم `2.3.0.0`: إدارة خوادم النماذج المحلية ميزة
جديدة، فيرتفع مقطع الميزة من `2` إلى `3` وتُعاد مقاطع الإصلاح والبناء إلى الصفر
تحت `architecture.feature.fix.build`؛ ولا يحمل الإصدار تغييراً معمارياً جديداً
بعد `2.0.0.0` فيبقى مقطع المعمارية `2`. / Release following the published
`2.2.0.0`, folding in the local `2.2.0.1` cycle's changes, which were never
released on their own. `2.3.0.0`: local model-server management is a new
feature, so the feature segment advances from `2` to `3` and the fix and build
segments reset under `architecture.feature.fix.build`; no new architectural
change lands after `2.0.0.0`, so the architecture segment stays `2`.

### أُضيف / Added

- إدارة خوادم النماذج المحلية من الإعدادات: يمكن إضافة خادم نموذج محلي (مثل
  Ollama) واستعماله مزوّداً داخل نسّاج. كل خادم محصور بمالكه، ومصادر طلباته
  مقيّدة بحارس صريح (T-1806، B-1268). / Local model-server management in
  Settings: add a local model server (for example Ollama) and use it as a
  provider inside Nassaj. Each server is scoped to its owner and its request
  origins are bound by an explicit guard (T-1806, B-1268).

### أُصلح / Fixed

- مسار التحديث داخل التطبيق صار أمتن: نقل مثبّت لعفريت PM2 واحد، وحارس ملكية
  للمُشرف، وعقد مصالحة، ومرشّحات استعادة محلية وتراجع يدوي محدود، وانتقال محكوم
  للمستهلك دون اتصال، مع التحقّق من أهلية البناءات المحفوظة قبل قبولها. / The
  in-app update path is hardened: a pinned single PM2-daemon transport, a
  supervisor ownership guard, a reconciliation contract, local recovery
  candidates with bounded manual rollback, a governed offline-consumer
  transition, and qualification of retained builds before admission.
- شريحة حصة الدورة لم تعد ترتجف أثناء تحميل نوافذ المزوّد، وتظهر شارة خطأ بدل
  شريحة دورة قديمة حين يتعذّر قراءة الحصة. / The cycle-quota chip no longer
  flickers while provider windows load, and an error badge is shown instead of
  a stale cycle chip when the quota read fails.
- خفّت درجة تشبّع لون الـnavy في الشريط الجانبي بالوضع الفاتح لسمة AlKindy. /
  The AlKindy light-mode sidebar navy tint is softened.
- في المحادثة: لم تعد شارة اختصار لوحة المفاتيح تعترض النقر على حقل «غير ذلك»،
  وصار الحقل يتلقّى التركيز فوراً فلا تضيع أوّل ضغطات المفاتيح. / In chat: the
  keyboard-shortcut badge no longer intercepts clicks on the "Other" input, and
  the input focuses synchronously so the first keystrokes are not lost.
- إشعار `/btw` صار يتخطّى دورة الإشعار الفارغة (`num_turns:0`) فيظهر الجواب
  الحقيقي بدلها (B-1286). / The `/btw` notification now skips the empty
  (`num_turns:0`) cycle so the real answer wins (B-1286).
- سُدّت ثغرات تعطيل التنفيذ الخام لنفسه في لوح الأوامر، وصار نصّ الرفض صادقاً. /
  Raw-exec self-disruption gaps in the command board are closed and the denial
  text is now honest.
- تباعُد نقطة الانشغال عن عنوان المشروع في الشريط الجانبي عبر هامش بادئ منطقي. /
  The busy-indicator dot gets a logical start margin for spacing from the
  project title.

### تغيّر / Changed

- صيانة التشغيل: سكربت مصالحة يضمن عفريت PM2 واحداً، ويحصد تطبيقات PM2 اليتيمة
  بحسب المنفذ. / Operations maintenance: a reconcile script enforces a single
  PM2 daemon and reaps orphaned PM2 apps by port.
- تصليب بوابة التصدير العام وتعقيم هوية المشغّل (باللاتينية والعربية) في الشجرة
  المُصدَّرة. / The public-export gate is hardened and operator identity is
  scrubbed (Latin and Arabic) from the exported tree.

## [2.2.0.0] — Agent-guided public page publishing; credential security fixes (2026-09-19)

إصدار لاحق للإصدار المنشور `2.1.0.0`، يضمّ أيضاً تغييرات دورة `2.1.0.1`
المحلية التي لم تُنشَر بمفردها من قبل. الرقم `2.2.0.0`: توجيه كل وكيل عند
الإطلاق إلى ناشر الصفحات العامة ميزة جديدة، فيرتفع مقطع الميزة وتُعاد
المقاطع التابعة إلى الصفر تحت `architecture.feature.fix.build`. /
Release following the published `2.1.0.0`, folding in the local `2.1.0.1`
cycle's changes, which were never released on their own. `2.2.0.0`: guiding
every agent at launch to the public-page publisher is a new feature, so the
feature segment advances and subordinate segments reset under
`architecture.feature.fix.build`.

**ملاحظة للمشغّل / Operator note:** على أي عقدة استُعملت فيها منحة اعتماد
قبل هذا الإصدار، قد يكون مفتاح العضو المُستفيد موجوداً فعلاً داخل
`settings.json` أو `auth.json` الخاصّين بـ**المانح** نفسه، ولم يعد العضو
المُستفيد يراه أو يقدر على حذفه من واجهته؛ على كل مانح مراجعة إعدادات
مزوّديه بنفسه وإزالة اعتماد ليس له (B-1255). / On any node where a credential
grant was used before this release, the grantee's personal key may already
sit in the **grantor's** own `settings.json` or `auth.json`, and the grantee
can no longer see or delete it from their own UI; grantors should check their
own provider settings for a credential that is not theirs and remove it
(B-1255).

### أُضيف / Added

- T-1802: مربّع حوار التحديث يسرد الآن، عند `client_asset_manifest_changed`،
  قائمة انحراف بنيوية (دخيل/ناقص/متغيّر، نسبية إلى `dist`، محدودة الطول)
  تصل من إيصال مهمّة التحديث؛ ونص الرسالة يبقى بلا مسارات كي لا يفسده مطهِّر
  اللقطة. / The manifest error now carries a structured drift list
  (unexpected/missing/changed, dist-relative, bounded) through the update job
  receipt to the upgrade dialog; the text message stays path-free so the
  snapshot sanitizer cannot mangle it.
- T-1803: `scripts/public-page-publish.mjs` يُشحن الآن ضمن حزمة تشغيل
  التحديث؛ يُخدَم `/<site>/` ويُعاد توجيه `/<site>` فقط بعد النشر؛ أسماء
  مسارات الواجهة أحادية الصفحة محجوزة في قائمة واحدة يشترك فيها القارئ
  والناشر. / `scripts/public-page-publish.mjs` ships inside the update
  runtime bundle; `/<site>/` is served and `/<site>` redirected only once
  published; SPA route names are reserved in one list shared by reader and
  publisher.
- T-1804: تعليمات نشر الصفحات العامة تُحقَن عند إطلاق كل مزوّد، بمسار الناشر
  المطلق المحلول خادمياً وجذر المحتوى المحلول خادمياً أيضاً (عزل المزوّدين
  يبدّل `HOME`)؛ الأصل العام (`NASSAJ_PUBLIC_ORIGIN`) يُبنى منه رابط مطلق
  جاهز حين يكون مضبوطاً وموثوقاً، وإلا يبقى النص نسبياً بلا استنتاج أصل من
  ترويسة الطلب. عند كلود تحديداً تُرفض الكتابة أو التحرير مباشرة داخل
  `dist/` و`dist-server/` التابعين لتثبيت نسّاج فوق فحص `bypassPermissions`،
  ورسالة الرفض تحمل الأمر البديل القابل للتنفيذ؛ `dist/` الخاص بمشروع
  المستخدم نفسه لا يُرفض أبداً. أوامر Bash والكتابة عبر خوادم MCP تبقى خارج
  القفص عمداً؛ فحص المانيفست هو شبكة الأمان الخلفية. / Publishing guidance
  is injected at spawn for every provider, with the host-resolved absolute
  publisher path and the server-resolved content root (provider isolation
  swaps `HOME`); the public origin (`NASSAJ_PUBLIC_ORIGIN`) is turned into a
  ready absolute link when configured and trusted, otherwise the text stays
  relative and never infers an origin from the request `Host`. For Claude
  specifically, Write/Edit into the Nassaj installation's own `dist/` and
  `dist-server/` is refused above the `bypassPermissions` check, with the
  runnable alternative command in the denial; a user project's own `dist/`
  is never refused. Bash and MCP writes stay outside the cage by design; the
  manifest check is the backstop.

### أُصلح / Fixed

- رفض بوّابة صيانة التحديث صار يظهر داخل لوح الطرفية كلافتة تحمل سبباً مصنَّفاً،
  بدل لوح أسود صامت بلا نصّ. التشخيصات المُعلَنة تظهر بنصّها الخاص، وما عداها
  يظهر بسطر عام مع رمز سبب، ولا يتسرّب نصّ الاستثناء الخام. /
  An update-gate refusal now appears in the terminal pane as a banner carrying a
  classified reason, instead of a silent black pane. Listed diagnostics are
  shown in their own wording, anything else gets a generic line plus a reason
  code, and raw exception text no longer leaks.
- انقطاع الطرفية صار يُميَّز برمز الإغلاق: الرفض القاطع نهائي بلا إعادة اتصال،
  وأي انقطاع آخر (منها إعادة تشغيل الخادم) يعيد الارتباط كما كان. /
  A terminal drop is now classified by its close code: an outright refusal is
  final with no reconnect, while any other drop — a server restart included —
  re-attaches as before.
- عاد حقل لصق رمز كلود ظاهراً للمالك بعد أن كان محجوباً عنه، فصار بإمكانه إكمال
  الربط الذي يبدأه `claude setup-token` ولا يحفظ رمزه. ويوضّح مودال الربط أن
  الخطوتين لازمتان، والأمر المعروض صار هو الأمر المُشغَّل فعلاً. /
  The Claude token paste field is visible to the owner again after being hidden
  from them, so an owner can finish the link that `claude setup-token` starts
  but never stores. The link modal states that both steps are required, and the
  command shown is now the command actually run.
- لم يعد رمز الاشتراك يُحدَّد افتراضاً لأي موضع؛ واختيار موضع يستدعي تحذيراً
  أحمر يسمّي ذلك الموضع، ومن لا يملك صلاحية الكتابة يُخبَر قبل إنفاق الرمز الذي
  يُستعمل مرة واحدة. /
  A subscription token is no longer preselected into any slot; ticking a slot
  raises a red warning that names it, and a user without write permission is
  told before the one-time token is spent.
- لم يعد جسم استجابة 409 من `applicationWriterLeaseMiddleware` يُعيد
  `update_writer_unavailable`، بل يُعيد رمز السبب الفعلي من البوابة. لا مستهلك
  في `src/` أو `server/` أو `scripts/` كان يقرأ تلك القيمة. /
  fix(update-gate): the 409 body from applicationWriterLeaseMiddleware no longer
  returns update_writer_unavailable; it now returns the gate's actual reason
  code. No consumer in src/, server/ or scripts/ read that value.
- صار غلاف HTTP يميّز رفض البوّابة عن خطأ المسار، فلم يعد الاثنان يظهران
  للمستخدم بالمعنى نفسه. / The HTTP wrapper now distinguishes a gate refusal
  from a route error, so the two no longer read alike to the user.
- جميع أسطح الرفض الخمسة تصنّف الآن عبر مساعد واحد؛ رموز البوّابة المركَّبة
  تُعرَف كرفض بوّابة فعلي، فلم يعد الفشل العادي يُبلَّغ كأن «صيانة التحديث
  فعّالة»، مع بقاء كل رفض رافضاً؛ وحلقة إعادة محاولة استيعاب الاستخدام صار
  لها تراجع محدود (B-1253). / All five refusal surfaces classify through one
  shared helper; composed gate codes are recognised as genuine gate denials,
  so an ordinary failure is no longer reported as "update maintenance is
  active", while every branch still refuses. The usage-ingestion retry loop
  gets bounded backoff (B-1253).
- نص خطأ الخادم يُعقَّم قبل وصوله إلى لوح الطرفية (B-1253). / Server error
  text is sanitized before it reaches the terminal pane (B-1253).
- كتابة الاعتماد أو حذفه أو قراءة حالته لكلود وCodex وOpenCode كانت تتبع منحة
  فعّالة إلى شجرة المانح؛ الكاتب الآن يحلّ شجرة الطالب نفسه دائماً (B-1251). /
  A credential write, delete or status read for Claude, Codex and OpenCode
  followed an active grant into the grantor's tree; writers now always
  resolve the caller's own tree (B-1251).
- رمز اشتراك كلود يُرفض خادمياً (400) عبر حارس واحد مشترك في كل كاتب اعتماد
  غير كلود (B-1252). / A Claude subscription token is refused server-side
  (400) by every non-Claude credential writer through one shared guard
  (B-1252).
- مسبار التحقّق في الموصلات يرسل مفتاح الموصل إلى الطرف الثالث، فصار رمز
  اشتراك كلود يُرفض كمفتاح موصل قبل أي أثر؛ بادئة الرمز صارت تعريفاً واحداً
  في `shared/` (B-1252). / The connector verify probe sends the connector key
  to the third party, so a Claude subscription token is now refused as a
  connector key before any effect; the token prefix now has one definition
  in `shared/` (B-1252).
- نسبة المرحلة في لوحة المشروع صارت تُقرأ من مهامها وحدها لا من حالتها
  المكتوبة يدوياً؛ ومرحلة منتهية بمهام 60٪ لم تعد تُعرض 100٪ (T-1809). ومرحلة
  بلا مهام لم تعد تُسقَط من المتوسط الكلي، بل تُوزَن بحالتها (منتهية = 100،
  لم تبدأ = 0، قيد التنفيذ = مجهولة وتُستبعد) بصوت واحد في المتوسط، فالأرقام
  الكلية على لوحات فيها مراحل كثيرة لم تبدأ تنخفض إلى قيمتها الصادقة
  (B-1249). / A project board phase's percentage is now read from its own
  tasks, never its hand-written status; a phase marked done with 60% of its
  tasks complete no longer shows 100% (T-1809). A taskless phase is no
  longer dropped from the overall average, but weighed by its own status
  (done = 100, not started = 0, in progress = unknown and excluded) as one
  voice in the average — overall figures on boards with many not-yet-started
  phases move down to the truthful value (B-1249).
- المنسّق لم يعد يسقط إلى `cwd` عملية الخادم عندما يغيب جذر مشروع الجلسة؛
  جذر مجهول يعني ألا يُحقن شيء، وجذر جلسة صريح يفوز دائماً على
  `NASSAJ_COORDINATOR_REPO_ROOT` الذي لم يعد له أثر (T-1810، B-1250). / The
  coordinator no longer falls back to the server process `cwd` when a
  session's project root is unknown; an unknown root means nothing is
  injected, and an explicit session root always wins over
  `NASSAJ_COORDINATOR_REPO_ROOT`, which no longer has any effect (T-1810,
  B-1250).

### تغيّر / Changed

- صار لكل رفض بوّابة سطر تسجيل خادمي يسمّي سببه بعد أن كان صامتاً تماماً،
  مخنوقاً حتى لا يُغرق السجل أثناء انتقالات قفل التحديث. / Every gate refusal
  now has a server-side log line naming its cause, where before it was wholly
  silent, throttled so it cannot flood the log during update-lock transitions.
- صُنِّفت أسباب الرفض من قائمة رموز واحدة مُعلَنة تعيش مع البوّابة، يحرسها حارس
  انحراف يقرأ المصدر؛ ووُحِّد مستهلكو القائمة عليها بدل رموز يدوية غير موجودة. /
  Refusal reasons are classified from a single declared reason-code list living
  with the gate, watched by a drift guard that reads the source; its consumers
  are unified on that list instead of hand-written codes that do not exist.
- تُعقَّم بايتات التحكّم قبل إرسال أي نصّ إلى لوح الطرفية، ومنها `projectPath`
  داخل رسالة الترحيب. / Control bytes are stripped before any text is sent to
  the terminal pane, `projectPath` in the welcome message included.

### أُزيل / Removed

- حُذف مفتاح الترجمة `ownerNote` («اعتمادك مربوط تلقائياً») من اللغات التسع:
  كان يَعِد بربط تلقائي أُلغي بـADR-105/B-486، فصار نصّاً كاذباً يصرف المالك عن
  إكمال الربط يدوياً. / The `ownerNote` translation key ("your credential is
  linked automatically") is deleted from all nine locales: it promised an
  auto-link revoked by ADR-105/B-486, so it had become a false statement that
  steered the owner away from completing the link by hand.

### حدود الإصدار / Release limits

- تجميع استيعاب الاستخدام قد يتوقف حتى إعادة التشغيل إن تجاوز التحديث انتظار
  البوّابة أثناء تفعيل `USAGE_INGEST_BACKFILL=on` (B-1254). / Usage-ingestion
  backfill may stop until a restart if an update outlasts the gate wait while
  `USAGE_INGEST_BACKFILL=on` (B-1254).

## [2.1.0.0] — Public page content published outside the Nassaj tree (2026-09-18)

Release following the published `2.0.0.0`. The feature segment advances because
the public page content publication mechanism is a new feature; the fix and
build segments reset under `architecture.feature.fix.build`. Node activation
remains a separate per-node owner action.

### أُضيف / Added

- T-1798: جذر محتوى عام خارج شجرة التطبيق من `NASSAJ_PUBLIC_CONTENT_ROOT` أو
  `$XDG_DATA_HOME/nassaj-dev/public-content`، مع رفض أي جذر داخل جذر التطبيق
  حتى تفشل الميزة مغلقة بدل إعادة زرع `dist`. / T-1798: an external public
  content root from `NASSAJ_PUBLIC_CONTENT_ROOT` or
  `$XDG_DATA_HOME/nassaj-dev/public-content`; a root inside the application
  root is refused so the feature fails off instead of recreating the `dist`
  planting it replaces.
- T-1799: `scripts/public-page-publish.mjs` للنشر والتراجع والسحب والاستعادة
  والسرد على `bundles/<id>/<revision>/` و`pointers/<id>.json`
  و`tombstones/<id>`، مُسلسلة بقفل النواة القائم؛ النسخة معنونة بالمحتوى ولا
  تُعدّل، ولا يظهر إلا تبديل المؤشر. / T-1799: publish, rollback, withdraw,
  restore and list over `bundles/<id>/<revision>/`, `pointers/<id>.json` and
  `tombstones/<id>`, serialized by the existing kernel flock; a revision is
  content-addressed and never mutated, and only the pointer rename is visible.
- T-1800: خدمة عرض تُركَّب قبل `express.static(dist)` في صندوق رملي بلا
  `allow-same-origin`، بلا إصدار `Service-Worker-Allowed` أبداً، ولا تخدم شيئاً
  عند جذر الأصل؛ تقرأ كل مقطع بـ`O_NOFOLLOW` وتطابق sha256 للبايتات المعادة
  مع manifest. / T-1800: a serving path mounted before `express.static(dist)`,
  sandboxed without `allow-same-origin`, never emitting
  `Service-Worker-Allowed`, serving nothing at the origin root, reading every
  segment with `O_NOFOLLOW` and matching the sha256 of returned bytes against
  the manifest.

### تغيّر / Changed

- وُسِّعت قاعدة معرّف قفل النشر إلى `isPublicationId` المشتركة لتغطي منشورات
  الـslug إضافة إلى بصمات مشاركة المستندات. / The publication lock's id rule is
  widened to the shared `isPublicationId`, covering slug publications as well
  as document-share hashes.

## [2.0.0.0] — Governed public pages and collaboration improvements (2026-09-17)

Release following `1.48.0.6`. The architecture segment
advances because T-1796 introduces a governed public-pages domain foundation;
subordinate segments reset under `architecture.feature.fix.build`.
Node activation remains a separate per-node owner action.

### أُضيف / Added

- T-1796: أساس نطاق صفحات عامة مستقل: صفحة شعار ثابتة وخدمة عرض مستقلة،
  وقارئ محدود الصلاحيات وقفل نشر على مستوى النواة؛ لا يشمل ناشراً عاماً
  مكتملاً أو منح/سحب الوصول. / T-1796: the foundation of an independent
  public-pages domain: a static logo page and standalone serving service, a
  bounded reader, and a kernel-level publication lock; it does not include a
  complete public publisher or access grant/revoke flows.
- مشاركة مستندات بين الأدوات ومعاينات HTML معزولة بعمليات فرعية محدودة. /
  Cross-harness document sharing with isolated HTML previews in bounded child
  processes.
- تذكير دفع الالتزامات بجوار المشروع عندما تتقدم الالتزامات المحلية على
  upstream المعروف محلياً. / A pending-push reminder when local commits are
  ahead of the locally known upstream.

### تغيّر / Changed

- أُتيحت تبويبات الشريط الجانبي الثلاثة لكل مستخدم موثّق. / All three sidebar
  navigation tabs are available to every authenticated user.
- عُرّبت أوامر slash وقويت أسماؤها البديلة وتوجيه الجلسة. / Slash commands are
  localized for Arabic, with hardened aliases and session routing.

### أُصلح / Fixed

- استعاد Codex إحصاءات التكلفة وقراءة استخدام السياق الأصلي بدلاً من حجم
  إدخال آخر طلب. / Codex cost statistics and native context usage are restored
  instead of treating the last request input size as context.
- صار شريط سجل المحادثة غير المتاح قابلاً للتشخيص والتعافي التلقائي، وحُجزت
  الأوامر الجانبية المشوهة بأمان. / The unavailable conversation-history
  banner is diagnosable and auto-recovers; malformed side commands are safely
  reserved.

### أُزيل / Removed

- لا تدخل قائمة الإجراءات الجماعية في الشريط الجانبي: التزاماتها عُكست ولا
  أثر فعّال لها في الإصدار. / The sidebar bulk-actions menu is excluded: its
  commits were reverted and have no effective release change.
- لا تدخل مسارات تثبيت وتحديث أدوات CLI من واجهة المالك: أُزيلت من الإصدار.
  / Owner-initiated CLI installation and update flows are excluded: they were
  removed from the release.

## [1.48.0.6] — Reliable update retries (2026-09-16)

### أُصلح / Fixed

- يبدأ زر إعادة المحاولة مهمة تحديث جديدة بعد الفشل الطرفي، بدلاً من تمرير
  التأكيد إلى مسار مخصص حصراً لمرشح ينتظر إعادة التشغيل؛ وبذلك لا تبقى رسالة
  البناء القديمة معروضة دون أي طلب جديد (B-1218). / Retrying a terminally
  failed update now starts a distinct update job instead of routing consent to
  the restart-confirmation path, so a stale build failure can no longer absorb
  the owner's retry without creating a request (B-1218).

### حدود الإصدار / Release limits

- لا ترحيل لقاعدة البيانات ولا تغيير في إعدادات العقد. نُفذ تمهيد حزمة
  المشغّل للعقد القديمة كإجراء تشغيلي مستقل (B-1219)، وليس كتعديل بيانات ضمن
  هذا الإصدار. / No database migration or node-configuration change. The old
  nodes' updater-runtime bootstrap was a separate operational repair (B-1219),
  not a data mutation shipped by this release.

## [1.48.0.5] — Deterministic release-asset permissions (2026-09-15)

- طُبّعت صلاحيات ملفات إغلاق ترحيل قاعدة البيانات قبل قياس عقد الحزمة، فلا
  يغيّر جامع الأصول البصمة بعد حسابها عندما يكون `umask` للباني `0002`
  (B-1217). / Canonicalized database-migration closure modes before measuring
  the release contract, preventing the asset collector from changing its own
  measured identity under a `0002` builder umask (B-1217).
- يتضمن هذا البناء إصلاحي توافق npm 12 وهوية مصدر كبسولة OID من دورة
  `1.48.0.4` غير المنشورة. / Includes the npm 12 and OID capsule-source
  identity fixes prepared in the unpublished `1.48.0.4` cycle.

## [1.48.0.4] — npm 12 candidate-build compatibility (2026-09-15)

### أُصلح / Fixed

- طُبّعت 25 وصلة tarball قديمة في `package-lock.json` من
  `registry.npmmirror.com` إلى `registry.npmjs.org`؛ بذلك لا يعود npm 12 يرفض
  بناء مرشح التحديث بالخطأ `EALLOWREMOTE` (B-1215). أضيف حارس يمنع عودة مضيف
  تنزيل غير قياسي، بلا تغيير إصدارات الاعتماديات أو بصمات تكاملها. / Normalized
  25 stale tarball URLs to the canonical npm registry so npm 12 no longer aborts
  update-candidate installation with `EALLOWREMOTE`; a regression guard rejects
  future non-canonical lockfile download hosts without changing dependency
  versions or integrity hashes (B-1215).
- أُدخل مصدر كبسولة OID ضمن مدخلات بصمة بناء الخادم، فلا يرفض المتحقق إغلاق
  الكبسولة لأنه غير ممثل في manifest البناء (B-1216). / Included the authored
  OID capsule source in the server build fingerprint, so closure verification no
  longer rejects a source omitted from the immutable input manifest (B-1216).

## [1.48.0.2] — Predecessor-compatible updates and bounded connector provisioning (2026-09-15)

### أُصلح / Fixed

- صارت حاضنة التحكم المبنية تستخدم محمّل `node:process` المسموح به لجلب SQLite، مع حارس لا يقبل إلا `node:sqlite` حرفياً. بذلك يستطيع محدّث `v1.47.0.18` على Node 24 قبول المرشح وبناءه بدلاً من إسقاطه بعد اكتمال بناء العميل (B-1211). / The built control capsule loads SQLite through the predecessor-admissible `node:process` bridge, while the current verifier permits only the literal `node:sqlite` lookup. A Node 24 node on `v1.47.0.18` can therefore admit and build the candidate (B-1211).

### أُضيف / Added

- أضيفت آلة حالات دائمة، ومسارات مالك محمية، وجداول فارغة إضافية لتجهيز موصلات DCR في التثبيتات الجديدة فقط (ADR-162). تفشل مغلقةً عند غياب الثقة أو إثبات الأصل أو قناة DCR، وتحفظ الأثر غير المحسوم للمصالحة اليدوية دون تكراره. / Added a durable state machine, owner-protected routes, and additive empty persistence for supported DCR provisioning on genuinely new installations only (ADR-162). Missing trust, origin proof, or DCR channels fail closed; uncertain external effects require manual reconciliation and are never repeated automatically.

### حدود الإصدار / Release limits

- لا تغيير في الواجهة، ولا تفعيل إنتاجي تلقائي، ولا دعم جديد لـGoogle أو Canva أو BYO، ولا تعديل للتثبيتات القائمة. تفعيل كل عقدة مستقل عن نشر GitHub. / No UI change, automatic production activation, Google/Canva/BYO expansion, or retroactive eligibility for existing installations. Per-node activation remains separate from GitHub publication.

## [1.48.0.1] — PM2 supervisor recovery and no-spawn liveness monitoring (2026-09-15)

### أُصلح / Fixed

- لم يعد مرصاد الحياة يستدعي `pm2 pid` أو `pm2 jlist`؛ يأخذ PID الخادم من استجابة `/health` الموثوقة ويستخدمه فقط لإبقاء core dumps معطلة. بذلك لا يستطيع فحص القراءة إنشاء عفريت PM2 ثانياً عند غياب ملف PID أو المقبس. / The liveness monitor no longer calls `pm2 pid` or `pm2 jlist`; it takes the server PID from the trusted `/health` response solely to retain the core-dump limit, so a read-only probe cannot spawn a second PM2 daemon when control state is absent.
- أضيف حارس اختبار يمنع عودة استدعاءات PM2 المنشئة للعفريت إلى المرصاد. / A regression guard rejects daemon-spawning PM2 reads in the monitor.
- أُعيدت مزامنة حاضنة اختبار ذاكرة Codex مع مصنّف سياق الإقلاع، وحُدّث جرد كتّاب قاعدة البيانات إلى بصمة migration الحالية، لكي تقيس بوابة الإصدار الكود الفعلي بدل أن تفشل على مراجع قديمة. / The Codex memory harness now loads the current bootstrap-context classifier, and the database-writer inventory matches the current migration digest and line map, so the release gate measures current code instead of stale references.

### حدود الإصدار / Release limits

- لا ترحيل قاعدة بيانات ولا تغيير في واجهات المستخدم. تفعيل كل عقدة وإعادة تشغيلها يبقيان عمليتين مستقلتين عبر المسار المحكوم. / No database migration or UI change; per-node activation and restart remain separately governed operations.

## [1.48.0.0] — Unified updates, context visibility, and release hardening (2026-09-14)

أعاد المالك قبول النطاق الشامل وأكد اكتمال التخزين المؤقت. يشمل الإصدار كل الالتزامات من `v1.47.0.18` حتى وسم `v1.48.0.0`، بما فيها `7855652d5` وأعمال الكاش وإغلاق حاضنات الإصدار النهائية وإصلاحا استعادة إعادة التشغيل وطابورها. لا يشمل أي تغييرات غير ملتزمة بعد الوسم.

The owner restored comprehensive scope and confirmed cache completion: 56 commits from stable v1.47.0.18 to the fixed endpoint above, including context/cache work and final release-fixture closure. Uncommitted work and this documentation update are outside the snapshot.

### أُضيف / Added

- التحديث بأجيال العميل والخادم والاعتماديات، روابط مشاركة المستندات، ونشر عميل التطوير المتحقق منه ضمن `button-only` (off). / Complete-generation updates, document sharing and verified development publication with policy off.
- مؤشر مستقل لإعادة استخدام التخزين المؤقت الأصلي؛ سلسلة `8f858749f` و`006ced98b` و`fb4016494` و`7a7bdd41e`. / Independent native cache-reuse indicator and its policy, threshold fix and acceptance evidence.

### تغيّر / Changed

- سياسة ترقيم `architecture.feature.fix.build`، ودلالات استهلاك السياق والتنبيهات، ونسبة swap وألوان الموارد. / Four-part version semantics, native context usage/alerts, swap percentage and resource colors.

### أُصلح / Fixed

- التعافي بعد إعادة الاتصال، وحصة المشاركة، وضوابط التحديث والإقلاع، وحاضنات الإصدار وترتيب الاستيرادات؛ عتبة متابعة Claude محفوظة عند 250 ألف رمز. / Reconnect recovery, sharing quota, update/startup guards, release fixtures and imports; Claude continuation threshold remains 250k.

### دليل القبول وحدوده / Acceptance evidence and limits

- T-1777: قبول المصدر وQA واختبارات محددة، وبناء العميل والخادم ناجح على اللقطة السابقة `7a7bdd41e`؛ `liveUnchanged=true`. التفعيل محجوب بـ B-1193. / Cache source/QA and bounded checks accepted; client/server build-only passed at the earlier 7a7bdd41e snapshot, live unchanged and activation blocked.
- قبول النطاق لا يغلق بوابات الإصدار أو يحول المهام المحجوبة إلى مكتملة. أدلة البناء وبوابات القبول وخطة كل عقدة في [الحصر الشامل / full inventory](docs/releases/1.48.0.0.md). / Scope acceptance does not close release gates or blocked tasks; see the full inventory for build identities and node rollout conditions.

### إصلاحات التحضير قبل التجميد / Pre-freeze preparation fixes

- `da3a9c93d`: إغلاق B-1180 بجرد 138 موقعًا و13 اختبار mutation؛ `ecfe82801`: إغلاق B-1194 وحاضنة الأمان 24/24. / Permission inventory resolved with 138 sites and 13 mutation checks; security harness resolved with 24/24 passing.
- `68c8503b5`: lint صفر أخطاء و459 تحذيرًا، واختبارات الواجهة 3,754/3,754 وفحص أنواع العميل والخادم وقبول QA. / Preparation lint, all client tests, both typechecks and QA passed.
- `f14b03e19`: إغلاق B-1190 بربط Sharp المحدد لمسار forward فقط؛ actual 8/8 وprofile 49/49 وقبول QA. / Exact forward-only Sharp startup binding accepted with actual/profile checks and QA.
- `6708cb091` و`48a43ca37` و`45d0a6222`: تثبيت نشر جاهزية bootstrap ذريًا، ومواءمة حاضنات الخادم مع عقود التشغيل الحالية، وعزل حاضنات الطرفية والتحقق من إيصالات التراجع. / Atomically publish bootstrap readiness, align server fixtures with current runtime contracts, and isolate terminal fixtures while verifying rollback receipts.
- يخضع المرجع النهائي لاختبارات الإصدار والبناء المحلي قبل نشر الوسم والحزم. تبقى B-1193 مرتبطة باكتشاف الإصدار والتفعيل بعد النشر، ولا يغلقها نشر GitHub وحده. / The final reference remains subject to release gates and a local build before publishing the tag and assets. B-1193 still requires post-publication discovery and activation evidence; GitHub publication alone does not close it.

## [1.47.0.18] — Installed nodes boot again after 1.47.0.17 (2026-09-12)

### Fixed

- B-1147: on an installed node the connector fence wraps `runMigrations` in a transaction, so the
  1.47.0.17 `source_update_jobs` rebuild ran `VACUUM INTO` and `BEGIN` inside it and every boot failed
  with `migration_backup_required`. The rebuild is now skipped inside the transaction and run right
  after the fenced block, idempotently. A node already held in `manual_recovery_required` still needs
  this release, `doctor --reopen-gate` and a safe restart.

## [1.47.0.17] — Update on consent, declared session deferral and a sealed node overlay (2026-09-12)

### Added

- The update button opens a consent window listing the release's main improvements; confirming it is
  the human approval, bound to the shown version (`consent.version`, `409 update_consent_mismatch`), and
  lets the safe restart run by itself once the node is idle, within 24 hours and without ending any
  session (T-1751, ADR-159).
- A live terminal log of the running update job, redacted of credentials and capped at 2 MiB (T-1768).
- "Prepare the update…" defers an update while sessions are live (`deferUntilIdle`, `awaiting_sessions`),
  promotes it after two idle samples, and can be cancelled; the deadline is
  `NASSAJ_UPDATE_DEFER_MAX_HOURS` (default 24) (T-1730, ADR-156).
- A sealed node overlay (`config/node-overlay.json`) serves a node's own static pages such as `/hub`
  from a root-owned seal, with an enforced CSP; `doctor --seal-overlay`, `doctor --explain-divergence`
  and `install-node --import-live-env` support it (T-1730).
- Owner screen to review and lift permission fences (T-1770).

### Changed

- The idle warning threshold follows each harness's cache lifetime, read from what Anthropic reports for
  Claude (T-1765); the agents bar is ordered by verified first generative releases (T-1760).
- Every update job runs the read-only preflight first, with new codes `node_overlay_invalid`,
  `node_overlay_mount_conflict` and `node_env_not_loaded` (ADR-156).

### Fixed

- Agent CLIs resolve outside the pm2 PATH (B-1138); sent messages drop trailing whitespace and blank
  lines (T-1769).
- Update-path hardening: handoff recovery and phase read-back (B-1125, B-1126, B-1127), an empty
  directory where a file installs is refused (B-1128), a degraded gate has an exit path, and the
  activation path's throws are covered (T-1728).

## [1.47.0.16] — Session idle warning, sturdier Claude stop and a real Settings dialog (2026-09-12)

### Added

- After 60 minutes with no message and no active stream, a banner below the last message states the
  current context size (`tokenBudget.used`, only when the provider has a token counter) and links to a
  clean new conversation; it hides on send or stream start (T-1764).
- A DeepSeek coming-soon tile with the official mark and no backend wiring; the agents strip is ordered
  by each company's first generative-AI release. Gemini is interim-hidden via `DISABLED_PROVIDERS`
  (T-1760/T-1761).

### Fixed

- STOP no longer hangs when `interrupt()` is never answered: it is raced against
  `CLAUDE_SDK_INTERRUPT_TIMEOUT_MS` (default 3000), then the CLI is force-stopped (B-1136).
- The control stream is held while CLI background tasks are pending and waits for the notification cycle
  after they end, so the next Agent/Task call is not cancelled with the human-refusal text; capped by
  `CLAUDE_SDK_BACKGROUND_HOLD_IDLE_MAX_MS` and `CLAUDE_SDK_CONTINUATION_WAIT_MS` (B-1120).
- Settings stays mounted across the 768px breakpoint and is a real dialog (focus trap and restore, Escape
  yielding to nested dialogs); vendors, connectors and references tabs are reachable; zoom is no longer
  blocked (B-466, B-557, B-559, B-560).
- Opening the DeepSeek tile no longer traps agent navigation (B-1133).
- A failed MCP config write removes the secret file it created, encoded paths decode, and the npx fallback
  root resolves in `dist-server` builds (B-532, B-533, B-1118).

## [1.47.0.15] — Project archive action and simpler observed skills (2026-09-11)

### Added

- The sidebar project context menu gains an Archive item with its own confirmation dialog and a handler
  that neither navigates away nor clears the selection; an agent launch registers the path with
  `preserveArchived` so an archived project stays hidden, while an explicit create-project still
  reactivates it (T-1756/B-1096).

### Changed

- Each observed skill is now one line — a status mark with the name, plus `xN` only when invoked more
  than once — like a tool call. The hash, agent call id, evidence source and timestamp are gone from the
  agent card and the participants panel, and their i18n keys were removed (T-1758).

## [1.47.0.14] — Update phase stepper and Claude CLI resolution (2026-09-11)

### Added

- The update modal shows a per-strategy phase stepper with a step counter and an error panel that maps
  each failure code to an Arabic and English title and hint (T-1748/T-1750).
- The update-job snapshot the client polls carries flat failure fields — `targetVersion`, `failedPhase`,
  `errorCode` and a sanitized message — beside the unchanged nested error object (T-1750).

### Changed

- Activation rollback, manual-recovery and recovery transitions record the reason code and failed phase
  as a hash-chained receipt, so a rolled-back job no longer reports a null cause (T-1750).
- The retired `release-layout-v2` update path is frozen behind the default-off `NASSAJ_UPDATER_RELEASE_LAYOUT`
  flag; a host that would resolve it returns `ready:false` with `release_layout_retired`. ADR-135 is
  superseded by ADR-141 (T-1750).

### Fixed

- Detecting the Claude Code CLI no longer depends on the launching shell's PATH: after a PATH miss the
  resolver probes the well-known install dirs, and detection and the managed terminal now share one
  runnable-executable criterion (B-1091).
- Free-text activation codes are demoted in the update modal, and phases completed before a failure are
  marked done instead of pending (T-1750).
- The permission launch inventory is regenerated so its recorded spawn-site line numbers match the
  candidate tree; no launch site was added or removed and the reviewed siteDigest is unchanged (B-1092).
- The new update-job snapshot tests no longer embed the operator home path, so the public-operations
  boundary gate passes on the release candidate (B-1093).

## [1.47.0.13] — Claude connection card and update progress (2026-09-11)

### Added

- The update modal shows a determinate progress percentage, and the bar fills from the inline start in RTL (T-1748).

### Fixed

- The settings Claude connection card reads the config dir the service resolves: the isolated dir under the isolated policy and the operator's dir under the shared policy (B-1087).
- The loaded-session participants text is hidden on single-account installs (B-1088).

## [1.47.0.12] — Chat and sidebar refinements, hardened publisher (2026-09-11)

### Added

- Thinking renders inline in the message when showThinking is ON, with no toggle row.
- Clicking the MergedCard header row toggles expand and collapse (T-1744).
- The sidebar update card is a single-row compact banner with a clearer hierarchy and standard dark tones.
- Smooth enter and exit animation for ActionMenu and every popup menu.

### Fixed

- Image and file user messages pair by folded-text receipt, the optimistic bubble retires by display id, and the user row binds to its send before the turn ends (B-1078).
- An empty model answer surfaces as an error instead of a blank overlay (B-1084).
- Every live client exchange is guarded against dropping the live base, and the prior inhibit is restored when the exchange guard refuses (T-1741, B-1059).
- The agent status card opens by default on every run (B-1077).
- The observed-skills section hides when the agent has zero skills, and the observation-limits disclosure is dropped (T-1742, T-1743).
- The sidebar project path wraps fully and the project context menu narrows to 190px; the message copy control folds into the metadata row.

## [1.47.0.11] — Claude terminal fence and credential linking (2026-09-11)

### Fixed

- Closing a managed Claude terminal tab no longer fences the user's `claude:spawn` scope: the launch broker records the wrapper identity at start and, on revoke, terminates the wrapper and settles `failed` once its death is proven, settling `reconciled_unknown` only for a wrapper that is provably still alive (B-1074).
- The token printed by `claude setup-token` can now be pasted into the Claude connection card and is stored as `CLAUDE_CODE_OAUTH_TOKEN` in the user's isolated `settings.json`; the connection status honours that key, so the card turns green without an operator copying credential files (B-1075).
- A delegated sub-agent prompt streamed by the SDK as a user message is folded into its container instead of rendering as a human turn, so it no longer resets the run timer or the turn boundary.
- The isolated client publisher is gated by lineage and the integration-branch HEAD (T-1740); a fixture session id in the sub-agent prompt test carries an explicit fixture name so the public boundary gate passes.
- The participants bar shows the observed-skills section compactly, like the agents list (T-1742).

## [1.47.0.10] — One-click update hardening (2026-09-11)

### Added

- Read-only update preflight with ten codes (`/api/system/update/preflight`) and `scripts/doctor.mjs --update-preflight`, which never exits 0 on an unverified run (T-1719, T-1720, ADR-156).
- Full node installer for a git-checkout install, release-source attestation with the installer's tofu pin, and a release-borne pm2 entry that calls the sealed launcher (T-1731, ADR-156).
- Reopen the maintenance gate on the previous generation with a named exit path, and the governed `doctor --reopen-gate` action (WI-12, WI-14).
- `/health` publishes the running build identity and a `degraded` signal; build detail moved behind auth.
- Assistant inline images from an `image` fence and real pixel crop of attached images (T-1737, ADR-157).
- Animated update progress while a job is in flight (T-1710); the local update test platform `scripts/update-lab` (WI-0).

### Fixed

- Updater cleanliness checks scoped to the release paths (B-1050).
- A gitlink change, a two-filesystem generation or a host without `mv --exchange` is refused before any write, so activation and rollback no longer fail together (B-1054, WI-11); the G1 gitlink exclusion gate is permanent.
- The update entry point stays visible while a release is prepared and is bound to the promoted build (B-1055).
- Abandoned restart rows are superseded under CAS instead of rebound; the attempt nonce is cleared on requeue and only deferred rows settle at boot (B-1056, B-1057).
- The terminal finds Claude in `~/.local/bin` when the server PATH lacks it (B-1058, T-1709).
- Public boundary violations that predate P1 cleared (B-1062); host memory measured by `MemAvailable` (B-1072).
- Sidebar collapse and session-row animations, `inert` on collapsed containers, jsdom `matchMedia`, alkindy contrast, the irukhaimi theme retint (T-1735), and header control placement.

### Documentation

- ADR-156 (one-click update) proposed and accepted under owner delegation; ADR-150 guide and the G1 gate header corrected: gitlink changes are refused before any write since WI-11.

## [1.47.0.9] — Server stability and conversation history (candidate, 2026-09-10)

### Fixed

- Conversations load again: the bounded history reader is opt-in via `NASSAJ_BOUNDED_HISTORY=1` and the full reader is the default (B-1025, T-1632).
- The atomic server publisher refuses to rotate `dist-server` while a non-terminal OID transaction exists (T-1683, root cause of B-1023).
- The server bootstrap recognizes PM2's fork container, so clean builds no longer start silently into 502 (B-1025).
- Catch-up migration for the Claude receipt identity columns and indexes that existed only in `CREATE TABLE` (B-1035).
- Attribute Opus turns to the final text row and keep the turn metric (B-1024).
- Codex image-only positional SDK patch and bounded receipt proof reader (B-990, B-996).
- OID adopted-live dispositions are reconciled and the preview consumer hardened (B-1032).
- A provider credential 401 no longer signs the member out (B-1043); the received-copies banner shows only after a refused admission (B-1042).
- Scheduled messages return an empty list for an unpersisted session instead of a load error.

### Added

- Context gauge alerts: pulse and card at 150K tokens, 200K tokens and one hour of session age, on every provider (T-1688).
- Bounded reader service seam with its envelope raised to the measured acceptance corpus, not activated (T-1632).
- `settled_at` history for pending server actions and `available_at` for scheduled messages (T-1684).
- Disk-retention tool with quarantine, caps and a daily timer; on-demand purge of old conversations (T-1686, T-1689).
- Member-to-member credential grants, cumulative cost totals, owner-confirmed force restart (T-1675, T-1676, T-1677).
- Deletion S1 substrate: guards, generation repository, writer inventory and platform protocol registry, behind its flag (T-1634).
- Durable outbox recovery hook and the ADR-122 unified-floor amendment (B-638, B-1034).
- Claude `/compact` dispatches at once from the slash menu, with a running-command bar and compaction note (T-1704).

### Changed

- Remove the UI plugins subsystem, orphan modules, dormant scripts and dead dependencies (T-1687).
- AlKindy theme: project-nav surfaces derive from the primary hue, structural dividers removed, popovers and dialogs use the page background (T-1695, T-1700, T-1703, T-1705).
- Local-build publication tooling (ADR-150) is part of the live tree; all workflows are dispatch-only.

### Notes

- Built locally under ADR-150 on 2026-09-11 and joins the v1.47.0.8 bridge history into main. This release carries the A outbox (`MAY_ACTIVATE_OUTBOX_V2=true`); the B floor is v1.47.0.8 (latest since 2026-09-09).
- Candidate scope only; the nassaj-dev live server runs clean build c6880d70 (commit add7fdc5). The command-board safe-restart stays blocked for hand-built candidates until OID 174 is settled (T-1678). See [release notes](docs/releases/1.47.0.9.md).

## [1.47.0.8] — Message repairs and outbox B compatibility (candidate, 2026-09-09)

### Fixed

- Hide confirmed-delivery outbox cards while retaining exact-proof protection (T-1648); remove the global composer cleanup control (B-1000).
- Include bounded Codex receipt/history repairs and internal goal-context matching fixes without text-only deduplication (B-983/B-995/B-996/B-997).
- Recover command outcomes from matching receipts, keep uncertain outcomes neutral, and fold older completed actions (B-986/B-998).

### Added

- Outbox B compatibility floor: read/write previously activated v2 storage without initiating v2 activation on new browsers.

### Changed

- Build and verify release assets locally, then upload them to GitHub without Actions builds or billing changes (ADR-150).

### Notes

- Candidate scope only; publication and fleet activation require separate verification. Local live A remains separate.
- Excludes corrected B-990 SDK activation, C0/C1, T-1634 deletion and UI changes held under T-1656. See [release notes](docs/releases/1.47.0.8.md).

## [1.47.0.5] — Fleet login and broker stability (unreleased)

### Fixed

- Provider login for Claude now runs `claude setup-token`; the removed interactive `/login` exited with code 64 under a PTY and never minted a token (upstreamed from the fleet-node node).
- The managed Claude launch broker no longer crashes the server with an unhandled EPIPE when a shim client resets before the authorization reply (upstreamed from the fleet-node node).
- Sidebar project rows no longer reserve empty space before project logos.

### Notes

- Supersedes `1.47.0.4` for fleet nodes whose local trees already carried the two fleet-node fixes; the updater's fast-forward rule requires a release that contains them.

## [1.47.0.4] — Urgent repair candidate (2026-09-06)

### Fixed

- Preserve original image-prompt whitespace in Codex history so authenticated sender matching remains exact.
- Initialize the installation-wide connector API-key profile before credential verification, preserving owner authorization.
- Show connector-pack expiry warnings to the owner.

### Review pending

- Execution generation fences (GENERATION_BLOCKED) are no longer lifted automatically on reboot; `scripts/permission-fence.mjs` is the audited operator recovery path (B-953, decision record `alkindy/decisions/b953-urgent-generation-fence-recovery.md`).
- Provider model-cache TTL changes and the latest committed sidebar refinements require their final readiness evidence.

This candidate does not publish local-forward activation assets or claim a completed host activation. Final release scope remains subject to the reviewed commit and clean-runner gates.

## [1.46.0.6] — Root-owned pinned Node release candidate (2026-09-01)

> `v1.46.0.6` supersedes the failed, unpublished `v1.46.0.2` through
> `v1.46.0.5` candidates. Their immutable tags remain at their reviewed
> commits as audit evidence; none has a GitHub Release, draft, or release
> assets.

### Added

- Added the governed, one-time migration path from legacy 1.44 source-tree
  nodes to the immutable Release Runtime, preserving local Git, supervisor,
  configuration, database, and rollback evidence.
- Added the manifest-bound database contract, exact compiled migration
  rehearsal, semantic preservation receipts, encrypted credential checks,
  verified backups, measured maintenance routing, durable recovery, and the
  standalone operator/recovery closure.

### Security

- Bound first-cutover approval and migration capability to the exact node,
  host, release asset, database, PM2, migration, dependency, and executable
  identities.
- Kept secrets out of arguments, environment variables, and receipts, and made
  cutover fail closed on identity drift, symlink substitution, unknown writers,
  incomplete rollback evidence, or mismatched health identities.

### Fixed

- Replaced the clean-runner setup-node symlink assumption with a root-owned,
  non-writable regular Node executable at `/usr/bin/node`; both Release and CI
  matrix workflows now materialize and verify the same pinned execution
  identity before tests.
- Made the real host-migration composition fixture consume that exact pinned
  executable and added negative coverage for digest tampering and raceable
  symlink aliases.
- Retained exact clean-runner server-candidate materialization, mandatory
  user-namespace preflight, and the deterministic JWT second-boundary coverage
  introduced by the preceding candidates.

### Operations

- Preserved explicit maintenance semantics: public `503` with `Retry-After`,
  fenced new work, proved zero live work, frozen writers, verified final backup,
  and `backup_restore_only` recovery after public-opening intent.
- Publication alone does not install operator support, migrate a database,
  change a supervisor, activate a generation, or restart a fleet node. Those
  remain separately authorized production operations per node.

## [1.46.0.5] — Failed unpublished candidate (2026-09-01)

> This immutable candidate tag never became a GitHub Release. Exact candidate
> materialization passed, then `test:scripts` failed all three real host-
> migration composition tests because setup-node's `process.execPath` did not
> satisfy the root-owned, non-symlink pinned-executable identity required by
> host operations. The workflow stopped before security, build, draft, asset,
> and publication stages. `v1.46.0.6` carries its payload and materializes a
> root-owned regular pinned Node executable in both Release and CI runners.

> `v1.46.0.5` had superseded the failed, unpublished `v1.46.0.2`,
> `v1.46.0.3`, and `v1.46.0.4` candidates. Their immutable tags remain at
> their reviewed commits as audit evidence; none has a GitHub Release, draft,
> or release assets.

### Added

- Added the governed, one-time migration path from legacy 1.44 source-tree
  nodes to the immutable Release Runtime, preserving local Git, supervisor,
  configuration, database, and rollback evidence.
- Added the manifest-bound database contract, exact compiled migration
  rehearsal, semantic preservation receipts, encrypted credential checks,
  verified backups, measured maintenance routing, durable recovery, and the
  standalone operator/recovery closure.

### Security

- Bound first-cutover approval and migration capability to the exact node,
  host, release asset, database, PM2, migration, and dependency identities.
- Kept secrets out of arguments, environment variables, and receipts, and made
  cutover fail closed on identity drift, unknown writers, incomplete rollback
  evidence, or mismatched health identities.

### Fixed

- Materialized clean-runner script tests through the exact reviewed server
  release-candidate builder in a fixed same-filesystem sibling, verifying the
  migration entry and commit/version/clean provenance before and after an
  atomic `mv --no-copy --no-clobber` promotion into an absent `dist-server`.
- Completed the clean-runner contract with a verified Node.js 24
  `/usr/bin/node` path, a mandatory exact user-namespace/`unshare` preflight,
  and the compiled server runtime required by release-script tests.
- Removed the B-164 second-boundary test race: refresh bursts are now exercised
  at many distinct milliseconds inside one fixed JWT second, while a separate
  boundary test proves standard `iat` and `exp` advance across seconds and the
  password-version `pwd_iat` fallback remains deterministic at zero.
- Clarified the production token contract without freezing JWT lifetime fields
  or weakening password-stamp invalidation.

### Operations

- Preserved explicit maintenance semantics: public `503` with `Retry-After`,
  fenced new work, proved zero live work, frozen writers, verified final backup,
  and `backup_restore_only` recovery after public-opening intent.
- Publication alone does not install operator support, migrate a database,
  change a supervisor, activate a generation, or restart a fleet node. Those
  remain separately authorized production operations per node.

## [1.46.0.4] — Failed unpublished candidate (2026-09-01)

> This immutable candidate tag never became a GitHub Release. Exact candidate
> materialization passed, then `test:server` failed one B-164 assertion because
> its real five-millisecond delay crossed a JWT second boundary: standard
> `iat`/`exp` correctly changed, making the byte-equality assertion flaky. The
> workflow stopped before security, build, draft, asset, and publication stages.
> Its payload and deterministic boundary test are carried by `v1.46.0.6`.

> `v1.46.0.4` had superseded the failed, unpublished `v1.46.0.2` and
> `v1.46.0.3` candidates. Both immutable tags remain at their reviewed commits
> as audit evidence; neither tag has a GitHub Release or release assets.

### Added

- Added the governed, one-time migration path from legacy 1.44 source-tree
  nodes to the immutable Release Runtime, preserving local Git, supervisor,
  configuration, database, and rollback evidence.
- Added the manifest-bound database contract, exact compiled migration
  rehearsal, semantic preservation receipts, encrypted credential checks,
  verified backups, measured maintenance routing, durable recovery, and the
  standalone operator/recovery closure.

### Security

- Bound first-cutover approval and migration capability to the exact node,
  host, release asset, database, PM2, migration, and dependency identities.
- Kept secrets out of arguments, environment variables, and receipts, and made
  cutover fail closed on identity drift, unknown writers, incomplete rollback
  evidence, or mismatched health identities.

### Fixed

- Replaced the clean-runner call to the live atomic server publisher with an
  exact test-only release candidate materializer. It builds through the same
  reviewed release-candidate function later used for packaging and never
  invokes the live publisher or its host resource-admission gate.
- Restricted materialization to a fixed same-filesystem sibling, required both
  candidate and `dist-server` to be absent, verified the compiled migration
  entry and exact commit/version/clean provenance before and after promotion,
  and used an atomic `mv --no-copy --no-clobber` rename.
- Added tests for occupied targets, malformed candidates, target races,
  candidate cleanup, fixed paths, move capabilities, workflow wiring, and the
  absence of resource-wait or bypass behavior.

### Operations

- Preserved explicit maintenance semantics: public `503` with `Retry-After`,
  fenced new work, proved zero live work, frozen writers, verified final backup,
  and `backup_restore_only` recovery after public-opening intent.
- Publication alone does not install operator support, migrate a database,
  change a supervisor, activate a generation, or restart a fleet node. Those
  remain separately authorized production operations per node.

## [1.46.0.3] — Failed unpublished candidate (2026-09-01)

> This immutable candidate tag never became a GitHub Release. Its workflow
> stopped while materializing clean-runner prerequisites because the live
> atomic server builder correctly deferred at the 80% host resource ceiling,
> before quality, security, build, draft, asset, and publication stages. Its
> payload and the exact candidate-materialization correction are carried
> forward by `v1.46.0.6`.

> `v1.46.0.3` had superseded the failed, unpublished `v1.46.0.2` candidate. The
> immutable `v1.46.0.2` tag remains at its reviewed commit as audit evidence;
> its workflow failed in `test:scripts` on a clean runner before the security,
> build, draft, asset, and GitHub Release stages ran. No GitHub Release was
> created for that tag.

### Added

- Added the governed, one-time migration path from legacy 1.44 source-tree
  nodes to the immutable Release Runtime, preserving local Git, supervisor,
  configuration, database, and rollback evidence.
- Added the manifest-bound database contract, exact compiled migration
  rehearsal, semantic preservation receipts, encrypted credential checks,
  verified backups, measured maintenance routing, durable recovery, and the
  standalone operator/recovery closure.

### Security

- Bound first-cutover approval and migration capability to the exact node,
  host, release asset, database, PM2, migration, and dependency identities.
- Kept secrets out of arguments, environment variables, and receipts, and made
  cutover fail closed on identity drift, unknown writers, incomplete rollback
  evidence, or mismatched health identities.

### Fixed

- Made the release workflow materialize and verify clean-runner prerequisites
  before `test:scripts`: a pinned Node.js 24 path, usable unprivileged user
  namespaces, the compiled server migration closure, and exact clean build
  provenance for the candidate commit and version.
- Added workflow-contract tests that reject attempts to skip or soften those
  prerequisites with `continue-on-error`, conditional skips, or `|| true`.

### Operations

- Preserved explicit maintenance semantics: public `503` with `Retry-After`,
  fenced new work, proved zero live work, frozen writers, verified final backup,
  and `backup_restore_only` recovery after public-opening intent.
- Publication alone does not install operator support, migrate a database,
  change a supervisor, activate a generation, or restart a fleet node. Those
  remain separately authorized production operations per node.

## [1.46.0.2] — Failed unpublished candidate (2026-09-01)

> This immutable candidate tag never became a GitHub Release. `test:scripts`
> reported 12 clean-runner failures: nine could not open the absent compiled
> `dist-server/server/scripts/release-database-migration.js`, two systemd
> contract tests found `/usr/bin/node` absent, and one user-namespace identity
> test received `EPERM` while opening `uid_map`. The workflow stopped before
> security, build, draft, asset, and publication stages. `v1.46.0.6` carries
> the reviewed payload plus the verified Node.js 24 path, mandatory exact
> user-namespace preflight, and compiled runtime corrections.

### Added

- Added a one-time, operator-run migration path for legacy 1.44 nodes that
  preserves the original Git tree, PM2 evidence, configuration, and database
  while preparing the immutable Release Runtime outside the live source tree.
- Added a manifest-bound 1.44 database contract, exact compiled migration
  rehearsal, canonical schema digest, semantic preservation receipts, encrypted
  credential verification, and verified `VACUUM` backups.
- Added a root-owned measured host dispatcher, fixed maintenance responder,
  early-boot gate restoration, durable recovery journal, and separately
  installable operator/recovery support in the standalone installer bundle.

### Security

- Bound every first-cutover approval to the node, host, release asset, database
  migration, and PM2 identities with a short-lived Ed25519 owner signature.
- Kept decryption material out of argv, environment variables, and receipts by
  passing it through a bounded file descriptor to the exact migration process,
  run as the service uid under a capability bound to the database contract and
  migration closure.
- Made the cutover fail closed on identity drift, unknown database writers,
  unverified maintenance routing, incomplete rollback evidence, or mismatched
  private/public health identities.

### Operations

- Replaced the broken legacy retry model with an explicit maintenance
  transaction: public traffic receives a measured `503` with `Retry-After`, new
  work is fenced, zero live work is proved, writers are frozen, the final backup
  is verified, and only then may the stable launcher replace the old supervisor.
- Classified the 1.44 to 1.46 database transition as `backup_restore_only`.
  Automatic rollback is permitted only before public-opening intent; after that
  durable boundary the transaction enters manual recovery rather than risking
  the loss of new public writes.
- Kept the reviewed dependency tree intact between release-candidate creation
  and asset packaging, avoiding a post-build prune that could change the input
  closure after the quality gate.
- This release publication does not install operator support, modify a
  supervisor, migrate a database, activate a generation, or restart any fleet
  node. Each of those production operations remains separately authorized for
  each individual node, and future button updates are supported only after that
  node proves `updateReady=true` with `artifact-runtime-v2`.

## [1.46.0.1] — Portable updates and measured execution permissions (2026-09-01)

> `v1.46.0.1` supersedes the unpublished `v1.46.0.0` candidate. The earlier
> immutable tag remains at its reviewed commit as audit evidence; its workflow
> failed in the server quality gate before any draft, assets, or GitHub Release
> were created.

### Added

- Added a standalone, no-Git/no-npm release-runtime installer with pinned
  release identity, runtime compatibility checks, an immutable generation
  layout, and a fail-closed launcher outside release generations.
- Added a server-authoritative execution-permission slice, including measured
  Claude and Codex parity, runtime admission, capability inventories, durable
  permission records, and release-bound runtime identity.

### Changed

- Release automation now builds on Node.js 24 and publishes the runtime archive,
  manifest, standalone installer, and checksum as one verified asset set.
- Enclosed provider, workflow, command, Git, SSE, and WebSocket execution
  surfaces behind the measured permission policy and explicit actor identity.
- Improved the conversation cost breakdown so long model names remain readable,
  usage details have their own row, the dialog has a visible accessible title,
  and focus returns to the cost chip after closing.

### Security

- Bound installer downloads to one stable GitHub release, tag commit, asset ids,
  sizes, and digests; hardened redirects and temporary credential handling so
  tokens do not enter command arguments, logs, or receipts.
- Made permission admission fail closed on binary drift, unknown reconciliations,
  invalid runtime identity, unsupported bodies, and unclassified launch forms.

### Operations

- Installation prepares and verifies a release generation but does not activate
  it, restart a service, migrate a database, or overwrite host-local Git work.
  Fleet migration and activation remain separately approved operations.
- Restored the full release quality gate after measured permission admission
  exposed stale WebSocket dispatch harnesses, migration rerun handling, provider
  model fallback assumptions, and release-runner fixtures. The corrected gate
  passed 4,559 server tests with zero failures before this replacement candidate.

## [1.44.0.0] — Atomic builds, delegation, and wiki updates (2026-08-19)

### Added

- Added a persisted per-message delegation level, including provider capability
  checks, WebSocket attribution, conversation controls, and an in-chat badge.
- Added disk usage to hardware statistics.
- Added team-wiki release updates and a cumulative AI-news digest, together
  with a tested digest runner. Native in-product scheduling remains a separate,
  not-yet-activated feature.
- Added proposed bilingual UI control-sizing standards, an audit tool, and a
  versioned audit baseline.

### Fixed

- Published staged server artifacts atomically after validating compiled alias
  resolution through the AST, including supported esbuild wrapper metadata.
- Raised the Vite heap available to atomic client publishing.
- Restored Codex subagents in the actor roster and exposed all session models.
- Restored live session indicators and improved new-chat navigation, sidebar
  footer layout, and closed-session status placement.
- Consumed delivery verdicts at WebSocket ingress so delayed control events do
  not corrupt the client outbox state.
- Applied the configured primary theme color to user-message bubbles.

### Documentation

- Reviewed and corrected team-wiki wording, translations, and navigation.
- Recorded the operational handoff for the private update channel.

### Operations

- This private source release does not deploy, migrate, schedule background
  tasks, or restart the live service; those remain separately approved
  operations.

## [1.42.0.5] — Node 22 CI compatibility fix (2026-08-17)

### Fixed

- Converted every mock in the login timing fixture to the Node 22
  `namedExports`/`defaultExport` contract used by GitHub Actions.

## [1.42.0.4] — Clean-runner verification fix (2026-08-17)

### Fixed

- Removed hidden CI dependencies on a developer-installed Claude executable,
  inherited `XDG_CONFIG_HOME`, and an inherited private deploy-root variable.
- Made OpenCode governance fixtures own both HOME and XDG configuration paths.
- Kept terminal tests on mocked PTYs while using the Node executable only as an
  inert managed-launcher preflight fixture.
- Restored the login timing fixture on the Node 22 module-mocking API used by
  GitHub Actions.

## [1.42.0.3] — Source-tree and CI consolidation (2026-08-17)

### Fixed

- Preserved the current live-source changes while restoring compatibility with
  the complete isolated server and client verification suites.
- Restored `clientMsgId` propagation for OpenCode WebSocket messages, including
  the dedicated OpenCode dispatch path.
- Made OpenCode governance and direct MCP paths respect an explicitly isolated
  `HOME`, preventing host credentials and persisted catalogs from leaking into
  tests or per-user execution.
- Updated stale database, provider, release, and governance fixtures to match
  the current fail-closed production contracts without weakening those gates.

### Documentation

- Added the owner-approved progress-update rule to the team wiki using the
  repository's Western-digit prose convention.

## [1.42.0.2] — Android APK verification fix (2026-08-17)

### Fixed

- Switched APK metadata verification from the unsupported `aapt2 dump badging`
  command to the Build Tools `aapt dump badging` command and made the inspected
  metadata visible in CI diagnostics.

## [1.42.0.1] — Android wrapper build fix (2026-08-17)

### Fixed

- Replaced an invalid nullable `WebViewClient` assignment in the Android
  renderer-loss cleanup path, restoring Kotlin compilation while still
  releasing the Activity-capturing client before `WebView.destroy()`.

## [1.42.0.0] — Live-source consolidation (2026-08-17)

### Added

- Preserved the owner-approved live chat, sidebar, settings, provider, theme,
  RTL, and conversation-fork work in one reviewed source release.
- Added independent public source and public release-channel configuration;
  the private runtime Git remote is never exposed to the browser.
- Added governed exact four-part release tooling, build provenance, pinned
  workflow actions, and substantive versioned release notes.

### Security

- Hardened credential and API-key storage, OIDC verification, Git transport,
  command-file reads, request body limits, and pre-migration backups.
- Replaced persistent API keys in SSE query strings with short-lived,
  single-use tickets bound to the user and endpoint.
- Replaced production-derived fixtures with representative synthetic data and
  excluded local databases, sidecars, backups, and operator handoffs from Git.

### Operations

- Kept `nassaj` as the product identity while making the live source process
  name `nassaj-dev` explicit and configurable across safe restart and monitors.
- Replaced raw `git pull` updates with an exact-tag, four-part-version updater
  that refuses dirty trees, active sessions, remote drift, and non-fast-forward
  targets, and never restarts the service automatically.
- This private source release does not deploy, migrate, or restart fleet nodes;
  those remain separately approved operations.


## [1.36.1.3] — Fix (2026-07-29)

### Fixed

- The previous fix seeded the empty wiki index for `build` and the client tests
  but not for `typecheck`, so CI stayed red on every push with the same
  unresolvable import. `typecheck` now seeds it too.

## [1.36.1.2] — Fix (2026-07-29)

### Fixed

- `npm run build` failed on any checkout without the optional team-wiki content:
  the wiki module imports `docs/team-wiki/index.json` statically, so vite could
  not resolve the module at all and the error read like a code fault rather than
  a missing optional file. A deployed node sat on a half-built tree because of
  it. The build now seeds an empty, valid index when none is present (and never
  touches an existing one), so a fresh clone builds standalone.

## [1.36.1.1] — Fix (2026-07-29)

### Fixed

- The restart pre-flight gate failed with a configuration error whenever it ran
  from the server rather than from an operator's shell, so every "Server built —
  restart required" request in the command board came back as "An unexpected
  error occurred". The transcript-root fallback had been rewritten into a path
  that cannot exist; it is now derived from `$CLAUDE_CONFIG_DIR` when set and
  `$HOME/.claude` otherwise, with the first existing candidate winning and an
  explicit `WF_BASE` still overriding both. A regression test runs the gate under
  an isolated environment and asserts the derived path is a real one.
- A failing gate now reports its exit code, so an environmental failure is
  distinguishable from a genuine safety refusal instead of both reading as
  "unexpected error".

## [1.36.1] — Small feature (2026-07-29)

### Added

- Fork a side query into a real conversation. The semantics mirror "f to fork"
  in the CLI: the on-disk session transcript is branched under fresh
  identifiers, progress entries are dropped and children re-parented, sidechain
  entries are excluded, the origin is recorded as `forkedFrom`, and the question
  with its already-rendered answer is appended along with a "btw: ..." title
  line. No inference and no quota spend — the existing answer is reused.

## [1.36.0.1] — Fix (2026-07-29)

### Fixed

- The Docker-socket boot guard no longer refuses to start an ordinary install.
  The guard exists to stop an agent escaping to host root through
  `/var/run/docker.sock`, but it refused on ANY host whose service user is in
  the `docker` group — which is the normal state of a machine its owner also
  uses for Docker, and left deployed nodes dead until someone ran `sudo`.
  Detection is unchanged; the ACTION now follows a declared posture. By default
  the accounts on an instance are treated as operators of the host (they can
  reach the socket from their own shell anyway), so the finding is logged loudly
  and surfaced in the UI while the server boots. On an instance that serves
  untrusted users, set `NASSAJ_SECURITY_POSTURE=strict` and the original
  fail-closed refusal returns unchanged. Platform mode — where authentication is
  disabled — is always strict and no environment value can downgrade it.

### Added

- `npm run doctor`: a read-only preflight that checks the Node version, docker
  group membership, `.env` and its permissions, `JWT_SECRET` length, port
  availability, the database path, pruned devDependencies, build output and the
  `node-pty` binding — printing a ready-to-run fix for each finding.
- `GET /api/system/security-posture` (owner/admin): boot-time security findings
  that degraded to a warning instead of refusing to boot.

### Versioning

- The version scheme is now documented in CONTRIBUTING.md: `X.n` for a large
  batch of changes, `X.x.n` for a small feature, `X.x.0.n` for a bug fix.

## [1.36.0] — First public release (2026-07-29)

First release published from the public repository. The tree is now the tool
alone: operator-specific content lives outside it, and everything a deployment
needs is configuration rather than a shipped constant.

### New Features
- **Bundled neutral governance.** Governed CLI providers (Codex, Kimi, the
  OpenCode carrier) require a governance document at launch. A neutral default
  now ships at `server/governance/default-AGENTS.md` and is used when the
  operator has installed none, so a fresh checkout works out of the box.
  Install `~/.claude/AGENTS.md` to override it.

### Changed
- **Deployment values moved to configuration.** Public origins come from
  `ALLOWED_ORIGINS` (built-in defaults are localhost only); the source-repository
  link used for the AGPL-3.0 §13 notice comes from `VITE_SOURCE_URL`; the
  coordinator ground-truth root comes from `NASSAJ_COORDINATOR_REPO_ROOT`; the
  agent response-language rule comes from `NASSAJ_RESPONSE_LANGUAGE` and is
  omitted entirely when unset.

### Fixed
- Governed CLI launches no longer fail on a checkout that has no operator
  governance file. The gate remains fail-closed for a genuine materialization
  failure.


## [Unreleased] — B-80 WebSocket Session Resilience + Hide Fable (2026-06-23)

> توحيد خط تطوير نسّاج إلى `main` (ADR-043). التفاصيل: `docs/decisions/041-claude-live-replay-b80.md`، `docs/decisions/042-claude-ghost-session-detach-b80c.md`، `docs/decisions/043-git-topology-consolidation.md`.
> Consolidates the nassaj development line into `main` (ADR-043). Detail in the referenced ADRs.

### New Features

* **ws / sessions:** **live-stream replay (B-80a, ADR-041)** — إعادة الاتصال بـ WebSocket (تحديث الصفحة أو مشاهد جديد) تعيد بثّ الجلسة الجارية من `transcript.jsonl` بدل تجمّد الواجهة، مع احترام فيتو no-swap (B-N1). Reconnecting a WS client now replays the active session from `transcript.jsonl` instead of freezing the UI.

### Bug Fixes

* **ws / drain:** **ghost-session detach (B-80c, ADR-042)** — جلسة claude التي مات كل مستمعيها تُفصَل من حساب الـ`drain` (detach لا abort) خلف علم مطفأ، فلا تبقى محسوبة `active` وتمنع `pm2 restart` حتى `kill_timeout`. Detaches dead-listener ghost sessions from the drain count (behind a disabled flag), so they no longer block restarts.
* **models / chat:** **إخفاء `claude-fable-5` غير المُطلَق (ADR-044)** — النموذج غير المُطلَق يُستبعد من قائمة النماذج المعروضة وقوائم fallback مع إبقاء حارس auto/القيم الفاسدة. Hides the unreleased `claude-fable-5` from the model picker and fallback lists while keeping the auto/corrupted-value guard. (`server/modules/providers/list/claude/claude-catalog.client.ts`, `claude-models.provider.ts`, `src/constants/providerModelFallbacks.ts`)

### Tests

* add/extend `server/modules/providers/list/claude/__tests__/claude-catalog.test.ts`, `server/claude-sdk.model.test.js`. Full suite green at merge: **527 pass / 0 fail** (498 + 29).

### Infrastructure

* **git:** consolidate the nassaj dev line (`b63`, 360 commits) into `main` via merge-commit (no rebase/squash). The shallow local repo had masked the real gap. Policy: named work branches (no detached HEAD), isolated `/tmp` worktrees during parallel sessions, worktree cleanup after each workflow. (ADR-043)


## [1.33.0] — Model Selection Overhaul (2026-06-09)

> إصلاح وتحديث منظومة اختيار النماذج (Claude SDK + Antigravity). التفاصيل المعمارية في `docs/decisions/025-model-selection-overhaul.md`.
> Model selection overhaul (Claude SDK + Antigravity). Architectural detail in `docs/decisions/025-model-selection-overhaul.md`. Reviewed & approved by qa-critic.

### New Features

* **claude:** discover supported models dynamically via Claude Code SDK `query(...).supportedModels()` — replaces the hardcoded list. Isolated, side-effect-free probe (zero-turn async-generator prompt → no ghost jsonl session; temp cwd cleaned up; `close()` teardown) with circuit breaker, single-flight, and degraded fallback. Default is now **Opus 4.8**, and the newest model the subscription exposes (e.g. **Fable 5**) appears automatically. Adds stale-while-revalidate caching. (`server/modules/providers/list/claude/claude-catalog.client.ts`, `claude-models.provider.ts`, `provider-models.service.ts`)
* **agy:** dynamic Antigravity model selection — UI now lists the full catalog instead of a single `auto` option, and the server forwards the chosen model as `--model <label>` (translating UI `modelId` → display `label` from the cached catalog; no `--model` on `auto`/empty). (`src/components/chat/ProviderSelectionEmptyState.tsx`, `server/agy-cli.js`)

### Bug Fixes

* **chat:** fix `There's an issue with the selected model (auto)` crash on every send. Root cause: a stale `localStorage["claude-model"]="auto"` (leaked from Cursor models) passed unvalidated to the SDK, plus client-side sanitization that only ran on a successful catalog load. Adds server-side model validation in `mapCliOptionsToSDK` with an explicit `console.warn` fallback (no silent swap), a client mirror with `sanitizeStoredModel`/`sanitizeStoredProvider`, initial-read sanitization of localStorage, single-provider failure isolation, fallback-catalog use on load failure, and a status banner. Corrects `FALLBACK_DEFAULT_MODEL.claude` from `'opus'` to `'default'`. (`server/claude-sdk.js`, `src/constants/providerModelFallbacks.ts`, `src/components/chat/hooks/normalizeProviderModel.ts`, `src/components/chat/hooks/useChatProviderState.ts`, `src/components/CommandResultModal.tsx`)
* **chat:** fix Fable 5 being silently downgraded to Opus 4.8. Send-time validation now checks the **union** of the dynamic catalog (from `getProviderModels` cache) and the static list (`buildValidClaudeModelValues`), so models discovered dynamically are no longer rejected — while keeping the auto/corrupted-value guard. (`server/claude-sdk.js`)
* **chat:** fix the provider switcher disappearing when the active provider is antigravity — the `isAntigravity` branch in `ProviderSelectionEmptyState.tsx` rendered a read-only card with no way to reopen the picker. The clickable picker is now always shown. (`src/components/chat/ProviderSelectionEmptyState.tsx`)

### Tests

* add `server/claude-sdk.model.test.js`, `server/modules/providers/list/claude/__tests__/claude-catalog.test.ts`, `server/modules/providers/services/provider-models.service.test.ts`, `server/agy-cli.model.test.ts`, `src/components/chat/hooks/normalizeProviderModel.test.ts`.

### Notes

* Verification is done via the **nassaj-dev log** (absence of `model "<x>" not in CLAUDE OPTIONS; falling back` for valid models; for agy, presence of `Propagating selected model override to backend: label="..."`), **not** by asking the model its identity (unreliable). Deployment: UI (`dist/`) on browser refresh; server (`dist-server/`) requires `pm2 restart nassaj-dev`. Model cache: `~/.cloudcli/provider-models-cache.json` (TTL 3 days). Open follow-ups (non-critical) are tracked in ADR-025.


## [](https://github.com/siteboon/claudecodeui/compare/v1.32.0...vnull) (2026-06-01)

### New Features

* add opencode support ([#762](https://github.com/siteboon/claudecodeui/issues/762)) ([374e9de](https://github.com/siteboon/claudecodeui/commit/374e9de71934c41ce2c19c796e35a19234b240ec))
* **sidebar:** tooltip for the active-session indicator dot ([#782](https://github.com/siteboon/claudecodeui/issues/782)) ([27e509a](https://github.com/siteboon/claudecodeui/commit/27e509a9b8bb25c35ae0abbda44c536e15c332c8))

### Bug Fixes

* **chat:** prevent double send on mobile by removing redundant submit handlers ([#719](https://github.com/siteboon/claudecodeui/issues/719)) ([dbc41dc](https://github.com/siteboon/claudecodeui/commit/dbc41dc91dbf1fb54f92f5536d64646b4e924f31))
* preserve WebSocket frame type in plugin proxy ([#594](https://github.com/siteboon/claudecodeui/issues/594)) ([36b860e](https://github.com/siteboon/claudecodeui/commit/36b860e322454df62ebf5309018590b596e6b913)), closes [CoderLuii/HolyClaude#11](https://github.com/CoderLuii/HolyClaude/issues/11)
* refine token usage reporting ([#807](https://github.com/siteboon/claudecodeui/issues/807)) ([38bf21d](https://github.com/siteboon/claudecodeui/commit/38bf21ddf554ed28676d86b5221c25adf6f07afd))
* refresh Claude auth status after login flow ([#617](https://github.com/siteboon/claudecodeui/issues/617)) ([1e125f3](https://github.com/siteboon/claudecodeui/commit/1e125f3db5248399cd50dc3d40b1f8f44cf7ccb6))
* **sidebar:** keep session rename input visible while editing ([#781](https://github.com/siteboon/claudecodeui/issues/781)) ([951f587](https://github.com/siteboon/claudecodeui/commit/951f58751c152fbbb3f8b3ce3c814c06c061de18))

### Styling

* fix project star button location by replacing folder icon ([#793](https://github.com/siteboon/claudecodeui/issues/793)) ([295bad9](https://github.com/siteboon/claudecodeui/commit/295bad9c006b669878cbf52940794f29f7370178))

## [1.32.0](https://github.com/siteboon/claudecodeui/compare/v1.31.5...v1.32.0) (2026-05-13)

### Bug Fixes

* add clarification on auto mode ([392c73b](https://github.com/siteboon/claudecodeui/commit/392c73b6933600ea8a589c5d4eff5f7b830f99c5))
* enhance regex to correctly parse wrapper file paths for claude.exe ([#741](https://github.com/siteboon/claudecodeui/issues/741)) ([beb0a50](https://github.com/siteboon/claudecodeui/commit/beb0a50413beddfb16f6b49103e1b6b80567cb90))

## [1.31.5](https://github.com/siteboon/claudecodeui/compare/v1.31.4...v1.31.5) (2026-04-30)

### New Features

* add auto mode to claude code ([3f71d49](https://github.com/siteboon/claudecodeui/commit/3f71d4932b05dfedcdf816e2a3d7d0cd69c4f566))

## [1.31.4](https://github.com/siteboon/claudecodeui/compare/v1.31.3...v1.31.4) (2026-04-30)

### Bug Fixes

* bump codex sdk to latest version ([658421c](https://github.com/siteboon/claudecodeui/commit/658421c1c44ec4eb58b69ec7b1844a9fba11a3f3))

## [1.31.3](https://github.com/siteboon/claudecodeui/compare/v1.31.2...v1.31.3) (2026-04-30)

## [1.31.2](https://github.com/siteboon/claudecodeui/compare/v1.31.0...v1.31.2) (2026-04-30)

### Bug Fixes

* migrations for new sqlite schema ([0753c04](https://github.com/siteboon/claudecodeui/commit/0753c047837dab17b86ae4453027e30b465870f8))

## [1.31.0](https://github.com/siteboon/claudecodeui/compare/v1.30.0...v1.31.0) (2026-04-30)

### Bug Fixes

* **/status:** use CLAUDE_MODELS.DEFAULT instead of stale 'claude-sonnet-4.5' fallback ([#723](https://github.com/siteboon/claudecodeui/issues/723)) ([b4a39c7](https://github.com/siteboon/claudecodeui/commit/b4a39c729710a6294c62eb742e99e05f3e3914e9))

## [1.30.0](https://github.com/siteboon/claudecodeui/compare/v1.29.5...v1.30.0) (2026-04-21)

### New Features

* **i18n:** add Italian language support ([#677](https://github.com/siteboon/claudecodeui/issues/677)) ([86b6545](https://github.com/siteboon/claudecodeui/commit/86b6545c3505475ac2de0cec75cc8f86ab22aceb))
* **i18n:** add Turkish (tr) language support ([#678](https://github.com/siteboon/claudecodeui/issues/678)) ([89b754d](https://github.com/siteboon/claudecodeui/commit/89b754d186b68f3df8aa439a2d535644406066f0)), closes [#384](https://github.com/siteboon/claudecodeui/issues/384) [#514](https://github.com/siteboon/claudecodeui/issues/514) [#525](https://github.com/siteboon/claudecodeui/issues/525) [#534](https://github.com/siteboon/claudecodeui/issues/534)
* introduce opus 4.7 ([#682](https://github.com/siteboon/claudecodeui/issues/682)) ([c5e55ad](https://github.com/siteboon/claudecodeui/commit/c5e55adc89d0316675f90a927aa40d115958ae9f))

### Bug Fixes

* iOS scrolling main chat area ([3969135](https://github.com/siteboon/claudecodeui/commit/3969135bd427fbf48f29bb3dbfedb47791ca78dc))
* migrate PlanDisplay raw params from native details to Collapsible primitive ([fc3504e](https://github.com/siteboon/claudecodeui/commit/fc3504eaed8ca7ed9214838d148ea385b8352c31))
* precise Claude SDK denial message detection in deriveToolStatus ([09dcea0](https://github.com/siteboon/claudecodeui/commit/09dcea05fbc8c208d931aa1f08618f0e8087392f))
* reduce size of permission mode button tap target and provider selector on  mobile ([457ca0d](https://github.com/siteboon/claudecodeui/commit/457ca0daabcaa8397f4375ee8aa2671336b648ff))
* small mobile respnosive fixes ([25820ed](https://github.com/siteboon/claudecodeui/commit/25820ed995c1b813b1f9ed073097b08eb1d902ec))
* small mobile respnosive fixes ([c471b5d](https://github.com/siteboon/claudecodeui/commit/c471b5d3fa6ce1968adb4cf87a15ac0e18febd20))

### Refactoring

* add primitives, plan mode display, and new session model selector ([7763e60](https://github.com/siteboon/claudecodeui/commit/7763e60fb32e34742058c055c57664a503a34d1d))
* chat composer new design ([5758bee](https://github.com/siteboon/claudecodeui/commit/5758bee8a038ed50073dba882108617959dda82c))
* queue primitive, tool status badges, and tool display cleanup ([ec0ff97](https://github.com/siteboon/claudecodeui/commit/ec0ff974cba213a1100b2a071b8ba533e812fe82))

### Maintenance

* add docker sandbox action ([fa5a238](https://github.com/siteboon/claudecodeui/commit/fa5a23897c086bcacf1cf5d926c650f98a0f2222))

## [1.29.5](https://github.com/siteboon/claudecodeui/compare/v1.29.4...v1.29.5) (2026-04-16)

### Bug Fixes

* update node-pty to latest version ([6a13e17](https://github.com/siteboon/claudecodeui/commit/6a13e1773b145049ade512aa6e5cac21c2e5c4de))

## [1.29.4](https://github.com/siteboon/claudecodeui/compare/v1.29.3...v1.29.4) (2026-04-16)

### New Features

* deleting from sidebar will now ask whether to remove all data as well ([e9c7a50](https://github.com/siteboon/claudecodeui/commit/e9c7a5041c31a6f7b2032f06abe19c52d3d4cd8c))

### Bug Fixes

* pass pathToClaudeCodeExecutable to SDK when CLAUDE_CLI_PATH is set ([4c106a5](https://github.com/siteboon/claudecodeui/commit/4c106a5083d90989bbeedaefdbb68f5b3fa6fd58)), closes [#468](https://github.com/siteboon/claudecodeui/issues/468)

### Refactoring

* remove the sqlite3 dependency ([2895208](https://github.com/siteboon/claudecodeui/commit/289520814cf3ca36403056739ef22021f78c6033))
* **server:** extract URL detection and color utils from index.js ([#657](https://github.com/siteboon/claudecodeui/issues/657)) ([63e996b](https://github.com/siteboon/claudecodeui/commit/63e996bb77cfa97b1f55f6bdccc50161a75a3eee))

### Maintenance

* upgrade commit lint to 20.5.0 ([0948601](https://github.com/siteboon/claudecodeui/commit/09486016e67d97358c228ebc6eb4502ccb0012e4))

## [1.29.3](https://github.com/siteboon/claudecodeui/compare/v1.29.2...v1.29.3) (2026-04-15)

### Bug Fixes

* **version-upgrade-modal:** implement reload countdown and update UI messages ([#655](https://github.com/siteboon/claudecodeui/issues/655)) ([6413042](https://github.com/siteboon/claudecodeui/commit/641304242d7705b54aab65faa4a7673438c92c60))

### Maintenance

* remove unused route (migrated to providers already) ([31f28a2](https://github.com/siteboon/claudecodeui/commit/31f28a2c183f6ead50941027632d7ab64b7bb2d4))

## [1.29.2](https://github.com/siteboon/claudecodeui/compare/v1.29.1...v1.29.2) (2026-04-14)

### Bug Fixes

* **sandbox:** use backgrounded sbx run to keep sandbox  alive ([9b11c03](https://github.com/siteboon/claudecodeui/commit/9b11c034d9a19710a23b56c62dcf07c21a17bd97))

## [1.29.1](https://github.com/siteboon/claudecodeui/compare/v1.29.0...v1.29.1) (2026-04-14)

### Bug Fixes

* add latest tag to docker npx command and change the detach mode to work without spawn ([4a56972](https://github.com/siteboon/claudecodeui/commit/4a569725dae320a505753359d8edfd8ca79f0fd7))

## [1.29.0](https://github.com/siteboon/claudecodeui/compare/v1.28.1...v1.29.0) (2026-04-14)

### New Features

* adding docker sandbox environments ([13e97e2](https://github.com/siteboon/claudecodeui/commit/13e97e2c71254de7a60afb5495b21064c4bc4241))

### Bug Fixes

* **thinking-mode:** fix dropdown positioning ([#646](https://github.com/siteboon/claudecodeui/issues/646)) ([c7a5baf](https://github.com/siteboon/claudecodeui/commit/c7a5baf1479404bd40e23aa58bd9f677df9a04c6))

### Maintenance

* update release flow node version ([e2459cb](https://github.com/siteboon/claudecodeui/commit/e2459cb0f8b35f54827778a7b444e6c3ca326506))

## [1.28.1](https://github.com/siteboon/claudecodeui/compare/v1.28.0...v1.28.1) (2026-04-10)

### New Features

* add branding, community links, GitHub star badge, and About settings tab ([2207d05](https://github.com/siteboon/claudecodeui/commit/2207d05c1ca229214aa9c2e2c9f4d0827d421574))

### Bug Fixes

* corrupted binary downloads ([#634](https://github.com/siteboon/claudecodeui/issues/634)) ([e61f8a5](https://github.com/siteboon/claudecodeui/commit/e61f8a543d63fe7c24a04b3d2186085a06dcbcdb))
* **ui:** remove mobile bottom nav, unify processing indicator, and improve tooltip behavior on mobile ([#632](https://github.com/siteboon/claudecodeui/issues/632)) ([a8dab0e](https://github.com/siteboon/claudecodeui/commit/a8dab0edcf949ae610820bae9500c433781f7c73))

### Refactoring

* remove unused whispher transcribe logic ([#637](https://github.com/siteboon/claudecodeui/issues/637)) ([590dd42](https://github.com/siteboon/claudecodeui/commit/590dd42649424ab990353fcf59ce0965036d3d25))

## [1.28.0](https://github.com/siteboon/claudecodeui/compare/v1.27.1...v1.28.0) (2026-04-03)

### New Features

* adding session resume in the api ([8f1042c](https://github.com/siteboon/claudecodeui/commit/8f1042cf256be282f009adcceeb55ab2dddf3fba))
* moving new session button higher ([1628868](https://github.com/siteboon/claudecodeui/commit/16288684702dec894cf054291ca3d545ddb8214b))

### Maintenance

* changing package name to @cloudcli-ai/cloudcli ([ef51de2](https://github.com/siteboon/claudecodeui/commit/ef51de259ea2b963bc15f058b084e11220bc216a))

## [1.27.1](https://github.com/siteboon/claudecodeui/compare/v1.26.3...v1.27.1) (2026-03-29)

### Bug Fixes

* prevent split on undefined（[#491](https://github.com/siteboon/claudecodeui/issues/491)） ([#563](https://github.com/siteboon/claudecodeui/issues/563)) ([b54cdf8](https://github.com/siteboon/claudecodeui/commit/b54cdf8168fc224e9907796e4229ae8ed34e6885))

### Maintenance

* add release-it github action ([42a1313](https://github.com/siteboon/claudecodeui/commit/42a131389a6954df0d2c3bedd2cb6d3406c5ebc1))
* add terminal plugin in the plugins list ([004135e](https://github.com/siteboon/claudecodeui/commit/004135ef0187023e1da29c4a7137a28a42ebf9af))
* release tokens ([f1063fd](https://github.com/siteboon/claudecodeui/commit/f1063fd33964ccb517f5ebcdd14526ed162e1138))
* relicense to AGPL-3.0-or-later ([27cd124](https://github.com/siteboon/claudecodeui/commit/27cd12432b7d3237981f86acd9cc99532d843d4a))

## [1.26.3](https://github.com/siteboon/claudecodeui/compare/v1.26.2...v1.26.3) (2026-03-22)

## [1.26.2](https://github.com/siteboon/claudecodeui/compare/v1.26.0...v1.26.2) (2026-03-21)

### Bug Fixes

* change SW cache mechanism ([17d6ec5](https://github.com/siteboon/claudecodeui/commit/17d6ec54af18d333c8b04d2ffc64793e688d996e))
* claude auth changes and adding copy on mobile ([a41d2c7](https://github.com/siteboon/claudecodeui/commit/a41d2c713e87d56f23d5884585b4bb43c43a250a))

## [1.26.0](https://github.com/siteboon/claudecodeui/compare/v1.25.2...v1.26.0) (2026-03-20)

### New Features

* add German (Deutsch) language support ([#525](https://github.com/siteboon/claudecodeui/issues/525)) ([a7299c6](https://github.com/siteboon/claudecodeui/commit/a7299c68237908c752d504c2e8eea91570a30203))
* add WebSocket proxy for plugin backends ([#553](https://github.com/siteboon/claudecodeui/issues/553)) ([88c60b7](https://github.com/siteboon/claudecodeui/commit/88c60b70b031798d51ce26c8f080a0f64d824b05))
* Browser autofill support for login form ([#521](https://github.com/siteboon/claudecodeui/issues/521)) ([72ff134](https://github.com/siteboon/claudecodeui/commit/72ff134b315b7a1d602f3cc7dd60d47c1c1c34af))
* git panel redesign ([#535](https://github.com/siteboon/claudecodeui/issues/535)) ([adb3a06](https://github.com/siteboon/claudecodeui/commit/adb3a06d7e66a6d2dbcdfb501615e617178314af))
* introduce notification system and claude notifications ([#450](https://github.com/siteboon/claudecodeui/issues/450)) ([45e71a0](https://github.com/siteboon/claudecodeui/commit/45e71a0e73b368309544165e4dcf8b7fd014e8dd))
* **refactor:** move plugins to typescript ([#557](https://github.com/siteboon/claudecodeui/issues/557)) ([612390d](https://github.com/siteboon/claudecodeui/commit/612390db536417e2f68c501329bfccf5c6795e45))
* unified message architecture with provider adapters and session store ([#558](https://github.com/siteboon/claudecodeui/issues/558)) ([a4632dc](https://github.com/siteboon/claudecodeui/commit/a4632dc4cec228a8febb7c5bae4807c358963678))

### Bug Fixes

* detect Claude auth from settings env ([#527](https://github.com/siteboon/claudecodeui/issues/527)) ([95bcee0](https://github.com/siteboon/claudecodeui/commit/95bcee0ec459f186d52aeffe100ac1a024e92909))
* remove /exit command from claude login flow during onboarding ([#552](https://github.com/siteboon/claudecodeui/issues/552)) ([4de8b78](https://github.com/siteboon/claudecodeui/commit/4de8b78c6db5d8c2c402afce0f0b4cc16d5b6496))

### Documentation

* add German language link to all README files ([#534](https://github.com/siteboon/claudecodeui/issues/534)) ([1d31c3e](https://github.com/siteboon/claudecodeui/commit/1d31c3ec8309b433a041f3099955addc8c136c35))
* **readme:** hotfix and improve for README.jp.md ([#550](https://github.com/siteboon/claudecodeui/issues/550)) ([7413c2c](https://github.com/siteboon/claudecodeui/commit/7413c2c78422c308ac949e6a83c3e9216b24b649))
* **README:** update translations with CloudCLI branding and feature restructuring ([#544](https://github.com/siteboon/claudecodeui/issues/544)) ([14aef73](https://github.com/siteboon/claudecodeui/commit/14aef73cc6085fbb519fe64aea7cac80b7d51285))

## [1.25.2](https://github.com/siteboon/claudecodeui/compare/v1.25.0...v1.25.2) (2026-03-11)

### New Features

* **i18n:** localize plugin settings for all languages ([#515](https://github.com/siteboon/claudecodeui/issues/515)) ([621853c](https://github.com/siteboon/claudecodeui/commit/621853cbfb4233b34cb8cc2e1ed10917ba424352))

### Bug Fixes

* codeql user value provided path validation ([aaa14b9](https://github.com/siteboon/claudecodeui/commit/aaa14b9fc0b9b51c4fb9d1dba40fada7cbbe0356))
* numerous bugs ([#528](https://github.com/siteboon/claudecodeui/issues/528)) ([a77f213](https://github.com/siteboon/claudecodeui/commit/a77f213dd5d0b2538dea091ab8da6e55d2002f2f))
* **security:** disable executable gray-matter frontmatter in commands ([b9c902b](https://github.com/siteboon/claudecodeui/commit/b9c902b016f411a942c8707dd07d32b60bad087c))
* session reconnect catch-up, always-on input, frozen session recovery ([#524](https://github.com/siteboon/claudecodeui/issues/524)) ([4d8fb6e](https://github.com/siteboon/claudecodeui/commit/4d8fb6e30aa03d7cdb92bd62b7709422f9d08e32))

### Refactoring

* new settings page design and new pill component ([8ddeeb0](https://github.com/siteboon/claudecodeui/commit/8ddeeb0ce8d0642560bd3fa149236011dc6e3707))

## [1.25.0](https://github.com/siteboon/claudecodeui/compare/v1.24.0...v1.25.0) (2026-03-10)

### New Features

* add copy as text or markdown feature for assistant messages ([#519](https://github.com/siteboon/claudecodeui/issues/519)) ([1dc2a20](https://github.com/siteboon/claudecodeui/commit/1dc2a205dc2a3cbf960625d7669c7c63a2b6905f))
* add full Russian language support; update Readme.md files, and .gitignore update ([#514](https://github.com/siteboon/claudecodeui/issues/514)) ([c7dcba8](https://github.com/siteboon/claudecodeui/commit/c7dcba8d9117e84db8aac7d8a7bf6a3aa683e115))
* new plugin system ([#489](https://github.com/siteboon/claudecodeui/issues/489)) ([8afb46a](https://github.com/siteboon/claudecodeui/commit/8afb46af2e5514c9284030367281793fbb014e4f))

### Bug Fixes

* resolve duplicate key issue when rendering model options ([#520](https://github.com/siteboon/claudecodeui/issues/520)) ([9bceab9](https://github.com/siteboon/claudecodeui/commit/9bceab9e1a6e063b0b4f934ed2d9f854fcc9c6a4))

### Maintenance

* add plugins section in readme ([e581a0e](https://github.com/siteboon/claudecodeui/commit/e581a0e1ccd59fd7ec7306ca76a13e73d7c674c1))

## [1.24.0](https://github.com/siteboon/claudecodeui/compare/v1.23.2...v1.24.0) (2026-03-09)

### New Features

* add full-text search across conversations ([#482](https://github.com/siteboon/claudecodeui/issues/482)) ([3950c0e](https://github.com/siteboon/claudecodeui/commit/3950c0e47f41e93227af31494690818d45c8bc7a))

### Bug Fixes

* **git:** prevent shell injection in git routes ([86c33c1](https://github.com/siteboon/claudecodeui/commit/86c33c1c0cb34176725a38f46960213714fc3e04))
* replace getDatabase with better-sqlite3 db in getGithubTokenById ([#501](https://github.com/siteboon/claudecodeui/issues/501)) ([cb4fd79](https://github.com/siteboon/claudecodeui/commit/cb4fd795c938b1cc86d47f401973bfccdd68fdee))

## [1.23.2](https://github.com/siteboon/claudecodeui/compare/v1.22.1...v1.23.2) (2026-03-06)

### New Features

* add clickable overlay buttons for CLI prompts in Shell terminal ([#480](https://github.com/siteboon/claudecodeui/issues/480)) ([2444209](https://github.com/siteboon/claudecodeui/commit/2444209723701dda2b881cea2501b239e64e51c1)), closes [#427](https://github.com/siteboon/claudecodeui/issues/427)
* add terminal shortcuts panel for mobile ([#411](https://github.com/siteboon/claudecodeui/issues/411)) ([b0a3fdf](https://github.com/siteboon/claudecodeui/commit/b0a3fdf95ffdb961261194d10400267251e42f17))
* implement session rename with SQLite storage ([#413](https://github.com/siteboon/claudecodeui/issues/413)) ([198e3da](https://github.com/siteboon/claudecodeui/commit/198e3da89b353780f53a91888384da9118995e81)), closes [#72](https://github.com/siteboon/claudecodeui/issues/72) [#358](https://github.com/siteboon/claudecodeui/issues/358)

### Bug Fixes

* **chat:** finalize terminal lifecycle to prevent stuck processing/thinking UI ([#483](https://github.com/siteboon/claudecodeui/issues/483)) ([0590c5c](https://github.com/siteboon/claudecodeui/commit/0590c5c178f4791e2b039d525ecca4d220c3dcae))
* **codex-history:** prevent AGENTS.md/internal prompt leakage when reloading Codex sessions ([#488](https://github.com/siteboon/claudecodeui/issues/488)) ([64a96b2](https://github.com/siteboon/claudecodeui/commit/64a96b24f853acb802f700810b302f0f5cf00898))
* preserve pending permission requests across WebSocket reconnections ([#462](https://github.com/siteboon/claudecodeui/issues/462)) ([4ee88f0](https://github.com/siteboon/claudecodeui/commit/4ee88f0eb0c648b54b05f006c6796fb7b09b0fae))
* prevent React 18 batching from losing messages during session sync ([#461](https://github.com/siteboon/claudecodeui/issues/461)) ([688d734](https://github.com/siteboon/claudecodeui/commit/688d73477a50773e43c85addc96212aa6290aea5))
* release it script ([dcea8a3](https://github.com/siteboon/claudecodeui/commit/dcea8a329c7d68437e1e72c8c766cf33c74637e9))

### Styling

* improve UI for processing banner ([#477](https://github.com/siteboon/claudecodeui/issues/477)) ([2320e1d](https://github.com/siteboon/claudecodeui/commit/2320e1d74b59c65b5b7fc4fa8b05fd9208f4898c))

### Maintenance

* remove logging of received WebSocket messages in production ([#487](https://github.com/siteboon/claudecodeui/issues/487)) ([9193feb](https://github.com/siteboon/claudecodeui/commit/9193feb6dc83041f3c365204648a88468bdc001b))

## [1.22.0](https://github.com/siteboon/claudecodeui/compare/v1.21.0...v1.22.0) (2026-03-03)

### New Features

* add community button in the app ([84d4634](https://github.com/siteboon/claudecodeui/commit/84d4634735f9ee13ac1c20faa0e7e31f1b77cae8))
* Advanced file editor and file tree improvements ([#444](https://github.com/siteboon/claudecodeui/issues/444)) ([9768958](https://github.com/siteboon/claudecodeui/commit/97689588aa2e8240ba4373da5f42ab444c772e72))
* update document title based on selected project ([#448](https://github.com/siteboon/claudecodeui/issues/448)) ([9e22f42](https://github.com/siteboon/claudecodeui/commit/9e22f42a3d3a781f448ddac9d133292fe103bb8c))

### Bug Fixes

* **claude:** correct project encoded path ([#451](https://github.com/siteboon/claudecodeui/issues/451)) ([9c0e864](https://github.com/siteboon/claudecodeui/commit/9c0e864532dcc5ce7ee890d3b4db722872db2b54)), closes [#447](https://github.com/siteboon/claudecodeui/issues/447)
* **claude:** move model usage log to result message only ([#454](https://github.com/siteboon/claudecodeui/issues/454)) ([506d431](https://github.com/siteboon/claudecodeui/commit/506d43144b3ec3155c3e589e7e803862c4a8f83a))
* missing translation label ([855e22f](https://github.com/siteboon/claudecodeui/commit/855e22f9176a71daa51de716370af7f19d55bfb4))

### Maintenance

* add Gemini-CLI support to README ([#453](https://github.com/siteboon/claudecodeui/issues/453)) ([503c384](https://github.com/siteboon/claudecodeui/commit/503c3846850fb843781979b0c0e10a24b07e1a4b))

## [1.21.0](https://github.com/siteboon/claudecodeui/compare/v1.20.1...v1.21.0) (2026-02-27)

### New Features

* add copy icon for user messages ([#449](https://github.com/siteboon/claudecodeui/issues/449)) ([b359c51](https://github.com/siteboon/claudecodeui/commit/b359c515277b4266fde2fb9a29b5356949c07c4f))
* Google's gemini-cli integration ([#422](https://github.com/siteboon/claudecodeui/issues/422)) ([a367edd](https://github.com/siteboon/claudecodeui/commit/a367edd51578608b3281373cb4a95169dbf17f89))
* persist active tab across reloads via localStorage ([#414](https://github.com/siteboon/claudecodeui/issues/414)) ([e3b6892](https://github.com/siteboon/claudecodeui/commit/e3b689214f11d549ffe1b3a347476d58f25c5aca)), closes [#387](https://github.com/siteboon/claudecodeui/issues/387)

### Bug Fixes

* add support for Codex in the shell ([#424](https://github.com/siteboon/claudecodeui/issues/424)) ([23801e9](https://github.com/siteboon/claudecodeui/commit/23801e9cc15d2b8d1bfc6e39aee2fae93226d1ad))

### Maintenance

* upgrade @anthropic-ai/claude-agent-sdk to version 0.2.59 and add model usage logging ([#446](https://github.com/siteboon/claudecodeui/issues/446)) ([917c353](https://github.com/siteboon/claudecodeui/commit/917c353115653ee288bf97be01f62fad24123cbc))
* upgrade better-sqlite to latest version to support node 25 ([#445](https://github.com/siteboon/claudecodeui/issues/445)) ([4ab94fc](https://github.com/siteboon/claudecodeui/commit/4ab94fce4257e1e20370fa83fa4c0f6fadbb8a2b))

## [1.20.1](https://github.com/siteboon/claudecodeui/compare/v1.19.1...v1.20.1) (2026-02-23)

### New Features

* implement install mode detection and update commands in version upgrade process ([f986004](https://github.com/siteboon/claudecodeui/commit/f986004319207b068431f9f6adf338a8ce8decfc))
* migrate legacy database to new location and improve last login update handling ([50e097d](https://github.com/siteboon/claudecodeui/commit/50e097d4ac498aa9f1803ef3564843721833dc19))

## [1.19.1](https://github.com/siteboon/claudecodeui/compare/v1.19.0...v1.19.1) (2026-02-23)

### Bug Fixes

* add prepublishOnly script to build before publishing ([82efac4](https://github.com/siteboon/claudecodeui/commit/82efac4704cab11ed8d1a05fe84f41312140b223))

## [1.19.0](https://github.com/siteboon/claudecodeui/compare/v1.18.2...v1.19.0) (2026-02-23)

### New Features

* add HOST environment variable for configurable bind address ([#360](https://github.com/siteboon/claudecodeui/issues/360)) ([cccd915](https://github.com/siteboon/claudecodeui/commit/cccd915c336192216b6e6f68e2b5f3ece0ccf966))
* subagent tool grouping ([#398](https://github.com/siteboon/claudecodeui/issues/398)) ([0207a1f](https://github.com/siteboon/claudecodeui/commit/0207a1f3a3c87f1c6c1aee8213be999b23289386))

### Bug Fixes

* **macos:** fix node-pty posix_spawnp error with postinstall script ([#347](https://github.com/siteboon/claudecodeui/issues/347)) ([38a593c](https://github.com/siteboon/claudecodeui/commit/38a593c97fdb2bb7f051e09e8e99c16035448655)), closes [#284](https://github.com/siteboon/claudecodeui/issues/284)
* slash commands with arguments bypass command execution ([#392](https://github.com/siteboon/claudecodeui/issues/392)) ([597e9c5](https://github.com/siteboon/claudecodeui/commit/597e9c54b76e7c6cd1947299c668c78d24019cab))

### Refactoring

* **releases:** Create a contributing guide and proper release notes using a release-it plugin ([fc369d0](https://github.com/siteboon/claudecodeui/commit/fc369d047e13cba9443fe36c0b6bb2ce3beaf61c))

### Maintenance

* update @anthropic-ai/claude-agent-sdk to version 0.1.77 in package-lock.json ([#410](https://github.com/siteboon/claudecodeui/issues/410)) ([7ccbc8d](https://github.com/siteboon/claudecodeui/commit/7ccbc8d92d440e18c157b656c9ea2635044a64f6))
