const { chromium } = require('playwright');
(async()=>{
  const b=await chromium.launch({headless:true});
  const ctx=await b.newContext({viewport:{width:1512,height:980}});
  const p=await ctx.newPage();
  await p.goto('http://8.134.60.240/yj/login',{waitUntil:'load'});
  await p.waitForTimeout(1200);
  await p.locator('input').nth(0).fill('huangzhenxuan');
  await p.locator('input[type=password]').fill('1qaz0plm');
  await p.locator('button').filter({hasText:'登'}).first().click();
  await p.waitForURL(/\/yj\/hall/,{timeout:40000});
  await p.waitForTimeout(2500);
  const r=await p.evaluate(()=>{
    const out=[];
    const walk=[...document.querySelectorAll('*')];
    for(const el of walk){
      const t=(el.textContent||'').trim();
      if(/^待完成\s*\d*$/.test(t)&&el.children.length<=2){
        out.push({tag:el.tagName,cls:el.className+'',txt:t});
      }
    }
    return out.slice(0,6);
  });
  console.log(JSON.stringify(r,null,1));
  await b.close();
})();
