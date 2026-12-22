# تشغيل أذان فايربيس والتطبيق مقفول

> ملحوظة 2026-12-21: عمرو اختار الحل المجاني من غير بطاقة، فالمسار الشغال دلوقتي هو Cloudflare Worker — شوف `CLOUDFLARE_PUSH_SETUP.md`. الملف ده مرجع للمسار القديم بس.


مشروع Firebase «Al Noor» اتعمل ومعرّفه `al-noor-9f676`، واتسجل فيه تطبيق Web. الكود المحلي مربوط بمعرّف المشروع في `.firebaserc` و`firebase-config.js`، لكنه لا يعمل فعلياً قبل نسخ باقي قيم Web app الحقيقية ومفتاح Web Push ونشر الدوال.

## الإعداد مرة واحدة

1. افتح مشروع `al-noor-9f676` في Firebase Console.
2. من Project settings > Your apps > Web app انسخ القيم الحقيقية المتبقية (`apiKey` و`messagingSenderId` و`appId`) إلى `firebase-config.js`. لا تستخدم قيماً متوقعة أو منقولة من تقرير غير موثّق.
3. من Project settings > Cloud Messaging > Web configuration > Web Push certificates أنشئ Key pair، وضع Public key في `vapidKey`.
4. فعّل Authentication > Sign-in method > Anonymous.
5. أنشئ Cloud Firestore.
6. فعّل خطة Blaze لأن Cloud Functions المجدولة تحتاجها.
7. في `firebase-config.js` غيّر `enabled` إلى `true` بعد ملء القيم.
8. من مجلد المشروع انشر الدوال والقواعد فقط:

```bash
firebase deploy --project al-noor-9f676 --only functions,firestore:rules
```

9. ارفع ملفات التطبيق بعد موافقة عمرو، ثم افتح الإعدادات > الصوت > «أذان فايربيس والتطبيق مقفول» وفعّله واسمح بالإشعارات.
10. دوس «تجربة إشعار فايربيس»، ثم اقفل التطبيق وجرّب وصول إشعار التجربة وإشعار صلاة حقيقي على الهاتف.

## ما الذي يحدث؟

- التطبيق يسجل الجهاز وموقعه المقرب وطريقة الحساب وإعدادات كل صلاة عند فايربيس.
- Cloud Function تحسب مواقيت أربعة أيام وتجددها تلقائياً قبل انتهائها.
- Cloud Function أخرى تعمل كل دقيقة وترسل إشعار الصلاة والتنبيه قبلها عبر Firebase Cloud Messaging.
- المتصفح لا يسمح لملف التشغيل بتشغيل صوت الأذان الكامل وحده والتطبيق مقفول. الإشعار نفسه يصل بصوت النظام والاهتزاز، والدوس عليه يفتح التطبيق ويشغل صوت الأذان المحفوظ.

## الحماية

- لا تضع Service Account أو Private Key في التطبيق أو GitHub.
- قواعد Firestore تمنع المتصفح من قراءة أو كتابة مستندات الأجهزة مباشرة.
- قبل فتح الميزة لعدد كبير من الناس، فعّل Firebase App Check وراجع حدود التكلفة والتنبيهات في Google Cloud.
