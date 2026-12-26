import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {
    getAuth,
    GoogleAuthProvider,
    signInWithPopup,
    signInWithRedirect,
    getRedirectResult,
    signOut,
    onAuthStateChanged,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import {
    initializeFirestore,
    persistentLocalCache,
    persistentMultipleTabManager,
    doc,
    collection,
    onSnapshot,
    setDoc,
    updateDoc,
    addDoc,
    serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';
import { firebaseConfig, OWNER_EMAIL } from './firebase-config.js';

const appEl = document.getElementById('app');

const TABS = [
    { key: 'today', label: 'اليوم' },
    { key: 'keshf', label: 'الكشف' },
    { key: 'dist', label: 'توزيعة الكرينات' },
    { key: 'rests', label: 'راحات الكرينات' },
    { key: 'cranes', label: 'الكرينات' },
    { key: 'log', label: 'السجل' },
    { key: 'team', label: 'الفريق' },
];

const STATE_NAME = { in: 'داخل', standby: 'تأمين', rest: 'راحة' };

const state = {
    ready: false,
    configured: Boolean(firebaseConfig.projectId) && !firebaseConfig.projectId.startsWith('PASTE'),
    user: null,
    team: [],
    cranes: [],
    days: {},
    settings: { appName: 'توزيع الورديات', dayTitle: '' },
    log: [],
    date: todayKey(),
    error: '',
    who: '',
    admins: [OWNER_EMAIL],
    lastSync: 0,
    ackSent: '',
    ackBusy: false,
    online: typeof navigator !== 'undefined' ? navigator.onLine : true,
};

const SENDER_URL = 'https://script.google.com/macros/s/AKfycbx2WKnIXeP432q4ydaeszghY4A_I6DwRNSw8WzDhPRAbkeLLmchvH5V2eMDrueNegegIQ/exec';

try {
    state.who = localStorage.getItem('wardiya-who') || '';
} catch (error) {
    state.who = '';
}

let db = null;
let auth = null;

function todayKey() {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    return parts;
}

function shiftDate(key, delta) {
    const [y, m, d] = key.split('-').map(Number);
    const date = new Date(Date.UTC(y, m - 1, d + delta));
    return date.toISOString().slice(0, 10);
}

function prettyDate(key) {
    const [y, m, d] = key.split('-').map(Number);
    return new Intl.DateTimeFormat('ar-EG-u-nu-latn', { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(y, m - 1, d));
}

function isAdmin() {
    const email = String((state.user && state.user.email) || '').toLowerCase();
    if (!email) return false;
    return state.admins.map(item => String(item).toLowerCase()).includes(email);
}

function dayData() {
    return state.days[state.date] || null;
}

function sheetOrdered() {
    return [...state.team].sort((a, b) => (a.sheet || 0) - (b.sheet || 0));
}

function queueOrdered() {
    return [...state.team].sort((a, b) => (a.queue || 0) - (b.queue || 0));
}

function craneName(id) {
    const crane = state.cranes.find(item => item.id === id);
    return crane ? crane.name : '';
}

/* ---------------- الكتابة: لحسن بس ---------------- */

async function saveDay(patch) {
    if (!isAdmin()) return;
    await setDoc(doc(db, 'days', state.date), patch, { merge: true });
}

async function setState(memberId, value) {
    await saveDay({ men: { [memberId]: value } });
    await log(`${memberName(memberId)}: ${STATE_NAME[value]}`);
}

/** كرينات الفرد في اليوم: الواحد ممكن يمسك أكتر من كرين. */
function cranesOf(day, memberId) {
    const raw = day && day.cranes ? day.cranes[memberId] : undefined;
    if (!raw) return [];
    if (Array.isArray(raw)) return raw.filter(Boolean);
    return typeof raw === 'string' && raw ? [raw] : [];
}

async function toggleCrane(memberId, craneId) {
    if (!isAdmin() || !craneId) return;
    const current = cranesOf(dayData(), memberId);
    const next = current.includes(craneId) ? current.filter(item => item !== craneId) : [...current, craneId];
    await saveDay({ cranes: { [memberId]: next } });
    await log(
        `${memberName(memberId)}: ${next.length ? `كرين ${next.map(craneName).join(' · ')}` : 'من غير كرين'}`,
    );
}

async function setRequest(field, value) {
    await saveDay({ req: { [field]: Math.max(0, Math.round(value)) } });
    await log(`الطلب: ${field === 'inside' ? 'مطلوب داخل' : 'مطلوب تأمين'} = ${Math.max(0, Math.round(value))}`);
}

async function setWaitNo(memberId, value) {
    if (!isAdmin()) return;
    const next = Math.max(0, Math.round(value));
    await updateDoc(doc(db, 'team', memberId), { waitNo: next });
    await log(`${memberName(memberId)}: مسك = ${next}`);
}

async function tookShip(memberId) {
    if (!isAdmin()) return;
    const member = state.team.find(item => item.id === memberId);
    const maxQueue = Math.max(...state.team.map(item => item.queue || 0), 0);
    await updateDoc(doc(db, 'team', memberId), { waitNo: (member.waitNo || 0) + 1, queue: maxQueue + 1 });
    await log(`${memberName(memberId)}: مسك مركب`);
}

async function setTitle(value) {
    await saveDay({ title: value });
}

async function saveSettings(patch) {
    if (!isAdmin()) return;
    await setDoc(doc(db, 'settings', 'main'), patch, { merge: true });
}

async function log(text) {
    if (!isAdmin()) return;
    try {
        await addDoc(collection(db, 'log'), { at: serverTimestamp(), text });
    } catch (error) {
        /* السجل مش حرج: لو فشل، التعديل نفسه نجح. */
    }
}

function memberName(id) {
    const member = state.team.find(item => item.id === id);
    return member ? member.name : id;
}


/* ---------------- البداية: التسعة والكرينات زي ما هو قالهم ---------------- */

const SHEET = ['أحمد السيد', 'الشناوي', 'جبالي', 'عبدالله فراج', 'البدري', 'خالد', 'مينا', 'حسن السعدني', 'محمد ابراهيم'];
const CRANES = ['111', '112', '113', '114', '115', '116', '01', '02', '03', '04'];

async function seedTeam() {
    if (!isAdmin()) return;
    for (let index = 0; index < SHEET.length; index += 1) {
        await setDoc(doc(db, 'team', `m${index + 1}`), {
            name: SHEET[index],
            sheet: index + 1,
            queue: index + 1,
            waitNo: 5,
        }, { merge: true });
    }
    for (const name of CRANES) {
        await setDoc(doc(db, 'cranes', `c${name}`), { name, need: 1 }, { merge: true });
    }
    await setDoc(doc(db, 'settings', 'main'), { appName: 'توزيع الورديات' }, { merge: true });
    await log('ابدأ الفريق: التسعة والكرينات');
}

/* ---------------- القراءة ---------------- */

function subscribe() {
    onSnapshot(doc(db, 'settings', 'main'), snap => {
        const data = snap.data() || {};
        state.settings = { appName: data.appName || 'توزيع الورديات', dayTitle: data.dayTitle || '' };
        const admins = Array.isArray(data.admins) ? data.admins.filter(Boolean) : [];
        state.admins = admins.length ? admins : [OWNER_EMAIL];
        state.ready = true;
        state.lastSync = Date.now();
        render();
    }, error => fail(error));

    onSnapshot(collection(db, 'team'), snap => {
        state.team = snap.docs.map(item => ({ id: item.id, ...item.data() }));
        state.lastSync = Date.now();
        render();
    }, error => fail(error));

    onSnapshot(collection(db, 'cranes'), snap => {
        state.cranes = snap.docs.map(item => ({ id: item.id, ...item.data() }));
        state.lastSync = Date.now();
        render();
    }, error => fail(error));

    onSnapshot(collection(db, 'days'), snap => {
        const days = {};
        snap.docs.forEach(item => { days[item.id] = item.data(); });
        state.days = days;
        state.lastSync = Date.now();
        render();
    }, error => fail(error));

    onSnapshot(collection(db, 'log'), snap => {
        state.log = snap.docs
            .map(item => ({ id: item.id, ...item.data() }))
            .sort((a, b) => (b.at?.seconds || 0) - (a.at?.seconds || 0))
            .slice(0, 40);
        render();
    }, error => fail(error));
}

function fail() {
    state.error = 'مش قادر يقرأ البيانات دلوقتي. جرّب تحدّث الصفحة.';
    render();
}

/* ---------------- مين إنت + الإقرار ---------------- */

function setWho(id) {
    state.who = id || '';
    try {
        if (state.who) localStorage.setItem('wardiya-who', state.who);
        else localStorage.removeItem('wardiya-who');
    } catch (error) {
        /* التخزين المحلي ممكن يكون مقفول: الاسم بيفضل للجلسة دي بس. */
    }
    state.ackSent = '';
    render();
}

async function ackMe(kind) {
    if (!state.who || state.ackBusy) return;
    const name = state.who === 'admin' ? 'حسن' : memberName(state.who);
    state.ackBusy = true;
    state.ackSent = '';
    render();
    try {
        await fetch(SENDER_URL, {
            method: 'POST',
            mode: 'no-cors',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify({ ack: { name, kind, date: state.date } }),
        });
        state.ackSent = kind === 'alarm' ? 'اتبعت لحسن: أنا صحيت' : 'اتبعت لحسن: تمام';
    } catch (error) {
        state.ackSent = 'الإرسال مامشيش. جرّب تاني.';
    }
    state.ackBusy = false;
    render();
}

function identityBar() {
    const isMan = Boolean(state.who) && state.who !== 'admin';
    const name = isMan ? memberName(state.who) : 'المسؤول';
    return `<div class="who">
        <span>إنت: <b>${name}</b></span>
        <button class="ghost" id="switchwho">تغيير</button>
    </div>
    ${isMan ? `<div class="acks">
        <button class="ack" data-ack="post" ${state.ackBusy ? 'disabled' : ''}>تمام</button>
        <button class="ack" data-ack="alarm" ${state.ackBusy ? 'disabled' : ''}>أنا صحيت</button>
    </div>` : ''}
    ${state.ackSent ? `<p class="hint">${state.ackSent}</p>` : ''}`;
}

function viewWho() {
    const picks = sheetOrdered()
        .map(member => `<button class="pick" data-who="${member.id}">${member.name}</button>`)
        .join('');
    return `<section class="section">
        <h2>مين إنت؟</h2>
        <p class="hint">اختار اسمك مرة واحدة، وهيفضل محفوظ على الموبايل ده.</p>
        <div class="card picks">${picks || '<p class="empty">مفيش أسماء لسه.</p>'}</div>
        <p class="hint"><button class="ghost" data-who="admin">أنا المسؤول</button></p>
    </section>`;
}

function staleBar() {
    const old = state.lastSync ? Date.now() - state.lastSync > 10 * 60 * 1000 : true;
    if (state.online && !old) return '';
    const when = state.lastSync
        ? new Intl.DateTimeFormat('ar-EG-u-nu-latn', { hour: '2-digit', minute: '2-digit' }).format(new Date(state.lastSync))
        : 'لسه مافيش';
    return `<p class="stale">بتشوف آخر نسخة محفوظة${state.lastSync ? ` — آخر تحديث ${when}` : ''}</p>`;
}

/* ---------------- الرسم ---------------- */

function route() {
    const hash = window.location.hash.replace(/^#\/?/, '');
    return hash || 'today';
}

function nav() {
    const current = route();
    return `<nav class="nav">${TABS.map(tab => `<a href="#/${tab.key}" ${current === tab.key ? 'aria-current="page"' : ''}>${tab.label}</a>`).join('')}${
        isAdmin() ? '<a href="#/settings" ' + (current === 'settings' ? 'aria-current="page"' : '') + '>الإعدادات</a>' : ''
    }</nav>`;
}

function header() {
    const admin = isAdmin();
    const inApp = typeof window.WardiyaApp !== 'undefined';
    const account = admin
        ? `<button class="ghost" id="signout">خروج (${state.user.email || ''})</button>`
        : state.configured
          ? inApp
              ? '<p class="hint">التعديل من المتصفح على نفس اللينك. التطبيق للقراءة.</p>'
              : '<button class="ghost" id="signin">دخول حسن</button>'
          : '';
    return `<header>
        <h1>${state.settings.appName}</h1>
        <p class="sub">${state.team.length ? `فريق السخنة، ${state.team.length} أفراد` : 'فريق السخنة'}</p>
        ${account}
    </header>`;
}

function render() {
    if (!state.configured) {
        appEl.innerHTML = `<h1>توزيع الورديات</h1><p class="empty">الصفحة لسه مش متوصلة بقاعدة البيانات.</p>`;
        return;
    }
    if (state.error) {
        appEl.innerHTML = `${header()}<p class="empty">مشكلة في القراءة: ${state.error}</p>`;
        wire();
        return;
    }
    if (!state.who) {
        appEl.innerHTML = `${header()}${staleBar()}${viewWho()}`;
        wire();
        return;
    }
    const current = route();
    let body = '';
    if (current === 'today') body = viewToday();
    else if (current === 'keshf') body = viewKeshf();
    else if (current === 'dist') body = viewDist();
    else if (current === 'log') body = viewLog();
    else if (current === 'publish') body = viewPublish();
    else if (current === 'request') body = viewRequest();
    else if (current === 'rests') body = viewRests();
    else if (current === 'cranes') body = viewCranes();
    else if (current === 'team') body = viewTeam();
    else if (current === 'settings') body = viewSettings();
    else body = viewToday();

    appEl.innerHTML = `${header()}${staleBar()}${body}${nav()}<p class="foot">لينك الفريق للقراءة · التعديل من عند حسن</p>`;
    wire();
}

function dayBar() {
    return `<div class="daybar">
        <button id="prev" aria-label="اليوم اللي قبله">‹</button>
        <span class="date">${prettyDate(state.date)}</span>
        <button id="next" aria-label="اليوم اللي بعده">›</button>
    </div>
    ${state.date !== todayKey() ? '<p class="hint"><button class="ghost" id="today">رجّع للنهاردة</button></p>' : ''}`;
}

function viewToday() {
    const day = dayData();
    const admin = isAdmin();
    const rows = sheetOrdered().map((member, index) => {
        const mark = day && day.men ? day.men[member.id] : undefined;
        const cranes = cranesOf(day, member.id);
        const controls = admin
            ? `<div class="marks" role="group" aria-label="حالة ${member.name}">
                 ${['in', 'standby', 'rest'].map(key => `<button class="${key}" data-mark="${member.id}" data-value="${key}" aria-pressed="${mark === key}">${STATE_NAME[key]}</button>`).join('')}
               </div>`
            : `<span class="state ${mark || ''}">${mark ? STATE_NAME[mark] : 'مش محدد'}</span>`;
        const craneCell = cranes.length
            ? `<span class="crane">كرين ${cranes.map(craneName).join(' · ')}</span>`
            : '';
        const craneChips = admin
            ? cranes
                  .map(
                      craneId =>
                          `<button class="ghost" data-uncrane="${member.id}" data-crane-id="${craneId}" aria-label="شيل كرين ${craneName(craneId)}">${craneName(craneId)} ×</button>`,
                  )
                  .join('')
            : '';
        const cranePicker = admin
            ? `<select data-addcrane="${member.id}"><option value="">+ كرين</option>${state.cranes
                  .filter(item => !cranes.includes(item.id))
                  .map(item => `<option value="${item.id}">${item.name}</option>`)
                  .join('')}</select>`
            : '';
        return `<div class="row${member.id === state.who ? ' me' : ''}"><span class="no">${index + 1}</span><span class="name">${member.name}</span>${craneCell}${craneChips}${controls}${cranePicker}</div>`;
    }).join('');

    const title = day && day.title ? day.title : '';
    return `<section class="section">
        ${identityBar()}
        ${dayBar()}
        ${title ? `<p class="pill">${title}</p>` : ''}
        <div class="card rows">${state.team.length ? rows : `<p class="empty">مفيش أسماء في الفريق لسه.${admin ? ' ابدأ بالتسعة اللي عندك.' : ''}</p>`}</div>
        ${admin && !state.team.length ? '<p class="hint"><button class="primary" id="seed">ابدأ بالتسعة والكرينات</button></p>' : ''}
        ${admin && state.team.length ? `<p class="hint">اضغط داخل / تأمين / راحة على أي سطر. الكرين من القائمة جنبه.</p>` : ''}
        ${admin ? `<p class="hint"><input type="text" id="title" placeholder="عنوان اليوم (اختياري)" value="${title}" /></p>` : ''}
    </section>`;
}

function viewRequest() {
    const day = dayData();
    const req = (day && day.req) || {};
    const admin = isAdmin();
    const inside = Object.entries((day && day.men) || {}).filter(([, v]) => v === 'in').map(([id]) => memberName(id));
    const standby = Object.entries((day && day.men) || {}).filter(([, v]) => v === 'standby').map(([id]) => memberName(id));
    const rest = Object.entries((day && day.men) || {}).filter(([, v]) => v === 'rest').map(([id]) => memberName(id));
    const counter = (field, label) => `<div class="row"><span class="name">${label}</span>
        ${admin ? `<div class="marks"><button data-req="${field}" data-delta="-1">−</button></div>` : ''}
        <b>${req[field] ?? 0}</b>
        ${admin ? `<div class="marks"><button data-req="${field}" data-delta="1">+</button></div>` : ''}</div>`;
    const logs = state.log.slice(0, 12).map(item => `<div>${item.text}</div>`).join('');
    return `<section class="section">
        ${dayBar()}
        <h2>طلب الميناء</h2>
        <div class="card rows">${counter('inside', 'مطلوب داخل')}${counter('standby', 'مطلوب تأمين')}</div>
        <h2 style="margin-top:18px">اللي هو حاطّه</h2>
        <div class="card rows">
            <div class="row"><span class="name">داخل</span><span>${inside.length ? inside.join('، ') : 'مفيش حد'}</span></div>
            <div class="row"><span class="name">تأمين</span><span>${standby.length ? standby.join('، ') : 'مفيش حد'}</span></div>
            <div class="row"><span class="name">راحة</span><span>${rest.length ? rest.join('، ') : 'مفيش حد'}</span></div>
        </div>
        ${isAdmin() ? `<h2 style="margin-top:18px">سجل التغيير</h2><div class="card log">${logs || '<div>مفيش تغييرات مسجّلة</div>'}</div>` : ''}
    </section>`;
}

function viewRests() {
    const admin = isAdmin();
    const rows = sheetOrdered().map((member, index) => `<div class="row">
        <span class="no">${index + 1}</span>
        <span class="name">${member.name}</span>
        ${admin ? `<div class="marks"><button data-wait="${member.id}" data-delta="-1">−</button></div>` : ''}
        <b>${member.waitNo ?? 0}</b>
        ${admin ? `<div class="marks"><button data-wait="${member.id}" data-delta="1">+</button></div>` : ''}
    </div>`).join('');
    return `<section class="section">
        <h2>راحات الكرينات</h2>
        <p class="hint">الرقم = كام مرة أخد مركب. الأقل بيدخل الأول في جدول الانتظار.</p>
        <div class="card rows">${state.team.length ? rows : '<p class="empty">مفيش أسماء لسه.</p>'}</div>
    </section>`;
}

function viewCranes() {
    const day = dayData();
    const rows = state.cranes.map(crane => {
        const men = state.team
            .filter(member => cranesOf(day, member.id).includes(crane.id))
            .map(member => member.name);
        return `<div class="row"><span class="name">كرين ${crane.name}</span><span class="crane">${men.length ? men.join('، ') : 'فاضي'}</span></div>`;
    }).join('');
    return `<section class="section">
        ${dayBar()}
        <h2>الكرينات</h2>
        <div class="card rows">${state.cranes.length ? rows : '<p class="empty">مفيش كرينات لسه.</p>'}</div>
    </section>`;
}

function viewTeam() {
    const admin = isAdmin();
    const rows = queueOrdered().map((member, index) => `<div class="row">
        <span class="no">${index + 1}</span>
        <span class="name">${member.name}</span>
        <span class="crane">مسك ${member.waitNo ?? 0}</span>
        ${admin ? `<button class="ghost" data-ship="${member.id}">مسك مركب</button>` : ''}
    </div>`).join('');
    return `<section class="section">
        <h2>الفريق</h2>
        <p class="hint">الترتيب ده هو الدور: اللي فوق بيدخل الأول.</p>
        <div class="card rows">${state.team.length ? rows : '<p class="empty">مفيش أسماء لسه.</p>'}</div>
    </section>`;
}

function viewSettings() {
    if (!isAdmin()) {
        return `<section class="section"><p class="empty">الإعدادات لحسن بس.</p></section>`;
    }
    return `<section class="section">
        <h2>الإعدادات</h2>
        <div class="card rows">
            <div class="row"><span class="name">اسم التطبيق</span></div>
            <div class="row"><input type="text" id="appName" value="${state.settings.appName}" /></div>
            <div class="row"><span class="name">عنوان اليوم الافتراضي</span></div>
            <div class="row"><input type="text" id="dayTitle" value="${state.settings.dayTitle}" /></div>
        </div>
        <p class="hint">التغييرات بتتحفظ أول ما تكتب وتخرج من الخانة.</p>
    </section>`;
}

/* ---------------- الكشف + توزيعة الكرينات + السجل + النشر ---------------- */

function viewKeshf() {
    const day = dayData();
    const admin = isAdmin();
    const rows = sheetOrdered()
        .map((member, index) => {
            const mark = day && day.men ? day.men[member.id] : undefined;
            return `<div class="krow${member.id === state.who ? ' me' : ''}" data-id="${member.id}">
                ${admin ? '<span class="grip" data-grip="1" aria-label="اسحب">≡</span>' : ''}
                <span class="no">${index + 1}</span>
                <span class="name">${member.name}</span>
                <span class="state ${mark || ''}">${mark ? STATE_NAME[mark] : 'مش محدد'}</span>
            </div>`;
        })
        .join('');
    return `<section class="section">
        ${identityBar()}
        ${dayBar()}
        <h2>الكشف</h2>
        <p class="hint">${admin ? 'اسحب من ≡ عشان تغيّر الترتيب. الترتيب بيتحفظ لوحده.' : 'الترتيب زي ما حسن ظبّطه.'}</p>
        <div class="card krows" id="krows">${state.team.length ? rows : '<p class="empty">مفيش أسماء لسه.</p>'}</div>
        ${admin ? `<p class="hint"><button class="primary" id="publish">نشر التوزيع</button></p>` : ''}
    </section>`;
}

function viewDist() {
    const day = dayData();
    const rows = state.cranes
        .map(crane => {
            const holders = sheetOrdered().filter(member => cranesOf(day, member.id).includes(crane.id));
            return `<div class="row"><span class="name">كرين ${crane.name}</span><span class="crane">${
                holders.length ? holders.map(item => item.name).join(' · ') : 'فاضي'
            }</span></div>`;
        })
        .join('');
    return `<section class="section">
        ${identityBar()}
        ${dayBar()}
        <h2>توزيعة الكرينات</h2>
        <p class="hint">مين ماسك أنهي كرين النهاردة.</p>
        <div class="card rows">${state.cranes.length ? rows : '<p class="empty">مفيش كرينات لسه.</p>'}</div>
    </section>`;
}

function viewLog() {
    const rows = state.log
        .map(item => {
            const when = item.at && item.at.seconds ? new Intl.DateTimeFormat('ar-EG-u-nu-latn', { hour: '2-digit', minute: '2-digit' }).format(new Date(item.at.seconds * 1000)) : '';
            return `<div class="row"><span class="name">${item.text || ''}</span><span class="crane">${when}</span></div>`;
        })
        .join('');
    return `<section class="section">
        ${identityBar()}
        <h2>السجل</h2>
        <p class="hint">آخر التغييرات.</p>
        <div class="card rows">${state.log.length ? rows : '<p class="empty">مفيش تغييرات لسه.</p>'}</div>
    </section>`;
}

function publishText() {
    const day = dayData();
    const title = day && day.title ? day.title : '';
    const lines = sheetOrdered().map(member => {
        const mark = day && day.men ? day.men[member.id] : undefined;
        const cranes = cranesOf(day, member.id);
        return `${member.name}: ${mark ? STATE_NAME[mark] : 'مش محدد'}${cranes.length ? ` · كرين ${cranes.map(craneName).join(' · ')}` : ''}`;
    });
    return [`توزيع ${prettyDate(state.date)}`, title, ...lines].filter(Boolean).join('\n');
}

function viewPublish() {
    const text = publishText();
    return `<section class="section">
        ${identityBar()}
        <h2>النشر</h2>
        <p class="hint">النص ده هو اللي هيتبعت للفريق.</p>
        <div class="card"><textarea id="pubtext" rows="12" readonly>${text}</textarea></div>
        <p class="hint"><button class="primary" id="share">ابعتها واتساب</button> <button class="ghost" id="copy">انسخ</button></p>
    </section>`;
}

async function publishNow() {
    const text = publishText();
    if (navigator.share) {
        try {
            await navigator.share({ text });
            return;
        } catch (error) {
            /* المستخدم قفل المشاركة: نكمّل بالنسخ. */
        }
    }
    try {
        await navigator.clipboard.writeText(text);
        state.ackSent = 'النص اتنسخ. الصقه في واتساب.';
    } catch (error) {
        window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank');
    }
    render();
}

async function saveOrder(ids) {
    if (!isAdmin()) return;
    for (let index = 0; index < ids.length; index += 1) {
        await setDoc(doc(db, 'team', ids[index]), { sheet: index + 1 }, { merge: true });
    }
    await log('ترتيب الكشف اتغيّر');
}

function setupDrag() {
    const box = document.getElementById('krows');
    if (!box || !isAdmin()) return;
    const H = 56;
    let drag = null;

    box.querySelectorAll('.krow').forEach(row => {
        const grip = row.querySelector('[data-grip]');
        if (!grip) return;
        grip.addEventListener('pointerdown', event => {
            if (drag) return;
            event.preventDefault();
            const rows = [...box.querySelectorAll('.krow')];
            drag = { row, rows, from: rows.indexOf(row), to: rows.indexOf(row), startY: event.clientY };
            row.classList.add('dragging');
            if (grip.setPointerCapture) {
                try { grip.setPointerCapture(event.pointerId); } catch (error) { /* مش مشكلة */ }
            }
        });
    });

    if (window.__wardiyaDrag) {
        window.removeEventListener('pointermove', window.__wardiyaDrag.move);
        window.removeEventListener('pointerup', window.__wardiyaDrag.up);
        window.removeEventListener('pointercancel', window.__wardiyaDrag.up);
    }

    const move = event => {
        if (!drag) return;
        const dy = event.clientY - drag.startY;
        const to = Math.max(0, Math.min(drag.rows.length - 1, drag.from + Math.round(dy / H)));
        if (to !== drag.to) {
            drag.to = to;
            drag.rows.forEach((row, index) => {
                if (row === drag.row) return;
                let shift = 0;
                if (drag.from < to && index > drag.from && index <= to) shift = -H;
                else if (drag.from > to && index >= to && index < drag.from) shift = H;
                row.style.transform = shift ? `translateY(${shift}px)` : '';
            });
        }
        drag.row.style.transform = `translateY(${dy}px)`;
    };

    const up = async () => {
        if (!drag) return;
        const { row, rows, from, to } = drag;
        drag = null;
        row.classList.remove('dragging');
        row.style.transform = '';
        rows.forEach(item => { item.style.transform = ''; });
        if (from === to) return;
        const order = rows.map(item => item.dataset.id);
        order.splice(to, 0, order.splice(from, 1)[0]);
        await saveOrder(order);
    };

    window.__wardiyaDrag = { move, up };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
}

/* ---------------- الأحداث ---------------- */

function wire() {
    const on = (id, event, handler) => {
        const el = document.getElementById(id);
        if (el) el.addEventListener(event, handler);
    };
    on('prev', 'click', () => { state.date = shiftDate(state.date, -1); render(); });
    on('next', 'click', () => { state.date = shiftDate(state.date, 1); render(); });
    on('today', 'click', () => { state.date = todayKey(); render(); });
    on('signin', 'click', async () => {
        if (typeof window.WardiyaApp !== 'undefined') {
            window.WardiyaApp.openSignIn();
            return;
        }
        const provider = new GoogleAuthProvider();
        try {
            await signInWithPopup(auth, provider);
        } catch (error) {
            if (error && /popup-blocked|popup-closed-by-user|cancelled-popup-request/.test(error.code || '')) {
                await signInWithRedirect(auth, provider);
                return;
            }
            state.error = 'الدخول ماحصلش. جرّب تاني.';
            render();
        }
    });
    on('signout', 'click', () => signOut(auth));
    on('switchwho', 'click', () => setWho(''));
    on('publish', 'click', () => { window.location.hash = '#/publish'; });
    on('share', 'click', () => publishNow());
    on('copy', 'click', async () => {
        try {
            await navigator.clipboard.writeText(publishText());
            state.ackSent = 'النص اتنسخ.';
        } catch (error) {
            state.ackSent = 'النسخ مامشيش. علّم على النص وانسخه بإيدك.';
        }
        render();
    });
    setupDrag();
    appEl.querySelectorAll('[data-who]').forEach(button => {
        button.addEventListener('click', () => setWho(button.dataset.who));
    });
    appEl.querySelectorAll('[data-ack]').forEach(button => {
        button.addEventListener('click', () => ackMe(button.dataset.ack));
    });
    on('title', 'change', event => setTitle(event.target.value.trim()));
    on('seed', 'click', () => seedTeam());
    on('appName', 'change', event => saveSettings({ appName: event.target.value.trim() || 'توزيع الورديات' }));
    on('dayTitle', 'change', event => saveSettings({ dayTitle: event.target.value.trim() }));

    appEl.querySelectorAll('[data-mark]').forEach(button => {
        button.addEventListener('click', () => setState(button.dataset.mark, button.dataset.value));
    });
    appEl.querySelectorAll('[data-addcrane]').forEach(select => {
        select.addEventListener('change', () => {
            if (select.value) toggleCrane(select.dataset.addcrane, select.value);
        });
    });
    appEl.querySelectorAll('[data-uncrane]').forEach(button => {
        button.addEventListener('click', () => toggleCrane(button.dataset.uncrane, button.dataset.craneId));
    });
    appEl.querySelectorAll('[data-req]').forEach(button => {
        button.addEventListener('click', () => {
            const day = dayData();
            const current = (day && day.req && day.req[button.dataset.req]) || 0;
            setRequest(button.dataset.req, current + Number(button.dataset.delta));
        });
    });
    appEl.querySelectorAll('[data-wait]').forEach(button => {
        button.addEventListener('click', () => {
            const member = state.team.find(item => item.id === button.dataset.wait);
            setWaitNo(button.dataset.wait, (member.waitNo || 0) + Number(button.dataset.delta));
        });
    });
    appEl.querySelectorAll('[data-ship]').forEach(button => {
        button.addEventListener('click', () => tookShip(button.dataset.ship));
    });
}

/* ---------------- البداية ---------------- */

window.addEventListener('hashchange', render);
window.addEventListener('online', () => { state.online = true; render(); });
window.addEventListener('offline', () => { state.online = false; render(); });

if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
}

if (state.configured) {
    const firebase = initializeApp(firebaseConfig);
    db = initializeFirestore(firebase, {
        localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
    });
    auth = getAuth(firebase);
    getRedirectResult(auth).catch(() => {});
    onAuthStateChanged(auth, user => {
        state.user = user;
        render();
    });
    subscribe();
} else {
    render();
}
