const { chromium } = require('playwright');
const OUT = 'C:/Users/24243/Desktop/考试项目/output/e2e-shots';
const BASE = 'http://8.134.60.240';
const pages = [
  ['01','hall'],['02','wrong'],['03','admission'],
  ['04','workbench'],['05','ai-bank'],['06','doclib'],
  ['07','publish'],['08','grading'],['09','scores'],
  ['10','manage'],['11','audit']
];
(async()=>{
  const b = await chromium.launch({headless:true});
  const ctx = await b.newContext({viewport:{width:1512,height:980}});
  const p = await ctx.newPage();
  await p.goto(BASE+'/yj/login',{waitUntil:'load',timeout:40000});
  await p.waitForTimeout(1500);
  await p.locator('input').nth(0).fill('huangzhenxuan');
  await p.locator('input[type=password]').fill('1qaz0plm');
  await p.screenshot({path:`${OUT}/00-login-filled.png`});
  await p.locator('button').filter({hasText:'登'}).first().click();
  await p.waitForURL(/\/yj\/hall/,{timeout:40000});
  await p.waitForTimeout(2200);
  console.log('logged in ->',p.url());
  for(const [no,route] of pages){
    try{
      await p.goto(BASE+'/yj/'+route,{waitUntil:'load',timeout:40000});
      await p.waitForTimeout(2800);
      if(/\/yj\/login/.test(p.url())){ console.log(`REDIRECT-LOGIN ${no} ${route}`); continue; }
      await p.screenshot({path:`${OUT}/${no}-${route}.png`,fullPage:true});
      const txt=(await p.locator('body').innerText()).replace(/\s+/g,' ');
      console.log(`OK ${no} ${route} len=${txt.length} :: ${txt.slice(120,340)}`);
    }catch(e){ console.log(`FAIL ${no} ${route} :: ${e.message.slice(0,110)}`); }
  }
  await ctx.storageState({path:OUT+'/state.json'});
  await b.close();
})();
