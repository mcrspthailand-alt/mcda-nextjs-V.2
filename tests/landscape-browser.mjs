// Run against the disposable CI container only. All account, billing and engine
// HTTP calls are fulfilled locally; no production DB, quota or payment is used.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, readFile } from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
import { chromium } from 'playwright';
import { signSession, SESSION_COOKIE } from '../lib/session.ts';
import { withEngineLifecycle } from '../lib/mcda-engine-lifecycle.ts';

const baseURL = process.env.NAVIGATION_TEST_URL || 'http://127.0.0.1:3000';
if (!['localhost', '127.0.0.1'].includes(new URL(baseURL).hostname)) {
  throw new Error('Navigation smoke tests may only run against a local disposable server');
}
const user = { id: 'navigation-test', email: 'navigation@example.test', name: 'Navigation test' };
const entitlements = {
  plan: 'premium', premiumUntil: null, allowedModels: ['topsis','promethee','moora','vikor','waspas','edas','electre','saw','wpm','distance','aras','copras','gra'],
  dailyLimit: 10, usedToday: 0, remainingToday: 10, usageDate: '2026-10-05', weeklyPriceThb: '59',
};

// Execute the real API preparation code: integrity check, membership patch and
// lifecycle wrapper. Mock only authentication; use the actual compressed engine.
const require = createRequire(import.meta.url);
const exports = {};
const routeCode = ts.transpileModule(await readFile('app/api/mcda-engine/route.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
vm.runInNewContext(routeCode, {
  exports, process, Buffer, Response, console,
  require(name) {
    if (name === '@/lib/request-user') return { getRequestUser: async () => user };
    if (name === '@/lib/mcda-engine-lifecycle') return { withEngineLifecycle };
    return require(name);
  },
});
const engineResponse = await exports.GET({ nextUrl: new URL(`${baseURL}/api/mcda-engine?mcda_v=29`) });
assert.equal(engineResponse.status, 200);
const engineSource = await engineResponse.text();
const legacyResponse = await exports.GET({ nextUrl: new URL(`${baseURL}/api/mcda-engine?mcda_v=28`) });
assert.equal(legacyResponse.headers.get('X-MCDA-Engine-Version'), '28');
assert.ok(!(await legacyResponse.text()).includes('script.mcdaDispose = dispose;'));


await mkdir('test-results/navigation',{recursive:true});
const browser=await chromium.launch();
const context=await browser.newContext({viewport:{width:1440,height:1000}});
await context.addCookies([{name:SESSION_COOKIE,value:await signSession(user),url:baseURL,httpOnly:true,sameSite:'Lax'}]);
let authorizations=0;
await context.route('**/api/**',async route=>{
 const path=new URL(route.request().url()).pathname;
 if(path==='/api/mcda-engine')return route.fulfill({status:200,contentType:'application/javascript',body:engineSource});
 let body;
 if(path==='/api/auth/me')body={user};
 else if(path==='/api/account/entitlements')body={entitlements};
 else if(path==='/api/analysis/authorize'){authorizations++;body={ok:true,entitlements};}
 else if(path==='/api/account/benefits')body={entitlements,trial:{enabled:false},redeemEnabled:false,redemptions:[]};
 else if(path==='/api/analytics')body={ok:true};
 else return route.fulfill({status:404,body:'{}'});
 return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(body)});
});
const page=await context.newPage(),errors=[];
page.on('pageerror',e=>errors.push(e.message));
const methods=['topsis','moora','promethee','vikor','waspas','edas'];
try{
 await page.goto(baseURL+'/#analysis');
 await page.waitForFunction(()=>document.querySelector('#modelButtonWrap [data-model="topsis"]')?.getAttribute('aria-disabled')==='false');
 // Capture the actual CSV export from Tab 2 independently of the landscape event.
 await page.evaluate(()=>{window.__landscapeSnapshots=[];window.addEventListener('mcda-landscape-snapshot',e=>window.__landscapeSnapshots.push(e.detail));});
 for(const button of await page.locator('#modelButtonWrap [data-model]').all()){
   const method=await button.getAttribute('data-model');
   const on=(await button.getAttribute('class')).split(/\s+/).includes('active');
   if(on!==methods.includes(method))await button.click();
 }
 await page.locator('#analyzeBtn').click();
 await page.waitForFunction(()=>window.__landscapeSnapshots?.some(x=>x?.models?.topsis),null,{timeout:120000});
 const snapshot=await page.evaluate(()=>window.__landscapeSnapshots.filter(Boolean).at(-1));
 assert.equal(authorizations,1);
 assert.deepEqual(Object.keys(snapshot.models).sort(),methods.slice().sort());
 // Read the rendered Tab 2 ranking table, whose columns end with native score and rank.
 const ranking=await page.locator('#resultsArea table').evaluateAll(tables=>tables.map(t=>({headers:Array.from(t.querySelectorAll('thead tr')).map(tr=>Array.from(tr.cells).map(c=>({text:c.textContent.trim(),span:c.colSpan}))),rows:Array.from(t.querySelectorAll('tbody tr')).map(tr=>Array.from(tr.cells).map(c=>c.textContent.trim()))})));
 const table=ranking.find(t=>t.rows.length===snapshot.alternatives.length&&t.headers.some(h=>h.some(c=>/TOPSIS/i.test(c.text))));
 assert.ok(table,'Tab 2 ranking table must exist');
 const groups=table.headers.find(h=>h.some(c=>/TOPSIS/i.test(c.text)));
 const aliases={topsis:'TOPSIS',moora:'MOORA',promethee:'PROMETHEE',vikor:'VIKOR',waspas:'WASPAS',edas:'EDAS'};
 let offset=0;const positions={};
 for(const h of groups){const k=methods.find(m=>h.text.toUpperCase().includes(aliases[m]));if(k)positions[k]=[offset+h.span-2,offset+h.span-1];offset+=h.span;}
 assert.equal(Object.keys(positions).length,6);
 await page.locator('#main-tab-landscape').click();
 for(const m of methods){
   await page.locator('[data-landscape-method="'+m+'"]').click();
   const actual=await page.locator('#landscape [data-alternative-id]').evaluateAll(nodes=>nodes.map(n=>({id:n.getAttribute('data-alternative-id'),score:Number(n.getAttribute('data-score')),rank:Number(n.getAttribute('data-rank'))})));
   assert.equal(actual.length,snapshot.alternatives.length,m+' marker count');
   const [si,ri]=positions[m];
   for(const a of actual){
      const expected=snapshot.models[m].find(r=>String(r.id)===a.id);
      assert.ok(expected,m+' id');
      assert.equal(a.score,expected.score,m+' exact score');
      assert.equal(a.rank,expected.rank,m+' exact rank');
      const name=snapshot.alternatives.find(r=>String(r.id)===a.id).name;
      const row=table.rows.find(r=>r[0]===name);
      assert.ok(row,m+' Tab 2 row '+name);
      const rounded=Number(row[si].replace(/,/g,''));
      assert.ok(Number.isFinite(rounded)&&Math.abs(rounded-a.score)<=0.000051,m+' Tab 2 displayed score '+name+' '+rounded+' vs '+a.score);
      assert.equal(Number(row[ri]),a.rank,m+' Tab 2 rank');
   }
 }
 await page.screenshot({path:'test-results/navigation/landscape.png'});
 await page.locator('#main-tab-analysis').click();
 await page.locator('#main-tab-landscape').click();
 assert.equal(await page.locator('#landscape [data-alternative-id]').count(),snapshot.alternatives.length);
 assert.equal(authorizations,1,'switching tabs must not consume quota');
 assert.deepEqual(errors,[]);
 console.log('Landscape score parity passed for all six methods and '+snapshot.alternatives.length+' alternatives.');
}catch(error){await page.screenshot({path:'test-results/navigation/landscape-failure.png'});console.error(errors);throw error;}finally{await browser.close();}
