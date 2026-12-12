const { chromium } = require('playwright');
const BASE='http://8.134.60.240';
const routes=['hall','wrong','admission','workbench','ai-bank','doclib','publish','grading','scores','manage','audit'];
(async()=>{
  const b=await chromium.launch({headless:true});
  const ctx=await b.newContext({viewport:{width:1512,height:980}});
  const p=await ctx.newPage();
  await p.goto(BASE+'/yj/login',{waitUntil:'load'});
  await p.waitForTimeout(1200);
  await p.locator('input').nth(0).fill('huangzhenxuan');
  await p.locator('input[type=password]').fill('1qaz0plm');
  await p.locator('button').filter({hasText:'登'}).first().click();
  await p.waitForURL(/\/yj\/hall/,{timeout:40000});
  await p.waitForTimeout(2000);
  for(const r of routes){
    await p.goto(BASE+'/yj/'+r,{waitUntil:'load',timeout:40000});
    await p.waitForTimeout(2600);
    const info=await p.evaluate(()=>{
      const clean=s=>(s||'').replace(/\s+/g,' ').trim().slice(0,40);
      const btns=[...document.querySelectorAll('button')].map(b=>clean(b.innerText)).filter(Boolean);
      const tabs=[...document.querySelectorAll('.ant-tabs-tab, .ant-segmented-item')].map(t=>clean(t.innerText)).filter(Boolean);
      const inputs=[...document.querySelectorAll('input,textarea')].map(i=>`${i.type||'text'}:${i.placeholder||''}`).slice(0,12);
      const selects=[...document.querySelectorAll('.ant-select')].map(s=>clean(s.innerText)).filter(Boolean);
      const heads=[...document.querySelectorAll('th')].map(t=>clean(t.innerText)).filter(Boolean);
      return {btns:[...new Set(btns)],tabs:[...new Set(tabs)],inputs,selects,heads:[...new Set(heads)]};
    });
    console.log('\n===== '+r+' =====');
    console.log('TABS:',info.tabs.join(' | '));
    console.log('BTNS:',info.btns.join(' | '));
    console.log('INPUTS:',info.inputs.join(' | '));
    console.log('SELECTS:',info.selects.join(' | '));
    console.log('HEADS:',info.heads.join(' | '));
  }
  await b.close();
})();
