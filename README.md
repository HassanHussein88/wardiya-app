# وردية السخنة

تطبيق واحد: حسن بيعدّل، والتسعة بيقروا. مفيش build، الملفات دي بتتحط في الريبو زي ما هي.

## مرة واحدة
1. مشروع Firebase باسم wardiya.
2. قواعد Firestore الحية بتتظبط من Firebase Console بس. ملف `firestore.rules` اللي في الريبو ده نسخة مرآة للمراجعة فقط — متستخدمهوش للنشر، ومتعملش sync منه على القواعد.
3. Authentication → Google مفعّل.
4. Authentication → Settings → Authorized domains → `hassanhussein88.github.io`.
5. Project settings → Web app → الإعدادات في `firebase-config.js`.

## البيانات
- `settings/main`: `{ appName, dayTitle, tabOrder: [] }`
- `team/{id}`: `{ name, sheet, queue, waitNo }`
- `cranes/{id}`: `{ name, need }`
- `days/{YYYY-MM-DD}`: `{ title, req: { inside, standby }, men: { [id]: 'in'|'standby'|'rest' }, cranes: { [id]: craneId } }`
- `log/{auto}`: `{ at, text }`

مفيش حاجة بتتولّد لوحدها: اليوم اللي محدش كتبه بيبان فاضي.
