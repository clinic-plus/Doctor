/* =====================================================================
   Service Worker — عيادة الدكتور مصطفى واثق
   الوظيفة:
   1) تخزين "هيكل" التطبيق (index.html + مكتبات CDN) للعمل بدون إنترنت.
   2) تخزين آخر نتائج القراءة (GET) من Supabase كي تظهر البيانات القديمة
      عند انقطاع الإنترنت بدل شاشة فارغة.
   3) عند فقدان الإنترنت: أي عملية حفظ/تعديل/حذف (POST/PATCH/DELETE) تُحفظ
      بطابور محلي (IndexedDB) بدل أن تفشل، ويُبلَّغ التطبيق بنجاح مؤقت.
      عند عودة الإنترنت تتم إعادة إرسالها تلقائيًا بنفس الترتيب، ثم يُبلَّغ
      التطبيق كي يعيد تحميل البيانات من الخادم.
   ملاحظة مهمة: هذا لا يعطي مُعرّف (id) حقيقي فور الإنشاء أثناء الانقطاع —
   السجل الجديد يظهر بالواجهة فقط بعد اكتمال المزامنة وإعادة التحميل.
   ===================================================================== */

const SW_VERSION   = 'clinic-v6';
const SHELL_CACHE   = SW_VERSION + '-shell';
const RUNTIME_CACHE  = SW_VERSION + '-runtime';
const DB_NAME     = 'clinic-offline-queue';
const STORE_NAME   = 'pending-requests';
const FAILED_STORE = 'failed-requests';   // ما رفضه الخادم عند المزامنة، يبقى حتى يطّلع عليه المستخدم
/* أقصى عدد لنتائج القراءة المحفوظة بالكاش: الاستعلامات الجديدة (السجل الطبي، الدخل حسب الفترة...)
   لكل منها رابط مختلف، فبدون حد يكبر الكاش دون توقف. الأقدم يُحذف أولًا. */
const MAX_RUNTIME_ENTRIES = 80;

/* الملفات الأساسية لتشغيل الواجهة دون إنترنت.
   نضيف صفحة التطبيق نفسها ومكتبات الـCDN التي يعتمد عليها. */
const SHELL_URLS = [
  './',
  './index.html',
  'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2',
  'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js',
  'https://fonts.googleapis.com/css2?family=Tajawal:wght@400;500;700;900&display=swap'
];

/* ===================== IndexedDB: طابور الطلبات المعلّقة ===================== */
function openQueueDb(){
  return new Promise((resolve, reject)=>{
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if(!db.objectStoreNames.contains(STORE_NAME)){
        db.createObjectStore(STORE_NAME, {keyPath:'id', autoIncrement:true});
      }
      if(!db.objectStoreNames.contains(FAILED_STORE)){
        db.createObjectStore(FAILED_STORE, {keyPath:'id', autoIncrement:true});
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror  = () => reject(req.error);
  });
}
async function queueAdd(entry){
  const db = await openQueueDb();
  return new Promise((resolve, reject)=>{
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).add(entry);
    tx.oncomplete = () => resolve();
    tx.onerror  = () => reject(tx.error);
  });
}
async function queueGetAll(){
  const db = await openQueueDb();
  return new Promise((resolve, reject)=>{
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror  = () => reject(req.error);
  });
}
async function queueDelete(id){
  const db = await openQueueDb();
  return new Promise((resolve, reject)=>{
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror  = () => reject(tx.error);
  });
}
async function storeAll(store){
  const db = await openQueueDb();
  return new Promise((resolve, reject)=>{
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror  = () => reject(req.error);
  });
}
async function storeAdd(store, entry){
  const db = await openQueueDb();
  return new Promise((resolve, reject)=>{
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).add(entry);
    tx.oncomplete = () => resolve();
    tx.onerror  = () => reject(tx.error);
  });
}
async function storeClear(store){
  const db = await openQueueDb();
  return new Promise((resolve, reject)=>{
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).clear();
    tx.oncomplete = () => resolve();
    tx.onerror  = () => reject(tx.error);
  });
}
async function queueCount(){
  const db = await openQueueDb();
  return new Promise((resolve, reject)=>{
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).count();
    req.onsuccess = () => resolve(req.result || 0);
    req.onerror  = () => reject(req.error);
  });
}

/* ===================== أدوات مساعدة ===================== */
function isSupabaseUrl(url){
  try{ return new URL(url).hostname.endsWith('.supabase.co'); }catch(e){ return false; }
}
async function trimCache(cache){
  try{
    const keys = await cache.keys();
    const extra = keys.length - MAX_RUNTIME_ENTRIES;
    for(let i=0; i<extra; i++) await cache.delete(keys[i]);
  }catch(e){}
}
function isMutating(method){
  return ['POST','PATCH','PUT','DELETE'].includes(method.toUpperCase());
}
async function notifyClients(type, payload){
  const clientsList = await self.clients.matchAll({includeUncontrolled:true});
  clientsList.forEach(c => c.postMessage(Object.assign({type}, payload||{})));
}

/* ===================== التنصيب والتفعيل ===================== */
self.addEventListener('install', event => {
  self.skipWaiting();
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    await Promise.allSettled(SHELL_URLS.map(u => cache.add(new Request(u, {mode:'no-cors'})).catch(()=>{})));
  })());
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter(k => k !== SHELL_CACHE && k !== RUNTIME_CACHE)
      .map(k => caches.delete(k)));
    await self.clients.claim();
    trySyncQueue(); // حاول مزامنة أي طلبات علقت من جلسة سابقة
  })());
});

/* ===================== اعتراض الطلبات ===================== */
self.addEventListener('fetch', event => {
  const req = event.request;
  const url = req.url;

  // 1) طلبات Supabase
  if(isSupabaseUrl(url)){
    if(isMutating(req.method)){
      event.respondWith(handleMutatingRequest(req));
    }else{
      event.respondWith(handleReadRequest(req));
    }
    return;
  }

  // 2) باقي الملفات (الصفحة نفسها، الخطوط، مكتبات الـCDN): شبكة أولًا ثم كاش
  if(req.method === 'GET'){
    event.respondWith(handleShellRequest(req));
  }
});

async function handleReadRequest(req){
  const cache = await caches.open(RUNTIME_CACHE);
  try{
    const res = await fetch(req.clone());
    if(res && res.ok) cache.put(req, res.clone()).then(()=>trimCache(cache)).catch(()=>{});
    return res;
  }catch(err){
    const cached = await cache.match(req);
    if(cached) return cached;
    // لا يوجد اتصال ولا نسخة محفوظة سابقة: مرّر الخطأ كما هو (بدون اختراع نتيجة فارغة) —
    // فبعض القراءات حسّاسة (مثل التحقق من صلاحية الحساب عند الدخول)، واختراع نتيجة فارغة
    // هناك يجعل النظام يظن أن الحساب غير موجود بدل أن يُظهر خطأ اتصال حقيقي.
    // كود التطبيق أصلاً يتعامل مع أخطاء الاتصال هذه بشكل صحيح (isNetworkError).
    throw err;
  }
}

async function handleMutatingRequest(req){
  try{
    const res = await fetch(req.clone());
    return res;
  }catch(err){
    // حجوزات الزوار من الموقع العام لا تُخزَّن: الزائر قد يغادر ولا يرى نتيجة الإرسال لاحقًا،
    // فيظهر له خطأ الاتصال مباشرة. أما الطاقم فتُخزَّن طلباته وتُرسل عند عودة الإنترنت.
    // دوال القاعدة (rpc) تُرسل بطريقة POST حتى لو كانت قراءة فقط (مثل جلب الأوقات المتاحة)،
    // فلا نخزّن منها إلا دالة حجز الطاقم. الباقي يُرجع خطأ الاتصال كما هو.
    const path = new URL(req.url).pathname;
    if(path.includes('/rpc/') && !path.endsWith('/rpc/staff_book_appointment')) throw err;
    // فشل الاتصال (وليس خطأ من الخادم) => خزّن الطلب بالطابور
    const body = ['GET','HEAD'].includes(req.method) ? null : await req.clone().text();
    const headers = {};
    req.headers.forEach((v,k)=>{ headers[k]=v; });
    const isBooking = new URL(req.url).pathname.endsWith('/rpc/staff_book_appointment');
    await queueAdd({
      url: req.url,
      method: req.method,
      headers,
      body,
      label: describeRequest(req.url, req.method, body),
      isBooking,
      queuedAt: Date.now()
    });
    scheduleBackgroundSync();
    await notifyClients('sw-queued', {count: await queueCount()});
    // استجابة مؤقتة حتى لا يتوقف كود الصفحة. للحجز نُرجع علامة "queued" كي تُظهر الصفحة
    // "محفوظ على الجهاز بانتظار الإرسال" وليس "تم الحجز"
    return new Response(JSON.stringify(isBooking ? [{queued:true}] : []), {
      status: 200,
      headers: {'Content-Type':'application/json', 'X-Offline-Queued':'1'}
    });
  }
}

// وصف مفهوم للطلب يظهر للمستخدم إن فشل إرساله لاحقًا
function describeRequest(url, method, body){
  try{
    const path = new URL(url).pathname;
    if(path.endsWith('/rpc/staff_book_appointment')){
      const b = JSON.parse(body||'{}');
      return 'حجز ' + (b.p_name||'مريض') + ' — ' + (b.p_appt_date||'') + ' الساعة ' + String(b.p_appt_time||'').slice(0,5);
    }
    const table = path.split('/').pop();
    const names = {appointments:'حجز/كشف', appointments_sec:'حجز', patients:'سجل مريض', medications:'دواء'};
    const verbs = {POST:'إضافة', PATCH:'تعديل', PUT:'تعديل', DELETE:'حذف'};
    let who = '';
    try{ const b = JSON.parse(body||'{}'); who = b.patient_name || b.name || ''; }catch(e){}
    return (verbs[method]||'تعديل') + ' ' + (names[table]||table) + (who ? ' — ' + who : '');
  }catch(e){ return 'تعديل محفوظ محليًا'; }
}

async function handleShellRequest(req){
  const cache = await caches.open(SHELL_CACHE);
  try{
    // ملفات الموقع نفسه (الصفحة الرئيسية وغيرها): تجاوز كاش المتصفح دائمًا كي يصل كل تحديث فورًا
    const sameOrigin = new URL(req.url).origin === self.location.origin;
    const res = sameOrigin ? await fetch(req.url, {cache:'no-cache'}) : await fetch(req);
    if(res && res.ok && req.method === 'GET') cache.put(req, res.clone());
    return res;
  }catch(err){
    const cached = await cache.match(req, {ignoreSearch:true});
    if(cached) return cached;
    if(req.mode === 'navigate'){
      const fallback = await cache.match('./index.html') || await cache.match('./');
      if(fallback) return fallback;
    }
    throw err;
  }
}

/* ===================== مزامنة الطابور عند عودة الإنترنت ===================== */
function scheduleBackgroundSync(){
  if('sync' in self.registration){
    self.registration.sync.register('clinic-sync').catch(()=>{});
  }
}
self.addEventListener('sync', event => {
  if(event.tag === 'clinic-sync') event.waitUntil(trySyncQueue());
});
// بعض المتصفحات (وiOS بشكل خاص) لا تدعم Background Sync API،
// لذا نستمع أيضًا لحدث online مباشرة على الـService Worker،
// ونستقبل رسالة يدوية من الصفحة تطلب المزامنة فورًا.
self.addEventListener('online', () => trySyncQueue());
self.addEventListener('message', event => {
  const d = event.data || {};
  if(d.type === 'sw-try-sync') trySyncQueue(d.token);
  else if(d.type === 'sw-get-failed'){
    storeAll(FAILED_STORE).then(list => event.source && event.source.postMessage({type:'sw-failed-list', list}));
  }else if(d.type === 'sw-clear-failed'){
    storeClear(FAILED_STORE).then(()=> notifyClients('sw-failed-list', {list: []}));
  }
});

let isSyncing = false;
async function trySyncQueue(freshToken){
  if(isSyncing) return;
  isSyncing = true;
  try{
    let items = await queueGetAll();
    if(!items.length) return;
    items.sort((a,b)=> a.queuedAt - b.queuedAt);
    let syncedCount = 0, rejectedCount = 0, failed = false;
    for(const item of items){
      try{
        const headers = Object.assign({}, item.headers||{});
        // الطلب المخزَّن يحمل رمز دخول قديم قد تنتهي صلاحيته (ساعة)، فنستبدله بالرمز الحالي إن أرسلته الصفحة
        if(freshToken){ delete headers['authorization']; headers['Authorization'] = 'Bearer ' + freshToken; }
        const res = await fetch(item.url, {
          method: item.method,
          headers,
          body: item.body
        });
        if(res.status === 401){
          // انتهت صلاحية الدخول: نُبقي الطلب ونطلب من الصفحة رمزًا جديدًا ثم نعيد المحاولة
          failed = true;
          await notifyClients('sw-need-token', {});
          break;
        }
        if(!res.ok && res.status >= 500){
          // خطأ خادم مؤقت: أوقف وحاول لاحقًا، أبقِ الطلب بالطابور
          failed = true;
          break;
        }
        if(!res.ok){
          // رفض نهائي من الخادم (وقت محجوز، إجازة، صلاحيات...): لا نحذفه بصمت.
          // نحفظه في قائمة المرفوض كي يراه المستخدم حتى لو كانت الصفحة مغلقة لحظة الإرسال
          let detail = '';
          try{ const j = await res.clone().json(); detail = j.message || j.hint || j.details || ''; }catch(e){}
          const fail = {label: item.label || 'تعديل محفوظ محليًا', reason: detail || ('رمز الخطأ ' + res.status), isBooking: !!item.isBooking, at: Date.now()};
          await storeAdd(FAILED_STORE, fail);
          await notifyClients('sw-sync-failed', fail);
          rejectedCount++;
        }else{
          syncedCount++;
          if(item.isBooking) await notifyClients('sw-sync-booked', {label: item.label});
        }
        await queueDelete(item.id);
      }catch(err){
        // ما زلنا دون إنترنت: أوقف المحاولة وانتظر الحدث التالي
        failed = true;
        break;
      }
    }
    if(syncedCount > 0){
      await notifyClients('sw-sync-progress', {synced: syncedCount});
    }
    const remaining = await queueCount();
    if(remaining === 0){
      await notifyClients('sw-sync-complete', {rejected: rejectedCount});
    }else{
      await notifyClients('sw-queued', {count: remaining});
      if(!failed) scheduleBackgroundSync();
    }
  } finally {
    isSyncing = false;
  }
}
