# تشغيل إشعار الصلاة والتطبيق مقفول — الحل المجاني (Cloudflare)

عمرو اختار الحل المجاني من غير بطاقة، فمش هنستخدم Firebase Cloud
Functions (كانت محتاجة Blaze ببطاقة). البديل: Cloudflare Worker على
الخطة المجانية يبعت Web Push قياسي كل دقيقة.

## اللي اتبنى محلياً خلاص

- `cloudflare-push/src/worker.js` — الـ Worker: تسجيل الأجهزة
  (`/register`، `/unregister`، `/test`، `/health`) وcron كل دقيقة.
- `cloudflare-push/src/webpush.js` — تشفير RFC 8291 وتوقيع VAPID
  من غير مكتبات خارجية.
- `cloudflare-push/src/prayer-schedule.js` — نفس منطق المواقيت اللي
  كان في `functions/` (طريقة الحساب، المذهب، تنبيه قبلها، إعدادات
  كل صلاة، مصدر هيئة المساحة لطريقة 5 مع بديل Aladhan).
- `push-config.js` + `push-client.js` — العميل في التطبيق: اشتراك
  PushManager وتسجيل عند الـ Worker. `enabled: false` لحد النشر.
- مفاتيح VAPID اتولدت محلياً: العام في `push-config.js` و
  `cloudflare-push/wrangler.toml`، والخاص في
  `cloudflare-push/.vapid-private.json` (مستثنى من Git في
  `.gitignore`، وممنوع يترفع أو يظهر في أي تقرير).
- الاختبارات: `node cloudflare-push/test/run-tests.mjs` (12 فحص:
  تشفير/فك، توقيع VAPID، مواقيت القاهرة، محاكاة cron كاملة).

## خطوات النشر بعد توصيل Cloudflare

1. عمرو يوصل حساب Cloudflare بـ Muse (أو يعمل حساب مجاني ويدخل).
2. تثبيت wrangler وتسجيل الدخول:
   `cd cloudflare-push && npm install && npx wrangler login`
3. إنشاء KV namespace ووضع الـ id في `wrangler.toml` مكان
   `REPLACE_WITH_KV_NAMESPACE_ID`:
   `npx wrangler kv namespace create PUSH_KV`
4. وضع المفتاح الخاص كـ secret من الملف المحلي من غير ما يظهر على
   الشاشة:
   `node -e "const f=require('./.vapid-private.json');process.stdout.write(JSON.stringify(f.privateJwk))" | npx wrangler secret put VAPID_PRIVATE_JWK`
5. النشر: `npx wrangler deploy`
   هيطلع عنوان زي `https://al-noor-prayer-push.<account>.workers.dev`.
6. التأكد إن الـ cron شغال من لوحة Cloudflare:
   Workers & Pages > al-noor-prayer-push > Settings > Triggers
   (المفروض `* * * * *`)، وفتح `<worker-url>/health` يرجع `ok`.
7. في `push-config.js`: حط العنوان في `workerUrl` وغيّر
   `enabled` إلى `true`، وزوّد كاش `service-worker.js` وأرقام
   `?v=` في `index.html` (النسخة المحلية الحالية v68).
8. الرفع على GitHub بعد ما عمرو يقول «ارفع» بس.
9. التجربة على موبايل عمرو: فتح التطبيق > الإعدادات > الصوت >
   تشغيل «إشعار الصلاة والتطبيق مقفول» > السماح بالإشعارات >
   دوس «تجربة إشعار الصلاة» > اقفل التطبيق وشوف الإشعار وصل،
   وبعدها تجربة صلاة حقيقية والدوس على الإشعار يشغّل الأذان.

## حدود الخطة المجانية (مهمة)

- الـ cron كل دقيقة = 1440 تشغيلة/يوم، جوه حد الـ Workers المجاني
  (100 ألف طلب/يوم).
- KV المجاني: قراءة 100 ألف/يوم، كتابة 1000/يوم، و`list` ألف/يوم.
  عشان كده الـ Worker ما بيستخدمش `list` خالص: معرّفات الأجهزة في
  مفتاح فهرس واحد، والكتابة بس عند التسجيل وتجديد الجدول مرة في
  اليوم ومرة لكل إشعار يتبعت. ده يكفي عدد مستخدمين صغير؛ لو
  التسجيلات كبرت لآلاف، النقل لـ D1 هو الخطوة الجاية.
- المتصفح ما يسمحش بتشغيل صوت الأذان الكامل والتطبيق مقفول:
  الإشعار يوصل بصوت النظام واهتزاز، والدوس عليه يفتح التطبيق
  ويشغّل صوت الأذان المحفوظ.

## حماية وخصوصية

- CORS مقصور على `https://ehabamr062-ux.github.io`.
- الموقع المقرب بس (4 خانات عشرية) وإعدادات الصلاة، ومعرّف جهاز
  عشوائي من العميل؛ مفيش اسم ولا حساب ولا بيانات شخصية.
- الاشتراكات المنتهية (404/410) بتتمسح تلقائياً، وزر التجربة
  محدود مرة كل 30 ثانية لكل جهاز.
- المفتاح الخاص ما يتحطش في التطبيق ولا GitHub أبداً؛ مكانه
  Worker secret بس، والملف المحلي يفضل مستثنى من Git.

## حالة محاولة النشر (2026-12-21)

- حساب Cloudflare متصل بـ Muse واتأكدنا من الحساب، لكن الربط
  الحالي ناقصه صلاحيات Workers وKV: الـ API رد 403
  `insufficient_scope` وطلب `workers-scripts.read` لقراءة السكريبتات
  و`workers-kv-storage.read` لقراءة KV namespaces. عشان كده النشر
  وقف قبل أي كتابة: لسه مفيش KV namespace ولا Worker ولا secret
  ولا cron على Cloudflare.
- الحل: عمرو يعيد توصيل Cloudflare من شاشة الموافقة ويمنح صلاحيات
  Workers Scripts وWorkers KV Storage (قراءة وكتابة)، وبعدها نكمل
  خطوات النشر اللي فوق بنفس الترتيب.
- محلياً الكود جاهز: اختبارات `cloudflare-push/test/run-tests.mjs`
  ناجحة 12/12، و`node --check` سليم لملفات الـ Worker والعميل.
  `push-config.js` لسه `enabled: false` والكاش v68 لحد ما النشر
  يخلص ويطلع عنوان الـ Worker، والرفع على GitHub بعد «ارفع» بس.
