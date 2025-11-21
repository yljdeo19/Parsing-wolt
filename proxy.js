import 'dotenv/config';
import mongoose from 'mongoose';
import fs from 'node:fs';
import { HttpProxyAgent } from 'http-proxy-agent';


const {
  MONGODB_URI,
  WOLT_URLS,                                  
  WOLT_BASE = 'https://wolt.com/ru/kaz/almaty/venue/wolt-market-shevchenko/',
  MERCANT_ID,
  MERCANT_NAME = 'wolt-ala',
  OUTPUT_CSV = './wolt_export.csv',
  PROXY_URL,
} = process.env;

if (!MONGODB_URI) throw new Error('MONGODB_URI is required');
if (!WOLT_URLS) throw new Error('WOLT_URLS is required');
if (!MERCANT_ID) throw new Error('MERCANT_ID is required');

const agent = PROXY_URL ? new HttpProxyAgent(PROXY_URL) : undefined;


function parseUrlList(raw) {
  return String(raw).split(/[\n,]+/g).map(s => s.trim().replace(/^"+|"+$/g, '')).filter(Boolean);
}
function extractBrand(nameRaw) {
  if (!nameRaw || typeof nameRaw !== 'string') return 'нет названия';


  const words = nameRaw
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .map(w => w.replace(/^[«"'\(\[\{]+|[»"'\)\]\}.,:;!?]+$/g, ''));

 
  const latinWords = words.filter(w => /[A-Za-z]/.test(w) && /[A-Za-z]{2,}/.test(w));

  return latinWords.length ? latinWords.join(' ') : 'нет названия';
}

function slugify(name){
  if (!name) return '';
  const map = {а:'a',б:'b',в:'v',г:'g',д:'d',е:'e',ё:'e',ж:'zh',з:'z',и:'i',й:'y',к:'k',л:'l',м:'m',н:'n',о:'o',п:'p',р:'r',с:'s',т:'t',у:'u',ф:'f',х:'h',ц:'c',ч:'ch',ш:'sh',щ:'sch',ъ:'',ы:'y',ь:'',э:'e',ю:'yu',я:'ya',
  А:'a',Б:'b',В:'v',Г:'g',Д:'d',Е:'e',Ё:'e',Ж:'zh',З:'z',И:'i',Й:'y',К:'k',Л:'l',М:'m',Н:'n',О:'o',П:'p',Р:'r',С:'s',Т:'t',У:'u',Ф:'f',Х:'h',Ц:'c',Ч:'ch',Ш:'sh',Щ:'sch',Ъ:'',Ы:'y',Ь:'',Э:'e',Ю:'yu',Я:'ya'};
  return String(name)
    .replace(/кг/gi,'kg').replace(/г(?![a-z])/gi,'g').replace(/мл/gi,'ml').replace(/л(?![a-z])/gi,'l')
    .replace(/[\u0400-\u04FF]/g, ch => map[ch] ?? '')
    .replace(/[’'"]/g,'').replace(/[(){}\[\]]/g,' ')
    .replace(/[.,:;!?/\\+|~^°]/g,' ')
    .replace(/\s+/g,' ').trim().toLowerCase()
    .replace(/\s+/g,'-').replace(/-+/g,'-').replace(/^-+|-+$/g,'');
}
const buildUrl = (name,id)=> (WOLT_BASE.endsWith('/')?WOLT_BASE:WOLT_BASE+'/') + `${slugify(name)}-itemid-${id}`;

function categoryFullPath(top, sub) {
  if (!top) return null;
  return (sub && sub !== top) ? `${top} - ${sub}` : `${top} - ${top}`;
}
function nowIsoMicro() {
  const d=new Date(); const [date,tz]=d.toISOString().split('T'); const time=tz.replace('Z','');
  const [hh,mm,ssMs]=time.split(':'); const [ss,ms]=ssMs.split('.'); return `${date}T${hh}:${mm}:${ss}.${(ms??'000').padEnd(6,'0')}`;
}

function getOriginalPrice(it) {
  let v = it?.original_price ?? it?.originalPrice;
  if (v == null) return null;
  if (typeof v === 'string') {
    v = v.replace(/\u00A0/g, '').replace(/\s+/g, '');
  }
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function pickCosts(price, originalPrice) {
  const toNum = (x) => (x == null ? 0 : Number(x));
  const div100 = (v) => Math.round((toNum(v) / 100) * 100) / 100;

  const costNow = div100(price);
  const prev    = div100(originalPrice);

  if (prev > 0 && prev < costNow) {
    return { cost: prev, prev_cost: 0 };
  }
  return { cost: costNow, prev_cost: prev };
}



function getUnit(item) {
  const s = String(item?.unit_info ?? item?.name ?? '')
    .replace(/\u00A0/g, ' ')  
    .trim();


  const m = s.match(/(\d+(?:[.,]\d+)?)\s*(шт\.?|pcs?|piece|pieces|g|гр|г|kg|кг|ml|мл|l|л)(?:\s|$|[,.;/])/i);
  if (!m) return null;

  const u = m[2].toLowerCase().replace(/\.$/, '');
  if (u === 'шт' || u === 'pcs' || u === 'piece' || u === 'pieces') return 'шт';
  if (u === 'g'  || u === 'гр'  || u === 'г') return 'г';
  if (u === 'kg' || u === 'кг') return 'кг';
  if (u === 'ml' || u === 'мл') return 'мл';
  if (u === 'l'  || u === 'л')  return 'л';
  return null;
}




const productSchema = new mongoose.Schema({
  mercant_id: String,
  mercant_name: String,
  product_id: { type: String, unique: true, index: true },
  id: String,
  title: String,
  cost: Number,
  prev_cost: Number,
  description: String,
  url: String,
  url_picture: String,
  category_full_path: String,
  brand: String,
  sub_category: String,
  time_scrap: String,
  measure: String,   
  city: String,
  matched_uuid: String
},{versionKey:false,timestamps:false});
const Product = mongoose.model('products_wolt', productSchema);


async function fetchRoot(url){
  const res = await fetch(url, {
    agent,
    headers:{
      Accept:'application/json,text/plain,*/*',
      'Accept-Language':'ru-RU,ru;q=0.9,en;q=0.8',
      'User-Agent':'Mozilla/5.0',
      Connection:'close'
    }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

function collectFromRoot(root){
  const out=[];
  const top = root?.category?.name ?? null;
  const cats = Array.isArray(root?.categories)? root.categories : [];
  const items = new Map((Array.isArray(root?.items)? root.items : []).filter(x=>x?.id).map(x=>[x.id,x]));
  for (const c of cats){
    const sub = null; 
    const ids = Array.isArray(c?.item_ids)? c.item_ids : [];
    for (const id of ids){
      const it = items.get(id); if (!it) continue;
      const name = it?.name ?? null;
      const brand = extractBrand(name);
      const orig = getOriginalPrice(it);
      const { cost, prev_cost } = pickCosts(it.price, orig);
      const url_picture = (Array.isArray(it.images) && it.images[0]?.url) || null;
      const unit = getUnit(it);  
      out.push({
        id,
        title: name,
        brand,
        measure: unit, 
        cost, 
        prev_cost,
        description: it.description ?? null,
        url: buildUrl(name, id),
        url_picture,
        category_full_path: categoryFullPath(top, sub),
        sub_category: top
      });
    }
  }
  const seen=new Set();
  return out.filter(x=>{ const k=x.id+'::'+(x.title||''); if(seen.has(k)) return false; seen.add(k); return true; });
}


const HEADER = [
  'mercant_id','mercant_name','product_id','id','title','cost','prev_cost',
  'description','url','url_picture','category_full_path','brand','sub_category',
  'time_scrap','measure','city','matched_uuid'
];
function escCSV(v){ if(v==null)return ''; const s=String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g,'""')}"` : s; }
const row = (doc) => HEADER.map(k=>escCSV(doc[k])).join(',');

async function main(){
  const urls = parseUrlList(WOLT_URLS);
  const city = 'almaty';
  const time_scrap = nowIsoMicro();
  const all = [];
  for (const url of urls) {
    const root = await fetchRoot(url);
    const items = collectFromRoot(root);
    all.push(...items);
  }
  const seen = new Set();
  const unified = all.filter(x=>{ const k=x.id+'::'+(x.title||''); if(seen.has(k)) return false; seen.add(k); return true; });


  await mongoose.connect(MONGODB_URI);
  const ops = unified.map((it)=>{
    const product_id = `${city}-${it.id}`.toLowerCase();
    const doc = {
      mercant_id: MERCANT_ID,
      mercant_name: MERCANT_NAME,
      product_id,
      id: it.id,
      title: it.title ?? null,
      cost: it.cost ?? 0,
      prev_cost: it.prev_cost ?? 0,
      description: it.description ?? null,
      url: it.url ?? null,
      url_picture: it.url_picture ?? null,
      category_full_path: it.category_full_path ?? null,
      brand: it.brand ?? null,
      sub_category: it.sub_category ?? null,
      time_scrap,
      measure: it.measure ?? null,
      city,
      matched_uuid: 'нет информации'
    };
    return { updateOne:{ filter:{product_id}, update:{$set:doc}, upsert:true } };
  });
  if (ops.length) await mongoose.connection.db.collection('products_wolt').bulkWrite(ops,{ordered:false});


  const col = mongoose.connection.db.collection('products_wolt');
  const cursor = col.find({}, { projection: HEADER.reduce((p,k)=> (p[k]=1,p), {_id:0}) });

  const out = fs.createWriteStream(OUTPUT_CSV, 'utf8');
  out.write(HEADER.join(',') + '\n');
  let count=0;
  for await (const doc of cursor) { out.write(row(doc) + '\n'); count++; }
  out.end();
  await mongoose.disconnect();
  console.log(`✅ Готово. Вставлено/обновлено: ${unified.length}. Экспорт CSV: ${OUTPUT_CSV} (${count} строк).`);
}

main().catch(e=>{ console.error('❌', e.message); process.exit(1); });
