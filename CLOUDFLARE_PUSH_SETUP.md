# تشغيل إشعار الصلاة وإشعارات المخزن والتطبيق مقفول — الحل المجاني (Cloudflare)

عمرو اختار الحل المجاني من غير بطاقة، فمش هنستخدم Firebase Cloud
Functions (كانت محتاجة Blaze ببطاقة). البديل: Cloudflare Worker واحد
على الخطة المجانية يبعت Web Push قياسي كل دقيقة، ويخدم حاجتين:

1. **أذان النور**: تنبيه قبل الصلاة وأذان في وقته والتطبيق مقفول.
2. **إشعارات مخزن بيان**: إشعارات `warehouse_notifications` توصل
   للأجهزة المقبولة والتطبيق مقفول، + ملخص يومي اختياري.

الاتنين على نفس الـ Worker ونفس KV ونفس مفاتيح VAPID، لكن بمفاتيح
KV منفصلة (`dev:`/`index:devices` للنور، `wh:*` للمخزن) فمفيش حاجة
تبوّظ التانية. إشعارات المخزن واقفة تماماً لحد ما الـ vars بتاعتها
تتملى، والأذان شغال من غيرها عادي.

## اللي اتبنى محلياً خلاص (لسه ما اتنشرش أي حاجة)

- `cloudflare-push/src/worker.js` — الـ Worker: تسجيل أجهزة النور
  (`/register`، `/unregister`، `/test`، `/health`) وcron كل دقيقة،
  وبيشغّل المخزن بعده في نفس الدقيقة.
- `cloudflare-push/src/warehouse.js` — إشعارات المخزن:
  - `POST /warehouse/register` — تسجيل اشتراك Web Push لجهاز مخزن
    `{serial, deviceId, subscription, appType}`. لازم `deviceId` يكون
    نفس معرّف مستند الجهاز في `warehouse_devices` بالظبط.
  - `POST /warehouse/unregister` — حذف جهاز.
  - `POST /warehouse/daily-setting` — إعداد الملخص اليومي لكل
    سيريال `{serial, enabled, time}` بتوقيت Africa/Cairo.
    **الافتراضي مقفول** لحد ما عمرو يفعّله ويختار الوقت.
  - في الـ cron: استطلاع Firestore REST عن إشعارات
    `pushStatus='pending_server'` في
    `users/{serial}/warehouse_notifications`، احترام `scheduledFor`
    (فاضي أو حان وقته)، إرسال للأجهزة المسجلة والمقبولة في
    `warehouse_devices` (`status='approved'` أو `appType='admin'`)
    ما عدا `excludeDeviceId`/`createdByDeviceId` (الباعث)، وبعدين
    تحديث `pushStatus` لـ `sent`/`failed` بـ PATCH مع `updateMask`
    (ومعاه `pushSentAt` و`pushDeliveredCount` و`pushResult`).
    فيه dedupe بمفتاح `dedupeKey` في KV فالإشعار ما يتبعتش مرتين
    حتى لو تحديث Firestore وقع، والاشتراكات الميتة (404/410)
    بتتمسح من KV تلقائياً.
  - الملخص اليومي: مرة واحدة في اليوم بعد الوقت المختار، بعدد
    إشعارات ومنتجات جديدة (`warehouse_items` غير المحذوفة) آخر
    24 ساعة، وdedupe بتاريخ اليوم بتوقيت القاهرة.
- `cloudflare-push/src/shared.js` — مساعدات مشتركة (CORS، قراءة
  الجسم، VAPID من الـ env، التحقق من شكل الاشتراك) بيستخدمها
  النور والمخزن.
- `cloudflare-push/src/webpush.js` — تشفير RFC 8291 وتوقيع VAPID
  من غير مكتبات خارجية.
- `cloudflare-push/src/prayer-schedule.js` — نفس منطق المواقيت اللي
  كان في `functions/` (طريقة الحساب، المذهب، تنبيه قبلها، إعدادات
  كل صلاة، مصدر هيئة المساحة لطريقة 5 مع بديل Aladhan).
- `push-config.js` + `push-client.js` — عميل النور في التطبيق:
  اشتراك PushManager وتسجيل عند الـ Worker. `enabled: false` لحد
  النشر. عميل المخزن في تطبيق بيان لسه ما اتعملش (شوف تحت).
- مفاتيح VAPID اتولدت محلياً: العام في `push-config.js` و
  `cloudflare-push/wrangler.toml`، والخاص في
  `cloudflare-push/.vapid-private.json` (مستثنى من Git في
  `.gitignore`، وممنوع يترفع أو يظهر في أي تقرير). نفس الزوج
  بيخدم النور والمخزن، فعميل المخزن يشترك بنفس المفتاح العام.
- الاختبارات (28 فحص، كلها محلية من غير شبكة):
  - `node cloudflare-push/test/run-tests.mjs` — 12 فحص أذان:
    تشفير/فك، توقيع VAPID، مواقيت القاهرة، محاكاة cron كاملة.
  - `node cloudflare-push/test/warehouse-tests.mjs` — 16 فحص مخزن:
    تسجيل جهاز، إرسال لما عدا الباعث وللمقبولين بس، dedupe،
    اشتراك ميت يتشال، `scheduledFor` مستقبلي ما يتبعتش، ملخص
    يومي مرة واحدة، وحالة عدم التهيئة.
  - أو الاتنين مع بعض: `cd cloudflare-push && npm test`.

## الـ vars والأسرار المطلوبة

| الاسم | النوع | القيمة |
|---|---|---|
| `VAPID_PUBLIC_KEY` | var في `wrangler.toml` | موجود خلاص (عام) |
| `VAPID_SUBJECT` | var في `wrangler.toml` | موجود خلاص |
| `VAPID_PRIVATE_JWK` | **secret** | من الملف المحلي، ما يتكتبش في أي ملف أو تقرير |
| `FIREBASE_PROJECT_ID` | var في `wrangler.toml` | `ehab-accounting` (موجود) |
| `FIREBASE_API_KEY` | var | مفتاح Firebase العام للويب (نفس اللي في تطبيق الويب، مش سرّي)؛ يتحط محلياً في `wrangler.toml` أو من لوحة Cloudflare قبل النشر. فاضي = استطلاع المخزن واقف |
| `WAREHOUSE_SERIALS` | var | سيريالات المخزن مفصولة بفواصل، مثال `SERIAL1,SERIAL2`. فاضي = استطلاع المخزن واقف، ولما يتملى التسجيل بيبقى مقصور على السيريالات دي بس |

مفيش أي مفاتيح سرية مكتوبة في الكود. الـ KV binding اسمه `PUSH_KV`
واحد للاتنين.

## خطوات النشر بعد توصيل Cloudflare (للأذان والمخزن مع بعض)

1. عمرو يوصل حساب Cloudflare بـ Muse بصلاحيات Workers Scripts
   وWorkers KV Storage (قراءة وكتابة)، أو يعمل حساب مجاني ويدخل.
   موافقة كود الدخول لازم تحصل وعمرو جاهز قدام الشاشة في نفس
   اللحظة عشان الكود ما يخلصش وقته.
2. تثبيت wrangler وتسجيل الدخول:
   `cd cloudflare-push && npm install && npx wrangler login`
3. إنشاء KV namespace ووضع الـ id في `wrangler.toml` مكان
   `REPLACE_WITH_KV_NAMESPACE_ID`:
   `npx wrangler kv namespace create PUSH_KV`
4. وضع المفتاح الخاص كـ secret من الملف المحلي من غير ما يظهر على
   الشاشة:
   `node -e "const f=require('./.vapid-private.json');process.stdout.write(JSON.stringify(f.privateJwk))" | npx wrangler secret put VAPID_PRIVATE_JWK`
5. ملء vars المخزن في `wrangler.toml` (أو من لوحة Cloudflare):
   `FIREBASE_API_KEY` بالمفتاح العام، و`WAREHOUSE_SERIALS`
   بسيريال/سيريالات مخزن عمرو. لو عايز الأذان بس الأول، سيبهم
   فاضيين وانشر، والمخزن يفضل واقف لحد ما يتمّلوا ويتنشر تاني.
6. مراجعة قواعد Firestore قبل تفعيل المخزن (مهم): الـ Worker
   بيكلم Firestore REST من غير تسجيل دخول وبمفتاح API العام، فاللي
   يقدر يعمله تحدده قواعد الأمان. لازم القواعد تسمح بقراءة
   `warehouse_notifications` و`warehouse_devices` و`warehouse_items`
   (حقول مختارة بس) وتحديث حقول `pushStatus`/`pushSentAt`/
   `pushDeliveredCount`/`pushResult` في الإشعارات، للسيريالات
   المقصودة على قد ما القواعد تقدر تعبّر. ما توسّعش القواعد من
   غير مراجعة عمرو، لأن أي حد معاه السيريال ممكن يقرأ أو يغيّر
   على حسب القواعد الحالية.
7. النشر: `npx wrangler deploy`
   هيطلع عنوان زي `https://al-noor-prayer-push.<account>.workers.dev`.
8. التأكد إن الـ cron شغال من لوحة Cloudflare:
   Workers & Pages > al-noor-prayer-push > Settings > Triggers
   (المفروض `* * * * *`)، وفتح `<worker-url>/health` يرجع `ok`
   و`warehouseConfigured` تبقى `true` لو vars المخزن اتملت.
9. تفعيل عميل النور: في `push-config.js` حط العنوان في `workerUrl`
   وغيّر `enabled` إلى `true`، وزوّد كاش `service-worker.js`
   وأرقام `?v=` في `index.html`. الرفع على GitHub بعد ما عمرو يقول
   «ارفع» بس.
10. تفعيل عميل المخزن في تطبيق بيان (لسه ما اتعملش، خطوة منفصلة
    بعد النشر وبإذن عمرو): اشتراك PushManager بنفس مفتاح VAPID
    العام، تسجيل عند `/warehouse/register` بنفس `deviceId` بتاع
    `warehouse_devices`، عرض الإشعار في الـ service worker، وزر/
    إعداد للملخص اليومي بيبعت لـ `/warehouse/daily-setting`.
11. التجربة على موبايل عمرو: أذان تجربة والتطبيق مقفول، وإشعار
    مخزن من جهاز تاني يوصل والتطبيق مقفول وما يوصلش للباعث نفسه،
    وبعدها صلاة حقيقية والدوس على الإشعار يشغّل الأذان.

## حدود الخطة المجانية (مهمة)

- الـ cron كل دقيقة = 1440 تشغيلة/يوم، جوه حد الـ Workers المجاني
  (100 ألف طلب/يوم).
- KV المجاني: قراءة 100 ألف/يوم، كتابة 1000/يوم، و`list` ألف/يوم.
  الـ Worker ما بيستخدمش `list` خالص: معرّفات الأجهزة في مفاتيح
  فهرس (واحد للنور وواحد لكل سيريال مخزن). المخزن بيقرأ مفتاح
  إعداد الملخص اليومي كل دقيقة لكل سيريال (1440 قراءة/يوم/سيريال)،
  والكتابة بس عند التسجيل ومفتاح dedupe لكل إشعار ومفتاح ملخص
  واحد في اليوم. ده يكفي عدد مستخدمين/سيريالات صغير؛ لو كبرت
  لآلاف، النقل لـ D1 هو الخطوة الجاية.
- Firestore المجاني (Spark): قراءة 50 ألف مستند/يوم وكتابة 20
  ألف/يوم. المخزن بيعمل استعلام واحد لكل سيريال كل دقيقة
  (1440/يوم/سيريال، والاستعلام الفاضي بيتحسب قراءة واحدة)، وقراءة
  الأجهزة/الأصناف بس لما فيه إشعارات مستنية أو ملخص يومي، وكتابة
  PATCH واحدة لكل إشعار. مرتاح لعدد سيريالات قليل؛ لو السيريالات
  كترت، نقلل الاستطلاع أو نوزّع السيريالات على الدقايق.
- المتصفح ما يسمحش بتشغيل صوت الأذان الكامل والتطبيق مقفول:
  الإشعار يوصل بصوت النظام واهتزاز، والدوس عليه يفتح التطبيق
  ويشغّل صوت الأذان المحفوظ.

## حماية وخصوصية

- CORS مقصور على `https://ehabamr062-ux.github.io`.
- النور: الموقع المقرب بس (4 خانات عشرية) وإعدادات الصلاة،
  ومعرّف جهاز عشوائي من العميل؛ مفيش اسم ولا حساب ولا بيانات
  شخصية.
- المخزن: الاشتراك بيتحفظ مربوط بسيريال و`deviceId`، والإرسال
  للمقبولين في `warehouse_devices` بس وما عدا الباعث، والتسجيل
  مقصور على السيريالات المهيأة لما `WAREHOUSE_SERIALS` تتملى،
  وحد أقصى 50 جهاز لكل سيريال. قراءة الأصناف للملخص اليومي
  بحقول مختارة (`createdAt`/`deleted`) فصور الأصناف ما بتتسحبش.
- الاشتراكات المنتهية (404/410) بتتمسح تلقائياً في الاتنين، وزر
  تجربة النور محدود مرة كل 30 ثانية لكل جهاز.
- المفتاح الخاص ما يتحطش في التطبيق ولا GitHub أبداً؛ مكانه
  Worker secret بس، والملف المحلي يفضل مستثنى من Git. مفتاح
  Firebase العام مش سرّي لكنه مش مكتوب في كود الـ Worker، بييجي
  من env var.

## حالة النشر والمستني عمرو

- حساب Cloudflare متصل بـ Muse، لكن الربط الحالي ناقصه صلاحيات
  Workers وKV: الـ API رد 403 `insufficient_scope` وطلب
  `workers-scripts.read` و`workers-kv-storage.read`. محاولتين دخول
  بكود جهاز من wrangler خلص وقتهما من غير موافقة. لسه مفيش KV
  namespace ولا Worker ولا secret ولا cron على Cloudflare،
  و`cloudflare-push/` كله محلي غير متتبع في Git.
- اللي مستني عمرو بالترتيب:
  1. يقول «كمل» وهو جاهز قدام الشاشة عشان يتعمل كود دخول
     Cloudflare جديد ويوافق عليه في نفس اللحظة، بصلاحيات Workers
     وKV.
  2. بعدها يتعمل KV namespace ويتحط الـ id في `wrangler.toml`،
     ويتحط secret المفتاح الخاص، وتتملى vars المخزن
     (`FIREBASE_API_KEY` و`WAREHOUSE_SERIALS` بسيرياله).
  3. مراجعة قواعد Firestore للمخزن قبل تفعيله (خطوة 6 فوق).
  4. يقول «ارفع» قبل أي رفع على GitHub أو تفعيل عميل النور/
     المخزن في التطبيقات، ويختار وقت الملخص اليومي لو عايزه
     (الافتراضي مقفول).
- محلياً الكود جاهز: 28/28 فحص ناجح (12 أذان + 16 مخزن)،
  و`push-config.js` لسه `enabled: false` لحد ما النشر يخلص ويطلع
  عنوان الـ Worker.
